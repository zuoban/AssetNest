import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type AppDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import { AppError } from "../../src/server/http/errors.js";
import {
  getListingAssetSets,
  replaceListingAssetSet
} from "../../src/server/modules/listings/asset-sets.js";
import {
  createListing,
  getListingDetail,
  softDeleteListing
} from "../../src/server/modules/listings/service.js";
import { createStore } from "../../src/server/modules/listings/stores.js";
import { createProduct, createSku } from "../../src/server/modules/products/service.js";

const tempDirs: string[] = [];
const dbs: AppDatabase[] = [];

function expectAppError(
  fn: () => unknown,
  statusCode: number,
  code: string,
  messageMatch?: RegExp | string
): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppError);
  expect((caught as AppError).statusCode).toBe(statusCode);
  expect((caught as AppError).code).toBe(code);
  if (messageMatch !== undefined) {
    if (typeof messageMatch === "string") {
      expect((caught as AppError).message).toContain(messageMatch);
    } else {
      expect((caught as AppError).message).toMatch(messageMatch);
    }
  }
}

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-asset-sets-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  dbs.push(db);

  const now = new Date().toISOString();
  const actorUserId = "usr_asset_set_tester";
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, 'asset_set_tester', 'Tester', 'hash', 'admin', ?, ?)`
    )
    .run(actorUserId, now, now);

  db.raw
    .prepare(
      `INSERT OR IGNORE INTO storage_providers (id, name, type, config_ref, enabled, status, created_at, updated_at)
       VALUES ('local', 'Local Storage', 'local', 'local', 1, 'healthy', ?, ?)`
    )
    .run(now, now);

  const product = createProduct(db, actorUserId, {
    spu: "SPU-SET-001",
    nameZh: "图组测试商品",
    nameEn: "Asset Set Product"
  });
  const skuA = createSku(db, actorUserId, product.id, {
    code: "SPU-SET-001-BLK",
    name: "Black",
    attributes: { color: "Black" }
  });
  const skuB = createSku(db, actorUserId, product.id, {
    code: "SPU-SET-001-WHT",
    name: "White",
    attributes: { color: "White" }
  });
  const store = createStore(db, actorUserId, {
    name: "Shopee PH",
    platform: "shopee",
    market: "PH",
    defaultLanguage: "en"
  });

  const listing = createListing(db, actorUserId, {
    productId: product.id,
    storeId: store.id,
    displayName: "Main Listing",
    language: "en",
    skuIds: [skuA.id, skuB.id]
  });
  const detail = getListingDetail(db, listing.id);
  const listingSkuA = detail.skus.find((sku) => sku.skuId === skuA.id)!;
  const listingSkuB = detail.skus.find((sku) => sku.skuId === skuB.id)!;

  return { db, actorUserId, product, skuA, skuB, store, listing, listingSkuA, listingSkuB };
}

function seedImageAsset(
  db: AppDatabase,
  name: string,
  options: { deletedAt?: string | null } = {}
): { assetId: string; versionId: string } {
  const now = new Date().toISOString();
  const fileId = crypto.randomUUID();
  const assetId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const sha = crypto.createHash("sha256").update(`${name}-${fileId}`).digest("hex");

  db.raw
    .prepare(
      `INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, ext, width, height, state, created_at, updated_at)
       VALUES (?, 'local', ?, ?, 1024, 'image/png', 'png', 800, 800, 'ready', ?, ?)`
    )
    .run(fileId, `objects/${sha}.png`, sha, now, now);

  db.raw
    .prepare(
      `INSERT INTO assets (id, name, original_filename, asset_type, purpose, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, 'image', 'other', ?, ?, ?)`
    )
    .run(assetId, name, `${name}.png`, now, now, options.deletedAt ?? null);

  db.raw
    .prepare(
      `INSERT INTO asset_versions (id, asset_id, file_id, version_no, original_filename, thumb_status, created_at)
       VALUES (?, ?, ?, 1, ?, 'ready', ?)`
    )
    .run(versionId, assetId, fileId, `${name}.png`, now);

  db.raw
    .prepare("UPDATE assets SET current_version_id = ? WHERE id = ?")
    .run(versionId, assetId);

  return { assetId, versionId };
}

function appendAssetVersion(
  db: AppDatabase,
  assetId: string,
  versionNo: number,
  name: string,
  options: { setCurrent?: boolean } = {}
): string {
  const now = new Date().toISOString();
  const fileId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const sha = crypto.createHash("sha256").update(`${name}-v${versionNo}-${fileId}`).digest("hex");

  db.raw
    .prepare(
      `INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, ext, width, height, state, created_at, updated_at)
       VALUES (?, 'local', ?, ?, 2048, 'image/png', 'png', 1000, 1000, 'ready', ?, ?)`
    )
    .run(fileId, `objects/${sha}.png`, sha, now, now);

  db.raw
    .prepare(
      `INSERT INTO asset_versions (id, asset_id, file_id, version_no, original_filename, thumb_status, created_at)
       VALUES (?, ?, ?, ?, ?, 'ready', ?)`
    )
    .run(versionId, assetId, fileId, versionNo, `${name}-v${versionNo}.png`, now);

  if (options.setCurrent !== false) {
    db.raw
      .prepare("UPDATE assets SET current_version_id = ? WHERE id = ?")
      .run(versionId, assetId);
  }
  return versionId;
}

function trackAssetSetInserts(db: AppDatabase) {
  const statementPrototype = Object.getPrototypeOf(db.raw.prepare("SELECT 1")) as StatementSync;
  const run = statementPrototype.run;
  const inserts: Array<Parameters<StatementSync["run"]>> = [];
  vi.spyOn(statementPrototype, "run").mockImplementation(function (this: StatementSync, ...bindings) {
    if (/^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+asset_sets\b/i.test(this.sourceSQL)) {
      inserts.push(bindings);
    }
    return run.apply(this, bindings);
  });
  return inserts;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("listing asset sets service", () => {
  it("blocks newly adding soft-deleted assets while allowing reorder and partial deletion of already-attached trashed items", () => {
    const { db, actorUserId, listing, listingSkuA, listingSkuB } = createTestEnv();
    const active1 = seedImageAsset(db, "active-1");
    const active2 = seedImageAsset(db, "active-2");
    const trashedNew = seedImageAsset(db, "trashed-new", {
      deletedAt: new Date().toISOString()
    });

    // Rejects newly adding a trashed asset to carousel
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: trashedNew.versionId }
        ]),
      400,
      "VALIDATION_ERROR",
      "已移入回收站"
    );

    // Attach two copies of active1 and one active2, then soft-delete active1
    replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
      { assetVersionId: active1.versionId },
      { assetVersionId: active1.versionId },
      { assetVersionId: active2.versionId }
    ]);
    db.raw
      .prepare("UPDATE assets SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), active1.assetId);

    // Reordering and partial deletion of existing trashed duplicates stays allowed (2 -> 1)
    const cleaned = replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
      { assetVersionId: active2.versionId },
      { assetVersionId: active1.versionId }
    ]);
    expect(cleaned.sets.carousel.items.map((item) => item.assetVersionId)).toEqual([
      active2.versionId,
      active1.versionId
    ]);
    expect(cleaned.sets.carousel.items[1]?.assetDeleted).toBe(true);

    // Duplicating the already-attached trashed asset (increasing count 1 -> 2) is rejected
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: active1.versionId },
          { assetVersionId: active1.versionId }
        ]),
      400,
      "VALIDATION_ERROR",
      "已移入回收站"
    );

    // SKU set: preserving trashed item on its existing SKU is allowed, rebinding to another SKU is rejected
    const skuImg = seedImageAsset(db, "sku-img");
    replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
      { assetVersionId: skuImg.versionId, listingSkuId: listingSkuA.id }
    ]);
    db.raw
      .prepare("UPDATE assets SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), skuImg.assetId);

    const keptSku = replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
      { assetVersionId: skuImg.versionId, listingSkuId: listingSkuA.id },
      { assetVersionId: active2.versionId, listingSkuId: listingSkuB.id }
    ]);
    expect(keptSku.sets.sku.items).toHaveLength(2);

    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: skuImg.versionId, listingSkuId: listingSkuB.id }
        ]),
      400,
      "VALIDATION_ERROR",
      "已移入回收站"
    );
  });

  it("reuses SKU item IDs in pair order across reordering, deletion, and insertion", () => {
    const { db, actorUserId, listing, listingSkuA, listingSkuB } = createTestEnv();
    const shared = seedImageAsset(db, "shared-sku-image");
    const added = seedImageAsset(db, "added-sku-image");
    const pairA = { assetVersionId: shared.versionId, listingSkuId: listingSkuA.id };
    const pairB = { assetVersionId: shared.versionId, listingSkuId: listingSkuB.id };
    const newPair = { assetVersionId: added.versionId, listingSkuId: listingSkuA.id };
    const initial = replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
      pairA, pairB, pairA, pairA
    ]);
    const initialIds = initial.sets.sku.items.map((item) => item.id);
    const [firstAId, firstBId, secondAId] = initialIds;

    const next = [pairB, pairA, newPair, pairA, pairB];
    const updated = replaceListingAssetSet(db, actorUserId, listing.id, "sku", next, initialIds);
    const items = updated.sets.sku.items;
    expect(items).toMatchObject(next.map((pair, position) => ({ ...pair, position })));
    const ids = items.map((item) => item.id);
    expect(ids).toEqual([firstBId, firstAId, expect.any(String), secondAId, expect.any(String)]);
    expect(initialIds).not.toContain(ids[2]);
    expect(initialIds).not.toContain(ids[4]);
    expect(ids[2]).not.toBe(ids[4]);
  });

  it("saves a complete listing without inserting asset sets and reads it without a write transaction", () => {
    const { db, actorUserId, listing } = createTestEnv();
    const image = seedImageAsset(db, "complete-set-image");
    const initial = getListingAssetSets(db, listing.id);
    const inserts = trackAssetSetInserts(db);
    const transaction = vi.spyOn(db, "transaction");

    const saved = replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
      { assetVersionId: image.versionId }
    ]);
    expect(inserts).toEqual([]);
    expect(saved.sets.carousel.id).toBe(initial.sets.carousel.id);
    expect(saved.sets.carousel.items[0]?.assetVersionId).toBe(image.versionId);
    expect(saved.sets.detail).toEqual(initial.sets.detail);
    expect(saved.sets.sku).toEqual(initial.sets.sku);
    expect(saved.sets.video).toEqual(initial.sets.video);

    transaction.mockClear();
    expect(getListingAssetSets(db, listing.id)).toEqual(saved);
    expect(transaction).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it.each(["GET", "save"])("backfills only missing asset sets on %s and preserves existing sets and items", (operation) => {
    const { db, actorUserId, listing } = createTestEnv();
    const multi = seedImageAsset(db, "multi-ver");
    const v2Id = appendAssetVersion(db, multi.assetId, 2, "multi-ver", { setCurrent: true });

    // Attach V1 twice and V2 once to exercise duplicate flags + latest version reporting
    replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
      { assetVersionId: multi.versionId },
      { assetVersionId: multi.versionId },
      { assetVersionId: v2Id }
    ]);

    // Roll current_version_id back to V1 while V2 remains max version_no
    db.raw
      .prepare("UPDATE assets SET current_version_id = ? WHERE id = ?")
      .run(multi.versionId, multi.assetId);

    db.raw.prepare("UPDATE asset_sets SET updated_at = ? WHERE listing_id = ?")
      .run("2020-01-01T00:00:00.000Z", listing.id);
    const initial = getListingAssetSets(db, listing.id);

    // Delete 2 of 4 asset_sets rows to simulate partial legacy state
    db.raw
      .prepare("DELETE FROM asset_sets WHERE listing_id = ? AND kind IN ('detail', 'video')")
      .run(listing.id);

    const inserts = trackAssetSetInserts(db);
    const setsResp = operation === "GET"
      ? getListingAssetSets(db, listing.id)
      : replaceListingAssetSet(db, actorUserId, listing.id, "detail", []);
    expect(inserts).toEqual([
      [setsResp.sets.detail.id, listing.id, "detail", setsResp.sets.detail.updatedAt],
      [setsResp.sets.video.id, listing.id, "video", setsResp.sets.video.updatedAt]
    ]);
    expect(Object.keys(setsResp.sets)).toEqual(["carousel", "detail", "sku", "video"]);
    expect(setsResp.sets.carousel).toEqual(initial.sets.carousel);
    expect(setsResp.sets.sku).toEqual(initial.sets.sku);

    const [slot0, slot1, slot2] = setsResp.sets.carousel.items;
    expect(slot0?.versionNo).toBe(1);
    expect(slot0?.latestVersionNo).toBe(2);
    expect(slot0?.latestVersionId).toBe(v2Id);
    expect(slot0?.hasNewerVersion).toBe(true);
    expect(slot0?.isDuplicateVersion).toBe(true);
    expect(slot0?.isDuplicateAsset).toBe(true);
    expect(slot1?.isDuplicateVersion).toBe(true);

    // V2 pinned must NOT report hasNewerVersion=true or point latestVersionId back to V1
    expect(slot2?.versionNo).toBe(2);
    expect(slot2?.latestVersionNo).toBe(2);
    expect(slot2?.latestVersionId).toBe(v2Id);
    expect(slot2?.hasNewerVersion).toBe(false);
    expect(slot2?.isDuplicateVersion).toBe(false);
    expect(slot2?.isDuplicateAsset).toBe(true);
  });

  it("enforces expectedItemIds conflict precedence and rolls back lazy asset_sets init on failure", () => {
    const { db, actorUserId, listing } = createTestEnv();
    const img1 = seedImageAsset(db, "img-1");
    const img2 = seedImageAsset(db, "img-2");

    // Remove asset_sets to simulate legacy listing; stale expectedItemIds must fail with 409 and roll back init
    db.raw.prepare("DELETE FROM asset_sets WHERE listing_id = ?").run(listing.id);
    const inserts = trackAssetSetInserts(db);
    expectAppError(
      () =>
        replaceListingAssetSet(
          db,
          actorUserId,
          listing.id,
          "carousel",
          [{ assetVersionId: "non-existent-version" }],
          ["stale-item-id"]
        ),
      409,
      "CONFLICT",
      "已在其他页面更新"
    );
    const setCountAfterConflict = db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM asset_sets WHERE listing_id = ?")
      .get(listing.id) as { cnt: number };
    expect(inserts.map((bindings) => bindings[2])).toEqual(["carousel", "detail", "sku", "video"]);
    expect(setCountAfterConflict.cnt).toBe(0);

    // Succeeds when expectedItemIds matches current empty set
    inserts.length = 0;
    const firstSave = replaceListingAssetSet(
      db,
      actorUserId,
      listing.id,
      "carousel",
      [{ assetVersionId: img1.versionId }],
      []
    );
    expect(inserts).toEqual(
      (["carousel", "detail", "sku", "video"] as const).map((kind) => {
        const set = firstSave.sets[kind];
        return [set.id, listing.id, kind, set.updatedAt];
      })
    );
    const firstItemId = firstSave.sets.carousel.items[0]!.id;

    // Stale expectedItemIds fails with 409
    expectAppError(
      () =>
        replaceListingAssetSet(
          db,
          actorUserId,
          listing.id,
          "carousel",
          [{ assetVersionId: img2.versionId }],
          []
        ),
      409,
      "CONFLICT",
      "已在其他页面更新"
    );

    // Matching expectedItemIds succeeds
    const secondSave = replaceListingAssetSet(
      db,
      actorUserId,
      listing.id,
      "carousel",
      [{ assetVersionId: img2.versionId }],
      [firstItemId]
    );
    expect(secondSave.sets.carousel.items.map((item) => item.assetVersionId)).toEqual([
      img2.versionId
    ]);
  });

  it("enforces deterministic mixed-error precedence, real foreign SKU checks, and soft-deleted listing 404s", () => {
    const { db, actorUserId, product, skuA, store, listing, listingSkuA } = createTestEnv();
    const img = seedImageAsset(db, "valid-img");
    const trashed = seedImageAsset(db, "trashed-img", { deletedAt: new Date().toISOString() });
    const otherListing = createListing(db, actorUserId, {
      productId: product.id,
      storeId: store.id,
      displayName: "Other Listing",
      language: "en",
      skuIds: [skuA.id]
    });
    const foreignListingSkuId = getListingDetail(db, otherListing.id).skus[0]!.id;

    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: "   " }
        ]),
      400,
      "VALIDATION_ERROR",
      "素材版本 ID 不能为空"
    );

    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: "missing-version-id" }
        ]),
      404,
      "NOT_FOUND",
      "不存在"
    );

    // Order-independent precedence: missing version (404) always wins over trashed asset (400)
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: trashed.versionId },
          { assetVersionId: "missing-version-id" }
        ]),
      404,
      "NOT_FOUND",
      "不存在"
    );
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: "missing-version-id" },
          { assetVersionId: trashed.versionId }
        ]),
      404,
      "NOT_FOUND",
      "不存在"
    );

    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: img.versionId, listingSkuId: "   " }
        ]),
      400,
      "VALIDATION_ERROR",
      "必须绑定具体的 Listing SKU"
    );

    // Omitted SKU binding must NOT mask stale expectedItemIds (409) or missing version (404)
    expectAppError(
      () =>
        replaceListingAssetSet(
          db,
          actorUserId,
          listing.id,
          "sku",
          [{ assetVersionId: img.versionId }],
          ["stale-id"]
        ),
      409,
      "CONFLICT",
      "已在其他页面更新"
    );
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: "missing-version-id" }
        ]),
      404,
      "NOT_FOUND",
      "不存在"
    );

    // Real foreign listingSkuId fails with SKU ownership error, and wins over trashed check regardless of item order
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: img.versionId, listingSkuId: foreignListingSkuId }
        ]),
      400,
      "VALIDATION_ERROR",
      "不属于当前上架链接"
    );
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: trashed.versionId, listingSkuId: listingSkuA.id },
          { assetVersionId: img.versionId, listingSkuId: foreignListingSkuId }
        ]),
      400,
      "VALIDATION_ERROR",
      "不属于当前上架链接"
    );

    softDeleteListing(db, actorUserId, listing.id);
    expectAppError(() => getListingAssetSets(db, listing.id), 404, "NOT_FOUND", "不存在或已移入回收站");
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
          { assetVersionId: img.versionId }
        ]),
      404,
      "NOT_FOUND",
      "不存在或已移入回收站"
    );
    // Omitted SKU binding on soft-deleted listing must still return 404
    expectAppError(
      () =>
        replaceListingAssetSet(db, actorUserId, listing.id, "sku", [
          { assetVersionId: img.versionId }
        ]),
      404,
      "NOT_FOUND",
      "不存在或已移入回收站"
    );
  });

  it("rolls back all asset-set mutations atomically if activity logging fails", () => {
    const { db, actorUserId, listing } = createTestEnv();
    const img1 = seedImageAsset(db, "img-initial");
    const img2 = seedImageAsset(db, "img-rollback");

    const initial = replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
      { assetVersionId: img1.versionId }
    ]);
    const initialItemId = initial.sets.carousel.items[0]!.id;
    const initialSetUpdatedAt = initial.sets.carousel.updatedAt;
    const beforeListingUpdatedAt = (
      db.raw.prepare("SELECT updated_at FROM listings WHERE id = ?").get(listing.id) as {
        updated_at: string;
      }
    ).updated_at;

    db.raw.exec(`
      CREATE TEMP TRIGGER fail_asset_set_activity
      BEFORE INSERT ON activity_events
      WHEN NEW.action = 'listing.asset_set.update'
      BEGIN
        SELECT RAISE(ABORT, 'forced_asset_set_failure');
      END;
    `);
    expect(() =>
      replaceListingAssetSet(db, actorUserId, listing.id, "carousel", [
        { assetVersionId: img2.versionId }
      ])
    ).toThrow(/forced_asset_set_failure/);
    db.raw.exec("DROP TRIGGER temp.fail_asset_set_activity;");

    const after = getListingAssetSets(db, listing.id);
    expect(after.sets.carousel.items.map((item) => item.id)).toEqual([initialItemId]);
    expect(after.sets.carousel.items.map((item) => item.assetVersionId)).toEqual([img1.versionId]);
    expect(after.sets.carousel.updatedAt).toBe(initialSetUpdatedAt);
    const afterListingUpdatedAt = (
      db.raw.prepare("SELECT updated_at FROM listings WHERE id = ?").get(listing.id) as {
        updated_at: string;
      }
    ).updated_at;
    expect(afterListingUpdatedAt).toBe(beforeListingUpdatedAt);
  });
});

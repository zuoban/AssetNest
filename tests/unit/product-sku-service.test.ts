import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { openDatabase, type AppDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { AppError } from "../../src/server/http/errors.js";
import {
  canonicalizeSkuAttributes,
  createProduct,
  createSku,
  createSkusBatch,
  softDeleteProduct,
  updateProduct,
  updateSku
} from "../../src/server/modules/products/service.js";
import { searchEntityIds } from "../../src/server/modules/search/service.js";

const tempDirs: string[] = [];
const dbs: AppDatabase[] = [];
const runtimes: AppRuntime[] = [];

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

function createTestEnv(): { db: AppDatabase; actorUserId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-product-sku-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  dbs.push(db);

  const now = new Date().toISOString();
  const actorUserId = "usr_sku_tester";
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, 'sku_tester', 'SKU Tester', 'hash', 'admin', ?, ?)`
    )
    .run(actorUserId, now, now);

  db.raw
    .prepare(
      `INSERT OR IGNORE INTO storage_providers (id, name, type, config_ref, enabled, status, created_at, updated_at)
       VALUES ('local', 'Local Storage', 'local', 'local', 1, 'healthy', ?, ?)`
    )
    .run(now, now);

  return { db, actorUserId };
}

function seedImageAsset(db: AppDatabase, name: string): { assetId: string; versionId: string } {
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
      `INSERT INTO assets (id, name, original_filename, asset_type, purpose, created_at, updated_at)
       VALUES (?, ?, ?, 'image', 'other', ?, ?)`
    )
    .run(assetId, name, `${name}.png`, now, now);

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

function getProductSearchDocUpdatedAt(db: AppDatabase, productId: string): string | undefined {
  const row = db.raw
    .prepare(
      "SELECT updated_at FROM search_documents WHERE entity_type = 'product' AND entity_id = ?"
    )
    .get(productId) as { updated_at: string } | undefined;
  return row?.updated_at;
}

function matchProductFtsIds(db: AppDatabase, token: string): string[] {
  const rows = db.raw
    .prepare(
      `SELECT entity_id
       FROM search_fts
       WHERE entity_type = 'product' AND search_fts MATCH ?`
    )
    .all(`"${token.replace(/"/g, "\"\"")}"`) as Array<{ entity_id: string }>;
  return rows.map((row) => row.entity_id);
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("canonicalizeSkuAttributes", () => {
  it("rejects case-insensitive and whitespace-trimmed duplicate attribute keys", () => {
    expectAppError(
      () => canonicalizeSkuAttributes({ Color: "Red", color: "Blue" }),
      400,
      "VALIDATION_ERROR",
      "存在重复定义"
    );
    expectAppError(
      () => canonicalizeSkuAttributes({ " size ": "M", size: "L" }),
      400,
      "VALIDATION_ERROR",
      "存在重复定义"
    );
  });

  it("preserves legacy English collation ordering, keeps distinct Unicode keys, and rejects own __proto__ keys", () => {
    const a = canonicalizeSkuAttributes({ Size: "M", Color: "  ", color: " Red " });
    const b = canonicalizeSkuAttributes({ color: "Red", Size: "M" });
    expect(a.normalized).toEqual({ color: "Red", Size: "M" });
    expect(a.canonical).toBe(JSON.stringify([["color", "red"], ["size", "m"]]));
    expect(a.canonical).toBe(b.canonical);

    // Matches legacy en-collation canonical format for non-ASCII keys (é sorts before size)
    const legacyAccented = canonicalizeSkuAttributes({ Size: "M", "\u00e9": "Red" });
    expect(legacyAccented.canonical).toBe(JSON.stringify([["\u00e9", "red"], ["size", "m"]]));

    // Distinct NFC vs NFD forms remain distinct, and canonical order is order-independent despite localeCompare === 0
    const nfcFirst = canonicalizeSkuAttributes({ "\u00e9": "NFC", "e\u0301": "NFD" });
    const nfdFirst = canonicalizeSkuAttributes({ "e\u0301": "NFD", "\u00e9": "NFC" });
    expect(Object.keys(nfcFirst.normalized)).toHaveLength(2);
    expect(nfcFirst.canonical).toBe(nfdFirst.canonical);

    // Keys trimming to __proto__ are rejected consistently at service & HTTP boundaries
    expectAppError(
      () => canonicalizeSkuAttributes(Object.fromEntries([["__proto__", "custom"]])),
      400,
      "VALIDATION_ERROR",
      "__proto__"
    );
    expectAppError(
      () => canonicalizeSkuAttributes({ " __proto__ ": "custom" }),
      400,
      "VALIDATION_ERROR",
      "__proto__"
    );
  });
});

describe("product and SKU service hardening", () => {
  it("validates blank fields and blank coverVersionId on product create/update", () => {
    const { db, actorUserId } = createTestEnv();
    const img = seedImageAsset(db, "cover-1");

    expectAppError(
      () => createProduct(db, actorUserId, { spu: "   ", nameZh: "测试商品" }),
      400,
      "VALIDATION_ERROR",
      "SPU 不能为空"
    );
    expectAppError(
      () => createProduct(db, actorUserId, { spu: "SPU-001", nameZh: "   " }),
      400,
      "VALIDATION_ERROR",
      "商品中文名不能为空"
    );

    const product = createProduct(db, actorUserId, { spu: "SPU-001", nameZh: "测试商品" });

    expectAppError(
      () => updateProduct(db, actorUserId, product.id, { spu: "   " }),
      400,
      "VALIDATION_ERROR",
      "SPU 不能为空"
    );
    expectAppError(
      () => updateProduct(db, actorUserId, product.id, { nameZh: "   " }),
      400,
      "VALIDATION_ERROR",
      "商品中文名不能为空"
    );
    expectAppError(
      () => updateProduct(db, actorUserId, product.id, { coverVersionId: "" }),
      400,
      "VALIDATION_ERROR",
      "封面素材版本 ID 不能为空"
    );
    expectAppError(
      () => updateProduct(db, actorUserId, product.id, { coverVersionId: "   " }),
      400,
      "VALIDATION_ERROR",
      "封面素材版本 ID 不能为空"
    );

    const withCover = updateProduct(db, actorUserId, product.id, {
      coverVersionId: ` ${img.versionId} `
    });
    expect(withCover.coverVersionId).toBe(img.versionId);

    const cleared = updateProduct(db, actorUserId, product.id, { coverVersionId: null });
    expect(cleared.coverVersionId).toBeNull();

    // Soft-deleted product returns 404 before field-level 400
    softDeleteProduct(db, actorUserId, product.id);
    expectAppError(
      () => updateProduct(db, actorUserId, product.id, { spu: "   " }),
      404,
      "NOT_FOUND",
      "回收站"
    );
  });

  it("validates SKU fields, distinguishes 400 duplicate keys containing UNIQUE from 409 conflicts, and syncs FTS cleanly", () => {
    const { db, actorUserId } = createTestEnv();
    const product = createProduct(db, actorUserId, { spu: "SPU-SKU-1", nameZh: "SKU测试商品" });
    const otherProduct = createProduct(db, actorUserId, { spu: "SPU-SKU-2", nameZh: "其他商品" });
    const img = seedImageAsset(db, "sku-cover");

    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "   ",
          name: "Black",
          attributes: { color: "Black" }
        }),
      400,
      "VALIDATION_ERROR",
      "SKU 编码不能为空"
    );
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "SKU-1",
          name: "   ",
          attributes: { color: "Black" }
        }),
      400,
      "VALIDATION_ERROR",
      "SKU 名称不能为空"
    );
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "SKU-1",
          name: "Black",
          attributes: { color: "Black" },
          primaryAssetVersionId: ""
        }),
      400,
      "VALIDATION_ERROR",
      "SKU 主图素材版本 ID 不能为空"
    );
    // Duplicate key literally named "UNIQUE" must still return 400 (never misclassified as 409)
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "SKU-1",
          name: "Black",
          attributes: { unique: "A", UNIQUE: "B" }
        }),
      400,
      "VALIDATION_ERROR",
      "存在重复定义"
    );

    const sku = createSku(db, actorUserId, product.id, {
      code: "SKUCODEOLD",
      name: "SkuNameOld",
      attributes: { Color: "ObsidianOld", "\u00e9": "Accent" },
      primaryAssetVersionId: ` ${img.versionId} `
    });
    expect(sku.primaryAssetVersionId).toBe(img.versionId);

    // Genuine SQLite uniqueness conflicts return 409
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "SKUCODEOLD",
          name: "DupCode",
          attributes: { Color: "Different" }
        }),
      409,
      "CONFLICT",
      "全局已存在"
    );
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "SKU-NEW-CODE",
          name: "DupAttrs",
          attributes: { color: "obsidianold", "\u00e9": "accent" }
        }),
      409,
      "CONFLICT",
      "相同规格组合"
    );

    // Update non-indexed SKU fields only -> product search doc is not rebuilt
    const sentinel = "2000-01-01T00:00:00.000Z";
    db.raw
      .prepare(
        "UPDATE search_documents SET updated_at = ? WHERE entity_type = 'product' AND entity_id = ?"
      )
      .run(sentinel, product.id);

    const updatedNonIndexed = updateSku(db, actorUserId, product.id, sku.id, {
      status: "inactive",
      primaryAssetVersionId: null,
      extraSpecs: [{ specKey: "重量", specValue: "300", unit: "g" }]
    });
    expect(updatedNonIndexed.status).toBe("inactive");
    expect(updatedNonIndexed.primaryAssetVersionId).toBeNull();
    expect(getProductSearchDocUpdatedAt(db, product.id)).toBe(sentinel);

    // Blank/invalid fields on update (including UNIQUE duplicate key) -> 400
    expectAppError(
      () => updateSku(db, actorUserId, product.id, sku.id, { primaryAssetVersionId: "" }),
      400,
      "VALIDATION_ERROR",
      "SKU 主图素材版本 ID 不能为空"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, sku.id, { code: "   " }),
      400,
      "VALIDATION_ERROR",
      "SKU 编码不能为空"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, sku.id, { name: "   " }),
      400,
      "VALIDATION_ERROR",
      "SKU 名称不能为空"
    );
    expectAppError(
      () =>
        updateSku(db, actorUserId, product.id, sku.id, {
          attributes: { unique: "A", UNIQUE: "B" }
        }),
      400,
      "VALIDATION_ERROR",
      "存在重复定义"
    );

    // Direct search_fts MATCH verification for code, name, and attributes updates (old terms cleared)
    updateSku(db, actorUserId, product.id, sku.id, { code: "SKUCODENEW" });
    expect(matchProductFtsIds(db, "SKUCODENEW")).toContain(product.id);
    expect(matchProductFtsIds(db, "SKUCODEOLD")).not.toContain(product.id);

    updateSku(db, actorUserId, product.id, sku.id, { name: "SkuNameNew" });
    expect(matchProductFtsIds(db, "SkuNameNew")).toContain(product.id);
    expect(matchProductFtsIds(db, "SkuNameOld")).not.toContain(product.id);

    updateSku(db, actorUserId, product.id, sku.id, {
      attributes: { Color: "EmeraldUniqueToken" }
    });
    expect(matchProductFtsIds(db, "EmeraldUniqueToken")).toContain(product.id);
    expect(matchProductFtsIds(db, "ObsidianOld")).not.toContain(product.id);

    // Wrong-product or missing SKU returns 404 before field-level 400
    expectAppError(
      () => updateSku(db, actorUserId, otherProduct.id, sku.id, { code: "   " }),
      404,
      "NOT_FOUND",
      "SKU 不存在"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, "missing-sku-id", { code: "   " }),
      404,
      "NOT_FOUND",
      "SKU 不存在"
    );

    // Soft-deleted product returns 404 before field-level 400
    softDeleteProduct(db, actorUserId, product.id);
    expectAppError(
      () =>
        createSku(db, actorUserId, product.id, {
          code: "   ",
          name: "   ",
          attributes: {}
        }),
      404,
      "NOT_FOUND",
      "不存在或已删除"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, sku.id, { code: "   " }),
      404,
      "NOT_FOUND",
      "不存在或已删除"
    );
  });

  it("checks legacy SKU combinations regardless of pair order and preserves unchanged historical rows", () => {
    const { db, actorUserId } = createTestEnv();
    const product = createProduct(db, actorUserId, { spu: "LEGACY-SKU", nameZh: "历史规格" });
    const otherProduct = createProduct(db, actorUserId, { spu: "OTHER-SKU", nameZh: "其他商品" });
    const attributes = { "\u00e9": "Red", "e\u0301": "Blue" };
    const legacy = createSku(db, actorUserId, product.id, {
      code: "LEGACY", name: "Legacy", attributes
    });
    const legacyCanonical = JSON.stringify([["\u00e9", "red"], ["e\u0301", "blue"]]);
    expect(legacyCanonical).not.toBe(legacy.attributesCanonical);
    db.raw.prepare("UPDATE skus SET attributes_canonical = ? WHERE id = ?")
      .run(legacyCanonical, legacy.id);

    const otherSku = createSku(db, actorUserId, product.id, {
      code: "SWAPPED", name: "Swapped", attributes: { "\u00e9": "Blue", "e\u0301": "Red" }
    });
    const duplicate = { code: "DUPLICATE", name: "Duplicate", attributes };
    expectAppError(
      () => createSku(db, actorUserId, product.id, duplicate),
      409,
      "CONFLICT",
      "相同规格组合"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, otherSku.id, { attributes }),
      409,
      "CONFLICT",
      "相同规格组合"
    );
    expect(db.raw.prepare("SELECT attributes_canonical FROM skus WHERE id = ?").get(otherSku.id))
      .toEqual({ attributes_canonical: otherSku.attributesCanonical });
    expectAppError(
      () => createSku(db, actorUserId, product.id, { ...duplicate, code: legacy.code }),
      409,
      "CONFLICT",
      "全局已存在"
    );
    expectAppError(
      () => updateSku(db, actorUserId, product.id, otherSku.id, {
        attributes,
        primaryAssetVersionId: "missing-version"
      }),
      404,
      "NOT_FOUND",
      "主图素材版本不存在"
    );

    // Reuse the rejected code on another product, then simulate a pre-existing duplicate group.
    const existingDuplicate = createSku(db, actorUserId, otherProduct.id, duplicate);
    db.raw.prepare("UPDATE skus SET product_id = ? WHERE id = ?").run(product.id, existingDuplicate.id);
    const renamed = updateSku(db, actorUserId, product.id, legacy.id, {
      name: "RenamedLegacy",
      attributes
    });
    expect(renamed.attributesCanonical).toBe(legacyCanonical);
    expect(renamed.name).toBe("RenamedLegacy");
    expect(matchProductFtsIds(db, "RenamedLegacy")).toContain(product.id);
  });

  it("rejects whitespace-colliding SKU attribute keys over HTTP instead of silently overwriting", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-sku-http-"));
    tempDirs.push(dir);
    const config = loadConfig({
      cwd: dir,
      env: { ASSETNEST_DATA_DIR: path.join(dir, "data"), ASSETNEST_ACCESS_CODE: "test-access-code" }
    });
    const runtime = await createApp({
      config,
      acquireInstanceLock: false,
      logger: false
    });
    await runtime.worker.stop();
    runtimes.push(runtime);

    const loginRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "x-assetnest-request": "1" },
      payload: { accessCode: "test-access-code" }
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookieHeader = loginRes.headers["set-cookie"];
    const cookieList = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader ?? ""];
    const cookiePair = cookieList.map((entry) => entry.split(";")[0]).filter(Boolean).join("; ");
    const headers = {
      cookie: cookiePair,
      "x-assetnest-request": "1"
    };

    const prodRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers,
      payload: { spu: "SPU-HTTP-SKU", nameZh: "HTTP SKU 商品" }
    });
    expect(prodRes.statusCode).toBe(201);
    const productId = prodRes.json().id as string;

    // Creating SKU with whitespace-colliding keys must fail with 400 instead of silently dropping "M"
    const badCreateRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus`,
      headers,
      payload: {
        code: "SKU-HTTP-1",
        name: "Colliding",
        attributes: { " size ": "M", size: "L" }
      }
    });
    expect(badCreateRes.statusCode).toBe(400);
    expect(badCreateRes.json().error.code).toBe("VALIDATION_ERROR");

    // Valid SKU create, then PATCH with whitespace-colliding keys must also fail with 400
    const goodCreateRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus`,
      headers,
      payload: {
        code: "SKU-HTTP-1",
        name: "Valid",
        attributes: { " size ": "M" }
      }
    });
    expect(goodCreateRes.statusCode).toBe(201);
    const skuId = goodCreateRes.json().id as string;
    expect(goodCreateRes.json().attributes).toEqual({ size: "M" });

    const badPatchRes = await runtime.app.inject({
      method: "PATCH",
      url: `/api/v1/products/${productId}/skus/${skuId}`,
      headers,
      payload: {
        attributes: { " size ": "M", size: "L" }
      }
    });
    expect(badPatchRes.statusCode).toBe(400);
    expect(badPatchRes.json().error.code).toBe("VALIDATION_ERROR");

    // Padded __proto__ key is rejected with 400 at the HTTP boundary
    const badProtoRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus`,
      headers,
      payload: {
        code: "SKU-HTTP-PROTO",
        name: "Proto",
        attributes: { " __proto__ ": "x" }
      }
    });
    expect(badProtoRes.statusCode).toBe(400);
    expect(badProtoRes.json().error.code).toBe("VALIDATION_ERROR");

    // Multiple SKUs with omitted or empty attributes succeed over HTTP
    const emptyRes1 = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus`,
      headers,
      payload: {
        code: "SKU-HTTP-EMPTY-1",
        name: "无属性 1"
      }
    });
    expect(emptyRes1.statusCode).toBe(201);
    expect(emptyRes1.json().attributes).toEqual({});

    const emptyRes2 = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus`,
      headers,
      payload: {
        code: "SKU-HTTP-EMPTY-2",
        name: "无属性 2",
        attributes: {}
      }
    });
    expect(emptyRes2.statusCode).toBe(201);
    expect(emptyRes2.json().attributes).toEqual({});

    // Batch create endpoint creates multiple variation combinations atomically
    const batchRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus/batch`,
      headers,
      payload: {
        items: [
          { code: "SKU-BATCH-WHT-S", name: "白 / S", attributes: { 颜色: "白", 尺码: "S" } },
          { code: "SKU-BATCH-WHT-M", name: "白 / M", attributes: { 颜色: "白", 尺码: "M" }, status: "inactive" }
        ]
      }
    });
    expect(batchRes.statusCode).toBe(201);
    expect(batchRes.json().items).toHaveLength(2);
    expect(batchRes.json().items[1].status).toBe("inactive");

    // Batch create rolls back completely when any item conflicts on SKU code
    const batchConflictRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${productId}/skus/batch`,
      headers,
      payload: {
        items: [
          { code: "SKU-BATCH-ROLLBACK", name: "黑 / S", attributes: { 颜色: "黑", 尺码: "S" } },
          { code: "SKU-BATCH-WHT-S", name: "重复编码", attributes: { 颜色: "黑", 尺码: "M" } }
        ]
      }
    });
    expect(batchConflictRes.statusCode).toBe(409);
    const detailAfterRollback = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/products/${productId}`,
      headers
    });
    const codesAfterRollback = (detailAfterRollback.json().skus as Array<{ code: string }>).map((s) => s.code);
    expect(codesAfterRollback).not.toContain("SKU-BATCH-ROLLBACK");
  });

  it("rolls back softDeleteProduct atomically when activity logging fails", () => {
    const { db, actorUserId } = createTestEnv();
    const product = createProduct(db, actorUserId, {
      spu: "SPU-DEL-ATOMIC",
      nameZh: "原子删除测试"
    });
    createSku(db, actorUserId, product.id, {
      code: "SKU-DEL-1",
      name: "Default",
      attributes: { size: "M" }
    });

    db.raw.exec(`
      CREATE TEMP TRIGGER fail_product_soft_delete
      BEFORE INSERT ON activity_events
      WHEN NEW.action = 'product.soft_delete'
      BEGIN
        SELECT RAISE(ABORT, 'forced_soft_delete_failure');
      END;
    `);
    expect(() => softDeleteProduct(db, actorUserId, product.id)).toThrow(
      /forced_soft_delete_failure/
    );
    db.raw.exec("DROP TRIGGER temp.fail_product_soft_delete;");

    const row = db.raw
      .prepare("SELECT deleted_at FROM products WHERE id = ?")
      .get(product.id) as { deleted_at: string | null };
    expect(row.deleted_at).toBeNull();
    expect(searchEntityIds(db, "product", "SPU-DEL-ATOMIC")).toContain(product.id);

    const deleted = softDeleteProduct(db, actorUserId, product.id);
    expect(deleted.impact.skuCount).toBe(1);
    expect(deleted.impact.warning).toContain("1 个 SKU");
    expect(searchEntityIds(db, "product", "SPU-DEL-ATOMIC")).not.toContain(product.id);
  });

  it("allows multiple SKUs with empty or omitted attributes on the same product while keeping non-empty combinations unique", () => {
    const { db, actorUserId } = createTestEnv();
    const product = createProduct(db, actorUserId, {
      spu: "SPU-EMPTY-ATTRS",
      nameZh: "无规格属性测试商品"
    });

    const skuA = createSku(db, actorUserId, product.id, {
      code: "SPU-EMPTY-ATTRS-1",
      name: "象牙白"
    });
    const skuB = createSku(db, actorUserId, product.id, {
      code: "SPU-EMPTY-ATTRS-2",
      name: "曜石黑",
      attributes: {}
    });
    expect(skuA.attributes).toEqual({});
    expect(skuB.attributes).toEqual({});

    // Simulate a legacy row storing attributes_canonical = '[]' and ensure another empty-attribute SKU still succeeds
    db.raw.prepare("UPDATE skus SET attributes_canonical = '[]' WHERE id = ?").run(skuA.id);
    const skuC = createSku(db, actorUserId, product.id, {
      code: "SPU-EMPTY-ATTRS-3",
      name: "樱花粉",
      attributes: {}
    });
    expect(skuC.attributes).toEqual({});

    // Updating an empty-attribute SKU to a non-empty combination still enforces uniqueness
    const colored = updateSku(db, actorUserId, product.id, skuB.id, {
      attributes: { 颜色: "曜石黑" }
    });
    expect(colored.attributes).toEqual({ 颜色: "曜石黑" });
    expectAppError(
      () =>
        updateSku(db, actorUserId, product.id, skuC.id, {
          attributes: { 颜色: "曜石黑" }
        }),
      409,
      "CONFLICT",
      "相同规格组合"
    );

    // Clearing attributes back to empty allows another SKU to take the freed combination and coexists with other empty SKUs
    const cleared = updateSku(db, actorUserId, product.id, skuB.id, {
      attributes: {}
    });
    expect(cleared.attributes).toEqual({});
    const reused = updateSku(db, actorUserId, product.id, skuC.id, {
      attributes: { 颜色: "曜石黑" }
    });
    expect(reused.attributes).toEqual({ 颜色: "曜石黑" });
  });

  it("creates variation SKUs atomically in createSkusBatch and rolls back all rows on conflict", () => {
    const { db, actorUserId } = createTestEnv();
    const product = createProduct(db, actorUserId, {
      spu: "SPU-BATCH-VAR",
      nameZh: "批量变体商品"
    });

    const created = createSkusBatch(db, actorUserId, product.id, [
      { code: "SPU-BATCH-VAR-01", name: "红 / S", attributes: { 颜色: "红", 尺码: "S" } },
      { code: "SPU-BATCH-VAR-02", name: "红 / M", attributes: { 颜色: "红", 尺码: "M" } }
    ]);
    expect(created).toHaveLength(2);
    expect(matchProductFtsIds(db, "SPU-BATCH-VAR-02")).toContain(product.id);

    // Duplicate attribute combination within the same batch rolls back the entire batch
    expectAppError(
      () =>
        createSkusBatch(db, actorUserId, product.id, [
          { code: "SPU-BATCH-VAR-03", name: "蓝 / S", attributes: { 颜色: "蓝", 尺码: "S" } },
          { code: "SPU-BATCH-VAR-04", name: "蓝 / S 重复", attributes: { 颜色: "蓝", 尺码: "s" } }
        ]),
      409,
      "CONFLICT",
      "相同规格组合"
    );

    const remainingCount = db.raw
      .prepare("SELECT COUNT(*) AS count FROM skus WHERE product_id = ?")
      .get(product.id) as { count: number };
    expect(Number(remainingCount.count)).toBe(2);
  });
});

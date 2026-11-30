import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { openDatabase } from "../../src/server/db/database.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { AppError } from "../../src/server/http/errors.js";
import { batchOperateAssets, updateAsset } from "../../src/server/modules/assets/service.js";
import { createListing, softDeleteListing, updateListing } from "../../src/server/modules/listings/service.js";
import { createStore, listStores, updateStore } from "../../src/server/modules/listings/stores.js";
import { createProduct, createSku, softDeleteProduct, updateProduct, type UpdateProductInput } from "../../src/server/modules/products/service.js";
import {
  rebuildAllSearchDocuments,
  rebuildAssetSearchDocument,
  rebuildListingSearchDocument,
  rebuildProductLinkedAssetSearchDocuments,
  rebuildProductLinkedListingSearchDocuments,
  rebuildProductSearchDocument,
  rebuildStoreLinkedListingSearchDocuments,
  type SearchEntityType
} from "../../src/server/modules/search/service.js";
import {
  createFolder,
  createTag,
  deleteFolder,
  deleteTag,
  listFolders,
  listTags,
  updateFolder,
  updateTag
} from "../../src/server/modules/taxonomy/service.js";
import { restoreFromTrash } from "../../src/server/modules/trash/service.js";
import type { ProductDetail } from "../../src/shared/types.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-search-lifecycle-"));
  tempDirs.push(dir);
  return dir;
}

async function bootApp(options: { startWorker?: boolean } = {}) {
  const dir = makeTempDir();
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    [
      "app:",
      "  host: 127.0.0.1",
      "  port: 3099",
      "database:",
      `  path: ${path.join(dir, "db.sqlite")}`,
      "storage:",
      "  default: local-main",
      "  providers:",
      "    local-main:",
      "      type: local",
      "      name: Local Main",
      `      root: ${path.join(dir, "storage")}`,
      "cache:",
      `  path: ${path.join(dir, "cache")}`,
      "backups:",
      `  path: ${path.join(dir, "backups")}`,
      "uploads:",
      `  tempDir: ${path.join(dir, "tmp")}`,
      "  maxFileSizeMB: 20"
    ].join("\n"),
    "utf8"
  );

  const config = loadConfig({
    configPath,
    env: { NODE_ENV: "test" }
  });

  const runtime = await createApp({
    config,
    logger: false,
    startWorker: options.startWorker ?? false
  });
  runtimes.push(runtime);
  return { runtime, dir };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Listing search index synchronization & app lifecycle", () => {
  it("skips pagination queries for empty and out-of-range product and listing pages", async () => {
    const { runtime: { app, db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const { id: storeId } = createStore(db, actorId, {
      name: "Pagination Store", platform: "shopee", market: "PH", defaultLanguage: "en"
    });
    const createFixture = (spu: string) => {
      const product = createProduct(db, actorId, { spu, nameZh: spu, category: spu, status: "draft" });
      const listing = createListing(db, actorId, { displayName: spu, productId: product.id, storeId, status: "draft" });
      return { product, listing };
    };
    const first = createFixture("PAGE-A");
    const second = createFixture("PAGE-B");
    const newest = createFixture("PAGE-C");
    const earlier = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    const setProductTime = db.raw.prepare("UPDATE products SET updated_at = ? WHERE id = ?");
    const setListingTimes = db.raw.prepare("UPDATE listings SET created_at = ?, updated_at = ? WHERE id = ?");
    for (const { product, listing } of [first, second]) {
      setProductTime.run(earlier, product.id);
      setListingTimes.run(earlier, later, listing.id);
    }
    setProductTime.run(later, newest.product.id);
    setListingTimes.run(later, later, newest.listing.id);

    const prepare = vi.spyOn(db.raw, "prepare");
    const paginationSql = expect.stringMatching(/\bLIMIT\s+\?\s+OFFSET\s+\?/i);
    try {
      for (const { resource, ids, filter } of [
        {
          resource: "products",
          ids: [newest.product.id, ...[first.product.id, second.product.id].sort().reverse()],
          filter: "category=PAGE-A"
        },
        {
          resource: "listings",
          ids: [newest.listing.id, ...[first.listing.id, second.listing.id].sort().reverse()],
          filter: `productId=${first.product.id}`
        }
      ]) {
        const url = `/api/v1/${resource}`;
        for (const [index, expectedIds] of [ids.slice(0, 2), ids.slice(2)].entries()) {
          const page = index + 1;
          prepare.mockClear();
          const response = await app.inject({ method: "GET", url: `${url}?page=${page}&pageSize=2` });
          expect(response.statusCode).toBe(200);
          const body = response.json<{ total: number; page: number; pageSize: number; items: Array<{ id: string }> }>();
          expect(body).toMatchObject({ total: 3, page, pageSize: 2 });
          expect(body.items.map((item) => item.id)).toEqual(expectedIds);
          expect(prepare).toHaveBeenCalledWith(paginationSql);
        }

        for (const { page, pageSize, total, filters } of [
          { page: 100000000000000000, pageSize: 100, total: 3, filters: "" },
          { page: 3, pageSize: 2, total: 3, filters: "" },
          { page: 2, pageSize: 1, total: 1, filters: `&${filter}` },
          { page: 1, pageSize: 1, total: 0, filters: "&status=archived" }
        ]) {
          prepare.mockClear();
          const requestUrl = `${url}?page=${page}&pageSize=${pageSize}${filters}`;
          const response = await app.inject({ method: "GET", url: requestUrl });
          expect(response.statusCode, requestUrl).toBe(200);
          expect(response.json()).toEqual({ items: [], total, page, pageSize });
          expect(prepare).not.toHaveBeenCalledWith(paginationSql);
        }
      }
    } finally {
      prepare.mockRestore();
    }
  });

  it("rebuilds only affected search documents on product updates and syncs active listings on store updates", async () => {
    const { runtime } = await bootApp();
    const csrfHeaders = { "x-assetnest-request": "1" };

    // 1. Create product & store
    const productRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: csrfHeaders,
      payload: {
        spu: "SPU-OLD-LAMP",
        nameZh: "复古折叠台灯",
        nameEn: "Retro Folding Lamp",
        category: "家用照明",
        brandModel: "RetroModel",
        supplierName: "OriginalSupplier",
        notes: " 旧备注 "
      }
    });
    expect(productRes.statusCode).toBe(201);
    const productId = productRes.json().id as string;
    const productUrl = `/api/v1/products/${productId}`;

    const boundary = "AssetNestSearchTest";
    const assetRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...csrfHeaders, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: [
        `--${boundary}`,
        'Content-Disposition: form-data; name="productId"',
        "",
        productId,
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="reference.txt"',
        "Content-Type: text/plain",
        "",
        "Product reference",
        `--${boundary}--`,
        ""
      ].join("\r\n")
    });
    expect(assetRes.statusCode).toBe(201);
    const assetId = assetRes.json<{ items: Array<{ id: string }> }>().items[0]!.id;

    const storeRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/stores",
      headers: csrfHeaders,
      payload: {
        name: "AlphaStoreOld",
        platform: "shopee",
        market: "PH",
        defaultLanguage: "en"
      }
    });
    expect(storeRes.statusCode).toBe(201);
    const storeId = storeRes.json().id as string;

    // 2. Create two listings: one stays active, one is moved to trash
    const activeListingRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/listings",
      headers: csrfHeaders,
      payload: {
        productId,
        storeId,
        displayName: "PH Primary Listing",
        language: "en"
      }
    });
    expect(activeListingRes.statusCode).toBe(201);
    const activeListingId = activeListingRes.json().id as string;

    const trashedListingRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/listings",
      headers: csrfHeaders,
      payload: {
        productId,
        storeId,
        displayName: "PH Trashed Listing",
        language: "en"
      }
    });
    expect(trashedListingRes.statusCode).toBe(201);
    const trashedListingId = trashedListingRes.json().id as string;

    const deleteTrashedRes = await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/listings/${trashedListingId}`,
      headers: csrfHeaders
    });
    expect(deleteTrashedRes.statusCode).toBe(200);

    const queryEntities = async (path: string, q: string): Promise<string[]> => {
      const res = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/${path}?q=${encodeURIComponent(q)}`
      });
      expect(res.statusCode).toBe(200);
      return res.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id);
    };
    const queryListings = (q: string) => queryEntities("listings", q);

    expect(await queryListings("SPU-OLD-LAMP")).toEqual([activeListingId]);
    expect(await queryListings("复古折叠台灯")).toEqual([activeListingId]);
    expect(await queryListings("AlphaStoreOld")).toEqual([activeListingId]);

    const ftsContent = runtime.db.raw.prepare(
      "SELECT entity_type, entity_id, search_text FROM search_fts ORDER BY entity_type"
    );
    // Mark existing documents so even an upsert with identical text is observable.
    const marker = "2000-01-01T00:00:00.000Z";
    const updateProductAndCheckSearchWrites = async (
      payload: UpdateProductInput,
      rebuilt: SearchEntityType[]
    ) => {
      runtime.db.raw.prepare("UPDATE search_documents SET updated_at = ?").run(marker);
      const res = await runtime.app.inject({
        method: "PATCH",
        url: productUrl,
        headers: csrfHeaders,
        payload
      });
      expect(res.statusCode).toBe(200);
      const docs = runtime.db.raw
        .prepare("SELECT entity_type, entity_id, search_text, updated_at FROM search_documents ORDER BY entity_type")
        .all();
      expect(docs).toMatchObject([
        { entity_type: "asset", entity_id: assetId, updated_at: expect.any(String) },
        { entity_type: "listing", entity_id: activeListingId, updated_at: expect.any(String) },
        { entity_type: "product", entity_id: productId, updated_at: expect.any(String) }
      ]);
      expect(docs.filter((doc) => doc.updated_at !== marker).map((doc) => doc.entity_type))
        .toEqual(rebuilt);
      expect(ftsContent.all()).toEqual(docs.map(({ entity_type, entity_id, search_text }) => ({
        entity_type, entity_id, search_text
      })));
      return res.json<ProductDetail>();
    };

    const costs = { purchasePrice: 12.5, cartonLengthCm: 32, unitsPerCarton: 8 };
    await updateProductAndCheckSearchWrites(costs, []);
    const savedProduct = await runtime.app.inject({ method: "GET", url: productUrl });
    expect(savedProduct.statusCode).toBe(200);
    expect(savedProduct.json()).toMatchObject(costs);

    await updateProductAndCheckSearchWrites({
      spu: " SPU-OLD-LAMP ",
      nameZh: " 复古折叠台灯 ",
      nameEn: " Retro Folding Lamp ",
      category: " 家用照明 ",
      brandModel: " RetroModel ",
      supplierName: " OriginalSupplier ",
      notes: " 旧备注 "
    }, []);

    await updateProductAndCheckSearchWrites({ supplierName: "NewSupplier" }, ["product"]);
    expect(await queryEntities("products", "NewSupplier")).toEqual([productId]);
    expect(await queryEntities("products", "OriginalSupplier")).toEqual([]);

    const withNotes = await updateProductAndCheckSearchWrites({ notes: " NewNote " }, ["product"]);
    expect(withNotes.notes).toBe(" NewNote ");
    expect(await queryEntities("products", "NewNote")).toEqual([productId]);

    const specs = [{ specKey: "Housing", specValue: "Aluminium" }];
    const firstSpecs = await updateProductAndCheckSearchWrites({ specs }, ["product"]);
    const replacedSpecs = await updateProductAndCheckSearchWrites({ specs }, ["product"]);
    expect(replacedSpecs.specs).toHaveLength(1);
    expect(replacedSpecs.specs[0]!.id).not.toBe(firstSpecs.specs[0]!.id);
    expect(await queryEntities("products", "Aluminium")).toEqual([productId]);

    await updateProductAndCheckSearchWrites({ category: "户外照明" }, ["asset", "product"]);
    for (const [path, id] of [["assets", assetId], ["products", productId]]) {
      expect(await queryEntities(path, "户外照明")).toEqual([id]);
      expect(await queryEntities(path, "家用照明")).toEqual([]);
    }
    expect(await queryListings("户外照明")).toEqual([]);

    await updateProductAndCheckSearchWrites({ brandModel: "LanternModel" }, ["asset", "product"]);
    const matchFts = runtime.db.raw.prepare(
      "SELECT entity_type, entity_id FROM search_fts WHERE search_fts MATCH ? ORDER BY entity_type"
    );
    expect(matchFts.all("LanternModel")).toEqual([
      { entity_type: "asset", entity_id: assetId },
      { entity_type: "product", entity_id: productId }
    ]);
    expect(matchFts.all("RetroModel")).toEqual([]);

    const allSearchTypes: SearchEntityType[] = ["asset", "listing", "product"];
    await updateProductAndCheckSearchWrites({ spu: "SPU-NEW-LANTERN" }, allSearchTypes);
    await updateProductAndCheckSearchWrites({ nameZh: "极简露营手提灯" }, allSearchTypes);
    await updateProductAndCheckSearchWrites({ nameEn: "Minimalist Camp Lantern" }, allSearchTypes);
    for (const [path, id] of [["assets", assetId], ["products", productId]]) {
      expect(await queryEntities(path, "SPU-NEW-LANTERN")).toEqual([id]);
      expect(await queryEntities(path, "极简露营手提灯")).toEqual([id]);
      expect(await queryEntities(path, "Minimalist Camp Lantern")).toEqual([id]);
      expect(await queryEntities(path, "SPU-OLD-LAMP")).toEqual([]);
    }

    // Active listing search immediately reflects new product metadata and drops stale tokens
    expect(await queryListings("SPU-NEW-LANTERN")).toEqual([activeListingId]);
    expect(await queryListings("极简露营手提灯")).toEqual([activeListingId]);
    expect(await queryListings("Minimalist Camp Lantern")).toEqual([activeListingId]);
    expect(await queryListings("SPU-OLD-LAMP")).toEqual([]);
    expect(await queryListings("复古折叠台灯")).toEqual([]);

    // Trashed listing must remain absent from search_documents
    const trashedDoc = runtime.db.raw
      .prepare("SELECT entity_id FROM search_documents WHERE entity_type = 'listing' AND entity_id = ?")
      .get(trashedListingId);
    expect(trashedDoc).toBeUndefined();

    // 4. Update store name, platform, and market
    const updateStoreRes = await runtime.app.inject({
      method: "PATCH",
      url: `/api/v1/stores/${storeId}`,
      headers: csrfHeaders,
      payload: {
        name: "BetaFlagshipNew",
        platform: "lazada",
        market: "TH"
      }
    });
    expect(updateStoreRes.statusCode).toBe(200);

    // Active listing search immediately reflects new store metadata and drops stale tokens
    expect(await queryListings("BetaFlagshipNew")).toEqual([activeListingId]);
    expect(await queryListings("lazada")).toEqual([activeListingId]);
    expect(await queryListings("TH")).toEqual([activeListingId]);
    expect(await queryListings("AlphaStoreOld")).toEqual([]);
    expect(await queryListings("shopee")).toEqual([]);

    // Reuse the live entities and the soft-deleted listing for both full rebuilds.
    const db = runtime.db;
    const prepare = vi.spyOn(db.raw, "prepare");
    try {
      for (let run = 0; run < 2; run++) {
        prepare.mockClear();
        expect(rebuildAllSearchDocuments(db)).toEqual({ products: 1, assets: 1, listings: 1 });
        const ftsDeletes = prepare.mock.calls
          .map(([sql]) => sql.trim())
          .filter((sql) => /^DELETE\s+FROM\s+search_fts\b/i.test(sql));
        expect(ftsDeletes).toEqual(["DELETE FROM search_fts"]);
        expect(matchFts.all("Lantern")).toEqual([
          { entity_type: "asset", entity_id: assetId },
          { entity_type: "listing", entity_id: activeListingId },
          { entity_type: "product", entity_id: productId }
        ]);
        expect(matchFts.all("Trashed")).toEqual([]);
      }
    } finally {
      prepare.mockRestore();
    }

    // 5. Restoring the trashed listing indexes the latest updated product & store metadata
    const restoreRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/restore",
      headers: csrfHeaders,
      payload: { type: "listing", ids: [trashedListingId] }
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(new Set(await queryListings("BetaFlagshipNew"))).toEqual(
      new Set([activeListingId, trashedListingId])
    );
    expect(new Set(await queryListings("SPU-NEW-LANTERN"))).toEqual(
      new Set([activeListingId, trashedListingId])
    );
  });

  it("rebuilds only restored asset indexes with one FTS delete and rolls back if auditing fails", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const addAsset = db.raw.prepare(`INSERT INTO assets
      (id, name, original_filename, asset_type, deleted_at, created_at, updated_at)
      VALUES (?, 'RestoreScopeAsset', 'scope.png', 'image', ?, 'fixture', 'fixture')`);
    for (const id of ["first", "second", "outside"]) addAsset.run(id, "fixture");
    addAsset.run("active", null);
    rebuildAssetSearchDocument(db, "active");

    const addFts = db.raw.prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)");
    for (const id of ["first", "second"]) {
      addFts.run("asset", id, "StaleRestoreIndex");
      addFts.run("asset", id, "StaleRestoreIndex");
    }
    addFts.run("asset", "outside", "OutsideRestoreIndex");
    addFts.run("asset", "missing", "OutsideRestoreIndex");
    addFts.run("product", "first", "OutsideRestoreIndex");

    const assets = db.raw.prepare("SELECT id, deleted_at, updated_at FROM assets ORDER BY id");
    const docs = db.raw.prepare("SELECT * FROM search_documents ORDER BY entity_type, entity_id");
    const fts = db.raw.prepare("SELECT rowid, * FROM search_fts ORDER BY rowid");
    const activity = db.raw.prepare(`SELECT actor_user_id, object_type, object_id, details_json FROM activity_events
      WHERE action = 'trash.restore.asset' ORDER BY rowid`);
    const state = () => ({ assets: assets.all(), docs: docs.all(), fts: fts.all() });
    const before = state();
    const isOutside = (row: Record<string, unknown>) =>
      row.entity_type !== "asset" || (row.entity_id !== "first" && row.entity_id !== "second");
    const restore = (ids: string[]) => restoreFromTrash(db, actorId, { type: "asset", ids });
    const mixedIds = ["first", "active", "first", "missing", "second"];
    const deletedRows: number[] = [];
    const prepare = db.raw.prepare.bind(db.raw);
    const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      if (/^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql)) {
        const run = stmt.run.bind(stmt);
        vi.spyOn(stmt, "run").mockImplementation((...args) => {
          const result = run(...args);
          deletedRows.push(Number(result.changes));
          return result;
        });
      }
      return stmt;
    });
    try {
      db.raw.exec(`CREATE TEMP TRIGGER fail_asset_restore_audit AFTER INSERT ON activity_events
        WHEN NEW.action = 'trash.restore.asset'
        BEGIN SELECT RAISE(ABORT, 'asset restore audit failed'); END;`);
      try {
        expect(() => restore(mixedIds)).toThrow("asset restore audit failed");
        expect(deletedRows).toEqual([4]);
        expect(state()).toEqual(before);
        expect(activity.all()).toEqual([]);
      } finally {
        db.raw.exec("DROP TRIGGER fail_asset_restore_audit");
      }

      deletedRows.length = 0;
      expect(restore(mixedIds)).toEqual({ restoredCount: 2 });
      expect(deletedRows).toEqual([4]);
      const restored = state();
      expect(restored.assets).toEqual(before.assets.map((row) => row.id === "first" || row.id === "second"
        ? { ...row, deleted_at: null, updated_at: expect.not.stringMatching(/^fixture$/) }
        : row));
      expect(restored.docs.filter(isOutside)).toEqual(before.docs.filter(isOutside));
      expect(restored.fts.filter(isOutside)).toEqual(before.fts.filter(isOutside));
      const restoredDocs = restored.docs.filter((row) => !isOutside(row));
      expect(restoredDocs.map((row) => row.entity_id)).toEqual(["first", "second"]);
      expect(restored.fts.filter((row) => !isOutside(row)).map(({ rowid, ...row }) => row)).toEqual(
        restoredDocs.map(({ updated_at, ...row }) => row)
      );
      const match = db.raw.prepare("SELECT entity_id FROM search_fts WHERE entity_type = 'asset' AND search_fts MATCH ? ORDER BY entity_id");
      expect(match.all("RestoreScopeAsset").map((row) => row.entity_id)).toEqual(["active", "first", "second"]);
      expect(match.all("StaleRestoreIndex")).toEqual([]);

      deletedRows.length = 0;
      expect(restore(["active", "missing"])).toEqual({ restoredCount: 0 });
      expect(restore([])).toEqual({ restoredCount: 0 });
      expect(deletedRows).toEqual([]);
      expect(state()).toEqual(restored);
      expect(activity.all()).toEqual([2, 0].map((count) => ({
        actor_user_id: actorId, object_type: "asset", object_id: null, details_json: JSON.stringify({ count })
      })));
    } finally {
      spy.mockRestore();
    }
  });

  it("rebuilds only restored listing indexes with one FTS delete and rolls back if auditing fails", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const { id: productId } = createProduct(db, actorId, { spu: "RestoreListingProduct", nameZh: "恢复商品" });
    const { id: storeId } = createStore(db, actorId, {
      name: "RestoreListingStore", platform: "shopee", market: "PH", defaultLanguage: "en"
    });
    const addListing = (displayName: string) => createListing(db, actorId, { displayName, productId, storeId }).id;
    const first = addListing("StaleListingRestore");
    const second = addListing("StaleListingRestore");
    const orphan = addListing("StaleListingRestore");
    const outside = addListing("OutsideListingRestore");
    const active = addListing("ActiveListingRestore");
    const markTrashed = db.raw.prepare(`UPDATE listings
      SET deleted_at = 'fixture', updated_at = 'fixture', display_name = 'FreshListingRestore' WHERE id = ?`);
    for (const id of [first, second, orphan, outside]) markTrashed.run(id);
    db.raw.exec("PRAGMA foreign_keys = OFF");
    try {
      db.raw.prepare("UPDATE listings SET store_id = 'missing' WHERE id = ?").run(orphan);
    } finally {
      db.raw.exec("PRAGMA foreign_keys = ON");
    }
    const addFts = db.raw.prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)");
    addFts.run("listing", first, "StaleListingRestore");
    addFts.run("listing", "missing", "OutsideListingRestore");
    addFts.run("product", first, "OutsideListingRestore");

    const listings = db.raw.prepare("SELECT id, deleted_at, updated_at FROM listings ORDER BY id");
    const docs = db.raw.prepare("SELECT * FROM search_documents ORDER BY entity_type, entity_id");
    const fts = db.raw.prepare("SELECT rowid, * FROM search_fts ORDER BY entity_type, entity_id, rowid");
    const activity = db.raw.prepare(`SELECT actor_user_id, object_type, object_id, details_json FROM activity_events
      WHERE action = 'trash.restore.listing' ORDER BY rowid`);
    const state = () => ({ listings: listings.all(), docs: docs.all(), fts: fts.all() });
    const before = state();
    const restoredIds = new Set([first, second, orphan]);
    const isOutside = (row: Record<string, unknown>) => row.entity_type !== "listing" || !restoredIds.has(String(row.entity_id));
    const restore = (ids: string[]) => restoreFromTrash(db, actorId, { type: "listing", ids });
    const mixedIds = [first, active, first, "missing", second, orphan];
    const deletedRows: number[] = [];
    const prepare = db.raw.prepare.bind(db.raw);
    const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      if (/^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql)) {
        const run = stmt.run.bind(stmt);
        vi.spyOn(stmt, "run").mockImplementation((...args) => {
          const result = run(...args);
          deletedRows.push(Number(result.changes));
          return result;
        });
      }
      return stmt;
    });
    try {
      db.raw.exec(`CREATE TEMP TRIGGER fail_listing_restore_audit AFTER INSERT ON activity_events
        WHEN NEW.action = 'trash.restore.listing'
        BEGIN SELECT RAISE(ABORT, 'listing restore audit failed'); END;`);
      try {
        expect(() => restore(mixedIds)).toThrow("listing restore audit failed");
        expect(deletedRows).toEqual([4]);
        expect(state()).toEqual(before);
        expect(activity.all()).toEqual([]);
      } finally {
        db.raw.exec("DROP TRIGGER fail_listing_restore_audit");
      }

      deletedRows.length = 0;
      expect(restore(mixedIds)).toEqual({ restoredCount: 3 });
      expect(deletedRows).toEqual([4]);
      const restored = state();
      expect(restored.listings).toEqual(before.listings.map((row) => restoredIds.has(String(row.id))
        ? { ...row, deleted_at: null, updated_at: expect.not.stringMatching(/^fixture$/) }
        : row));
      expect(restored.docs.filter(isOutside)).toEqual(before.docs.filter(isOutside));
      expect(restored.fts.filter(isOutside)).toEqual(before.fts.filter(isOutside));
      const restoredDocs = restored.docs.filter((row) => !isOutside(row));
      expect(restoredDocs.map((row) => row.entity_id)).toEqual([first, second].sort());
      expect(restored.fts.filter((row) => !isOutside(row)).map(({ rowid, ...row }) => row)).toEqual(
        restoredDocs.map(({ updated_at, ...row }) => row)
      );
      const match = db.raw.prepare("SELECT entity_id FROM search_fts WHERE entity_type = 'listing' AND search_fts MATCH ? ORDER BY entity_id");
      expect(match.all("FreshListingRestore").map((row) => row.entity_id)).toEqual([first, second].sort());
      expect(match.all("StaleListingRestore")).toEqual([]);

      spy.mockClear();
      expect(restore([active, "missing"])).toEqual({ restoredCount: 0 });
      expect(restore([])).toEqual({ restoredCount: 0 });
      expect(spy.mock.calls.map(([sql]) => sql).filter((sql) => /\bsearch_fts\b/i.test(sql))).toEqual([]);
      expect(deletedRows).toEqual([4]);
      expect(state()).toEqual(restored);
      expect(activity.all()).toEqual([3, 0].map((count) => ({
        actor_user_id: actorId, object_type: "listing", object_id: null, details_json: JSON.stringify({ count })
      })));
    } finally {
      spy.mockRestore();
    }
  });

  it("batches linked listing FTS updates and preserves listings outside each live scope", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const product = createProduct(db, actorId, { spu: "ScopeProductOld", nameZh: "主商品" });
    const otherProduct = createProduct(db, actorId, { spu: "ScopeProductOther", nameZh: "其他商品" });
    const addStore = (name: string) => createStore(db, actorId, {
      name, platform: "shopee", market: "PH", defaultLanguage: "en"
    }).id;
    const storeId = addStore("ScopeStoreOld");
    const otherStoreId = addStore("ScopeStoreOther");
    const addListing = (displayName: string, productId = product.id, shopId = storeId) =>
      createListing(db, actorId, { displayName, productId, storeId: shopId }).id;
    const common = addListing("SharedScope");
    const productOnly = addListing("ProductOnly", product.id, otherStoreId);
    const storeOnly = addListing("StoreOnly", otherProduct.id);
    const trashed = addListing("TrashedScope");
    const missingStore = addListing("MissingScopeStore");
    const missingProduct = addListing("MissingScopeProduct");
    softDeleteProduct(db, actorId, otherProduct.id);

    // Preserve stale index rows to verify that the batch skips soft-deleted listings and cleans live orphans.
    db.raw.prepare("UPDATE listings SET deleted_at = 'trashed' WHERE id = ?").run(trashed);
    db.raw.exec("PRAGMA foreign_keys = OFF");
    try {
      db.raw.prepare("UPDATE listings SET store_id = 'missing' WHERE id = ?").run(missingStore);
      db.raw.prepare("UPDATE listings SET product_id = 'missing' WHERE id = ?").run(missingProduct);
    } finally {
      db.raw.exec("PRAGMA foreign_keys = ON");
    }

    const runUpdate = (update: () => unknown, expectedFtsDeletes: number) => {
      const prepare = db.raw.prepare.bind(db.raw);
      const deletes: MockInstance<StatementSync["run"]>[] = [];
      const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql);
        if (/^DELETE FROM search_fts\b/.test(sql)) deletes.push(vi.spyOn(stmt, "run"));
        return stmt;
      });
      try {
        update();
        const statements = spy.mock.calls.map(([sql]) => sql);
        expect(statements.filter((sql) => /sqlite_master.*'listings'/.test(sql))).toHaveLength(1);
        expect(statements.filter((sql) => /FROM listings l\s+(?:LEFT )?JOIN products/.test(sql))).toHaveLength(1);
        expect(statements.filter((sql) => /^DELETE FROM search_fts\b/.test(sql))).toHaveLength(expectedFtsDeletes);
        expect(deletes.map((run) => run.mock.calls.length)).toEqual(Array(expectedFtsDeletes).fill(1));
      } finally {
        spy.mockRestore();
        for (const run of deletes) run.mockRestore();
      }
    };
    const match = db.raw.prepare(
      "SELECT entity_id FROM search_fts WHERE entity_type = 'listing' AND search_fts MATCH ? ORDER BY entity_id"
    );
    const hits = (term: string) => match.all(term).map((row) => row.entity_id);
    const docs = db.raw.prepare(
      "SELECT entity_id, search_text, updated_at FROM search_documents WHERE entity_type = 'listing' ORDER BY entity_id"
    );
    const fts = db.raw.prepare(
      "SELECT rowid, entity_id, search_text FROM search_fts WHERE entity_type = 'listing' ORDER BY entity_id, rowid"
    );
    const markDocs = db.raw.prepare("UPDATE search_documents SET updated_at = 'marker' WHERE entity_type = 'listing'");
    db.raw.prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES ('listing', ?, ?)")
      .run(common, "DuplicateLegacyIndex");
    expect(hits("DuplicateLegacyIndex")).toEqual([common]);
    let previousFtsRows = fts.all();
    const previousDocs = docs.all();

    db.raw.exec(`CREATE TEMP TRIGGER fail_listing_search_write BEFORE UPDATE ON search_documents
      WHEN NEW.entity_type = 'listing'
      BEGIN SELECT RAISE(ABORT, 'listing index write failed'); END;`);
    try {
      expect(() => rebuildStoreLinkedListingSearchDocuments(db, storeId)).toThrow("listing index write failed");
      expect(docs.all()).toEqual(previousDocs);
      expect(fts.all()).toEqual(previousFtsRows);
    } finally {
      db.raw.exec("DROP TRIGGER fail_listing_search_write");
    }
    const checkDocs = (untouched: string[]) => {
      const rows = docs.all();
      const ftsRows = fts.all();
      expect(rows.filter((row) => row.updated_at === "marker").map((row) => row.entity_id)).toEqual(untouched.sort());
      expect(ftsRows.map(({ entity_id, search_text }) => ({ entity_id, search_text })))
        .toEqual(rows.map(({ entity_id, search_text }) => ({ entity_id, search_text })));
      const untouchedFts = (row: { entity_id?: unknown }) => untouched.includes(String(row.entity_id));
      expect(ftsRows.filter(untouchedFts)).toEqual(previousFtsRows.filter(untouchedFts));
      previousFtsRows = ftsRows;
    };

    markDocs.run();
    runUpdate(() => updateProduct(db, actorId, product.id, { spu: "ScopeProductNew" }), 2);
    expect(hits("ScopeProductNew")).toEqual([common, productOnly].sort());
    expect(hits("ScopeProductOld")).toEqual([trashed, missingProduct].sort());
    expect(hits("MissingScopeStore")).toEqual([]);
    expect(hits("DuplicateLegacyIndex")).toEqual([]);
    checkDocs([storeOnly, trashed, missingProduct]);

    markDocs.run();
    runUpdate(() => updateStore(db, actorId, storeId, { name: "ScopeStoreNew" }), 1);
    expect(hits("ScopeStoreNew")).toEqual([common, storeOnly].sort());
    expect(hits("ScopeStoreOld")).toEqual([trashed]);
    expect(hits("MissingScopeProduct")).toEqual([]);
    expect(hits("ScopeProductOther")).toEqual([storeOnly]);
    checkDocs([productOnly, trashed]);
  });

  it("deletes linked asset FTS rows once per product change and preserves rows outside the live scope", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const product = createProduct(db, actorId, { spu: "ASSET-SCOPE", nameZh: "OriginalAssetProduct" });
    const otherProduct = createProduct(db, actorId, { spu: "OTHER-SCOPE", nameZh: "OtherAssetProduct" });
    const shared = otherProduct.id; // Exercise the entity type guard with a matching product ID.
    const addAsset = db.raw.prepare(`INSERT INTO assets
      (id, name, original_filename, asset_type, created_at, updated_at)
      VALUES (?, 'ScopeAsset', 'scope.png', 'image', 'fixture', 'fixture')`);
    const link = db.raw.prepare("INSERT INTO product_assets (product_id, asset_id, created_at) VALUES (?, ?, 'fixture')");
    for (const [assetId, productIds] of [
      ["linked", [product.id]],
      [shared, [product.id, otherProduct.id]],
      ["outside", [otherProduct.id]],
      ["trashed", [product.id]]
    ] as const) {
      addAsset.run(assetId);
      for (const productId of productIds) link.run(productId, assetId);
      rebuildAssetSearchDocument(db, assetId);
    }
    // Leave a stale FTS row on the trashed asset to detect any write outside the live scope.
    db.raw.prepare("UPDATE assets SET deleted_at = 'fixture' WHERE id = 'trashed'").run();

    const match = db.raw.prepare(
      "SELECT entity_id FROM search_fts WHERE entity_type = 'asset' AND search_fts MATCH ? ORDER BY entity_id"
    );
    const hits = (term: string) => match.all(term).map((row) => row.entity_id);
    const outsideScope = db.raw.prepare(`SELECT rowid, entity_type, entity_id, search_text FROM search_fts
      WHERE (entity_type = 'asset' AND entity_id IN ('outside', 'trashed'))
         OR (entity_type = 'product' AND entity_id = ?) ORDER BY rowid`);
    const untouched = outsideScope.all(otherProduct.id);
    const linked = ["linked", shared].sort();
    expect(hits("OriginalAssetProduct")).toEqual([...linked, "trashed"].sort());
    db.raw.prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES ('asset', ?, ?)")
      .run(shared, "DuplicateAssetIndex");
    expect(hits("DuplicateAssetIndex")).toEqual([shared]);

    const docs = db.raw.prepare(
      "SELECT entity_type, entity_id, search_text, updated_at FROM search_documents ORDER BY entity_type, entity_id"
    );
    const fts = db.raw.prepare(
      "SELECT entity_type, entity_id, search_text FROM search_fts ORDER BY entity_type, entity_id, rowid"
    );
    const runUpdate = (update: () => unknown, expectedDeletedRows: number[]) => {
      const prepare = db.raw.prepare.bind(db.raw);
      const deletedRows: number[] = [];
      const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql);
        if (/^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql)) {
          const run = stmt.run.bind(stmt);
          vi.spyOn(stmt, "run").mockImplementation((...args) => {
            const result = run(...args);
            deletedRows.push(Number(result.changes));
            return result;
          });
        }
        return stmt;
      });
      try {
        update();
        expect(deletedRows).toEqual(expectedDeletedRows);
        expect(outsideScope.all(otherProduct.id)).toEqual(untouched);
        expect(hits("OtherAssetProduct")).toEqual([shared, "outside"].sort());
        expect(hits("ScopeAsset")).toEqual([...linked, "outside", "trashed"].sort());
        expect(fts.all()).toEqual(docs.all().map(({ entity_type, entity_id, search_text }) => ({
          entity_type, entity_id, search_text
        })));
      } finally {
        spy.mockRestore();
      }
    };

    // One product row, then all old FTS rows for the live linked assets in one statement.
    runUpdate(() => updateProduct(db, actorId, product.id, { nameZh: "RenamedAssetProduct" }), [1, 3]);
    expect(hits("OriginalAssetProduct")).toEqual(["trashed"]);
    expect(hits("DuplicateAssetIndex")).toEqual([]);
    expect(hits("RenamedAssetProduct")).toEqual(linked);

    runUpdate(() => softDeleteProduct(db, actorId, product.id), [1, 2]);
    expect(hits("RenamedAssetProduct")).toEqual([]);

    runUpdate(() => {
      expect(restoreFromTrash(db, actorId, { type: "product", ids: [product.id] }).restoredCount).toBe(1);
    }, [0, 2]);
    expect(hits("RenamedAssetProduct")).toEqual(linked);

    const beforeFailure = { fts: fts.all(), docs: docs.all() };
    // Fail on the second rebuild, once the first asset has an FTS row again.
    db.raw.exec(`CREATE TEMP TRIGGER fail_asset_search_write BEFORE UPDATE ON search_documents
      WHEN NEW.entity_type = 'asset' AND EXISTS (
        SELECT 1 FROM search_fts WHERE entity_type = 'asset' AND entity_id IN (
          SELECT pa.asset_id FROM product_assets pa
          JOIN products p ON p.id = pa.product_id
          JOIN assets a ON a.id = pa.asset_id
          WHERE p.spu = 'ASSET-SCOPE' AND a.deleted_at IS NULL
        )
      )
      BEGIN SELECT RAISE(ABORT, 'asset index write failed'); END;`);
    try {
      for (const rebuild of [
        () => rebuildProductLinkedAssetSearchDocuments(db, product.id),
        () => updateProduct(db, actorId, product.id, { nameZh: "RollbackAssetProduct" })
      ]) {
        expect(rebuild).toThrow("asset index write failed");
        expect({ fts: fts.all(), docs: docs.all() }).toEqual(beforeFailure);
        expect(db.raw.prepare("SELECT name_zh FROM products WHERE id = ?").get(product.id))
          .toEqual({ name_zh: "RenamedAssetProduct" });
      }
    } finally {
      db.raw.exec("DROP TRIGGER fail_asset_search_write");
    }

    db.raw.prepare("DELETE FROM product_assets WHERE product_id = ? AND asset_id <> 'trashed'").run(product.id);
    runUpdate(() => rebuildProductLinkedAssetSearchDocuments(db, product.id), []);
    expect(fts.all()).toEqual(beforeFailure.fts);
  });

  it("rebuilds product and shared asset indexes in a batch and rolls back on audit failure", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const addProduct = (spu: string) => createProduct(db, actorId, { spu, nameZh: spu }).id;
    const first = addProduct("FirstRestoreToken");
    const second = addProduct("SecondRestoreToken");
    const active = addProduct("ActiveOutsideToken");
    const addAsset = db.raw.prepare(`INSERT INTO assets
      (id, name, original_filename, asset_type, created_at, updated_at)
      VALUES (?, 'RestoreAsset', 'restore.png', 'image', 'fixture', 'fixture')`);
    const link = db.raw.prepare("INSERT INTO product_assets (product_id, asset_id, created_at) VALUES (?, ?, 'fixture')");
    for (const [assetId, productIds] of [
      ["shared", [first, second]], ["first-only", [first]], ["second-only", [second]],
      ["outside", [active]], ["trashed", [second]]
    ] as const) {
      addAsset.run(assetId);
      for (const productId of productIds) link.run(productId, assetId);
      rebuildAssetSearchDocument(db, assetId);
    }
    db.raw.exec("UPDATE assets SET deleted_at = 'fixture' WHERE id = 'trashed'");
    softDeleteProduct(db, actorId, first);
    softDeleteProduct(db, actorId, second);
    const insertFts = db.raw.prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)");
    insertFts.run("asset", "shared", "DuplicateSharedIndex");
    for (const id of [first, second]) {
      insertFts.run("product", id, "StaleProductIndex");
      insertFts.run("product", id, "StaleProductIndex");
    }
    insertFts.run("asset", first, "SameIdOtherEntity");
    insertFts.run("product", "missing", "MissingProductIndex");

    const products = db.raw.prepare("SELECT id, deleted_at, updated_at FROM products ORDER BY id");
    const docs = db.raw.prepare("SELECT * FROM search_documents ORDER BY entity_type, entity_id");
    const fts = db.raw.prepare("SELECT rowid, * FROM search_fts ORDER BY rowid");
    const audit = db.raw.prepare("SELECT object_id, details_json FROM activity_events WHERE action = 'trash.restore.product'");
    const state = () => ({ products: products.all(), docs: docs.all(), fts: fts.all(), audit: audit.all() });
    const before = state();
    const productDeletes: number[] = [];
    const assetDeletes: number[] = [];
    const assetWrites: string[] = [];
    const prepare = db.raw.prepare.bind(db.raw);
    const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      const isDelete = /^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql);
      const isUpsert = /^\s*INSERT\s+INTO\s+search_documents\b/i.test(sql);
      if (isDelete || isUpsert) {
        const run = stmt.run.bind(stmt);
        vi.spyOn(stmt, "run").mockImplementation((...args) => {
          const result = run(...args);
          if (isDelete && (args[0] === "product" || sql.includes("entity_type = 'product'"))) {
            productDeletes.push(Number(result.changes));
          }
          if (isDelete && (args[0] === "asset" || sql.includes("entity_type = 'asset'"))) {
            assetDeletes.push(Number(result.changes));
          }
          if (isUpsert && args[0] === "asset") assetWrites.push(String(args[1]));
          return result;
        });
      }
      return stmt;
    });
    const restore = () => restoreFromTrash(db, actorId, { type: "product", ids: [first, active, first, "missing", second] });
    try {
      db.raw.exec(`CREATE TEMP TRIGGER fail_product_restore_audit AFTER INSERT ON activity_events
        WHEN NEW.action = 'trash.restore.product'
        BEGIN SELECT RAISE(ABORT, 'product restore audit failed'); END;`);
      try {
        expect(restore).toThrow("product restore audit failed");
        expect(state()).toEqual(before);
        expect(productDeletes).toEqual([4]);
      } finally {
        db.raw.exec("DROP TRIGGER fail_product_restore_audit");
      }
      productDeletes.length = 0;
      assetDeletes.length = 0;
      assetWrites.length = 0;
      expect(restore()).toEqual({ restoredCount: 2 });
      expect(productDeletes).toEqual([4]);
      expect(assetDeletes).toEqual([4]);
      expect(assetWrites.sort()).toEqual(["first-only", "second-only", "shared"]);
      expect(audit.all()).toEqual([{ object_id: null, details_json: '{"count":2}' }]);

      const match = db.raw.prepare(`SELECT entity_type, entity_id FROM search_fts
        WHERE search_fts MATCH ? ORDER BY entity_type, entity_id`);
      for (const [term, productId, assetId] of [
        ["FirstRestoreToken", first, "first-only"], ["SecondRestoreToken", second, "second-only"]
      ]) {
        expect(match.all(term).filter((row) => row.entity_id !== "trashed")).toEqual([
          { entity_type: "asset", entity_id: assetId }, { entity_type: "asset", entity_id: "shared" },
          { entity_type: "product", entity_id: productId }
        ]);
      }
      const outside = (row: Record<string, unknown>) =>
        ["outside", "trashed", active, "missing"].includes(String(row.entity_id)) ||
        (row.entity_type === "asset" && row.entity_id === first);
      expect(fts.all().filter(outside)).toEqual(before.fts.filter(outside));
      expect(docs.all().filter(outside)).toEqual(before.docs.filter(outside));
      expect(match.all("StaleProductIndex")).toEqual([]);
      expect(match.all("DuplicateSharedIndex")).toEqual([]);
      expect(fts.all().filter((row) => row.entity_type === "asset" && row.entity_id === "shared")).toHaveLength(1);

      const restored = state();
      for (const id of [first, second]) {
        const document = restored.docs.find((row) => row.entity_type === "product" && row.entity_id === id);
        const ftsRows = restored.fts.filter((row) => row.entity_type === "product" && row.entity_id === id);
        expect(ftsRows).toHaveLength(1);
        expect(document?.search_text).toBe(ftsRows[0]!.search_text);
      }

      expect(restore()).toEqual({ restoredCount: 0 });
      expect(productDeletes).toEqual([4]);
      expect(assetDeletes).toEqual([4]);
      expect(products.all()).toEqual(restored.products);
      expect(docs.all()).toEqual(restored.docs);
      expect(fts.all()).toEqual(restored.fts);
      expect(assetWrites).toEqual(["first-only", "second-only", "shared"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("skips linked listing rebuilds without a listings table or any live matches", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const rebuild = () => {
      rebuildProductLinkedListingSearchDocuments(db, "product");
      rebuildStoreLinkedListingSearchDocuments(db, "store");
    };
    try {
      rebuild();
      db.raw.exec(`CREATE TABLE listings (id TEXT, product_id TEXT, store_id TEXT, deleted_at TEXT);
        INSERT INTO listings VALUES ('trashed', 'product', 'store', 'deleted');`);
      rebuild();
    } finally {
      db.close();
    }
  });

  it("allows GET/HEAD /healthz with query params during maintenance mode while blocking other routes with 503", async () => {
    const { runtime } = await bootApp();
    runtime.setMaintenanceMode(true);

    const plainHealth = await runtime.app.inject({ method: "GET", url: "/healthz" });
    expect(plainHealth.statusCode).toBe(200);
    expect(plainHealth.json().status).toBe("maintenance");

    const queryHealth = await runtime.app.inject({
      method: "GET",
      url: "/healthz?ts=1732697767&probe=k8s"
    });
    expect(queryHealth.statusCode).toBe(200);
    expect(queryHealth.json().status).toBe("maintenance");

    const headHealth = await runtime.app.inject({
      method: "HEAD",
      url: "/healthz?check=alive"
    });
    expect(headHealth.statusCode).toBe(200);

    const postHealth = await runtime.app.inject({
      method: "POST",
      url: "/healthz?ts=1"
    });
    expect(postHealth.statusCode).toBe(503);
    expect(postHealth.json().error.code).toBe("MAINTENANCE_MODE");

    const subPathHealth = await runtime.app.inject({
      method: "GET",
      url: "/healthz/extra"
    });
    expect(subPathHealth.statusCode).toBe(503);
    expect(subPathHealth.json().error.code).toBe("MAINTENANCE_MODE");

    const apiRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/products"
    });
    expect(apiRes.statusCode).toBe(503);
    expect(apiRes.json().error.code).toBe("MAINTENANCE_MODE");

    runtime.setMaintenanceMode(false);
    const recoveredHealth = await runtime.app.inject({
      method: "GET",
      url: "/healthz?ts=after"
    });
    expect(recoveredHealth.statusCode).toBe(200);
    expect(recoveredHealth.json().status).toBe("ok");
  });

  it("closes HTTP server before stopping worker and closing DB, and shares concurrent close promises", async () => {
    const { runtime } = await bootApp();
    const events: string[] = [];

    const origAppClose = runtime.app.close.bind(runtime.app);
    const origWorkerStop = runtime.worker.stop.bind(runtime.worker);
    const origDbClose = runtime.db.close.bind(runtime.db);

    vi.spyOn(runtime.app, "close").mockImplementation(async () => {
      events.push("app.close:start");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await origAppClose();
      events.push("app.close:end");
    });
    vi.spyOn(runtime.worker, "stop").mockImplementation(async () => {
      events.push("worker.stop:start");
      await new Promise((resolve) => setTimeout(resolve, 15));
      await origWorkerStop();
      events.push("worker.stop:end");
    });
    vi.spyOn(runtime.db, "close").mockImplementation(() => {
      events.push("db.close");
      origDbClose();
    });

    // Two concurrent close() callers must both await full completion without early return
    const p1 = runtime.close();
    const p2 = runtime.close();
    let p2ResolvedEarly = false;
    void p2.then(() => {
      if (!events.includes("db.close")) {
        p2ResolvedEarly = true;
      }
    });

    await Promise.all([p1, p2]);
    expect(p2ResolvedEarly).toBe(false);
    expect(events).toEqual([
      "app.close:start",
      "app.close:end",
      "worker.stop:start",
      "worker.stop:end",
      "db.close"
    ]);
  });

  it("still stops worker and closes DB when app.close() throws", async () => {
    const { runtime } = await bootApp();
    const events: string[] = [];

    const origAppClose = runtime.app.close.bind(runtime.app);
    const origWorkerStop = runtime.worker.stop.bind(runtime.worker);
    const origDbClose = runtime.db.close.bind(runtime.db);

    vi.spyOn(runtime.app, "close").mockImplementation(async () => {
      events.push("app.close");
      await origAppClose();
      throw new Error("simulated http close failure");
    });
    vi.spyOn(runtime.worker, "stop").mockImplementation(async () => {
      events.push("worker.stop");
      await origWorkerStop();
    });
    vi.spyOn(runtime.db, "close").mockImplementation(() => {
      events.push("db.close");
      origDbClose();
    });

    await expect(runtime.close()).rejects.toThrow("simulated http close failure");
    expect(events).toEqual(["app.close", "worker.stop", "db.close"]);
  });

  it("deletes FTS rows once per tag rename or deletion, scoped to active linked assets", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const tag = createTag(db, actorId, { dimension: "scene", name: "OriginalSceneToken" });
    const addAsset = db.raw.prepare(`INSERT INTO assets
      (id, name, original_filename, asset_type, created_at, updated_at)
      VALUES (?, 'AssetScopeToken', 'scope.png', 'image', 'fixture', 'fixture')`);
    const link = db.raw.prepare("INSERT INTO asset_tags (asset_id, tag_id, created_at) VALUES (?, ?, 'fixture')");
    for (const id of ["linked-a", "linked-b", "outside", "trashed"]) {
      addAsset.run(id);
      if (id !== "outside") link.run(id, tag.id);
      rebuildAssetSearchDocument(db, id);
    }
    // Keep a stale index row to detect accidental writes to soft-deleted assets.
    db.raw.prepare("UPDATE assets SET deleted_at = 'fixture' WHERE id = 'trashed'").run();

    const match = db.raw.prepare(
      "SELECT entity_id FROM search_fts WHERE entity_type = 'asset' AND search_fts MATCH ? ORDER BY entity_id"
    );
    const hits = (term: string) => match.all(term).map((row) => row.entity_id);
    const outsideScope = db.raw.prepare(`SELECT rowid, entity_id, search_text FROM search_fts
      WHERE entity_type = 'asset' AND entity_id IN ('outside', 'trashed') ORDER BY entity_id`);
    const untouched = outsideScope.all();
    const expectScopedDeletes = (mutate: () => unknown, expectedDeletedRows: number[]) => {
      const prepare = db.raw.prepare.bind(db.raw);
      const deletedRows: number[] = [];
      const runs: MockInstance<StatementSync["run"]>[] = [];
      const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql);
        if (/^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql)) {
          const run = stmt.run.bind(stmt);
          runs.push(
            vi.spyOn(stmt, "run").mockImplementation((...args) => {
              const result = run(...args);
              deletedRows.push(Number(result.changes));
              return result;
            })
          );
        }
        return stmt;
      });
      try {
        mutate();
        expect(deletedRows).toEqual(expectedDeletedRows);
        expect(outsideScope.all()).toEqual(untouched);
        expect(hits("AssetScopeToken")).toEqual(["linked-a", "linked-b", "outside", "trashed"]);
      } finally {
        spy.mockRestore();
        for (const run of runs) run.mockRestore();
      }
    };

    const rename = () => updateTag(db, actorId, tag.id, { name: "RenamedSceneToken" });
    const remove = () => deleteTag(db, actorId, tag.id);
    const originalHits = ["linked-a", "linked-b", "trashed"];
    expect(hits("OriginalSceneToken")).toEqual(originalHits);

    db.raw.exec(`CREATE TEMP TRIGGER fail_tag_search_write BEFORE UPDATE ON search_documents
      WHEN NEW.entity_type = 'asset' AND NEW.entity_id = 'linked-b'
      BEGIN SELECT RAISE(ABORT, 'tag index write failed'); END;`);
    try {
      for (const mutate of [rename, remove]) {
        expect(mutate).toThrow("tag index write failed");
        expect(db.raw.prepare("SELECT name FROM tags WHERE id = ?").get(tag.id)).toEqual({ name: tag.name });
        expect(db.raw.prepare("SELECT asset_id FROM asset_tags WHERE tag_id = ? ORDER BY asset_id")
          .all(tag.id).map((row) => row.asset_id)).toEqual(originalHits);
        expect(hits("OriginalSceneToken")).toEqual(originalHits);
        expect(hits("RenamedSceneToken")).toEqual([]);
      }
    } finally {
      db.raw.exec("DROP TRIGGER fail_tag_search_write");
    }

    expectScopedDeletes(rename, [2]);
    expect(hits("OriginalSceneToken")).toEqual(["trashed"]);
    expect(hits("RenamedSceneToken")).toEqual(["linked-a", "linked-b"]);

    expectScopedDeletes(remove, [2]);
    expect(hits("RenamedSceneToken")).toEqual([]);
    expect(hits("OriginalSceneToken")).toEqual(["trashed"]);

    const trashedOnlyTag = createTag(db, actorId, { dimension: "scene", name: "TrashedOnlyScene" });
    link.run("trashed", trashedOnlyTag.id);
    expectScopedDeletes(() => updateTag(db, actorId, trashedOnlyTag.id, { name: "RenamedTrashedScene" }), []);
    expectScopedDeletes(() => deleteTag(db, actorId, trashedOnlyTag.id), []);
    expect(db.raw.prepare("SELECT 1 FROM asset_tags WHERE tag_id = ?").get(trashedOnlyTag.id)).toBeUndefined();
  });

  it("deletes FTS rows once per folder move, rename, and recursive deletion", async () => {
    const { runtime: { db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const source = createFolder(db, actorId, { name: "SourcePath" });
    const destination = createFolder(db, actorId, { name: "DestinationPath" });
    const folder = createFolder(db, actorId, { name: "OriginalPath", parentId: source.id });
    const child = createFolder(db, actorId, { name: "ChildPath", parentId: folder.id });
    const grandchild = createFolder(db, actorId, { name: "GrandchildPath", parentId: child.id });
    const addAsset = db.raw.prepare(`INSERT INTO assets
      (id, folder_id, name, original_filename, asset_type, created_at, updated_at)
      VALUES (?, ?, 'FolderScopeAsset', 'scope.png', 'image', 'fixture', 'fixture')`);
    for (const [id, folderId] of [
      ["direct", folder.id],
      ["descendant", grandchild.id],
      ["outside", destination.id],
      ["trashed", grandchild.id]
    ] as const) {
      addAsset.run(id, folderId);
      rebuildAssetSearchDocument(db, id);
    }
    // Retain a stale FTS row to detect writes to the trashed asset.
    db.raw.prepare("UPDATE assets SET deleted_at = 'fixture' WHERE id = 'trashed'").run();

    const match = db.raw.prepare(
      "SELECT entity_id FROM search_fts WHERE entity_type = 'asset' AND search_fts MATCH ? ORDER BY entity_id"
    );
    const hits = (term: string) => match.all(term).map((row) => row.entity_id);
    const readOutsideScope = () => ({
      docs: db.raw.prepare(`SELECT * FROM search_documents
        WHERE entity_type = 'asset' AND entity_id IN ('outside', 'trashed') ORDER BY entity_id`).all(),
      fts: db.raw.prepare(`SELECT rowid, entity_id, search_text FROM search_fts
        WHERE entity_type = 'asset' AND entity_id IN ('outside', 'trashed') ORDER BY entity_id`).all()
    });
    const outsideScope = readOutsideScope();
    const expectSingleDelete = (mutate: () => unknown) => {
      const prepare = db.raw.prepare.bind(db.raw);
      const deletedRows: number[] = [];
      const runs: MockInstance<StatementSync["run"]>[] = [];
      const spy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql);
        if (/^\s*DELETE\s+FROM\s+search_fts\b/i.test(sql)) {
          const run = stmt.run.bind(stmt);
          runs.push(vi.spyOn(stmt, "run").mockImplementation((...args) => {
            const result = run(...args);
            deletedRows.push(Number(result.changes));
            return result;
          }));
        }
        return stmt;
      });
      try {
        mutate();
        expect(deletedRows).toEqual([2]);
        expect(readOutsideScope()).toEqual(outsideScope);
        expect(hits("FolderScopeAsset")).toEqual(["descendant", "direct", "outside", "trashed"]);
      } finally {
        spy.mockRestore();
        for (const run of runs) run.mockRestore();
      }
    };

    expect(hits("SourcePath")).toEqual(["descendant", "direct", "trashed"]);
    expectSingleDelete(() => updateFolder(db, actorId, folder.id, { parentId: destination.id }));
    expect(hits("SourcePath")).toEqual(["trashed"]);
    expect(hits("DestinationPath")).toEqual(["descendant", "direct", "outside"]);

    expectSingleDelete(() => updateFolder(db, actorId, folder.id, { name: "RenamedPath" }));
    expect(hits("OriginalPath")).toEqual(["trashed"]);
    expect(hits("RenamedPath")).toEqual(["descendant", "direct"]);

    const readDeleteState = () => ({
      folders: db.raw.prepare("SELECT id, parent_id FROM folders ORDER BY id").all(),
      assetFolders: db.raw.prepare("SELECT id, folder_id FROM assets ORDER BY id").all(),
      docs: db.raw.prepare("SELECT * FROM search_documents ORDER BY entity_type, entity_id").all(),
      fts: db.raw.prepare("SELECT rowid, * FROM search_fts ORDER BY rowid").all(),
      activity: db.raw.prepare("SELECT COUNT(*) AS count FROM activity_events").get()
    });
    const beforeDelete = readDeleteState();
    const remove = () => deleteFolder(db, actorId, folder.id, { recursive: true });
    db.raw.exec(`CREATE TEMP TRIGGER fail_folder_search_write BEFORE UPDATE ON search_documents
      WHEN NEW.entity_type = 'asset' AND NEW.entity_id IN ('direct', 'descendant')
        AND EXISTS (SELECT 1 FROM search_fts WHERE entity_type = 'asset' AND entity_id IN ('direct', 'descendant'))
      BEGIN SELECT RAISE(ABORT, 'folder index write failed'); END;`);
    try {
      expect(remove).toThrow("folder index write failed");
      expect(readDeleteState()).toEqual(beforeDelete);
    } finally {
      db.raw.exec("DROP TRIGGER fail_folder_search_write");
    }

    expectSingleDelete(() => {
      expect(remove().deletedIds).toEqual([grandchild.id, child.id, folder.id]);
    });
    expect(hits("RenamedPath")).toEqual([]);
    expect(hits("GrandchildPath")).toEqual(["trashed"]);
    expect(hits("DestinationPath")).toEqual(["outside"]);
  });

  it("reads the edited folder and tag by primary key with only active assets counted", async () => {
    const { runtime: { app, db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const otherFolder = createFolder(db, actorId, { name: "Other folder" });
    const folder = createFolder(db, actorId, { name: "Target folder", position: 5 });
    const childFolder = createFolder(db, actorId, { name: "Child folder", parentId: folder.id });
    const otherTag = createTag(db, actorId, { dimension: "scene", name: "Other tag" });
    const tag = createTag(db, actorId, { dimension: "scene", name: "Target tag" });
    const insertAsset = db.raw.prepare(`INSERT INTO assets
      (id, folder_id, name, original_filename, asset_type, deleted_at, created_at, updated_at)
      VALUES (?, ?, 'Taxonomy scope', 'scope.png', 'image', ?, 'fixture', 'fixture')`);
    insertAsset.run("active-target", folder.id, null);
    insertAsset.run("second-active-target", folder.id, null);
    insertAsset.run("trashed-target", folder.id, "fixture");
    insertAsset.run("active-child", childFolder.id, null);
    insertAsset.run("active-other", otherFolder.id, null);
    const link = db.raw.prepare("INSERT INTO asset_tags (asset_id, tag_id, created_at) VALUES (?, ?, 'fixture')");
    link.run("active-target", tag.id);
    link.run("trashed-target", tag.id);
    link.run("second-active-target", otherTag.id);
    link.run("active-other", otherTag.id);

    const prepare = db.raw.prepare.bind(db.raw);
    for (const { table, alias, original, assetCount } of [
      { table: "folders", alias: "f", original: folder, assetCount: 2 },
      { table: "tags", alias: "t", original: tag, assetCount: 1 }
    ]) {
      const oldUpdatedAt = "2000-01-01T00:00:00.000Z";
      prepare(`UPDATE ${table} SET updated_at = ? WHERE id = ?`).run(oldUpdatedAt, original.id);
      const reads: Array<{ sql: string; get: MockInstance<StatementSync["get"]> }> = [];
      const exec = vi.spyOn(db.raw, "exec");
      const prepareSpy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql);
        if (/\bAS\s+asset_count\b/i.test(sql)) {
          reads.push({ sql, get: vi.spyOn(stmt, "get") });
        }
        return stmt;
      });
      try {
        const name = `Edited ${original.name}`;
        const response = await app.inject({
          method: "PATCH",
          url: `/api/v1/${table}/${original.id}`,
          headers: { "x-assetnest-request": "1" },
          payload: { name }
        });
        expect(response.statusCode).toBe(200);
        const saved = prepare(`SELECT updated_at FROM ${table} WHERE id = ?`).get(original.id);
        expect(saved?.updated_at).toEqual(expect.any(String));
        expect(saved?.updated_at).not.toBe(oldUpdatedAt);
        expect(response.json()).toEqual({ ...original, name, assetCount, updatedAt: saved?.updated_at });

        expect(reads).toHaveLength(1);
        const { sql, get } = reads[0]!;
        expect(get.mock.calls).toEqual([[original.id]]);
        expect(exec.mock.calls).toEqual([["BEGIN IMMEDIATE;"], ["COMMIT;"]]);
        const [begin, commit] = exec.mock.invocationCallOrder;
        const [readOrder] = get.mock.invocationCallOrder;
        expect(readOrder).toBeGreaterThan(begin!);
        expect(readOrder).toBeLessThan(commit!);

        const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(original.id);
        expect(plan.map((step) => step.detail)).toContain(
          `SEARCH ${alias} USING INDEX sqlite_autoindex_${table}_1 (id=?)`
        );
      } finally {
        prepareSpy.mockRestore();
        exec.mockRestore();
        for (const { get } of reads) get.mockRestore();
      }
    }
  });

  it("skips FTS rebuilds for non-indexed store, folder, and tag updates and rejects blank trimmed inputs", async () => {
    const { runtime } = await bootApp();
    const actor = runtime.db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const csrfHeaders = { "x-assetnest-request": "1" };

    // Create product, store, active listing, folders, tags, and an asset linked to folder + tag
    const productRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: csrfHeaders,
      payload: { spu: "SPU-SELECTIVE-SYNC", nameZh: "选择性同步商品" }
    });
    expect(productRes.statusCode).toBe(201);
    const productId = productRes.json<{ id: string }>().id;

    const store = createStore(runtime.db, actor.id, {
      name: "InitialShop",
      platform: "shopee",
      market: "PH",
      defaultLanguage: "en"
    });

    const listingRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/listings",
      headers: csrfHeaders,
      payload: { productId, storeId: store.id, displayName: "Selective Listing", language: "en" }
    });
    expect(listingRes.statusCode).toBe(201);
    const listingId = listingRes.json<{ id: string }>().id;

    const parentFolderA = createFolder(runtime.db, actor.id, { name: "ParentFolderA" });
    const parentFolderB = createFolder(runtime.db, actor.id, { name: "ParentFolderB" });
    const childFolder = createFolder(runtime.db, actor.id, {
      name: "ChildFolderOld",
      parentId: parentFolderA.id,
      position: 10
    });
    const grandchildFolder = createFolder(runtime.db, actor.id, {
      name: "GrandchildFolder",
      parentId: childFolder.id,
      position: 10
    });

    const parentTag = createTag(runtime.db, actor.id, { dimension: "scene", name: "ParentSceneTag" });
    const childTag = createTag(runtime.db, actor.id, { dimension: "scene", name: "ChildSceneOld" });

    const uploadAssetTo = async (filename: string, bodyText: string, folderId: string, tagIds: string[]) => {
      const boundary = "----AssetNestSelectiveBoundary";
      const uploadBody = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="folderId"\r\n\r\n${folderId}\r\n` +
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="tagIds"\r\n\r\n${JSON.stringify(tagIds)}\r\n` +
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
            `Content-Type: text/plain\r\n\r\n${bodyText}\r\n` +
            `--${boundary}--\r\n`
        )
      ]);
      const uploadRes = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/assets/upload",
        headers: {
          ...csrfHeaders,
          "content-type": `multipart/form-data; boundary=${boundary}`
        },
        payload: uploadBody
      });
      expect(uploadRes.statusCode).toBe(201);
      return uploadRes.json<{ items: Array<{ id: string }> }>().items[0]!.id;
    };

    const assetId = await uploadAssetTo("sync-check.txt", "hello selective sync", grandchildFolder.id, [
      childTag.id
    ]);
    const trashedAssetId = await uploadAssetTo("trashed-sync.txt", "trashed asset text", grandchildFolder.id, [
      childTag.id
    ]);
    const trashRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers: csrfHeaders,
      payload: { assetIds: [trashedAssetId], action: "soft_delete" }
    });
    expect(trashRes.statusCode).toBe(200);

    const marker = "2000-01-01T00:00:00.000Z";
    const markAllDocs = () =>
      runtime.db.raw.prepare("UPDATE search_documents SET updated_at = ?").run(marker);
    const getRebuiltTypes = () =>
      (
        runtime.db.raw
          .prepare("SELECT entity_type FROM search_documents WHERE updated_at != ? ORDER BY entity_type")
          .all(marker) as Array<{ entity_type: string }>
      ).map((row) => row.entity_type);
    const expectTrashedAssetAbsentFromSearch = () => {
      expect(
        runtime.db.raw
          .prepare("SELECT 1 FROM search_documents WHERE entity_type = 'asset' AND entity_id = ?")
          .get(trashedAssetId)
      ).toBeUndefined();
      expect(
        runtime.db.raw
          .prepare("SELECT 1 FROM search_fts WHERE entity_type = 'asset' AND entity_id = ?")
          .get(trashedAssetId)
      ).toBeUndefined();
    };

    // 1. Store non-indexed fields -> no FTS write; name, platform, market each rebuild listing independently
    markAllDocs();
    updateStore(runtime.db, actor.id, store.id, {
      name: " InitialShop ",
      status: "archived",
      notes: "archived note",
      defaultLanguage: "th"
    });
    expect(getRebuiltTypes()).toEqual([]);

    markAllDocs();
    updateStore(runtime.db, actor.id, store.id, { name: "RenamedShop" });
    expect(getRebuiltTypes()).toEqual(["listing"]);

    markAllDocs();
    updateStore(runtime.db, actor.id, store.id, { platform: "lazada" });
    expect(getRebuiltTypes()).toEqual(["listing"]);

    markAllDocs();
    updateStore(runtime.db, actor.id, store.id, { market: "SG" });
    expect(getRebuiltTypes()).toEqual(["listing"]);

    for (const q of ["RenamedShop", "lazada", "SG"]) {
      const res = await runtime.app.inject({ method: "GET", url: `/api/v1/listings?q=${q}` });
      expect(res.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
        listingId
      ]);
    }

    // 2. Folder position-only reorder -> no FTS write; ancestor rename/reparent propagates to descendant asset
    markAllDocs();
    updateFolder(runtime.db, actor.id, childFolder.id, { position: 99 });
    expect(getRebuiltTypes()).toEqual([]);

    markAllDocs();
    updateFolder(runtime.db, actor.id, childFolder.id, { name: "ChildFolderNew" });
    expect(getRebuiltTypes()).toEqual(["asset"]);

    markAllDocs();
    updateFolder(runtime.db, actor.id, childFolder.id, { parentId: parentFolderB.id });
    expect(getRebuiltTypes()).toEqual(["asset"]);
    const folderAssetSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=ParentFolderB"
    });
    expect(folderAssetSearch.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
      assetId
    ]);
    expectTrashedAssetAbsentFromSearch();

    // 3. Tag parentId-only update -> no FTS write; rename rebuilds active asset only
    markAllDocs();
    updateTag(runtime.db, actor.id, childTag.id, { parentId: parentTag.id });
    expect(getRebuiltTypes()).toEqual([]);

    markAllDocs();
    updateTag(runtime.db, actor.id, childTag.id, { name: "ChildSceneNew" });
    expect(getRebuiltTypes()).toEqual(["asset"]);
    const tagAssetSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=ChildSceneNew"
    });
    expect(tagAssetSearch.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
      assetId
    ]);
    expectTrashedAssetAbsentFromSearch();

    // Delete tag & recursive delete folder -> updates active asset FTS, leaves trashed asset absent at each step, and restore reindexes cleanly
    deleteTag(runtime.db, actor.id, childTag.id);
    expectTrashedAssetAbsentFromSearch();
    deleteFolder(runtime.db, actor.id, childFolder.id, { recursive: true });
    expectTrashedAssetAbsentFromSearch();
    const afterDeleteTagSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=ChildSceneNew"
    });
    expect(afterDeleteTagSearch.json<{ items: Array<{ id: string }> }>().items).toEqual([]);

    expect(
      restoreFromTrash(runtime.db, actor.id, { type: "asset", ids: [trashedAssetId] }).restoredCount
    ).toBe(1);
    const restoredSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=trashed-sync"
    });
    expect(restoredSearch.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
      trashedAssetId
    ]);
    const restoredStaleTagSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=ChildSceneNew"
    });
    expect(restoredStaleTagSearch.json<{ items: Array<{ id: string }> }>().items).toEqual([]);

    // 4. Blank trimmed inputs rejected with 400 VALIDATION_ERROR, while partial updates on legacy blank rows still succeed
    for (const badCall of [
      () => createFolder(runtime.db, actor.id, { name: "   " }),
      () => updateFolder(runtime.db, actor.id, parentFolderA.id, { name: "   " }),
      () => createTag(runtime.db, actor.id, { dimension: "scene", name: "   " }),
      () => updateTag(runtime.db, actor.id, parentTag.id, { name: "   " }),
      () =>
        createStore(runtime.db, actor.id, {
          name: "   ",
          platform: "shopee",
          market: "PH",
          defaultLanguage: "en"
        }),
      () => updateStore(runtime.db, actor.id, store.id, { market: "   " })
    ]) {
      try {
        badCall();
        expect.unreachable("expected blank trimmed input to throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect(err).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
      }
    }

    const now = "2026-11-29T10:00:00.000Z";
    runtime.db.raw
      .prepare("INSERT INTO folders (id, parent_id, name, position, created_at, updated_at) VALUES ('fld_legacy', NULL, '', 1, ?, ?)")
      .run(now, now);
    expect(updateFolder(runtime.db, actor.id, "fld_legacy", { position: 2 }).position).toBe(2);

    runtime.db.raw
      .prepare("INSERT INTO tags (id, dimension, parent_id, name, is_system, created_at, updated_at) VALUES ('tag_legacy', 'scene', NULL, '', 0, ?, ?)")
      .run(now, now);
    expect(updateTag(runtime.db, actor.id, "tag_legacy", { parentId: parentTag.id }).parentId).toBe(
      parentTag.id
    );

    runtime.db.raw
      .prepare("INSERT INTO stores (id, name, platform, market, default_language, status, notes, created_at, updated_at) VALUES ('st_legacy', '', 'shopee', 'PH', 'en', 'active', '', ?, ?)")
      .run(now, now);
    expect(updateStore(runtime.db, actor.id, "st_legacy", { notes: "kept" }).notes).toBe("kept");

    // 5. Deterministic id ASC tie-breakers for folders, tags, and stores
    runtime.db.raw
      .prepare("INSERT INTO folders (id, parent_id, name, position, created_at, updated_at) VALUES ('fld_tie_z', ?, 'TieName', 5, ?, ?)")
      .run(parentFolderA.id, now, now);
    runtime.db.raw
      .prepare("INSERT INTO folders (id, parent_id, name, position, created_at, updated_at) VALUES ('fld_tie_a', ?, 'TieName', 5, ?, ?)")
      .run(parentFolderB.id, now, now);
    expect(
      listFolders(runtime.db)
        .filter((f) => f.name === "TieName")
        .map((f) => f.id)
    ).toEqual(["fld_tie_a", "fld_tie_z"]);

    runtime.db.raw
      .prepare("INSERT INTO stores (id, name, platform, market, default_language, status, notes, created_at, updated_at) VALUES ('st_tie_z', 'TieStore', 'amazon', 'US', 'en', 'active', '', ?, ?)")
      .run(now, now);
    runtime.db.raw
      .prepare("INSERT INTO stores (id, name, platform, market, default_language, status, notes, created_at, updated_at) VALUES ('st_tie_a', 'tiestore', 'amazon', 'US', 'en', 'active', '', ?, ?)")
      .run(now, now);
    expect(
      listStores(runtime.db, { platform: "amazon", market: "US" }).map((s) => s.id)
    ).toEqual(["st_tie_a", "st_tie_z"]);
    expect(listTags(runtime.db, "scene").some((t) => t.id === parentTag.id)).toBe(true);
  });

  it("reads full listing details only after PATCH commits and skips them for DELETE", async () => {
    const { runtime: { app, db } } = await bootApp();
    const { id: actorId } = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const product = createProduct(db, actorId, { spu: "LISTING-WRITE", nameZh: "Listing product" });
    const store = createStore(db, actorId, {
      name: "Listing store", platform: "shopee", market: "PH", defaultLanguage: "en"
    });
    const sku = createSku(db, actorId, product.id, { code: "SKU-1", name: "Red", attributes: { color: "red" } });
    const listing = createListing(db, actorId, {
      productId: product.id, storeId: store.id, displayName: "Original", skuIds: [sku.id],
      externalId: "original-id", externalUrl: "https://example.com/original"
    });
    const headers = { "x-assetnest-request": "1" };
    const url = `/api/v1/listings/${listing.id}`;
    const payload = { displayName: " Updated ", externalId: "   ", externalUrl: null, notes: " Note ", status: "ready" };
    const summaryReads: MockInstance<StatementSync["get"]>[] = [];
    const skuReads: MockInstance<StatementSync["all"]>[] = [];
    const prepare = db.raw.prepare.bind(db.raw);
    const exec = vi.spyOn(db.raw, "exec");
    const prepareSpy = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      if (/\bAS\s+pdp_content_json\b/i.test(sql)) summaryReads.push(vi.spyOn(stmt, "get"));
      if (/\bFROM\s+listing_skus\s+ls\s+JOIN\s+skus\b/i.test(sql)) skuReads.push(vi.spyOn(stmt, "all"));
      return stmt;
    });
    try {
      const patched = await app.inject({ method: "PATCH", url, headers, payload });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toEqual({
        ...listing, displayName: "Updated", externalId: null, externalUrl: null, notes: "Note",
        status: "ready", updatedAt: expect.any(String)
      });
      expect(summaryReads.flatMap((read) => read.mock.calls)).toEqual([[listing.id]]);
      expect(skuReads.flatMap((read) => read.mock.calls)).toEqual([[listing.id]]);
      expect(exec.mock.calls).toEqual([["BEGIN IMMEDIATE;"], ["COMMIT;"]]);
      for (const read of [...summaryReads, ...skuReads]) {
        expect(read.mock.invocationCallOrder[0]).toBeGreaterThan(exec.mock.invocationCallOrder[1]!);
      }

      summaryReads.length = 0;
      skuReads.length = 0;
      const deleted = await app.inject({ method: "DELETE", url, headers });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json()).toEqual({ id: listing.id, deletedAt: expect.any(String) });
      expect(summaryReads.flatMap((read) => read.mock.calls)).toEqual([]);
      expect(skuReads.flatMap((read) => read.mock.calls)).toEqual([]);
    } finally {
      prepareSpy.mockRestore();
      exec.mockRestore();
    }

    const audit = db.raw.prepare(`SELECT actor_user_id, action, details_json FROM activity_events
      WHERE object_type = 'listing' AND object_id = ? AND action IN ('listing.update', 'listing.soft_delete')
      ORDER BY rowid`).all(listing.id);
    expect(audit).toEqual([
      { actor_user_id: actorId, action: "listing.update", details_json: JSON.stringify({
        updatedFields: ["displayName", "externalId", "externalUrl", "status", "notes"], status: "ready"
      }) },
      { actor_user_id: actorId, action: "listing.soft_delete", details_json: JSON.stringify({
        productId: product.id, storeId: store.id, displayName: "Updated"
      }) }
    ]);
  });

  it("skips FTS rebuilds for non-indexed listing/asset updates and no-op asset batch actions", async () => {
    const { runtime } = await bootApp();
    const actor = runtime.db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const csrfHeaders = { "x-assetnest-request": "1" };

    const productRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: csrfHeaders,
      payload: { spu: "SPU-ASSET-LISTING-SYNC", nameZh: "精简重建测试品" }
    });
    expect(productRes.statusCode).toBe(201);
    const productId = productRes.json<{ id: string }>().id;

    const store = createStore(runtime.db, actor.id, {
      name: "SyncStore",
      platform: "shopee",
      market: "PH",
      defaultLanguage: "en"
    });
    const folderA = createFolder(runtime.db, actor.id, { name: "FolderAlpha" });
    const folderB = createFolder(runtime.db, actor.id, { name: "FolderBeta" });
    const tagA = createTag(runtime.db, actor.id, { dimension: "scene", name: "TagAlpha" });
    const tagB = createTag(runtime.db, actor.id, { dimension: "scene", name: "TagBeta" });

    const listing = createListing(runtime.db, actor.id, {
      productId,
      storeId: store.id,
      displayName: "Initial Listing Name",
      language: "en"
    });

    const boundary = "----AssetNestAssetSyncBoundary";
    const uploadBody = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="folderId"\r\n\r\n${folderA.id}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="item-sync.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\nasset content\r\n` +
        `--${boundary}--\r\n`
    );
    const uploadRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: {
        ...csrfHeaders,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: uploadBody
    });
    expect(uploadRes.statusCode).toBe(201);
    const assetId = uploadRes.json<{ items: Array<{ id: string }> }>().items[0]!.id;

    const marker = "2000-01-01T00:00:00.000Z";
    const markAllDocs = () =>
      runtime.db.raw.prepare("UPDATE search_documents SET updated_at = ?").run(marker);
    const getRebuiltTypes = () =>
      (
        runtime.db.raw
          .prepare("SELECT entity_type FROM search_documents WHERE updated_at != ? ORDER BY entity_type")
          .all(marker) as Array<{ entity_type: string }>
      ).map((row) => row.entity_type);

    // 1. Listing non-indexed fields -> zero FTS writes
    markAllDocs();
    updateListing(runtime.db, actor.id, listing.id, {
      displayName: " Initial Listing Name ",
      status: "ready",
      externalUrl: "https://example.com/item/1"
    });
    expect(getRebuiltTypes()).toEqual([]);

    // Listing indexed fields each rebuild listing FTS
    for (const patch of [
      { displayName: "Updated Listing Title" },
      { language: "th" },
      { externalId: "EXT-98765" },
      { notes: "SpecialListingNote" }
    ]) {
      markAllDocs();
      updateListing(runtime.db, actor.id, listing.id, patch);
      expect(getRebuiltTypes()).toEqual(["listing"]);
    }
    const listingSearch = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/listings?q=SpecialListingNote"
    });
    expect(listingSearch.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
      listing.id
    ]);

    // 2. Asset non-indexed fields (isFavorite, sourceUrl) -> zero FTS writes
    markAllDocs();
    updateAsset(runtime.db, actor.id, assetId, {
      isFavorite: true,
      sourceUrl: "https://example.com/source"
    });
    expect(getRebuiltTypes()).toEqual([]);

    // Asset indexed fields each rebuild asset FTS
    for (const patch of [
      { name: "RenamedSyncAsset" },
      { folderId: folderB.id },
      { purpose: "detail_image" },
      { source: "StudioShot" },
      { notes: "UniqueAssetNote" },
      { tagIds: [tagA.id] },
      { productIds: [productId] }
    ]) {
      markAllDocs();
      updateAsset(runtime.db, actor.id, assetId, patch);
      expect(getRebuiltTypes()).toEqual(["asset"]);
    }

    // Passing unchanged tagIds/productIds skips FTS rebuild
    markAllDocs();
    updateAsset(runtime.db, actor.id, assetId, {
      tagIds: [tagA.id],
      productIds: [productId]
    });
    expect(getRebuiltTypes()).toEqual([]);

    for (const q of ["RenamedSyncAsset", "FolderBeta", "StudioShot", "UniqueAssetNote", "TagAlpha", "SPU-ASSET-LISTING-SYNC"]) {
      const res = await runtime.app.inject({ method: "GET", url: `/api/v1/assets?q=${q}` });
      expect(res.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toEqual([
        assetId
      ]);
    }

    // 3. No-op batch operations keep affectedCount while skipping FTS rebuilds
    for (const batchInput of [
      { assetIds: [assetId], action: "move_folder" as const, folderId: folderB.id },
      { assetIds: [assetId], action: "add_tags" as const, tagIds: [tagA.id] },
      { assetIds: [assetId], action: "remove_tags" as const, tagIds: [tagB.id] },
      { assetIds: [assetId], action: "link_products" as const, productIds: [productId] }
    ]) {
      markAllDocs();
      const res = batchOperateAssets(runtime.db, actor.id, batchInput);
      expect(res.affectedCount).toBe(1);
      expect(getRebuiltTypes()).toEqual([]);
    }

    const matchAssetFts = (token: string) =>
      (
        runtime.db.raw
          .prepare("SELECT entity_id FROM search_fts WHERE entity_type = 'asset' AND search_fts MATCH ?")
          .all(`"${token}"`) as Array<{ entity_id: string }>
      ).map((row) => row.entity_id);

    // Actual batch changes (move_folder, add_tags, remove_tags, unlink_products, link_products) rebuild asset FTS and update FTS tokens
    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "move_folder",
        folderId: folderA.id
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual(["asset"]);
    expect(matchAssetFts("FolderAlpha")).toEqual([assetId]);
    expect(matchAssetFts("FolderBeta")).toEqual([]);

    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "add_tags",
        tagIds: [tagB.id]
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual(["asset"]);
    expect(matchAssetFts("TagBeta")).toEqual([assetId]);

    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "remove_tags",
        tagIds: [tagB.id]
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual(["asset"]);
    expect(matchAssetFts("TagBeta")).toEqual([]);

    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "unlink_products",
        productIds: [productId]
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual(["asset"]);
    expect(matchAssetFts("SPU-ASSET-LISTING-SYNC")).toEqual([]);

    // Second unlink is now a no-op -> skips FTS rebuild
    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "unlink_products",
        productIds: [productId]
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual([]);

    markAllDocs();
    expect(
      batchOperateAssets(runtime.db, actor.id, {
        assetIds: [assetId],
        action: "link_products",
        productIds: [productId]
      }).affectedCount
    ).toBe(1);
    expect(getRebuiltTypes()).toEqual(["asset"]);
    expect(matchAssetFts("SPU-ASSET-LISTING-SYNC")).toEqual([assetId]);

    // 4. Blank trimmed validation & partial update on legacy blank rows
    for (const badCall of [
      () =>
        createListing(runtime.db, actor.id, {
          productId,
          storeId: store.id,
          displayName: "   "
        }),
      () =>
        createListing(runtime.db, actor.id, {
          productId,
          storeId: store.id,
          displayName: "Valid Name",
          language: "   "
        }),
      () => updateListing(runtime.db, actor.id, listing.id, { displayName: "   " }),
      () => updateListing(runtime.db, actor.id, listing.id, { language: "   " }),
      () => updateAsset(runtime.db, actor.id, assetId, { name: "   " })
    ]) {
      try {
        badCall();
        expect.unreachable("expected blank trimmed input to throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect(err).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
      }
    }

    // Legacy blank-named/blank-language listing & blank-named asset still allow partial updates on other fields
    runtime.db.raw
      .prepare("UPDATE listings SET display_name = '', language = '' WHERE id = ?")
      .run(listing.id);
    expect(updateListing(runtime.db, actor.id, listing.id, { status: "published" }).status).toBe(
      "published"
    );
    runtime.db.raw.prepare("UPDATE assets SET name = '' WHERE id = ?").run(assetId);
    expect(updateAsset(runtime.db, actor.id, assetId, { isFavorite: false }).isFavorite).toBe(false);

    const raw = runtime.db.raw;
    raw.exec("PRAGMA foreign_keys = OFF");
    try {
      for (const [column, parentId] of [["product_id", productId], ["store_id", store.id]] as const) {
        const setParent = raw.prepare(`UPDATE listings SET ${column} = ? WHERE id = ?`);
        setParent.run("missing", listing.id);
        expect(() => updateListing(runtime.db, actor.id, listing.id, { displayName: "   " }))
          .toThrow(expect.objectContaining({ statusCode: 404, code: "NOT_FOUND" }));
        expect(() => softDeleteListing(runtime.db, actor.id, listing.id))
          .toThrow(expect.objectContaining({ statusCode: 404, code: "NOT_FOUND" }));
        setParent.run(parentId, listing.id);
      }
    } finally {
      raw.exec("PRAGMA foreign_keys = ON");
    }

    // 5. softDeleteListing removes both search_documents and search_fts, and rejects subsequent update/delete with 404
    softDeleteListing(runtime.db, actor.id, listing.id);
    expect(
      runtime.db.raw
        .prepare("SELECT 1 FROM search_documents WHERE entity_type = 'listing' AND entity_id = ?")
        .get(listing.id)
    ).toBeUndefined();
    expect(
      runtime.db.raw
        .prepare("SELECT 1 FROM search_fts WHERE entity_type = 'listing' AND entity_id = ?")
        .get(listing.id)
    ).toBeUndefined();
    for (const afterDeleteCall of [
      () => updateListing(runtime.db, actor.id, listing.id, { language: "   " }),
      () => softDeleteListing(runtime.db, actor.id, listing.id)
    ]) {
      try {
        afterDeleteCall();
        expect.unreachable("expected post-delete operation to throw 404");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect(err).toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
      }
    }
  });

  it("rebuilds all search documents with constant SQL prepare count and exact parity with single-entity rebuilds", async () => {
    const { runtime } = await bootApp({ startWorker: false });
    const csrfHeaders = { "x-assetnest-request": "1" };
    const db = runtime.db;
    const actor = db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };

    const store = createStore(db, actor.id, {
      name: "BatchSearchStore",
      platform: "shopee",
      market: "MY",
      defaultLanguage: "en"
    });
    const rootFolder = createFolder(db, actor.id, { name: "BatchRootDir" });
    const childFolder = createFolder(db, actor.id, { name: "BatchChildDir", parentId: rootFolder.id });
    const tagA = createTag(db, actor.id, { dimension: "scene", name: "BatchStudioTagA" });
    const tagB = createTag(db, actor.id, { dimension: "color", name: "BatchColorTagB" });

    const seedBatch = async (index: number) => {
      const prodRes = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/products",
        headers: csrfHeaders,
        payload: {
          spu: `SPU-BATCH-${index}`,
          nameZh: `批量商品${index}`,
          nameEn: `BatchProduct${index}`,
          category: "Lighting",
          brandModel: `BM-${index}`,
          supplierName: `Supplier${index}`,
          notes: `ProdNote${index}`,
          specs: [
            { specKey: `LateSpec${index}`, specValue: "later", unit: "W", position: 10 },
            { specKey: `FirstSpec${index}`, specValue: "earlier", unit: "V", position: 0 }
          ]
        }
      });
      expect(prodRes.statusCode).toBe(201);
      const productId = (prodRes.json() as ProductDetail).id;

      for (const suffix of ["A", "B"]) {
        const skuRes = await runtime.app.inject({
          method: "POST",
          url: `/api/v1/products/${productId}/skus`,
          headers: csrfHeaders,
          payload: {
            code: `SKU-BATCH-${index}-${suffix}`,
            name: `SkuName${index}${suffix}`,
            attributes: { color: `Color${index}${suffix}` }
          }
        });
        expect(skuRes.statusCode).toBe(201);
      }

      const boundary = `----AssetNestBatchSearchBoundary${index}`;
      const uploadPayload = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="folderId"`,
        "",
        childFolder.id,
        `--${boundary}`,
        `Content-Disposition: form-data; name="productIds"`,
        "",
        JSON.stringify([productId]),
        `--${boundary}`,
        `Content-Disposition: form-data; name="tagIds"`,
        "",
        JSON.stringify([tagA.id, tagB.id]),
        `--${boundary}`,
        `Content-Disposition: form-data; name="purpose"`,
        "",
        "main_image",
        `--${boundary}`,
        `Content-Disposition: form-data; name="notes"`,
        "",
        `AssetNote${index}`,
        `--${boundary}`,
        `Content-Disposition: form-data; name="promptText"`,
        "",
        `PromptToken${index}`,
        `--${boundary}`,
        `Content-Disposition: form-data; name="files"; filename="batch-asset-${index}.txt"`,
        "Content-Type: text/plain",
        "",
        `content-${index}`,
        `--${boundary}--`,
        ""
      ].join("\r\n");
      const upRes = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/assets/upload",
        headers: { ...csrfHeaders, "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: uploadPayload
      });
      expect(upRes.statusCode).toBe(201);
      const assetId = (upRes.json().items as Array<{ id: string }>)[0]!.id;

      const listing = createListing(db, actor.id, {
        productId,
        storeId: store.id,
        displayName: `BatchListing${index}`,
        language: "en",
        externalId: `EXT-${index}`,
        notes: `ListingNote${index}`
      });
      const pdpRes = await runtime.app.inject({
        method: "PUT",
        url: `/api/v1/listings/${listing.id}/pdp/draft`,
        headers: csrfHeaders,
        payload: {
          language: "en",
          content: {
            title: `PdpTitle${index}`,
            shortDescription: `PdpShort${index}`,
            bullets: [`BulletAlpha${index}`, `BulletBeta${index}`],
            fullDescription: `PdpFull${index}`,
            seoKeywords: `SeoKey${index}`
          }
        }
      });
      expect(pdpRes.statusCode).toBe(200);

      return { productId, assetId, listingId: listing.id };
    };

    const readDocsSnapshot = () =>
      db.raw
        .prepare(
          "SELECT entity_type, entity_id, search_text FROM search_documents ORDER BY entity_type ASC, entity_id ASC"
        )
        .all() as Array<{ entity_type: string; entity_id: string; search_text: string }>;

    // Measure prepare count with 1 set of entities
    const first = await seedBatch(1);
    const prepareSpy = vi.spyOn(db.raw, "prepare");
    let prepareCountSmall = 0;
    try {
      prepareSpy.mockClear();
      expect(rebuildAllSearchDocuments(db)).toEqual({ products: 1, assets: 1, listings: 1 });
      prepareCountSmall = prepareSpy.mock.calls.length;
    } finally {
      prepareSpy.mockRestore();
    }

    // Seed 4 more full sets + soft-deleted listing & legacy non-string PDP JSON row
    const seeded = [first];
    for (let i = 2; i <= 5; i += 1) {
      seeded.push(await seedBatch(i));
    }
    db.raw
      .prepare("UPDATE listing_pdp_drafts SET content_json = ? WHERE listing_id = ?")
      .run(
        JSON.stringify({
          title: 91,
          shortDescription: true,
          bullets: ["LegacyTextBullet", 42],
          fullDescription: "LegacyDesc",
          seoKeywords: "LegacySeo"
        }),
        seeded[4]!.listingId
      );
    const trashedListing = createListing(db, actor.id, {
      productId: first.productId,
      storeId: store.id,
      displayName: "BatchTrashedListing",
      language: "en"
    });
    softDeleteListing(db, actor.id, trashedListing.id);

    // Baseline: rebuild every live entity individually via single-entity helpers
    db.raw.prepare("DELETE FROM search_documents").run();
    db.raw.prepare("DELETE FROM search_fts").run();
    for (const item of seeded) {
      rebuildProductSearchDocument(db, item.productId);
      rebuildAssetSearchDocument(db, item.assetId);
      rebuildListingSearchDocument(db, item.listingId);
    }
    const expectedDocs = readDocsSnapshot();

    // Full batch rebuild must execute the EXACT same constant number of prepare calls as 1 entity set
    const prepareSpyLarge = vi.spyOn(db.raw, "prepare");
    try {
      prepareSpyLarge.mockClear();
      expect(rebuildAllSearchDocuments(db)).toEqual({ products: 5, assets: 5, listings: 5 });
      expect(prepareSpyLarge.mock.calls.length).toBe(prepareCountSmall);
      expect(prepareCountSmall).toBeLessThanOrEqual(16);
    } finally {
      prepareSpyLarge.mockRestore();
    }

    // Exact byte-for-byte parity with single-entity rebuilds (including spec position ordering!)
    expect(readDocsSnapshot()).toEqual(expectedDocs);

    // FTS indexes nested folder ancestors, ordered specs, tags, prompt, SKUs, legacy PDP values, and PDP bullets
    const matchFts = db.raw.prepare(
      "SELECT entity_type, entity_id FROM search_fts WHERE search_fts MATCH ? ORDER BY entity_type ASC, entity_id ASC"
    );
    expect(matchFts.all('"BatchRootDir"')).toHaveLength(5);
    expect(matchFts.all('"BatchStudioTagA"')).toHaveLength(5);
    expect(matchFts.all('"BatchColorTagB"')).toHaveLength(5);
    expect(matchFts.all('"PromptToken4"')).toEqual([{ entity_type: "asset", entity_id: seeded[3]!.assetId }]);
    expect(matchFts.all('"SKU-BATCH-5-B"')).toEqual([{ entity_type: "product", entity_id: seeded[4]!.productId }]);
    expect(matchFts.all('"FirstSpec2 earlier V LateSpec2"')).toEqual([
      { entity_type: "product", entity_id: seeded[1]!.productId }
    ]);
    expect(matchFts.all('"BulletBeta3"')).toEqual([{ entity_type: "listing", entity_id: seeded[2]!.listingId }]);
    expect(matchFts.all('"91 true LegacyTextBullet 42"')).toEqual([
      { entity_type: "listing", entity_id: seeded[4]!.listingId }
    ]);
    expect(matchFts.all('"BatchTrashedListing"')).toEqual([]);
  });
});

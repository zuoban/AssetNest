import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import {
  buildThumbnailRelPath,
  resolveThumbnailAbsPath
} from "../../src/server/modules/media/thumbnail.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-m1-"));
  tempDirs.push(dir);
  return dir;
}

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return "";
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return first ? first.split(";")[0] ?? "" : "";
}

function buildMultipartPayload(parts: Array<
  | { name: string; value: string }
  | { name: string; filename: string; contentType: string; data: Buffer }
>): { body: Buffer; contentType: string } {
  const boundary = `----AssetNestTest${crypto.randomUUID().replace(/-/g, "")}`;
  const chunks: Buffer[] = [];

  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ("data" in part) {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.contentType}\r\n\r\n`
        )
      );
      chunks.push(part.data);
      chunks.push(Buffer.from("\r\n"));
    } else {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`)
      );
    }
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function bootAuthedApp() {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const config = loadConfig({
    cwd: dir,
    env: { ASSETNEST_DATA_DIR: dataDir, ASSETNEST_ACCESS_CODE: "test-access-code" }
  });
  const runtime = await createApp({ config, logger: false });
  runtimes.push(runtime);

  const loginRes = await runtime.app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-assetnest-request": "1" },
    payload: { accessCode: "test-access-code" }
  });
  expect(loginRes.statusCode).toBe(200);
  const cookie = extractCookie(loginRes.headers["set-cookie"]);

  return { dir, dataDir, config, runtime, cookie };
}

function seedVideoContent(runtime: AppRuntime): string {
  runtime.db.raw.exec(`
    INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, ext, state, created_at, updated_at)
    VALUES ('video-file', 'local', 'originals/aa/test-video', 'test-video', 4, 'video/mp4', 'mp4', 'ready', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO assets (id, name, original_filename, asset_type, created_at, updated_at)
    VALUES ('video', 'Video', 'video.mp4', 'video', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO asset_versions (id, asset_id, file_id, version_no, original_filename, created_at)
    VALUES ('video-v1', 'video', 'video-file', 1, 'video.mp4', CURRENT_TIMESTAMP);
  `);
  return "/api/v1/assets/video/versions/video-v1/content";
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M1 API integration (Products, SKUs, Assets, Deduplication, Search, Security, Trash)", () => {
  it("paginates each trash type with stable order and counts matching the legacy list", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const { raw } = runtime.db;
    const earlier = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    raw.exec(`
      INSERT INTO stores (id, name, platform, market, default_language, created_at, updated_at)
      VALUES ('trash-store', 'Trash Store', 'Shopee', 'PH', 'en', '${earlier}', '${earlier}');
      INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, state, created_at, updated_at)
      SELECT 'trash-file', id, 'test-file', 'test-hash', 10, 'image/png', 'ready', '${earlier}', '${earlier}'
      FROM storage_providers LIMIT 1;
    `);
    for (const [id, deletedAt] of [["a", later], ["b", later], ["z", earlier], ["live", null], ["no-version", later]] as const) {
      raw.prepare(`INSERT INTO assets (id, name, original_filename, asset_type, created_at, updated_at, deleted_at)
        VALUES (?, ?, 'test.png', 'image', ?, ?, ?)`).run(id, id, earlier, earlier, deletedAt);
      if (id === "no-version") continue;
      raw.prepare(`INSERT INTO asset_versions (id, asset_id, file_id, version_no, original_filename, created_at)
        VALUES (?, ?, 'trash-file', 1, 'test.png', ?)`).run(`v-${id}`, id, earlier);
      raw.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run(`v-${id}`, id);
      raw.prepare(`INSERT INTO products (id, spu, name_zh, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, `SPU-${id}`, id, earlier, earlier, deletedAt);
      raw.prepare(`INSERT INTO listings (id, product_id, store_id, display_name, language, created_at, updated_at, deleted_at)
        VALUES (?, ?, 'trash-store', ?, 'en', ?, ?, ?)`).run(id, id, id, earlier, earlier, deletedAt);
    }

    const getTrash = (query = "") => runtime.app.inject({
      method: "GET", url: `/api/v1/trash${query}`, headers: { cookie }
    });
    const legacy = await getTrash();
    expect(legacy.statusCode).toBe(200);
    const legacyBody = legacy.json();
    expect(Object.keys(legacyBody).sort()).toEqual(["assets", "listings", "products"]);

    for (const [type, key] of [["asset", "assets"], ["product", "products"], ["listing", "listings"]]) {
      const legacyItems = legacyBody[key] as Array<{ id: string }>;
      expect(legacyItems.map(({ id }) => id).sort()).toEqual(["a", "b", "z"]);
      for (const [page, ids] of [[1, ["b", "a"]], [2, ["z"]], [3, []]] as const) {
        const result = await getTrash(`?type=${type}&page=${page}&pageSize=2`);
        expect(result.statusCode).toBe(200);
        expect(result.json()).toEqual({
          items: ids.map((id) => legacyItems.find((item) => item.id === id)),
          total: 3, page, pageSize: 2
        });
      }
    }

    const hugePage = await getTrash(`?type=asset&page=${Number.MAX_SAFE_INTEGER}&pageSize=50`);
    expect(hugePage.statusCode).toBe(200);
    expect(hugePage.json()).toEqual({ items: [], total: 3, page: Number.MAX_SAFE_INTEGER, pageSize: 50 });

    for (const query of [
      "page=1&pageSize=2", "type=asset&pageSize=2", "type=asset&page=1",
      "type=other&page=1&pageSize=2", "type=asset&page=0&pageSize=2",
      "type=asset&page=-1&pageSize=2", "type=asset&page=1.5&pageSize=2",
      "type=asset&page=9007199254740992&pageSize=2", "type=asset&page=1&pageSize=0",
      "type=asset&page=1&pageSize=51", "type=asset&page=1&pageSize=2&page=2"
    ]) {
      const result = await getTrash(`?${query}`);
      expect(result.statusCode, query).toBe(400);
      expect(result.json().error.code, query).toBe("VALIDATION_ERROR");
    }
  });

  it("breaks ties by asset ID across pages for every asset sort", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const png = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "white" }
    }).png().toBuffer();
    const upload = buildMultipartPayload(["Tie", "tie", "TIE"].map((name) => ({
      name: "files", filename: `${name}.png`, contentType: "image/png", data: png
    })));
    const created = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { cookie, "x-assetnest-request": "1", "content-type": upload.contentType },
      payload: upload.body
    });
    expect(created.statusCode).toBe(201);
    const ids = created.json<{ items: Array<{ id: string }> }>().items.map(({ id }) => id).sort();
    expect(ids).toHaveLength(3);

    // Also tie creation time and deliberately place rows in reverse ID order.
    const update = runtime.db.raw.prepare("UPDATE assets SET created_at = ?, rowid = ? WHERE id = ?");
    ids.forEach((id, index) => update.run("2026-01-01T00:00:00.000Z", 100 - index, id));

    for (const sort of ["newest", "oldest", "name_asc", "size_desc"]) {
      for (const [index, expectedIds] of [ids.slice(0, 2), ids.slice(2)].entries()) {
        const result = await runtime.app.inject({
          method: "GET",
          url: `/api/v1/assets?sort=${sort}&pageSize=2&page=${index + 1}`,
          headers: { cookie }
        });
        expect(result.statusCode).toBe(200);
        const body = result.json<{ total: number; items: Array<{ id: string }> }>();
        expect(body.total).toBe(ids.length);
        expect(body.items.map(({ id }) => id), `${sort}, page ${index + 1}`).toEqual(expectedIds);
      }
    }
  });

  it("breaks ties by product ID across pages ordered by update time", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const ids: string[] = [];
    for (let index = 1; index <= 4; index++) {
      const created = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/products",
        headers: { cookie, "x-assetnest-request": "1" },
        payload: { spu: `SPU-PAGE-${index}`, nameZh: `分页商品 ${index}` }
      });
      expect(created.statusCode).toBe(201);
      ids.push(created.json<{ id: string }>().id);
    }

    // Make row order run opposite to the ID tie-breaker and give the smallest ID a newer timestamp.
    ids.sort();
    const update = runtime.db.raw.prepare("UPDATE products SET rowid = ?, updated_at = ? WHERE id = ?");
    ids.forEach((id, index) => {
      update.run(100 + index, index === 0 ? "2026-01-02T00:00:00.000Z" : "2026-01-01T00:00:00.000Z", id);
    });

    for (const [index, expectedIds] of [[ids[0], ids[3], ids[2]], [ids[1]]].entries()) {
      const page = index + 1;
      const result = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/products?page=${page}&pageSize=3`,
        headers: { cookie }
      });
      expect(result.statusCode).toBe(200);
      const body = result.json<{ items: Array<{ id: string }> }>();
      expect(body).toMatchObject({ total: 4, page, pageSize: 3 });
      expect(body.items.map(({ id }) => id)).toEqual(expectedIds);
    }
  });

  it("persists partial product costs and distinguishes zero, omitted and cleared values", async () => {
    const { runtime, config, cookie } = await bootAuthedApp();
    const headers = { cookie, "x-assetnest-request": "1" };
    const productFields = { spu: "SPU-COST", nameZh: "采购成本测试" };
    const initialCosts = {
      purchasePrice: 0,
      seaFreightRate: 0,
      cartonLengthCm: 17.125,
      cartonWidthCm: null,
      cartonHeightCm: 23.875,
      unitsPerCarton: 12
    };
    const created = await runtime.app.inject({
      method: "POST", url: "/api/v1/products", headers, payload: { ...productFields, ...initialCosts }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject(initialCosts);
    const url = `/api/v1/products/${created.json().id}`;

    const savedCosts = { ...initialCosts, purchasePrice: 12.34567, cartonWidthCm: 9.12345, cartonHeightCm: null };
    const updated = await runtime.app.inject({
      method: "PATCH", url, headers,
      payload: { purchasePrice: savedCosts.purchasePrice, cartonWidthCm: savedCosts.cartonWidthCm, cartonHeightCm: null }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject(savedCosts);

    for (const payload of [
      { purchasePrice: -0.1 }, { seaFreightRate: "0" }, { seaFreightRate: -1 },
      { cartonLengthCm: 0 }, { cartonWidthCm: -1 }, { cartonHeightCm: "23" },
      { unitsPerCarton: 0 }, { unitsPerCarton: 1.5 }, { unitsPerCarton: Number.MAX_SAFE_INTEGER + 1 }
    ]) {
      const rejected = await runtime.app.inject({ method: "PATCH", url, headers, payload });
      expect(rejected.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const rejectedCreate = await runtime.app.inject({
      method: "POST", url: "/api/v1/products", headers,
      payload: { ...productFields, spu: "SPU-BAD-COST", unitsPerCarton: 1.5 }
    });
    expect(rejectedCreate.statusCode).toBe(400);

    await runtime.close();
    const reopened = await createApp({ config, logger: false, startWorker: false });
    runtimes.push(reopened);
    const detail = await reopened.app.inject({ method: "GET", url, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject(savedCosts);

    const clearedCosts = {
      purchasePrice: null, seaFreightRate: null, cartonLengthCm: null,
      cartonWidthCm: null, cartonHeightCm: null, unitsPerCarton: null
    };
    const cleared = await reopened.app.inject({ method: "PATCH", url, headers, payload: clearedCosts });
    expect(cleared.statusCode).toBe(200);
    const loadedAgain = await reopened.app.inject({ method: "GET", url, headers });
    expect(loadedAgain.statusCode).toBe(200);
    expect(loadedAgain.json()).toMatchObject({ ...productFields, ...clearedCosts });
  });
  it("enforces Product/SKU uniqueness and supports content-addressed deduplication with independent asset lifecycles", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const authHeaders = { cookie, "x-assetnest-request": "1" };

    // Create two products
    const p1Res = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        spu: "SPU-CUP-01",
        nameZh: "304不锈钢保温水杯",
        nameEn: "Insulated Stainless Tumbler",
        category: "Drinkware",
        specs: [
          { specKey: "材质", specValue: "304不锈钢", unit: "", position: 0 },
          { specKey: "容量", specValue: "500", unit: "ml", position: 1 }
        ],
        appearanceConstraints: { color: "磨砂白", forbiddenChanges: "保留正面LOGO" }
      }
    });
    expect(p1Res.statusCode).toBe(201);
    const p1 = p1Res.json();

    const p2Res = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        spu: "SPU-CUP-02",
        nameZh: "便携咖啡随行杯",
        nameEn: "Travel Coffee Mug"
      }
    });
    expect(p2Res.statusCode).toBe(201);
    const p2 = p2Res.json();

    // SKU creation & canonical attribute + global code uniqueness
    const sku1 = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${p1.id}/skus`,
      headers: authHeaders,
      payload: {
        code: "SKU-CUP-01-WHT",
        name: "象牙白 500ml",
        attributes: { 颜色: "象牙白", 容量: "500ml" }
      }
    });
    expect(sku1.statusCode).toBe(201);

    // Same attribute combo in reversed key order must be rejected
    const skuDupAttrs = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${p1.id}/skus`,
      headers: authHeaders,
      payload: {
        code: "SKU-CUP-01-WHT-2",
        name: "重复组合",
        attributes: { 容量: "500ml", 颜色: "象牙白" }
      }
    });
    expect(skuDupAttrs.statusCode).toBe(409);

    // Global SKU code uniqueness across different products
    const skuDupGlobal = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${p2.id}/skus`,
      headers: authHeaders,
      payload: {
        code: "SKU-CUP-01-WHT",
        name: "跨商品重码",
        attributes: { 颜色: "黑色" }
      }
    });
    expect(skuDupGlobal.statusCode).toBe(409);

    // Upload the exact same PNG to two different products
    const pngBuf = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 30, g: 136, b: 229 } }
    })
      .png()
      .toBuffer();

    const mp1 = buildMultipartPayload([
      { name: "productId", value: p1.id },
      { name: "purpose", value: "main" },
      { name: "files", filename: "tumbler-hero.png", contentType: "image/png", data: pngBuf }
    ]);
    const up1 = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...authHeaders, "content-type": mp1.contentType },
      payload: mp1.body
    });
    expect(up1.statusCode).toBe(201);
    expect(up1.json().deduplicatedCount).toBe(0);
    const asset1 = up1.json().items[0];

    const mp2 = buildMultipartPayload([
      { name: "productId", value: p2.id },
      { name: "purpose", value: "detail" },
      { name: "files", filename: "coffee-hero.png", contentType: "image/png", data: pngBuf }
    ]);
    const up2 = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...authHeaders, "content-type": mp2.contentType },
      payload: mp2.body
    });
    expect(up2.statusCode).toBe(201);
    expect(up2.json().deduplicatedCount).toBe(1);
    const asset2 = up2.json().items[0];

    expect(asset1.id).not.toBe(asset2.id);
    expect(asset1.sha256).toBe(asset2.sha256);

    // Only 1 row in `files` table for that sha256
    const fileCount = runtime.db.raw
      .prepare("SELECT COUNT(*) AS count FROM files WHERE sha256 = ?")
      .get(asset1.sha256) as { count: number };
    expect(fileCount.count).toBe(1);

    // Editing and soft-deleting asset1 does not affect asset2 or its physical file
    const edit1 = await runtime.app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${asset1.id}`,
      headers: authHeaders,
      payload: { name: "Renamed Hero 1", notes: "仅资产1备注" }
    });
    expect(edit1.statusCode).toBe(200);

    const del1 = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers: authHeaders,
      payload: { assetIds: [asset1.id], action: "soft_delete" }
    });
    expect(del1.statusCode).toBe(200);

    const check2 = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${asset2.id}`,
      headers: { cookie }
    });
    expect(check2.statusCode).toBe(200);
    expect(check2.json().name).toBe("coffee-hero");
    expect(check2.json().originalFilename).toBe("coffee-hero.png");
    expect(check2.json().notes).toBe("");

    const content2 = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${asset2.id}/versions/${asset2.currentVersionId}/content`,
      headers: { cookie }
    });
    expect(content2.statusCode).toBe(200);
    expect(content2.rawPayload.equals(pngBuf)).toBe(true);
  });

  it("supports combined filters, Chinese/Thai/English search (including 1-2 char fallback), and trash restore", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const authHeaders = { cookie, "x-assetnest-request": "1" };

    const prodRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        spu: "SPU-TH-88",
        nameZh: "泰式冰霸水杯",
        nameEn: "Thai Iced Tumbler"
      }
    });
    const prod = prodRes.json();

    const tagsRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/tags",
      headers: { cookie }
    });
    const allTags = tagsRes.json().items as Array<{ id: string; dimension: string; name: string }>;
    const thTag = allTags.find((t) => t.dimension === "market" && t.name === "TH")!;
    const shopeeTag = allTags.find((t) => t.dimension === "platform" && t.name === "Shopee")!;
    const sceneTag = allTags.find((t) => t.dimension === "scene" && t.name === "居家")!;
    expect(thTag && shopeeTag && sceneTag).toBeTruthy();

    const pngBuf = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 90, g: 180, b: 120 } }
    })
      .png()
      .toBuffer();

    const mp = buildMultipartPayload([
      { name: "productId", value: prod.id },
      { name: "tagIds", value: JSON.stringify([thTag.id, shopeeTag.id, sceneTag.id]) },
      { name: "notes", value: "แก้วเก็บความเย็น ชาเย็น 冰霸杯 Tumbler" },
      { name: "files", filename: "thai-cup-01.png", contentType: "image/png", data: pngBuf }
    ]);
    const upRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...authHeaders, "content-type": mp.contentType },
      payload: mp.body
    });
    expect(upRes.statusCode).toBe(201);
    const asset = upRes.json().items[0];

    const removedBatchAction = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers: authHeaders,
      payload: { assetIds: [asset.id], action: "set_review_status", reviewStatus: "approved" }
    });

    expect(removedBatchAction.statusCode).toBe(400);
    expect(asset).not.toHaveProperty("reviewStatus");

    // The combined filter still works when an older client sends the retired review filter.
    const comboRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets?productId=${prod.id}&market=TH&platform=Shopee&scene=${encodeURIComponent("居家")}&reviewStatus=rejected`,
      headers: { cookie }
    });
    expect(comboRes.statusCode).toBe(200);
    expect(comboRes.json().total).toBe(1);
    expect(comboRes.json().items[0].id).toBe(asset.id);

    // Multilingual search: 2-char Chinese ("水杯"), Thai ("แก้ว" and 2-char "ชา"), English ("Tumbler")
    for (const term of ["水杯", "แก้ว", "ชา", "Tumbler"]) {
      const searchRes = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/assets?q=${encodeURIComponent(term)}`,
        headers: { cookie }
      });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().total, `Expected match for query "${term}"`).toBe(1);
    }

    // Soft-delete asset & product, verify trash listing, restore both, verify links & search intact
    await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers: authHeaders,
      payload: { assetIds: [asset.id], action: "soft_delete" }
    });
    await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/products/${prod.id}`,
      headers: authHeaders
    });

    const trashRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/trash",
      headers: { cookie }
    });
    expect(trashRes.statusCode).toBe(200);
    expect(trashRes.json().assets).toHaveLength(1);
    expect(trashRes.json().products).toHaveLength(1);

    const restoreProd = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/restore",
      headers: authHeaders,
      payload: { type: "product", ids: [prod.id] }
    });
    expect(restoreProd.statusCode).toBe(200);
    expect(restoreProd.json().restoredCount).toBe(1);

    const restoreAsset = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/restore",
      headers: authHeaders,
      payload: { type: "asset", ids: [asset.id] }
    });
    expect(restoreAsset.statusCode).toBe(200);
    expect(restoreAsset.json().restoredCount).toBe(1);

    const afterRestore = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${asset.id}`,
      headers: { cookie }
    });
    expect(afterRestore.statusCode).toBe(200);
    expect(afterRestore.json().products.map((p: { id: string }) => p.id)).toContain(prod.id);
    expect(afterRestore.json().tags.length).toBe(3);

    // Search index rebuilt after restore
    const postRestoreSearch = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets?q=${encodeURIComponent("แก้ว")}`,
      headers: { cookie }
    });
    expect(postRestoreSearch.json().total).toBe(1);
  });

  it("aborts the storage read and destroys the stream when a Range preview disconnects", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const local = runtime.storageRegistry.require("local");
    const stream = new PassThrough();
    stream.write(Buffer.from([0x41]));
    const get = vi.spyOn(local, "get").mockResolvedValue({ stream });
    const client = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const contentPath = seedVideoContent(runtime);
      const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}${contentPath}?preview=1`, {
        headers: { cookie, range: "bytes=1-2" },
        signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)])
      });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 1-2/4");
      reader = response.body!.getReader();
      expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(0x41) });
      expect(get).toHaveBeenCalledTimes(1);
      const options = get.mock.calls[0]?.[1];
      expect(options?.range).toEqual({ start: 1, end: 2 });
      expect(options?.signal?.aborted).toBe(false);
      expect(stream.destroyed).toBe(false);
      expect(stream.listeners("end").map((fn) => fn.name)).toContain("cleanup");
      expect(stream.listeners("close").map((fn) => fn.name)).toContain("cleanup");

      client.abort();

      await vi.waitFor(() => {
        expect(options?.signal?.aborted).toBe(true);
        expect(stream.destroyed).toBe(true);
        expect(stream.closed).toBe(true);
      });
      expect(stream.listeners("error").map((fn) => fn.name)).not.toContain("ignoreStreamError");
      expect(stream.listeners("end").map((fn) => fn.name)).not.toContain("cleanup");
      expect(stream.listeners("close").map((fn) => fn.name)).not.toContain("cleanup");
      expect(stream.listeners("close").map((fn) => fn.name)).not.toContain("detachError");
    } finally {
      client.abort();
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      stream.destroy();
      get.mockRestore();
      runtime.app.server.closeAllConnections();
      await runtime.close();
    }
  });

  it("destroys a content stream returned after the client disconnects during storage open", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const local = runtime.storageRegistry.require("local");
    let releaseGet!: () => void;
    let delayedStream: PassThrough | undefined;
    const get = vi.spyOn(local, "get");
    const clientA = new AbortController();
    const clientB = new AbortController();

    try {
      const contentPath = seedVideoContent(runtime);
      const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });

      for (const [client, createDelayedStream] of [
        [clientA, () => new PassThrough()],
        [
          clientB,
          () => {
            const errored = new PassThrough({ emitClose: false });
            errored.destroy(new Error("aborted upstream"));
            return errored;
          }
        ]
      ] as const) {
        const deferred = new Promise<void>((resolve) => { releaseGet = resolve; });
        const delayedRead = deferred.then(() => {
          delayedStream = createDelayedStream();
          return { stream: delayedStream };
        });
        get.mockReturnValueOnce(delayedRead);
        const callIndex = get.mock.calls.length;

        const request = fetch(`${address}${contentPath}`, {
          headers: { cookie },
          signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)])
        }).catch((err: unknown) => err);
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(callIndex + 1));
        const signal = get.mock.calls[callIndex]?.[1]?.signal;
        expect(signal?.aborted).toBe(false);

        client.abort();
        expect(await request).toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => expect(signal?.aborted).toBe(true));

        releaseGet();
        const { stream } = await delayedRead;
        await vi.waitFor(() => {
          expect(stream.destroyed).toBe(true);
          expect(stream.listenerCount("error")).toBe(0);
          expect(stream.listenerCount("end")).toBe(0);
          expect(stream.listenerCount("close")).toBe(0);
        });
        if (client === clientA) {
          expect(stream.closed).toBe(true);
        }
      }

      const health = await fetch(`${address}/healthz`, { signal: AbortSignal.timeout(5000) });
      expect(health.status).toBe(200);
      await health.json();
    } finally {
      clientA.abort();
      clientB.abort();
      releaseGet?.();
      delayedStream?.destroy();
      get.mockRestore();
      runtime.app.server.closeAllConnections();
      await runtime.close();
    }
  });

  it("enforces secure preview/download headers (Range 206, SVG/HTML sandbox, plain text, PSD/ZIP) and recovers corrupted thumbnails", async () => {
    const { config, runtime, cookie } = await bootAuthedApp();
    const authHeaders = { cookie, "x-assetnest-request": "1" };

    const pngBuf = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 200, g: 50, b: 90 } }
    })
      .png()
      .toBuffer();
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const htmlBuf = Buffer.from("<!doctype html><html><body><script>alert(2)</script></body></html>");
    const txtBuf = Buffer.from("Line 1\nไทย 中文 UTF-8");
    // Minimal MP4 ftyp header + payload for Range test
    const mp4Buf = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
      Buffer.alloc(64, 0x41)
    ]);
    // Minimal ZIP header
    const zipBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(32, 0x00)]);

    const mp = buildMultipartPayload([
      { name: "files", filename: "photo.png", contentType: "image/png", data: pngBuf },
      { name: "files", filename: "vector.svg", contentType: "image/svg+xml", data: svgBuf },
      { name: "files", filename: "spec.html", contentType: "text/html", data: htmlBuf },
      { name: "files", filename: "readme.txt", contentType: "text/plain", data: txtBuf },
      { name: "files", filename: "demo.mp4", contentType: "video/mp4", data: mp4Buf },
      { name: "files", filename: "design.zip", contentType: "application/zip", data: zipBuf }
    ]);
    const upRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...authHeaders, "content-type": mp.contentType },
      payload: mp.body
    });
    expect(upRes.statusCode).toBe(201);
    const uploaded = upRes.json().items as Array<{
      id: string;
      currentVersionId: string;
      originalFilename: string;
      sha256: string;
    }>;
    const byName = (name: string) => uploaded.find((i) => i.originalFilename === name)!;

    // 1. SVG & HTML forced sandbox + nosniff + attachment even with ?preview=1
    for (const activeName of ["vector.svg", "spec.html"]) {
      const item = byName(activeName);
      const res = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/assets/${item.id}/versions/${item.currentVersionId}/content?preview=1`,
        headers: { cookie }
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-security-policy"]).toContain("sandbox");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(String(res.headers["content-disposition"])).toMatch(/^attachment;/i);
    }

    // 2. Plain text preview returns text/plain inline
    const txtItem = byName("readme.txt");
    const txtRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${txtItem.id}/versions/${txtItem.currentVersionId}/content?preview=1`,
      headers: { cookie }
    });
    expect(txtRes.statusCode).toBe(200);
    expect(String(txtRes.headers["content-type"])).toContain("text/plain");
    expect(txtRes.body).toBe("Line 1\nไทย 中文 UTF-8");

    // 3. Video Range 206
    const mp4Item = byName("demo.mp4");
    const rangeRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${mp4Item.id}/versions/${mp4Item.currentVersionId}/content?preview=1`,
      headers: { cookie, range: "bytes=0-15" }
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe(`bytes 0-15/${mp4Buf.length}`);
    expect(rangeRes.rawPayload.length).toBe(16);

    // 4. ZIP safe attachment download
    const zipItem = byName("design.zip");
    const zipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${zipItem.id}/versions/${zipItem.currentVersionId}/content?preview=1`,
      headers: { cookie }
    });
    expect(zipRes.statusCode).toBe(200);
    expect(String(zipRes.headers["content-disposition"])).toMatch(/^attachment;/i);

    // 5. Corrupt cached WebP thumbnail and verify lazy recovery on GET + manual regenerate
    const pngItem = byName("photo.png");
    const thumbAbs = resolveThumbnailAbsPath(
      config.cache.path,
      buildThumbnailRelPath(pngItem.sha256)
    );
    expect(fs.existsSync(thumbAbs)).toBe(true);

    // Corrupt the cached thumbnail
    fs.writeFileSync(thumbAbs, "BROKEN_THUMB_DATA");
    const lazyThumbRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${pngItem.id}/versions/${pngItem.currentVersionId}/thumbnail`,
      headers: { cookie }
    });
    expect(lazyThumbRes.statusCode).toBe(200);
    expect(String(lazyThumbRes.headers["content-type"])).toBe("image/webp");
    expect(lazyThumbRes.rawPayload.subarray(0, 4).toString("ascii")).toBe("RIFF");

    // Delete cached thumbnail and test explicit regenerate endpoint
    fs.rmSync(thumbAbs, { force: true });
    const regenRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/assets/${pngItem.id}/versions/${pngItem.currentVersionId}/regenerate-thumbnail`,
      headers: authHeaders,
      payload: {}
    });
    expect(regenRes.statusCode).toBe(200);
    expect(regenRes.json().thumbStatus).toBe("ready");
    expect(fs.existsSync(thumbAbs)).toBe(true);
  });
});

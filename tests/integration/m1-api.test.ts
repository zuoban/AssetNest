import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { AppError } from "../../src/server/http/errors.js";
import { ensureThumbnailReady, resolveAssetVersionFile } from "../../src/server/modules/assets/service.js";
import { enqueueJob, getJobById } from "../../src/server/modules/jobs/service.js";
import {
  buildThumbnailRelPath,
  resolveThumbnailAbsPath
} from "../../src/server/modules/media/thumbnail.js";
import { buildOriginalObjectKey } from "../../src/server/storage/types.js";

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

async function seedThumbnailVersions(runtime: AppRuntime) {
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  const sha256 = crypto.createHash("sha256").update(png).digest("hex");
  const { raw } = runtime.db;
  raw.prepare(`
    INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, ext, state, created_at, updated_at)
    VALUES ('thumb-file', 'local', 'originals/thumb.png', ?, ?, 'image/png', 'png', 'ready', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `).run(sha256, png.length);
  raw.exec(`
    INSERT INTO assets (id, name, original_filename, asset_type, created_at, updated_at)
    VALUES ('thumb', 'Thumbnail', 'thumb.png', 'image', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO asset_versions (id, asset_id, file_id, version_no, original_filename, created_at)
    VALUES ('thumb-v1', 'thumb', 'thumb-file', 1, 'thumb.png', CURRENT_TIMESTAMP),
           ('thumb-v2', 'thumb', 'thumb-file', 2, 'thumb.png', CURRENT_TIMESTAMP);
  `);
  const thumbKey = buildThumbnailRelPath(sha256);
  const versionIds = ["thumb-v1", "thumb-v2"] as const;
  const versions = versionIds.map((id) => resolveAssetVersionFile(runtime.db, "thumb", id));
  const states = () => raw.prepare("SELECT thumb_status, thumb_key FROM asset_versions ORDER BY version_no").all();
  const url = (versionId: string) => `/api/v1/assets/thumb/versions/${versionId}/thumbnail`;
  return { png, thumbKey, versionIds, versions, states, url };
}

function trackThumbnailWaiters() {
  const listeners = vi.spyOn(AbortSignal.prototype, "addEventListener");
  return {
    count: () => listeners.mock.calls.filter(([event, listener]) =>
      event === "abort" && typeof listener === "function" && listener.name === "onAbort"
    ).length,
    restore: () => listeners.mockRestore()
  };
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
  it("persists product shipping attributes and allows clearing a single measurement", async () => {
    const { runtime, config, cookie } = await bootAuthedApp();
    const headers = { cookie, "x-assetnest-request": "1" };
    const productsUrl = "/api/v1/products";
    const productFields = { spu: "SPU-SHIPPING", nameZh: "上架属性测试", cartonLengthCm: 60 };
    const shipping = { weightG: 215.5, packageLengthCm: 18.25, packageWidthCm: 10, packageHeightCm: 4.5 };
    const created = await runtime.app.inject({
      method: "POST", url: productsUrl, headers, payload: { ...productFields, ...shipping }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ ...productFields, ...shipping });
    const url = `${productsUrl}/${created.json().id}`;

    const edited = { weightG: 217.25, packageHeightCm: null };
    const updated = await runtime.app.inject({ method: "PATCH", url, headers, payload: edited });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ ...productFields, ...shipping, ...edited });

    for (const payload of [{ weightG: 0 }, { packageWidthCm: -1 }, { packageLengthCm: "12" }]) {
      const rejected = await runtime.app.inject({ method: "PATCH", url, headers, payload });
      expect(rejected.statusCode).toBe(400);
    }
    const rejectedCreate = await runtime.app.inject({
      method: "POST", url: productsUrl, headers: { ...headers, "content-type": "application/json" },
      payload: '{"spu":"SPU-BAD-WEIGHT","nameZh":"测试","weightG":1e400}'
    });
    expect(rejectedCreate.statusCode).toBe(400);

    await runtime.close();
    const reopened = await createApp({ config, logger: false, startWorker: false });
    runtimes.push(reopened);
    const detail = await reopened.app.inject({ method: "GET", url, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ ...productFields, ...shipping, ...edited });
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

  it("shares uncached WebP generation across concurrent GETs and updates both version records", async () => {
    const { runtime, cookie } = await bootAuthedApp();
    const { png, thumbKey, versionIds, states, url } = await seedThumbnailVersions(runtime);
    const ready = { thumb_status: "ready", thumb_key: thumbKey };
    runtime.db.raw.prepare("UPDATE asset_versions SET thumb_key = ? WHERE id = ?")
      .run("thumbs/stale.webp", versionIds[1]);
    const waiters = trackThumbnailWaiters();
    let releaseGet!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseGet = resolve; });
    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get").mockImplementation(async () => {
      await barrier;
      return { stream: Readable.from([png]) };
    });
    const requests = Promise.all(versionIds.map((id) => runtime.app.inject({ url: url(id), headers: { cookie } })));

    try {
      await vi.waitFor(() => expect(waiters.count()).toBe(2));
      expect(get).toHaveBeenCalledTimes(1);
      releaseGet();
      for (const response of await requests) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("image/webp");
        expect((await sharp(response.rawPayload).metadata()).format).toBe("webp");
      }
      expect(get).toHaveBeenCalledTimes(1);
      expect(states()).toEqual([ready, ready]);

      runtime.db.raw.prepare("UPDATE asset_versions SET thumb_status = 'pending', thumb_key = NULL WHERE id = ?")
        .run(versionIds[1]);
      const cached = await runtime.app.inject({ url: url(versionIds[1]), headers: { cookie } });
      expect(cached.statusCode).toBe(200);
      expect(get).toHaveBeenCalledTimes(1);
      expect(states()).toEqual([ready, ready]);
    } finally {
      releaseGet();
      await requests;
      waiters.restore();
      get.mockRestore();
    }
  });

  it("serializes a forced POST behind a failing GET for the same thumbnail", async () => {
    const { runtime, config, cookie } = await bootAuthedApp();
    const { png, thumbKey, versionIds, states, url } = await seedThumbnailVersions(runtime);
    const waiters = trackThumbnailWaiters();
    const older = new PassThrough();
    const newer = new PassThrough();
    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get")
      .mockResolvedValueOnce({ stream: older })
      .mockResolvedValueOnce({ stream: newer });
    const thumbnailUrl = url(versionIds[0]);
    const oldRequest = Promise.resolve(runtime.app.inject({ url: thumbnailUrl, headers: { cookie } }));
    let newRequest: typeof oldRequest | undefined;

    try {
      await vi.waitFor(() => expect(older.readableFlowing).toBe(true));
      newRequest = Promise.resolve(runtime.app.inject({
        method: "POST",
        url: thumbnailUrl.replace(/thumbnail$/, "regenerate-thumbnail"),
        headers: { cookie, "x-assetnest-request": "1" },
        payload: {}
      }));
      await vi.waitFor(() => expect(waiters.count()).toBe(2));
      expect(get).toHaveBeenCalledTimes(1);

      older.end("not an image");
      expect((await oldRequest).statusCode).toBe(500);
      await vi.waitFor(() => expect(newer.readableFlowing).toBe(true));
      expect(get).toHaveBeenCalledTimes(2);
      expect(states()[0]).toEqual({ thumb_status: "failed", thumb_key: null });

      newer.end(png);
      const response = await newRequest;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ thumbStatus: "ready", regenerated: true });
      expect(states()[0]).toEqual({ thumb_status: "ready", thumb_key: thumbKey });
      const thumbnail = await sharp(resolveThumbnailAbsPath(config.cache.path, thumbKey)).metadata();
      expect(thumbnail).toMatchObject({ format: "webp", width: 16, height: 16 });
    } finally {
      older.destroy();
      newer.destroy();
      await Promise.all([oldRequest, newRequest]);
      waiters.restore();
      get.mockRestore();
    }
  });

  it.each([false, true])("protects shared thumbnail generation when callers cancel (cancel all: %s)", async (cancelAll) => {
    const { runtime, config } = await bootAuthedApp();
    const { png, thumbKey, versions, states } = await seedThumbnailVersions(runtime);
    const pending = { thumb_status: "pending", thumb_key: null };
    const stream = new PassThrough();
    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get").mockResolvedValue({ stream });
    const first = new AbortController();
    const second = new AbortController();
    const firstWaiter = vi.spyOn(first.signal, "addEventListener");
    const secondWaiter = vi.spyOn(second.signal, "addEventListener");
    const firstResult = ensureThumbnailReady(runtime.db, config, runtime.storageRegistry, versions[0]!, false, {
      signal: first.signal
    }).catch((err: unknown) => err);
    const secondResult = ensureThumbnailReady(runtime.db, config, runtime.storageRegistry, versions[1]!, false, {
      signal: second.signal
    }).catch((err: unknown) => err);

    try {
      await vi.waitFor(() => {
        expect(stream.readableFlowing).toBe(true);
        expect(firstWaiter).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
        expect(secondWaiter).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      });
      expect(get).toHaveBeenCalledTimes(1);
      const upstream = get.mock.calls[0]?.[1]?.signal;
      first.abort("first caller left");
      expect(await firstResult).toMatchObject({ name: "AbortError", cause: "first caller left" });
      expect(upstream?.aborted).toBe(false);
      expect(stream.destroyed).toBe(false);

      if (cancelAll) {
        second.abort("last caller left");
        expect(await secondResult).toMatchObject({ name: "AbortError", cause: "last caller left" });
        expect(upstream?.aborted).toBe(true);
        expect(upstream?.reason).toBe("last caller left");
        await vi.waitFor(() => expect(stream.closed).toBe(true));
        expect(stream.destroyed).toBe(true);
        expect(states()).toEqual([pending, pending]);
      } else {
        stream.end(png);
        expect(await secondResult).toEqual({
          absPath: resolveThumbnailAbsPath(config.cache.path, thumbKey),
          thumbStatus: "ready",
          regenerated: true
        });
        expect(upstream?.aborted).toBe(false);
        expect(states()).toEqual([pending, { thumb_status: "ready", thumb_key: thumbKey }]);
      }
    } finally {
      first.abort();
      second.abort();
      stream.destroy();
      await Promise.all([firstResult, secondResult]);
      get.mockRestore();
    }
  });

  it.each(["GET", "POST"])("aborts thumbnail generation on a real %s disconnect", async (method) => {
    const { runtime, cookie } = await bootAuthedApp();
    const { versionIds, states, url } = await seedThumbnailVersions(runtime);
    const stream = new PassThrough();
    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get").mockResolvedValue({ stream });
    const client = new AbortController();
    const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const thumbnailUrl = url(versionIds[0]);
    const requestUrl = method === "POST" ? `${address}${thumbnailUrl.replace(/thumbnail$/, "regenerate-thumbnail")}`
      : `${address}${thumbnailUrl}`;
    const request = fetch(requestUrl, {
      method,
      headers: { cookie, "x-assetnest-request": "1" },
      signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)])
    }).catch((err: unknown) => err);

    try {
      await vi.waitFor(() => expect(stream.readableFlowing).toBe(true));
      expect(get).toHaveBeenCalledTimes(1);
      const upstream = get.mock.calls[0]?.[1]?.signal;
      expect(upstream?.aborted).toBe(false);
      client.abort();
      expect(await request).toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => {
        expect(upstream?.aborted).toBe(true);
        expect(stream.destroyed).toBe(true);
        expect(stream.closed).toBe(true);
      });
      expect(states()).toEqual(Array(2).fill({ thumb_status: "pending", thumb_key: null }));
    } finally {
      client.abort();
      stream.destroy();
      await request;
      get.mockRestore();
      runtime.app.server.closeAllConnections();
      await runtime.close();
    }
  });

  it("closes the thumbnail file stream when the client disconnects after receiving bytes", async () => {
    const { runtime, config, cookie } = await bootAuthedApp();
    const { png, thumbKey, versionIds, url } = await seedThumbnailVersions(runtime);
    const absPath = resolveThumbnailAbsPath(config.cache.path, thumbKey);
    const webp = await sharp(png).webp().toBuffer();
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, webp);

    const client = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let fileStream: fs.ReadStream | undefined;
    let responseHandle: fsp.FileHandle | undefined;
    const originalOpen = fsp.open;
    const open = vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === absPath) {
        const createReadStream = handle.createReadStream.bind(handle);
        handle.createReadStream = (options) => {
          responseHandle = handle;
          const stream = createReadStream({ ...options, highWaterMark: 16 });
          fileStream = stream;
          // Keep the real file stream open after the first chunk until the client disconnects.
          const read = stream._read.bind(stream);
          vi.spyOn(stream, "_read").mockImplementation(() => {}).mockImplementationOnce(read);
          return stream;
        };
      }
      return handle;
    });

    try {
      const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}${url(versionIds[0])}`, {
        headers: { cookie },
        signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)])
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe(String(webp.length));
      reader = response.body!.getReader();
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      expect(Buffer.from(chunk.value!)).toEqual(webp.subarray(0, 16));
      expect(fileStream?.destroyed).toBe(false);

      client.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => {
        expect(fileStream?.destroyed).toBe(true);
        expect(fileStream?.closed).toBe(true);
        expect(responseHandle?.fd).toBe(-1);
      });
      expect(fileStream?.readableEnded).toBe(false);
      expect(fileStream?.listeners("error").map((listener) => listener.name)).not.toContain("ignoreStreamError");
    } finally {
      client.abort();
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      fileStream?.destroy();
      open.mockRestore();
      runtime.app.server.closeAllConnections();
      await runtime.close();
    }
  });

  it.each([false, true])("retries a thumbnail open once after eviction (evict twice: %s)", async (evictTwice) => {
    const { runtime, config, cookie } = await bootAuthedApp();
    const { png, thumbKey, versionIds, url } = await seedThumbnailVersions(runtime);
    const absPath = resolveThumbnailAbsPath(config.cache.path, thumbKey);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, await sharp(png).webp().toBuffer());

    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get")
      .mockImplementation(async () => ({ stream: Readable.from([png]) }));
    const originalOpen = fsp.open;
    let targetOpens = 0;
    const open = vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === absPath) {
        targetOpens += 1;
        if (targetOpens === 2 || (evictTwice && targetOpens === 3)) fs.unlinkSync(absPath);
      }
      return originalOpen(...args);
    });
    try {
      const response = await runtime.app.inject({ url: url(versionIds[0]), headers: { cookie } });
      expect(response.statusCode).toBe(evictTwice ? 500 : 200);
      expect(get).toHaveBeenCalledOnce();
      expect(targetOpens).toBe(3);
      if (!evictTwice) expect((await sharp(response.rawPayload).metadata()).format).toBe("webp");
    } finally {
      open.mockRestore();
      get.mockRestore();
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
    const previousThumbnail = fs.readFileSync(thumbAbs);

    const canonicalKey = buildThumbnailRelPath(pngItem.sha256);
    const corrupt = new PassThrough();
    let releaseCorrupt!: () => void;
    const corruptGate = new Promise<void>((resolve) => { releaseCorrupt = resolve; });
    const get = vi.spyOn(runtime.storageRegistry.require("local"), "get")
      .mockRejectedValueOnce(new AppError(503, "STORAGE_OFFLINE", "存储暂时离线"))
      .mockImplementationOnce(async () => {
        await corruptGate;
        corrupt.end("not an image");
        return { stream: corrupt };
      });
    try {
      // 1. Storage rejection during forced regenerate heals stale DB metadata when valid cache exists
      runtime.db.raw
        .prepare("UPDATE asset_versions SET thumb_status = 'pending', thumb_key = 'thumbs/legacy.webp' WHERE id = ?")
        .run(pngItem.currentVersionId);
      const offlineFailed = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/assets/${pngItem.id}/versions/${pngItem.currentVersionId}/regenerate-thumbnail`,
        headers: authHeaders,
        payload: {}
      });
      expect(offlineFailed.statusCode).toBe(503);
      expect(fs.readFileSync(thumbAbs)).toEqual(previousThumbnail);
      expect(
        runtime.db.raw.prepare("SELECT thumb_status, thumb_key FROM asset_versions WHERE id = ?")
          .get(pngItem.currentVersionId)
      ).toEqual({ thumb_status: "ready", thumb_key: canonicalKey });

      // 2. Decode failure during forced regenerate still heals stale DB metadata AND concurrent GET serves valid cache
      runtime.db.raw
        .prepare("UPDATE asset_versions SET thumb_status = 'pending', thumb_key = 'thumbs/legacy.webp' WHERE id = ?")
        .run(pngItem.currentVersionId);
      const failedPost = runtime.app.inject({
        method: "POST",
        url: `/api/v1/assets/${pngItem.id}/versions/${pngItem.currentVersionId}/regenerate-thumbnail`,
        headers: authHeaders,
        payload: {}
      });
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2), { timeout: 5000 });
      const concurrentGet = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/assets/${pngItem.id}/versions/${pngItem.currentVersionId}/thumbnail`,
        headers: { cookie }
      });
      expect(concurrentGet.statusCode).toBe(200);
      expect(concurrentGet.rawPayload).toEqual(previousThumbnail);

      // Re-seed stale DB metadata after concurrent GET so the assertion proves the failing POST branch heals it
      runtime.db.raw
        .prepare("UPDATE asset_versions SET thumb_status = 'pending', thumb_key = 'thumbs/legacy.webp' WHERE id = ?")
        .run(pngItem.currentVersionId);

      releaseCorrupt();
      const failed = await failedPost;
      expect(failed.statusCode).toBe(500);
      expect(fs.readFileSync(thumbAbs)).toEqual(previousThumbnail);
      const state = runtime.db.raw.prepare("SELECT thumb_status, thumb_key FROM asset_versions WHERE id = ?")
        .get(pngItem.currentVersionId);
      expect(state).toEqual({ thumb_status: "ready", thumb_key: canonicalKey });
    } finally {
      releaseCorrupt();
      corrupt.destroy();
      get.mockRestore();
    }
  });

  it("aborts in-flight storage puts and cleans up staged uploads when HTTP upload or append-version clients disconnect", async () => {
    const { config, runtime, cookie } = await bootAuthedApp();
    config.uploads.maxConcurrency = 1;
    const authHeaders = { cookie, "x-assetnest-request": "1" };
    const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const provider = runtime.storageRegistry.require("local");
    const realPut = provider.put.bind(provider);

    let capturedStream: Readable | undefined;
    let capturedSignal: AbortSignal | undefined;
    let releasePut: (() => void) | undefined;
    let stallPut = true;
    const putSpy = vi.spyOn(provider, "put").mockImplementation(async (key, body, opts) => {
      if (!stallPut) return realPut(key, body, opts);

      capturedStream = body;
      capturedSignal = opts?.signal;
      return new Promise<void>((_resolve, reject) => {
        const abortPut = () => {
          capturedSignal?.removeEventListener("abort", abortPut);
          reject(Object.assign(new Error("put aborted"), { name: "AbortError" }));
        };
        releasePut = abortPut;
        capturedSignal?.addEventListener("abort", abortPut, { once: true });
        if (capturedSignal?.aborted) abortPut();
      });
    });

    const clientA = new AbortController();
    const clientB = new AbortController();
    try {
      // 1. Disconnect during POST /api/v1/assets/upload
      const mpA = buildMultipartPayload([
        { name: "files", filename: "cancel-upload.txt", contentType: "text/plain", data: Buffer.from("abort-me-a") }
      ]);
      const reqA = fetch(`${address}/api/v1/assets/upload`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": mpA.contentType },
        body: new Uint8Array(mpA.body),
        signal: clientA.signal
      }).catch(() => {});

      await vi.waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1), { timeout: 2500 });
      expect(capturedSignal?.aborted).toBe(false);
      clientA.abort();
      await reqA;

      await vi.waitFor(() => {
        expect(capturedSignal?.aborted).toBe(true);
        expect(capturedStream?.destroyed).toBe(true);
        expect(fs.readdirSync(config.uploads.tempDir)).toEqual([]);
      }, { timeout: 5000 });
      const assetCountAfterAbort = (
        runtime.db.raw.prepare("SELECT COUNT(*) AS count FROM assets").get() as { count: number }
      ).count;
      expect(assetCountAfterAbort).toBe(0);

      // 2. Subsequent normal upload still succeeds (activeUploads counter was properly decremented)
      stallPut = false;
      const mpNormal = buildMultipartPayload([
        { name: "files", filename: "seed-normal.txt", contentType: "text/plain", data: Buffer.from("seed-ok") }
      ]);
      const normalRes = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/assets/upload",
        headers: { ...authHeaders, "content-type": mpNormal.contentType },
        payload: mpNormal.body
      });
      expect(normalRes.statusCode).toBe(201);
      const seededAssetId = (normalRes.json().items as Array<{ id: string }>)[0]!.id;

      // 3. Disconnect during POST /api/v1/assets/:id/versions
      stallPut = true;
      const putCallsBeforeVersion = putSpy.mock.calls.length;
      const mpB = buildMultipartPayload([
        { name: "files", filename: "cancel-v2.txt", contentType: "text/plain", data: Buffer.from("abort-me-b") }
      ]);
      const reqB = fetch(`${address}/api/v1/assets/${seededAssetId}/versions`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": mpB.contentType },
        body: new Uint8Array(mpB.body),
        signal: clientB.signal
      }).catch(() => {});

      await vi.waitFor(() => expect(putSpy).toHaveBeenCalledTimes(putCallsBeforeVersion + 1), { timeout: 2500 });
      expect(capturedSignal?.aborted).toBe(false);
      clientB.abort();
      await reqB;

      await vi.waitFor(() => {
        expect(capturedSignal?.aborted).toBe(true);
        expect(capturedStream?.destroyed).toBe(true);
        expect(fs.readdirSync(config.uploads.tempDir)).toEqual([]);
      }, { timeout: 5000 });

      const versionCount = (
        runtime.db.raw
          .prepare("SELECT COUNT(*) AS count FROM asset_versions WHERE asset_id = ?")
          .get(seededAssetId) as { count: number }
      ).count;
      expect(versionCount).toBe(1);
      stallPut = false;
      const retry = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/assets/${seededAssetId}/versions`,
        headers: { ...authHeaders, "content-type": mpB.contentType },
        payload: mpB.body
      });
      expect(retry.statusCode).toBe(201);
    } finally {
      clientA.abort();
      clientB.abort();
      releasePut?.();
      putSpy.mockRestore();
      runtime.app.server.closeAllConnections();
    }
  });

  it("records the published original when its upload client disconnects and skips the rest of the batch", async () => {
    const { config, runtime, cookie } = await bootAuthedApp();
    const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const provider = runtime.storageRegistry.require("local");
    const realPut = provider.put.bind(provider);
    const client = new AbortController();
    const first = Buffer.from("published before disconnect");
    const second = Buffer.from("should never be put");
    const firstSha = crypto.createHash("sha256").update(first).digest("hex");
    const secondSha = crypto.createHash("sha256").update(second).digest("hex");
    const payload = buildMultipartPayload([
      { name: "files", filename: "published.txt", contentType: "text/plain", data: first },
      { name: "files", filename: "skipped.txt", contentType: "text/plain", data: second }
    ]);
    let published: { key: string; signal: AbortSignal | undefined } | undefined;
    let releasePut!: () => void;
    const putCanReturn = new Promise<void>((resolve) => { releasePut = resolve; });
    const putSpy = vi.spyOn(provider, "put").mockImplementationOnce(async (key, body, opts) => {
      await realPut(key, body, opts);
      published = { key, signal: opts?.signal };
      await putCanReturn;
    });

    try {
      const request = fetch(`${address}/api/v1/assets/upload`, {
        method: "POST",
        headers: { cookie, "x-assetnest-request": "1", "content-type": payload.contentType },
        body: new Uint8Array(payload.body),
        signal: client.signal
      }).catch(() => {});
      await vi.waitFor(() => expect(published).toBeDefined(), { timeout: 2500 });
      expect(published!.signal?.aborted).toBe(false);
      expect(await provider.exists(published!.key)).toBe(true);

      client.abort();
      await request;
      await vi.waitFor(() => expect(published!.signal?.aborted).toBe(true), { timeout: 2500 });
      releasePut();

      await vi.waitFor(() => {
        expect(fs.readdirSync(config.uploads.tempDir)).toEqual([]);
        expect(runtime.db.raw.prepare(`
          SELECT a.original_filename, f.sha256, f.object_key, f.state
          FROM assets a
          JOIN asset_versions av ON av.id = a.current_version_id AND av.asset_id = a.id
          JOIN files f ON f.id = av.file_id
        `).all()).toEqual([
          { original_filename: "published.txt", sha256: firstSha, object_key: published!.key, state: "ready" }
        ]);
      }, { timeout: 2500 });
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(await provider.exists(buildOriginalObjectKey(secondSha))).toBe(false);
    } finally {
      client.abort();
      releasePut();
      putSpy.mockRestore();
      runtime.app.server.closeAllConnections();
    }
  });

  it("honors persisted thumbnail job cancellation before the heartbeat and keeps the published cache", async () => {
    const { config, runtime } = await bootAuthedApp();
    const { png, thumbKey, versions, states } = await seedThumbnailVersions(runtime);
    const targetVersion = versions[0]!;
    const job = enqueueJob(runtime.db, {
      type: "thumbnail",
      payload: { assetId: targetVersion.assetId, versionId: targetVersion.versionId }
    });
    const provider = runtime.storageRegistry.require("local");
    const getSpy = vi.spyOn(provider, "get").mockImplementationOnce(async () => {
      runtime.db.raw.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ?").run(job.id);
      return { stream: Readable.from([png]) };
    });

    try {
      await runtime.worker.tick();
      await vi.waitFor(() => expect(getJobById(runtime.db, job.id)?.status).toBe("cancelled"), { timeout: 2500 });
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(states()[0]).toEqual({ thumb_status: "ready", thumb_key: thumbKey });
      expect(fs.existsSync(resolveThumbnailAbsPath(config.cache.path, thumbKey))).toBe(true);
    } finally {
      getSpy.mockRestore();
    }
  });

  it("propagates worker cancellation signal into background thumbnail jobs without poisoning DB status", async () => {
    const { runtime } = await bootAuthedApp();
    const { versions, states } = await seedThumbnailVersions(runtime);
    const targetVersion = versions[0]!;
    const provider = runtime.storageRegistry.require("local");

    const stalledStream = new PassThrough();
    let capturedSignal: AbortSignal | undefined;
    const getSpy = vi.spyOn(provider, "get").mockImplementationOnce(async (_key, opts) => {
      capturedSignal = opts?.signal;
      return { stream: stalledStream };
    });

    try {
      const job = enqueueJob(runtime.db, {
        type: "thumbnail",
        payload: { assetId: targetVersion.assetId, versionId: targetVersion.versionId }
      });
      await runtime.worker.tick();
      await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1), { timeout: 2500 });
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      // Use a bounded wait before awaiting stop so a missed abort still reaches stream cleanup.
      const stopping = runtime.worker.stop();
      try {
        await vi.waitFor(() => expect(stalledStream.destroyed).toBe(true), { timeout: 2500 });
      } finally {
        stalledStream.destroy();
        await stopping;
      }

      expect(capturedSignal?.aborted).toBe(true);
      expect(states()[0]).toEqual({ thumb_status: "pending", thumb_key: null });
      expect(getJobById(runtime.db, job.id)?.status).toBe("queued");
    } finally {
      stalledStream.destroy();
      getSpy.mockRestore();
    }
  });
});

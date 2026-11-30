import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import type { ListingAssetSetsResponse, ListingDetail, ListingSkuRecord } from "../../src/shared/types.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-m3-"));
  tempDirs.push(dir);
  return dir;
}

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return "";
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return first ? first.split(";")[0] ?? "" : "";
}

function buildMultipartPayload(
  parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  >
): { body: Buffer; contentType: string } {
  const boundary = `----AssetNestM3Test${crypto.randomUUID().replace(/-/g, "")}`;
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

async function makePngBuffer(r: number, g: number, b: number, width = 80, height = 80): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r, g, b, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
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
  const authHeaders = { cookie, "x-assetnest-request": "1" };

  return { dir, dataDir, config, runtime, cookie, authHeaders };
}

async function uploadSingleImage(
  runtime: AppRuntime,
  cookie: string,
  filename: string,
  data: Buffer,
  productId?: string
) {
  const parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  > = [];
  if (productId) {
    parts.push({ name: "productId", value: productId });
  }
  parts.push({ name: "files", filename, contentType: "image/png", data });
  const mp = buildMultipartPayload(parts);
  const res = await runtime.app.inject({
    method: "POST",
    url: "/api/v1/assets/upload",
    headers: {
      cookie,
      "x-assetnest-request": "1",
      "content-type": mp.contentType
    },
    payload: mp.body
  });
  expect(res.statusCode).toBe(201);
  return res.json().items[0];
}

async function waitForJob(
  runtime: AppRuntime,
  authHeaders: Record<string, string>,
  jobId: string,
  timeoutMs = 10_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${jobId}`,
      headers: authHeaders
    });
    expect(res.statusCode).toBe(200);
    const job = res.json();
    if (["succeeded", "failed", "cancelled"].includes(job.status)) {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M3 API integration (Master Images, Versions, Multi-Store Listings, Asset Sets, Multilingual PDP)", () => {
  it("preserves dictionary defaults on upsert and omitted fields on patch", async () => {
    const { runtime, authHeaders } = await bootAuthedApp();
    await runtime.worker.stop();
    const url = "/api/v1/dictionaries";
    const item = { category: "platform", code: "temu", label: "Temu" };
    const upsert = async (payload: typeof item & { isActive?: boolean; position?: number }) => {
      const res = await runtime.app.inject({ method: "POST", url, headers: authHeaders, payload });
      expect(res.statusCode).toBe(201);
      return res.json();
    };
    const list = async (activeOnly: boolean) => {
      const res = await runtime.app.inject({
        method: "GET",
        url: `${url}?category=platform&activeOnly=${activeOnly}`,
        headers: authHeaders
      });
      expect(res.statusCode).toBe(200);
      return res.json().items;
    };

    const disabled = { ...item, isActive: false, position: 99 };
    expect(await upsert(disabled)).toEqual(disabled);

    const renamed = { ...item, label: "Temu Online" };
    expect(await upsert(renamed)).toEqual({ ...disabled, label: renamed.label });

    const newItem = { ...item, code: "amazon", label: "Amazon" };
    const added = { ...newItem, isActive: true, position: 109 };
    expect(await upsert(newItem)).toEqual(added);

    const patched = { ...disabled, label: "Temu Marketplace", position: 98 };
    const transaction = runtime.db.transaction.bind(runtime.db);
    const transactionSpy = vi.spyOn(runtime.db, "transaction").mockImplementationOnce((fn) => {
      // Commit a second connection's position change just before PATCH takes the write lock.
      const otherDb = new DatabaseSync(runtime.db.path);
      try {
        otherDb.prepare("UPDATE dictionaries SET position = ? WHERE category = ? AND code = ?")
          .run(patched.position, item.category, item.code);
      } finally {
        otherDb.close();
      }
      return transaction(fn);
    });
    const patchRes = await runtime.app.inject({
      method: "PATCH",
      url: `${url}/${item.category}/${item.code}`,
      headers: authHeaders,
      payload: { label: patched.label }
    }).finally(() => {
      const transactionCount = transactionSpy.mock.calls.length;
      transactionSpy.mockRestore();
      expect(transactionCount).toBe(1);
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toEqual(patched);
    expect((await list(false)).slice(-2)).toEqual([patched, added]);
    const activeItems = await list(true);
    expect(activeItems).toContainEqual(added);
    expect(activeItems).not.toContainEqual(expect.objectContaining({ code: item.code }));

    const enabled = { ...patched, isActive: true };
    expect(await upsert({ ...item, label: patched.label, isActive: true })).toEqual(enabled);
    expect((await list(true)).slice(-2)).toEqual([enabled, added]);

    const auditRows = runtime.db.raw
      .prepare(
        `SELECT details_json FROM activity_events
         WHERE action = 'dictionary.upsert' AND object_type = 'dictionary'
           AND object_id IN ('platform:temu', 'platform:amazon')
         ORDER BY rowid`
      )
      .all() as { details_json: string }[];
    expect(auditRows.map((row) => JSON.parse(row.details_json))).toEqual([
      { ...item, isActive: false },
      { ...renamed, isActive: false },
      { ...newItem, isActive: true },
      { ...item, label: patched.label, isActive: true }
    ]);
  });

  it("AC-05: locks multi-angle master images to immutable versions, preserves history on new version upload, and enforces unlock reason", async () => {
    const { runtime, cookie, authHeaders } = await bootAuthedApp();

    const prodRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        spu: "SPU-M3-MASTER",
        nameZh: "陶瓷内胆保温杯",
        nameEn: "Ceramic Liner Tumbler",
        appearanceConstraints: {
          structure: "直饮翻盖+硅胶提绳",
          proportion: "高宽比 2.4:1",
          color: "磨砂象牙白",
          forbiddenChanges: "禁止修改杯口结构",
          referenceNotes: "核对正面与侧面母图"
        }
      }
    });
    expect(prodRes.statusCode).toBe(201);
    const product = prodRes.json();

    const frontImgV1 = await uploadSingleImage(
      runtime,
      cookie,
      "front-v1.png",
      await makePngBuffer(220, 210, 200, 100, 120),
      product.id
    );
    const sideImgV1 = await uploadSingleImage(
      runtime,
      cookie,
      "side-v1.png",
      await makePngBuffer(180, 190, 200, 100, 120),
      product.id
    );

    // Lock V1 as primary front master image + side master image
    const lockFrontRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${product.id}/master-images`,
      headers: authHeaders,
      payload: {
        assetVersionId: frontImgV1.currentVersionId,
        angle: "front",
        isPrimary: true,
        lockNote: "正面实拍标准色母图"
      }
    });
    expect(lockFrontRes.statusCode).toBe(201);
    const frontMaster = lockFrontRes.json();
    expect(frontMaster.isPrimary).toBe(true);
    expect(frontMaster.versionNo).toBe(1);

    const lockSideRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${product.id}/master-images`,
      headers: authHeaders,
      payload: {
        assetVersionId: sideImgV1.currentVersionId,
        angle: "side",
        isPrimary: false,
        lockNote: "侧面提绳结构基准"
      }
    });
    expect(lockSideRes.statusCode).toBe(201);
    const sideMaster = lockSideRes.json();
    expect(sideMaster.isPrimary).toBe(false);

    // Append V2 to front asset
    const v2Payload = buildMultipartPayload([
      { name: "changeNote", value: "AI 场景图重新打光" },
      { name: "promptText", value: "soft morning sunlight on wooden desk" },
      { name: "setAsCurrent", value: "true" },
      {
        name: "file",
        filename: "front-v2.png",
        contentType: "image/png",
        data: await makePngBuffer(240, 225, 210, 120, 120)
      }
    ]);
    const appendRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/assets/${frontImgV1.id}/versions`,
      headers: {
        cookie,
        "x-assetnest-request": "1",
        "content-type": v2Payload.contentType
      },
      payload: v2Payload.body
    });
    expect(appendRes.statusCode).toBe(201);
    const appendBody = appendRes.json();
    expect(appendBody.version.versionNo).toBe(2);
    expect(appendBody.version).not.toHaveProperty("reviewStatus");
    expect(appendBody.asset.currentVersionId).toBe(appendBody.version.id);
    expect(appendBody.asset.versions).toHaveLength(2);

    // Verify front master image STILL pins V1 and reports latestVersionNo = 2
    const mastersRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/products/${product.id}/master-images`,
      headers: authHeaders
    });
    expect(mastersRes.statusCode).toBe(200);
    const activeMasters = mastersRes.json().items;
    const pinnedFront = activeMasters.find((m: { id: string }) => m.id === frontMaster.id);
    expect(pinnedFront.assetVersionId).toBe(frontImgV1.currentVersionId);
    expect(pinnedFront.versionNo).toBe(1);
    expect(pinnedFront.latestVersionNo).toBe(2);
    expect(pinnedFront).not.toHaveProperty("reviewStatus");

    const removedReviewRoute = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/asset-versions/${appendBody.version.id}/review`,
      headers: authHeaders,
      payload: { reviewStatus: "approved" }
    });
    expect(removedReviewRoute.statusCode).toBe(404);

    // Verify V1 still carries lockedMasterProducts metadata
    const assetDetailRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${frontImgV1.id}`,
      headers: authHeaders
    });
    expect(assetDetailRes.statusCode).toBe(200);
    const assetDetail = assetDetailRes.json();
    const v1Record = assetDetail.versions.find((v: { versionNo: number }) => v.versionNo === 1);
    const v2Record = assetDetail.versions.find((v: { versionNo: number }) => v.versionNo === 2);
    expect(v1Record.lockedMasterProducts).toHaveLength(1);
    expect(v1Record.lockedMasterProducts[0].angle).toBe("front");
    expect(v2Record.id).toBe(appendBody.version.id);
    expect(v2Record.lockedMasterProducts).toHaveLength(0);
    expect(v2Record).not.toHaveProperty("reviewNote");
    expect(v2Record).not.toHaveProperty("reviewedAt");

    // Switch current version back to V1 without losing V2
    const switchRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/assets/${frontImgV1.id}/current-version`,
      headers: authHeaders,
      payload: { versionId: v1Record.id }
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json().currentVersionId).toBe(v1Record.id);
    expect(switchRes.json().versions).toHaveLength(2);

    // Unlock master image with empty unlockNote must fail (400)
    const badUnlockRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${product.id}/master-images/${frontMaster.id}/unlock`,
      headers: authHeaders,
      payload: { unlockNote: "   " }
    });
    expect(badUnlockRes.statusCode).toBe(400);

    // Unlock & atomically replace front master with V2
    const replaceRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/products/${product.id}/master-images/${frontMaster.id}/unlock`,
      headers: authHeaders,
      payload: {
        unlockNote: "确认换用新版实拍校色图",
        replacementAssetVersionId: v2Record.id,
        replacementAngle: "front",
        replacementLockNote: "V2 校色版主母图"
      }
    });
    expect(replaceRes.statusCode).toBe(200);
    const replaceBody = replaceRes.json();
    expect(replaceBody.unlocked.unlockedAt).toBeTruthy();
    expect(replaceBody.unlocked.unlockNote).toBe("确认换用新版实拍校色图");
    expect(replaceBody.replacement.assetVersionId).toBe(v2Record.id);
    expect(replaceBody.replacement.isPrimary).toBe(true);

    // History query returns unlocked + active masters
    const historyRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/products/${product.id}/master-images?includeHistory=1`,
      headers: authHeaders
    });
    expect(historyRes.statusCode).toBe(200);
    expect(historyRes.json().items).toHaveLength(3);
  });

  it("AC-02 & AC-06: manages multi-store listings, SKU subsets, 9-image carousel reorder, per-SKU isolation, multilingual EN/TH PDP versions, immutability, trash restore, and GC protection", async () => {
    const { runtime, cookie, authHeaders } = await bootAuthedApp();

    // Dictionaries default & custom upsert
    const dictRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/dictionaries",
      headers: authHeaders
    });
    expect(dictRes.statusCode).toBe(200);
    expect(dictRes.json().platforms.length).toBeGreaterThanOrEqual(3);

    const upsertDictRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/dictionaries",
      headers: authHeaders,
      payload: { category: "platform", code: "temu", label: "Temu", isActive: true, position: 99 }
    });
    expect(upsertDictRes.statusCode).toBe(201);

    // 1 SPU + 3 SKUs
    const prodRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        spu: "SPU-M3-MULTI",
        nameZh: "便携随行保温杯",
        nameEn: "Portable Vacuum Tumbler",
        specs: [
          { specKey: "容量", specValue: "500", unit: "ml", position: 0 },
          { specKey: "材质", specValue: "316不锈钢", unit: "", position: 1 }
        ]
      }
    });
    expect(prodRes.statusCode).toBe(201);
    const product = prodRes.json();

    const createSku = async (code: string, name: string, color: string) => {
      const res = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/products/${product.id}/skus`,
        headers: authHeaders,
        payload: { code, name, attributes: { 颜色: color, 容量: "500ml" } }
      });
      expect(res.statusCode).toBe(201);
      return res.json();
    };
    const skuWht = await createSku("M3-WHT-500", "象牙白 500ml", "象牙白");
    const skuBlk = await createSku("M3-BLK-500", "曜石黑 500ml", "曜石黑");
    const skuPnk = await createSku("M3-PNK-500", "樱花粉 500ml", "樱花粉");

    // Create 3 Stores: PH Shopee, PH TikTok, TH Shopee (defaultLanguage auto-derived from market when omitted)
    const createStore = async (
      name: string,
      platform: string,
      market: string,
      defaultLanguage?: string
    ) => {
      const res = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/stores",
        headers: authHeaders,
        payload: defaultLanguage !== undefined ? { name, platform, market, defaultLanguage } : { name, platform, market }
      });
      expect(res.statusCode).toBe(201);
      return res.json();
    };
    const storePhShopee = await createStore("PH Shopee 旗舰店", "shopee", "PH");
    expect(storePhShopee.defaultLanguage).toBe("en");
    const storePhTiktok = await createStore("PH TikTok 自营店", "tiktok_shop", "PH", "en");
    expect(storePhTiktok.defaultLanguage).toBe("en");
    const storeThShopee = await createStore("TH Shopee 泰国店", "shopee", "TH");
    expect(storeThShopee.defaultLanguage).toBe("th");

    // Create 3 Listings for the same SPU
    const createListing = async (storeId: string, displayName: string, language: string, skuIds: string[]) => {
      const res = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/listings",
        headers: authHeaders,
        payload: { productId: product.id, storeId, displayName, language, skuIds }
      });
      expect(res.statusCode).toBe(201);
      return res.json();
    };
    const listingPhShopee = await createListing(
      storePhShopee.id,
      "PH Shopee Vacuum Tumbler 500ml",
      "en",
      [skuWht.id, skuBlk.id, skuPnk.id]
    );
    const listingPhTiktok = await createListing(
      storePhTiktok.id,
      "PH TikTok Tumbler Hot Sale",
      "en",
      [skuWht.id, skuBlk.id]
    );
    const listingThShopee = await createListing(
      storeThShopee.id,
      "TH Shopee กระบอกน้ำ 500ml",
      "th",
      [skuWht.id, skuPnk.id]
    );

    // Sync channel codes on PH Shopee
    const syncSkuRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/skus`,
      headers: authHeaders,
      payload: {
        items: [
          { skuId: skuWht.id, channelCode: "SHP-PH-WHT", displayName: "Ivory White" },
          { skuId: skuBlk.id, channelCode: "SHP-PH-BLK", displayName: "Obsidian Black" },
          { skuId: skuPnk.id, channelCode: "SHP-PH-PNK", displayName: "Sakura Pink" }
        ]
      }
    });
    expect(syncSkuRes.statusCode).toBe(200);
    const phShopeeDetail = syncSkuRes.json();
    expect(phShopeeDetail.skus).toHaveLength(3);
    expect(phShopeeDetail.skus[0].channelCode).toBe("SHP-PH-WHT");

    // SKU referenced by listing_skus cannot be deleted (409)
    const delSkuBlocked = await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/products/${product.id}/skus/${skuWht.id}`,
      headers: authHeaders
    });
    expect(delSkuBlocked.statusCode).toBe(409);

    // Store referenced by active listings cannot be hard-deleted (409)
    const delStoreBlocked = await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/stores/${storePhShopee.id}`,
      headers: authHeaders
    });
    expect(delStoreBlocked.statusCode).toBe(409);

    // Upload 9 distinct images for carousel + 3 for SKU binding
    const carouselAssets = [];
    for (let i = 0; i < 9; i += 1) {
      const img = await uploadSingleImage(
        runtime,
        cookie,
        `carousel-${i + 1}.png`,
        await makePngBuffer(20 + i * 22, 80 + i * 10, 150 + i * 8, 100, 100),
        product.id
      );
      carouselAssets.push(img);
    }

    const getAssetUsages = async (assetId: string) => {
      const res = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/assets/${assetId}`,
        headers: authHeaders
      });
      expect(res.statusCode).toBe(200);
      return res.json().listingUsages;
    };
    expect(carouselAssets[0].products).toEqual([expect.objectContaining({ id: product.id })]);
    expect(await getAssetUsages(carouselAssets[0].id)).toEqual([]);

    // Save 9-item carousel on PH Shopee, then reverse order and verify persistence
    const initialSetRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: {
        items: carouselAssets.map((a) => ({ assetVersionId: a.currentVersionId }))
      }
    });
    expect(initialSetRes.statusCode).toBe(200);
    expect(initialSetRes.json().sets.carousel.items).toHaveLength(9);

    const reversed = [...carouselAssets].reverse();
    const reorderRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: {
        items: reversed.map((a) => ({ assetVersionId: a.currentVersionId }))
      }
    });
    expect(reorderRes.statusCode).toBe(200);
    const reorderedItems = reorderRes.json().sets.carousel.items;
    expect(reorderedItems.map((it: { assetVersionId: string }) => it.assetVersionId)).toEqual(
      reversed.map((a) => a.currentVersionId)
    );

    // Append V2 to first carousel image -> carousel must stay on V1 and set hasNewerVersion = true
    const firstAsset = reversed[0];
    const v2Mp = buildMultipartPayload([
      { name: "changeNote", value: "优化卖点标注" },
      { name: "setAsCurrent", value: "true" },
      {
        name: "file",
        filename: "carousel-9-v2.png",
        contentType: "image/png",
        data: await makePngBuffer(250, 250, 20, 100, 100)
      }
    ]);
    const v2Res = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/assets/${firstAsset.id}/versions`,
      headers: {
        cookie,
        "x-assetnest-request": "1",
        "content-type": v2Mp.contentType
      },
      payload: v2Mp.body
    });
    expect(v2Res.statusCode).toBe(201);
    const firstAssetV2Id = v2Res.json().version.id;

    const afterV2SetsRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets`,
      headers: authHeaders
    });
    expect(afterV2SetsRes.statusCode).toBe(200);
    const slot0 = afterV2SetsRes.json().sets.carousel.items[0];
    expect(slot0.assetVersionId).toBe(firstAsset.currentVersionId);
    expect(slot0.versionNo).toBe(1);
    expect(slot0.latestVersionNo).toBe(2);
    expect(slot0.hasNewerVersion).toBe(true);

    // Verify storeId asset filter returns assets used by PH Shopee store
    const storeFilteredAssets = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets?storeId=${storePhShopee.id}`,
      headers: authHeaders
    });
    expect(storeFilteredAssets.statusCode).toBe(200);
    expect(storeFilteredAssets.json().total).toBe(9);
    expect(storeFilteredAssets.json().items[0]).not.toHaveProperty("listingUsages");

    const detailSet = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhTiktok.id}/asset-sets/detail`,
      headers: authHeaders,
      payload: {
        items: [
          { assetVersionId: firstAssetV2Id },
          { assetVersionId: carouselAssets[0].currentVersionId },
          { assetVersionId: firstAsset.currentVersionId }
        ]
      }
    });
    expect(detailSet.statusCode).toBe(200);

    // Per-SKU image binding & replacement isolation
    const phListingSku0 = phShopeeDetail.skus[0];
    const phListingSku1 = phShopeeDetail.skus[1];
    const skuSet1 = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets/sku`,
      headers: authHeaders,
      payload: {
        items: [
          { assetVersionId: carouselAssets[0].currentVersionId, listingSkuId: phListingSku0.id },
          { assetVersionId: carouselAssets[1].currentVersionId, listingSkuId: phListingSku1.id },
          { assetVersionId: carouselAssets[2].currentVersionId, listingSkuId: phListingSku1.id }
        ]
      }
    });
    expect(skuSet1.statusCode).toBe(200);
    const listingCoverage = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings?storeId=${storePhShopee.id}`,
      headers: authHeaders
    });
    expect(listingCoverage.statusCode).toBe(200);
    expect(listingCoverage.json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: listingPhShopee.id, skuImageCount: 2 })
    ]));

    // Replace only sku0's image with firstAssetV2Id
    const skuSet2 = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets/sku`,
      headers: authHeaders,
      payload: {
        items: [
          { assetVersionId: carouselAssets[1].currentVersionId, listingSkuId: phListingSku1.id },
          { assetVersionId: firstAssetV2Id, listingSkuId: phListingSku0.id }
        ]
      }
    });
    expect(skuSet2.statusCode).toBe(200);
    const skuItems = skuSet2.json().sets.sku.items;
    expect(skuItems.find((i: { listingSkuId: string }) => i.listingSkuId === phListingSku0.id).assetVersionId).toBe(
      firstAssetV2Id
    );
    expect(skuItems.find((i: { listingSkuId: string }) => i.listingSkuId === phListingSku1.id).assetVersionId).toBe(
      carouselAssets[1].currentVersionId
    );

    const currentUsages = await getAssetUsages(firstAsset.id);
    expect(currentUsages).toEqual([
      {
        itemId: slot0.id,
        listingId: listingPhShopee.id,
        listingName: listingPhShopee.displayName,
        storeId: storePhShopee.id,
        storeName: storePhShopee.name,
        kind: "carousel",
        position: 0,
        assetVersionId: firstAsset.currentVersionId,
        versionNo: 1,
        listingSkuId: null,
        skuCode: null,
        skuChannelCode: null
      },
      expect.objectContaining({
        listingId: listingPhShopee.id,
        kind: "sku",
        position: 1,
        assetVersionId: firstAssetV2Id,
        versionNo: 2,
        listingSkuId: phListingSku0.id,
        skuCode: phListingSku0.skuCode,
        skuChannelCode: phListingSku0.channelCode
      }),
      expect.objectContaining({
        listingId: listingPhTiktok.id,
        storeId: storePhTiktok.id,
        kind: "detail",
        position: 0,
        assetVersionId: firstAssetV2Id,
        versionNo: 2
      }),
      expect.objectContaining({
        listingId: listingPhTiktok.id,
        kind: "detail",
        position: 2,
        assetVersionId: firstAsset.currentVersionId,
        versionNo: 1
      })
    ]);

    // Cross-listing listing_sku_id must be rejected
    const tiktokListingSku0 = listingPhTiktok.skus[0];
    const crossSkuRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets/sku`,
      headers: authHeaders,
      payload: {
        items: [{ assetVersionId: carouselAssets[0].currentVersionId, listingSkuId: tiktokListingSku0.id }]
      }
    });
    expect(crossSkuRes.statusCode).toBe(400);

    // Multilingual PDP: English on PH Shopee & Thai (with tone marks) on TH Shopee
    const enPdpSave = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingPhShopee.id}/pdp/draft`,
      headers: authHeaders,
      payload: {
        language: "en",
        content: {
          title: "Portable 316 Stainless Vacuum Tumbler 500ml",
          subtitle: "12h Cold / 8h Hot",
          bullets: ["Food-grade 316 liner", "Leakproof flip lid"],
          description: "Ideal for daily commute and office use.",
          specs: [{ specKey: "容量", specValue: "500", unit: "ml" }],
          keywords: ["tumbler", "insulated", "500ml"],
          notes: "PH Shopee EN copy"
        }
      }
    });
    expect(enPdpSave.statusCode).toBe(200);

    const thaiTitle = "กระบอกน้ำสุญญากาศ 500 มล. เก็บความเย็น 12 ชม.";
    const thPdpSave = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingThShopee.id}/pdp/draft`,
      headers: authHeaders,
      payload: {
        language: "th",
        content: {
          title: thaiTitle,
          subtitle: "สแตนเลส 316 ไม่เป็นสนิม",
          bullets: ["เก็บความเย็นยาวนาน 12 ชั่วโมง", "ฝาปิดสนิทไม่รั่วซึม"],
          description: "เหมาะสำหรับพกพาไปทำงานและออกกำลังกาย",
          specs: [{ specKey: "容量", specValue: "500", unit: "ml" }],
          keywords: ["กระบอกน้ำ", "เก็บความเย็น"],
          notes: "TH Shopee draft"
        }
      }
    });
    expect(thPdpSave.statusCode).toBe(200);
    expect(thPdpSave.json().draft.titleCodePoints).toBe(Array.from(thaiTitle).length);

    // Update product spec (500 -> 550ml) -> PDP reports specDiff WITHOUT auto-overwriting draft
    const updateSpecRes = await runtime.app.inject({
      method: "PATCH",
      url: `/api/v1/products/${product.id}`,
      headers: authHeaders,
      payload: {
        specs: [
          { specKey: "容量", specValue: "550", unit: "ml", position: 0 },
          { specKey: "材质", specValue: "316不锈钢", unit: "", position: 1 }
        ]
      }
    });
    expect(updateSpecRes.statusCode).toBe(200);

    const thPdpCheck = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${listingThShopee.id}/pdp`,
      headers: authHeaders
    });
    expect(thPdpCheck.statusCode).toBe(200);
    const thPdpData = thPdpCheck.json();
    expect(thPdpData.draft.content.specs[0].specValue).toBe("500");
    expect(
      thPdpData.specDiff.some(
        (d: { specKey: string; kind: string }) => d.specKey === "容量" && d.kind === "changed_in_product"
      )
    ).toBe(true);

    // Freeze TH PDP V1 and verify SQLite immutability triggers block UPDATE & DELETE
    const freezeV1Res = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listingThShopee.id}/pdp/versions`,
      headers: authHeaders,
      payload: { note: "首版泰语定稿" }
    });
    expect(freezeV1Res.statusCode).toBe(201);
    const thPdpV1 = freezeV1Res.json().version;
    expect(thPdpV1.versionNo).toBe(1);
    expect(thPdpV1.content.title).toBe(thaiTitle);

    expect(() => {
      runtime.db.raw.prepare("UPDATE pdp_versions SET note = 'tampered' WHERE id = ?").run(thPdpV1.id);
    }).toThrow(/immutable/i);
    expect(() => {
      runtime.db.raw.prepare("DELETE FROM pdp_versions WHERE id = ?").run(thPdpV1.id);
    }).toThrow(/cannot be deleted/i);

    // Edit TH draft, freeze V2, restore V1 into draft, edit again -> V1 & PH Shopee unchanged
    const editedThaiTitle = "กระบอกน้ำสุญญากาศ รุ่นใหม่ 500 มล.";
    await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listingThShopee.id}/pdp/draft`,
      headers: authHeaders,
      payload: {
        language: "th",
        content: { ...thPdpData.draft.content, title: editedThaiTitle }
      }
    });
    const freezeV2Res = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listingThShopee.id}/pdp/versions`,
      headers: authHeaders,
      payload: { note: "第二版泰语" }
    });
    expect(freezeV2Res.statusCode).toBe(201);

    const restoreV1Res = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listingThShopee.id}/pdp/restore/${thPdpV1.id}`,
      headers: authHeaders,
      payload: {}
    });
    expect(restoreV1Res.statusCode).toBe(200);
    expect(restoreV1Res.json().draft.content.title).toBe(thaiTitle);

    // Copy EN PDP from PH Shopee to PH TikTok
    const copyPdpRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listingPhShopee.id}/pdp/copy-to`,
      headers: authHeaders,
      payload: { targetListingId: listingPhTiktok.id, keepTargetLanguage: true }
    });
    expect(copyPdpRes.statusCode).toBe(200);
    expect(copyPdpRes.json().draft.content.title).toBe("Portable 316 Stainless Vacuum Tumbler 500ml");

    // Duplicate PH Shopee as independent draft and verify edits don't affect original
    const prepare = vi.spyOn(runtime.db.raw, "prepare");
    let dupRes;
    try {
      dupRes = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/listings/${listingPhShopee.id}/duplicate`,
        headers: authHeaders,
        payload: { displayName: "PH Shopee Copy Draft" }
      });
      expect(dupRes.statusCode).toBe(201);
      const queries = prepare.mock.calls.map(([sql]) => sql);
      expect({
        summary: queries.filter((sql) => sql.includes("AS pdp_content_json")).length,
        skus: queries.filter((sql) => sql.includes("AS sku_attributes_json")).length
      }).toEqual({ summary: 1, skus: 1 });
    } finally {
      prepare.mockRestore();
    }
    const dupListing = dupRes.json<ListingDetail>();
    expect(dupListing.status).toBe("draft");
    expect(dupListing.carouselCount).toBe(9);
    const sourceSkus: ListingSkuRecord[] = phShopeeDetail.skus;
    const sourceBindingIds = sourceSkus.map((sku) => sku.id);
    const copiedBindingIds = new Map<string, string>();
    expect(dupListing.skus).toHaveLength(sourceSkus.length);
    for (const [index, sourceSku] of sourceSkus.entries()) {
      const copiedSku = dupListing.skus[index]!;
      expect(copiedSku.id).toMatch(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
      expect(sourceBindingIds).not.toContain(copiedSku.id);
      expect(copiedSku).toEqual({ ...sourceSku, id: copiedSku.id, listingId: dupListing.id });
      copiedBindingIds.set(sourceSku.id, copiedSku.id);
    }
    expect(new Set(copiedBindingIds.values()).size).toBe(sourceSkus.length);

    const dupSetsRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${dupListing.id}/asset-sets`,
      headers: authHeaders
    });
    expect(dupSetsRes.statusCode).toBe(200);
    const sourceSkuImages: ListingAssetSetsResponse["sets"]["sku"]["items"] = skuItems;
    expect(dupSetsRes.json<ListingAssetSetsResponse>().sets.sku.items.map(({ assetVersionId, listingSkuId, position }) => ({
      assetVersionId, listingSkuId, position
    }))).toEqual(sourceSkuImages.map(({ assetVersionId, listingSkuId, position }) => ({
      assetVersionId, listingSkuId: copiedBindingIds.get(listingSkuId!), position
    })));

    const dupPdpRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${dupListing.id}/pdp`,
      headers: authHeaders
    });
    expect(dupPdpRes.statusCode).toBe(200);
    expect(dupPdpRes.json().draft).toMatchObject({
      listingId: dupListing.id,
      language: dupListing.language,
      revision: 1,
      basedOnVersionId: null,
      content: enPdpSave.json().draft.content
    });

    await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${dupListing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: { items: [{ assetVersionId: carouselAssets[0].currentVersionId }] }
    });
    const origSetsAfterDupEdit = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${listingPhShopee.id}/asset-sets`,
      headers: authHeaders
    });
    expect(origSetsAfterDupEdit.json().sets.carousel.items).toHaveLength(9);
    const usagesBeforeDelete = await getAssetUsages(carouselAssets[0].id);
    expect(usagesBeforeDelete).toEqual(
      expect.arrayContaining([expect.objectContaining({ listingId: dupListing.id, kind: "carousel" })])
    );

    // Listing soft-delete -> Trash -> Restore
    const delListingRes = await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/listings/${dupListing.id}`,
      headers: authHeaders
    });
    expect(delListingRes.statusCode).toBe(200);
    expect(await getAssetUsages(carouselAssets[0].id)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ listingId: dupListing.id })])
    );

    const trashRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/trash",
      headers: authHeaders
    });
    expect(trashRes.statusCode).toBe(200);
    expect(trashRes.json().listings.some((l: { id: string }) => l.id === dupListing.id)).toBe(true);

    const restoreListingRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/restore",
      headers: authHeaders,
      payload: { type: "listing", ids: [dupListing.id] }
    });
    expect(restoreListingRes.statusCode).toBe(200);
    expect(restoreListingRes.json().restoredCount).toBe(1);
    expect(await getAssetUsages(carouselAssets[0].id)).toEqual(usagesBeforeDelete);

    const restoredListingRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${dupListing.id}`,
      headers: authHeaders
    });
    expect(restoredListingRes.statusCode).toBe(200);
    expect(restoredListingRes.json().displayName).toBe("PH Shopee Copy Draft");

    // GC Reference Protection: soft-delete an asset referenced by PH Shopee's carousel,
    // run forced GC, and verify the underlying file is protected (NOT deleted)
    const referencedAsset = carouselAssets[2];
    const softDelAssetRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers: authHeaders,
      payload: { assetIds: [referencedAsset.id], action: "soft_delete" }
    });
    expect(softDelAssetRes.statusCode).toBe(200);

    const gcRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/gc",
      headers: authHeaders,
      payload: { forceIgnoreRetention: true }
    });
    expect(gcRes.statusCode).toBe(202);
    const gcJob = await waitForJob(runtime, authHeaders, gcRes.json().job.id);
    expect(gcJob.status).toBe("succeeded");

    // File row for referencedAsset's current version must still exist because asset_set_items references it
    const fileCheck = runtime.db.raw
      .prepare(
        `SELECT f.id FROM asset_versions av JOIN files f ON f.id = av.file_id WHERE av.id = ?`
      )
      .get(referencedAsset.currentVersionId) as { id: string } | undefined;
    expect(fileCheck).toBeDefined();

    // A SKU sync must only cascade image references the caller has confirmed.
    const listingUrl = `/api/v1/listings/${listingPhShopee.id}`;
    const keptSkus = phShopeeDetail.skus.slice(1);
    const keptBindings = keptSkus.map(({ skuId, channelCode, displayName }: typeof phListingSku1) => ({
      skuId, channelCode, displayName
    }));
    const syncBindings = (expectedRemovedSkuImageIds?: string[]) => runtime.app.inject({
      method: "PUT",
      url: `${listingUrl}/skus`,
      headers: authHeaders,
      payload: { items: keptBindings, expectedRemovedSkuImageIds }
    });
    const syncBindingsWithDetailReadCount = async (expectedImageIds: string[], expectedReads: number) => {
      const prepare = vi.spyOn(runtime.db.raw, "prepare");
      try {
        const response = await syncBindings(expectedImageIds);
        const queries = prepare.mock.calls.map(([sql]) => sql);
        expect(queries.filter((sql) => sql.includes("AS pdp_content_json"))).toHaveLength(expectedReads);
        expect(queries.filter((sql) => sql.includes("AS sku_attributes_json"))).toHaveLength(expectedReads);
        return response;
      } finally {
        prepare.mockRestore();
      }
    };
    const wasRemovedSkuImage = (item: { listingSkuId: string }) => item.listingSkuId === phListingSku0.id;
    const staleImageId = skuSet1.json().sets.sku.items.find(wasRemovedSkuImage).id;
    const currentImageId = skuItems.find(wasRemovedSkuImage).id;
    expect(staleImageId).not.toBe(currentImageId);
    const countSyncEvents = () => runtime.db.raw.prepare(
      "SELECT COUNT(*) AS count FROM activity_events WHERE action = 'listing.skus.sync' AND object_id = ?"
    ).get(listingPhShopee.id);
    const eventsBeforeConflict = countSyncEvents();

    for (const expected of [[], [staleImageId], [currentImageId, staleImageId], [currentImageId, currentImageId]]) {
      const conflict = await syncBindingsWithDetailReadCount(expected, 0);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe("CONFLICT");
    }
    const afterConflict = await runtime.app.inject({ method: "GET", url: listingUrl, headers: authHeaders });
    expect(afterConflict.json().skus).toEqual(phShopeeDetail.skus);
    const setsAfterConflict = await runtime.app.inject({
      method: "GET", url: `${listingUrl}/asset-sets`, headers: authHeaders
    });
    expect(setsAfterConflict.json().sets.sku.items).toEqual(skuItems);
    expect(countSyncEvents()).toEqual(eventsBeforeConflict);

    const updateImages = (
      items: Array<{ assetVersionId: string; listingSkuId: string }>,
      expectedItemIds: string[]
    ) => runtime.app.inject({
      method: "PUT",
      url: `${listingUrl}/asset-sets/sku`,
      headers: authHeaders,
      payload: { items, expectedItemIds }
    });
    const imageIds = skuItems.map(({ id }: { id: string }) => id);
    const imageInputs = skuItems.map(({ assetVersionId, listingSkuId }: {
      assetVersionId: string;
      listingSkuId: string;
    }) => ({ assetVersionId, listingSkuId }));
    const reorderedImages = await updateImages([...imageInputs].reverse(), imageIds);
    expect(reorderedImages.statusCode).toBe(200);
    const reorderedIds = [...imageIds].reverse();
    expect(reorderedImages.json().sets.sku.items.map(({ id }: { id: string }) => id)).toEqual(reorderedIds);
    expect((await updateImages(imageInputs, imageIds)).statusCode).toBe(409);

    const retainedImageEdit = await updateImages([
      { assetVersionId: carouselAssets[0].currentVersionId, listingSkuId: phListingSku1.id },
      { assetVersionId: firstAssetV2Id, listingSkuId: phListingSku0.id }
    ], reorderedIds);
    expect(retainedImageEdit.statusCode).toBe(200);
    const [retainedImage] = retainedImageEdit.json().sets.sku.items;
    const confirmedUnbind = await syncBindingsWithDetailReadCount([currentImageId], 1);
    expect(confirmedUnbind.statusCode).toBe(200);
    expect(confirmedUnbind.json().skus.map(({ id }: typeof phListingSku1) => id)).toEqual(
      keptSkus.map(({ id }: typeof phListingSku1) => id)
    );
    expect((await runtime.app.inject({
      method: "GET", url: `${listingUrl}/asset-sets`, headers: authHeaders
    })).json().sets.sku.items).toEqual([retainedImage]);
    expect((await syncBindings([])).statusCode).toBe(200);

    const legacyUnbind = await runtime.app.inject({
      method: "PUT", url: `${listingUrl}/skus`, headers: authHeaders, payload: { items: [] }
    });
    expect(legacyUnbind.statusCode).toBe(200);
    expect(legacyUnbind.json().skus).toEqual([]);
    expect((await runtime.app.inject({
      method: "GET", url: `${listingUrl}/asset-sets`, headers: authHeaders
    })).json().sets.sku.items).toEqual([]);
  });
});

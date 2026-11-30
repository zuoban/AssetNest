import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import sharp from "sharp";
import yauzl from "yauzl";
import yazl from "yazl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { openDatabase } from "../../src/server/db/database.js";
import { getCurrentSchemaVersion, getDefaultMigrationsDir, runMigrations } from "../../src/server/db/migrator.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { JobCancelledError } from "../../src/server/modules/jobs/worker.js";
import { buildStandardOpenExportStream } from "../../src/server/modules/releases/exporter.js";
import type { ReleaseSnapshotData } from "../../src/server/modules/releases/service.js";
import { DEFAULT_TEMPLATE_RULES } from "../../src/server/modules/releases/templates.js";
import * as activity from "../../src/server/modules/system/activity.js";
import { executeGcJob } from "../../src/server/modules/trash/gc.js";
import { buildOriginalObjectKey } from "../../src/server/storage/types.js";
import type {
  BackupRecord,
  ExportRecord,
  ExportTemplateRecord,
  JobRecord,
  ListingAssetSetsResponse,
  ListingDetail,
  ListingPdpResponse,
  ListingValidationResult,
  PaginatedResponse,
  ProductDetail,
  ReleaseDetail,
  StoreRecord
} from "../../src/shared/types.js";
import {
  startTestS3Server,
  type TestS3Server
} from "../helpers/remote-storage-servers.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];
const remoteCleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "assetnest-m4-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return "";
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return first ? first.split(";")[0] ?? "" : "";
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function buildMultipartPayload(
  parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  >
): { body: Buffer; contentType: string } {
  const boundary = `----AssetNestM4Test${crypto.randomUUID().replace(/-/g, "")}`;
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

async function makePng(r: number, g: number, b: number, width = 800, height = 800): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } }
  })
    .png()
    .toBuffer();
}

async function readZipEntries(zipBuffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error("Failed to open zip"));
        return;
      }
      const entries = new Map<string, Buffer>();
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (entry.fileName.endsWith("/")) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            reject(streamErr ?? new Error("Failed to read zip entry"));
            return;
          }
          const chunks: Buffer[] = [];
          readStream.on("data", (chunk: Buffer) => chunks.push(chunk));
          readStream.on("error", reject);
          readStream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zipfile.readEntry();
          });
        });
      });
      zipfile.on("end", () => resolve(entries));
      zipfile.on("error", reject);
    });
  });
}

async function buildZipBuffer(
  entries: Array<{ name: string; data: Buffer; mode?: number }>
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      zip.addBuffer(entry.data, entry.name, entry.mode ? { mode: entry.mode } : undefined);
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("error", reject);
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.end();
  });
}

async function waitForJob(
  runtime: AppRuntime,
  authHeaders: Record<string, string>,
  jobId: string,
  timeoutMs = 15000
): Promise<{ id: string; status: string; lastError: string | null; result: Record<string, unknown> | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${jobId}`,
      headers: authHeaders
    });
    expect(res.statusCode).toBe(200);
    const job = res.json();
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return job;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function bootApp(options?: {
  s3Server?: TestS3Server;
  maxFileSizeMb?: number;
  startWorker?: boolean;
  extraLocalStorageIds?: string[];
  workerRetryBaseDelayMs?: number;
}) {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const configPath = path.join(dir, "config.yaml");

  const s3Block = options?.s3Server
    ? `
    s3_main:
      type: s3
      name: 测试 S3 存储
      endpoint: ${options.s3Server.endpoint}
      region: us-east-1
      bucket: ${options.s3Server.bucket}
      prefix: assetnest/
      accessKeyId: \${TEST_S3_AK}
      secretAccessKey: \${TEST_S3_SK}
      forcePathStyle: true`
    : "";

  const extraStorageBlock = options?.extraLocalStorageIds?.map((id) => `
    ${id}:
      type: local
      root: ./data/storage-${id}
      enabled: ${id !== "disabled"}`).join("") ?? "";

  const uploadsBlock = options?.maxFileSizeMb
    ? `
uploads:
  maxFileSizeMB: ${options.maxFileSizeMb}`
    : "";

  const yaml = `
storage:
  default: local
  providers:
    local:
      type: local
      name: 本地存储
      root: ./data/storage${s3Block}${extraStorageBlock}${uploadsBlock}
`;
  fs.writeFileSync(configPath, yaml, "utf8");

  const env: Record<string, string> = { ASSETNEST_DATA_DIR: dataDir, ASSETNEST_ACCESS_CODE: "test-access-code" };
  if (options?.s3Server) {
    env.TEST_S3_AK = options.s3Server.accessKeyId;
    env.TEST_S3_SK = options.s3Server.secretAccessKey;
  }

  const config = loadConfig({ cwd: dir, configPath, env });
  const runtime = await createApp({
    config, logger: false, startWorker: false, workerRetryBaseDelayMs: options?.workerRetryBaseDelayMs
  });
  runtimes.push(runtime);

  if (options?.startWorker !== false) {
    runtime.worker.start();
  }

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

async function uploadAsset(
  runtime: AppRuntime,
  authHeaders: Record<string, string>,
  opts: {
    filename: string;
    data: Buffer;
    contentType?: string;
    productId?: string;
    storageId?: string;
  }
): Promise<{ id: string; currentVersionId: string; sha256: string }> {
  const parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  > = [];
  if (opts.productId) parts.push({ name: "productId", value: opts.productId });
  if (opts.storageId) parts.push({ name: "storageId", value: opts.storageId });
  parts.push({
    name: "file",
    filename: opts.filename,
    contentType: opts.contentType ?? "image/png",
    data: opts.data
  });

  const mp = buildMultipartPayload(parts);
  const res = await runtime.app.inject({
    method: "POST",
    url: "/api/v1/assets/upload",
    headers: { ...authHeaders, "content-type": mp.contentType },
    payload: mp.body
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  const created = body.items[0];

  return {
    id: created.id,
    currentVersionId: created.currentVersionId,
    sha256: sha256Hex(opts.data)
  };
}

async function expectDownloadToCloseOnDisconnect(
  runtime: AppRuntime,
  authHeaders: Record<string, string>,
  url: string,
  zipPath: string
): Promise<void> {
  const { app } = runtime;
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const controller = new AbortController();
  const originalOpen = fsp.open;
  let fileStream: fs.ReadStream | undefined;
  const open = vi.spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await originalOpen(file, flags, mode);
    if (file === zipPath) {
      const createReadStream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
        const stream = createReadStream({ ...options, highWaterMark: 1 });
        // Read the first byte from disk and keep the response open until the client disconnects.
        const read = stream._read.bind(stream);
        vi.spyOn(stream, "_read").mockImplementation(() => {}).mockImplementationOnce(read);
        fileStream = stream;
        return stream;
      });
    }
    return handle;
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    const response = await fetch(address + url, {
      headers: authHeaders,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    });
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeGreaterThan(1);
    reader = response.body!.getReader();
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(0x50) });
    expect(fileStream?.destroyed).toBe(false);

    controller.abort();

    await vi.waitFor(() => {
      expect(fileStream?.destroyed).toBe(true);
      expect(fileStream?.closed).toBe(true);
    });
    const health = await fetch(address + "/healthz", { signal: AbortSignal.timeout(5000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", dbReady: true });
  } finally {
    controller.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    fileStream?.destroy();
    open.mockRestore();
  }
}

async function downloadWithMissingFile(
  runtime: AppRuntime,
  authHeaders: Record<string, string>,
  url: string,
  zipPath: string
) {
  const originalOpen = fsp.open;
  const open = vi.spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
    if (file === zipPath) await fsp.unlink(zipPath);
    return originalOpen(file, flags, mode);
  });
  try {
    const response = await runtime.app.inject({ url, headers: authHeaders });
    expect(open).toHaveBeenCalledWith(zipPath, "r");
    return response;
  } finally {
    open.mockRestore();
  }
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => {});
  }
  while (remoteCleanups.length > 0) {
    const fn = remoteCleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M4 API integration (Templates, Preflight, Immutable Releases, ZIP Export, Restore, Security)", () => {
  it("AC-07: manages versioned templates, blocks formal release on blockers, allows explicit draft package, exports verified 9+3+1+PDP ZIP, enforces immutability, restores draft, and exports open standard ZIP", async () => {
    const { runtime, authHeaders } = await bootApp();

    // 1. Seeded templates exist & CRUD + version auto-increment works
    const listTplRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/export-templates",
      headers: authHeaders
    });
    expect(listTplRes.statusCode).toBe(200);
    const seededTemplates = listTplRes.json().items as Array<{ id: string; platform: string; market: string }>;
    expect(seededTemplates.length).toBeGreaterThanOrEqual(3);
    for (const template of listTplRes.json().items) {
      expect(template.rules).not.toHaveProperty("review");
    }

    const createTplRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/export-templates",
      headers: authHeaders,
      payload: {
        name: "Shopee TH 自定义测试模板",
        platform: "shopee",
        market: "TH",
        isDefault: true,
        rules: {
          folders: {
            carousel: "01_Carousel",
            sku: "02_SKU",
            detail: "03_Detail",
            video: "04_Video",
            pdp: "05_PDP"
          },
          carousel: {
            minCount: 1,
            targetCount: 9,
            maxCount: 9,
            aspectRatio: "1:1",
            aspectTolerance: 0.05,
            minWidth: 600,
            minHeight: 600,
            maxFileSizeMB: 5,
            allowedExts: ["png", "jpg", "jpeg", "webp"]
          },
          detail: {
            minCount: 1,
            maxCount: 20,
            aspectRatio: "",
            aspectTolerance: 0.2,
            minWidth: 600,
            minHeight: 600,
            maxFileSizeMB: 5,
            allowedExts: ["png", "jpg", "jpeg", "webp"]
          },
          sku: {
            required: true,
            minWidth: 600,
            minHeight: 600,
            maxFileSizeMB: 5,
            allowedExts: ["png", "jpg", "jpeg", "webp"]
          },
          video: {
            maxCount: 1,
            maxFileSizeMB: 50,
            allowedExts: ["mp4"]
          },
          pdp: {
            maxTitleCodePoints: 60,
            requiredFields: ["title", "description"]
          },
          naming: {
            carouselPrefix: "carousel",
            mainImageName: "main",
            detailPrefix: "detail",
            videoPrefix: "video"
          }
        }
      }
    });
    expect(createTplRes.statusCode).toBe(201);
    const tpl = createTplRes.json();
    expect(tpl.version).toBe(1);

    const patchTplRes = await runtime.app.inject({
      method: "PATCH",
      url: `/api/v1/export-templates/${tpl.id}`,
      headers: authHeaders,
      payload: { name: "Shopee TH 自定义测试模板 v2" }
    });
    expect(patchTplRes.statusCode).toBe(200);
    expect(patchTplRes.json().version).toBe(2);

    // Simulate a persisted template from before image review was removed.
    runtime.db.raw
      .prepare("UPDATE export_templates SET rules_json = json_set(rules_json, '$.review', json(?)) WHERE id = ?")
      .run(JSON.stringify({ requireApprovedForFormal: true }), tpl.id);

    // 2. Create Store, Product, 3 SKUs, and Listing
    const storeRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/stores",
      headers: authHeaders,
      payload: { name: "Shopee 泰国旗舰店", platform: "shopee", market: "TH", defaultLanguage: "th" }
    });
    expect(storeRes.statusCode).toBe(201);
    const store = storeRes.json();

    const shippingAttributes = { weightG: 215.5, packageLengthCm: 18.25, packageWidthCm: 10, packageHeightCm: 4.5 };
    const prodRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: authHeaders,
      payload: {
        ...shippingAttributes,
        spu: "SPU-M4-001",
        nameZh: "无线降噪耳机",
        category: "Audio",
        status: "active",
        specs: [{ specKey: "Battery", specValue: "35", unit: "h" }]
      }
    });
    expect(prodRes.statusCode).toBe(201);
    const product = prodRes.json();

    const skuCodes = ["BLK-1", "WHT-1", "RED-1"];
    const skus: Array<{ id: string; code: string }> = [];
    for (const skuCode of skuCodes) {
      const sRes = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/products/${product.id}/skus`,
        headers: authHeaders,
        payload: { code: skuCode, name: `颜色 ${skuCode}`, attributes: { color: skuCode } }
      });
      expect(sRes.statusCode).toBe(201);
      skus.push(sRes.json());
    }

    const listingRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/listings",
      headers: authHeaders,
      payload: {
        productId: product.id,
        storeId: store.id,
        language: "th",
        displayName: "Shopee TH 首发版",
        skuIds: skus.map((s) => s.id)
      }
    });
    expect(listingRes.statusCode).toBe(201);
    const listing = listingRes.json();
    const listingSkus = listing.skus as Array<{ id: string; skuCode: string }>;
    expect(listingSkus.length).toBe(3);

    // 3. An incomplete listing still fails SKU, detail, and PDP checks.
    const firstCarouselImage = await uploadAsset(runtime, authHeaders, {
      filename: "first-carousel.png",
      data: await makePng(10, 20, 30, 800, 800),
      productId: product.id
    });

    const setAddCarouselRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: { items: [{ assetVersionId: firstCarouselImage.currentVersionId }], expectedItemIds: [] }
    });
    expect(setAddCarouselRes.statusCode).toBe(200);

    const staleSetRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: { items: [], expectedItemIds: [] }
    });
    expect(staleSetRes.statusCode).toBe(409);

    const readStoredPdpDraft = () => runtime.db.raw
      .prepare("SELECT * FROM listing_pdp_drafts WHERE listing_id = ?")
      .get(listing.id);
    runtime.db.raw.prepare("DELETE FROM listing_pdp_drafts WHERE listing_id = ?").run(listing.id);
    expect(readStoredPdpDraft()).toBeUndefined();

    const valBlockedRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listing.id}/validate`,
      headers: authHeaders,
      payload: { templateId: tpl.id }
    });
    expect(valBlockedRes.statusCode).toBe(200);
    const initializedDraft = readStoredPdpDraft();
    expect(initializedDraft).toMatchObject({ language: "th", revision: 1, based_on_version_id: null });
    const valBlocked = valBlockedRes.json();
    expect(valBlocked.canCreateFormalRelease).toBe(false);
    const blockerCodes = valBlocked.blockers.map((b: { code: string }) => b.code);
    const warningCodes = valBlocked.warnings.map((w: { code: string }) => w.code);
    expect(valBlocked.blockers).toEqual(expect.arrayContaining([
      ...listingSkus.map((sku) => expect.objectContaining({
        code: "SKU_IMAGE_MISSING",
        targetKind: "sku",
        targetId: sku.id
      }))
    ]));
    expect(blockerCodes).toContain("DETAIL_COUNT_TOO_LOW");
    expect(blockerCodes).toContain("PDP_REQUIRED_FIELD_MISSING");
    expect(warningCodes).toContain("CAROUSEL_BELOW_TARGET");

    // Formal release must be blocked with 409
    const blockedReleaseRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listing.id}/releases`,
      headers: authHeaders,
      payload: { templateId: tpl.id, isDraftPackage: false, note: "should fail" }
    });
    expect(blockedReleaseRes.statusCode).toBe(409);
    expect(readStoredPdpDraft()).toEqual(initializedDraft);

    // Explicit draft package must succeed & export ZIP containing DRAFT_NOTICE.txt
    const draftReleaseRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listing.id}/releases`,
      headers: authHeaders,
      payload: { templateId: tpl.id, isDraftPackage: true, note: "内部草稿包" }
    });
    expect(draftReleaseRes.statusCode).toBe(201);
    const draftRelease = draftReleaseRes.json();
    expect(draftRelease.isDraftPackage).toBe(true);

    const draftExportRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${draftRelease.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    expect(draftExportRes.statusCode).toBe(202);
    const draftJob = await waitForJob(runtime, authHeaders, draftExportRes.json().job.id);
    expect(draftJob.status).toBe("succeeded");

    const draftZipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/exports/${draftExportRes.json().exportRecord.id}/download`,
      headers: authHeaders
    });
    expect(draftZipRes.statusCode).toBe(200);
    const draftEntries = await readZipEntries(draftZipRes.rawPayload);
    expect(draftEntries.has("DRAFT_NOTICE.txt")).toBe(true);
    const draftManifest = JSON.parse(draftEntries.get("manifest.json")!.toString("utf8"));
    expect(draftManifest.isDraftPackage).toBe(true);

    // 4. Prepare complete valid 9 carousel + 3 SKU + 1 detail + Thai/EN PDP for formal Release
    const carouselAssets: Array<{ id: string; currentVersionId: string; sha256: string }> = [];
    for (let i = 1; i <= 9; i++) {
      const asset = await uploadAsset(runtime, authHeaders, {
        filename: `carousel-0${i}.png`,
        data: await makePng(20 * i, 40, 200 - i * 10, 800, 800),
        productId: product.id
      });
      carouselAssets.push(asset);
    }

    // Legacy review statuses remain in storage but do not affect formal release validation.
    const setLegacyReviewStatus = runtime.db.raw.prepare(
      "UPDATE asset_versions SET review_status = ?, review_note = ? WHERE id = ?"
    );
    setLegacyReviewStatus.run("pending", "legacy pending", carouselAssets[0]!.currentVersionId);
    setLegacyReviewStatus.run("rejected", "legacy rejection", carouselAssets[1]!.currentVersionId);

    const addCarouselRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: {
        items: carouselAssets.map((a) => ({ assetVersionId: a.currentVersionId }))
      }
    });
    expect(addCarouselRes.statusCode).toBe(200);
    const rejectedItem = addCarouselRes.json().sets.carousel.items.find(
      (item: { assetVersionId: string }) => item.assetVersionId === carouselAssets[1]!.currentVersionId
    );
    expect(rejectedItem).toBeDefined();
    expect(rejectedItem).not.toHaveProperty("reviewStatus");
    expect(rejectedItem).not.toHaveProperty("reviewNote");

    const skuSetItems: Array<{ assetVersionId: string; listingSkuId: string }> = [];
    for (let i = 0; i < listingSkus.length; i++) {
      const ls = listingSkus[i]!;
      const asset = await uploadAsset(runtime, authHeaders, {
        filename: `sku-${ls.skuCode}.png`,
        data: await makePng(100 + i * 30, 120, 80, 800, 800),
        productId: product.id
      });
      skuSetItems.push({ assetVersionId: asset.currentVersionId, listingSkuId: ls.id });
    }
    const bindRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/sku`,
      headers: authHeaders,
      payload: { items: skuSetItems }
    });
    expect(bindRes.statusCode).toBe(200);

    const detailAsset = await uploadAsset(runtime, authHeaders, {
      filename: "detail-banner.png",
      data: await makePng(50, 150, 180, 800, 1200),
      productId: product.id
    });
    const addDetailRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/detail`,
      headers: authHeaders,
      payload: { items: [{ assetVersionId: detailAsset.currentVersionId }] }
    });
    expect(addDetailRes.statusCode).toBe(200);

    // Save multilingual Thai + English PDP draft (title > 60 code points to trigger warning, not blocker)
    const thaiTitle =
      "หูฟังไร้สายตัดเสียงรบกวนระดับพรีเมียม รุ่นใหม่ล่าสุด 2026 ANC Pro Wireless Headphones";
    const thaiDesc = "รายละเอียดสินค้าภาษาไทย: แบตเตอรี่ใช้งานได้นาน 40 ชั่วโมง กันน้ำ IPX5 พร้อมประกันศูนย์ไทย 1 ปี";
    const savePdpRes = await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/pdp/draft`,
      headers: authHeaders,
      payload: {
        content: {
          title: thaiTitle,
          shortDescription: "Bluetooth 5.4 / ANC",
          bullets: ["ตัดเสียงรบกวน -48dB", "แบตอึด 40 ชม."],
          fullDescription: thaiDesc,
          specs: [
            { specKey: "Battery", specValue: "40", unit: "h" },
            { specKey: "WaterResistance", specValue: "IPX5", unit: "" }
          ],
          packageList: "Headphones x1, USB-C Cable x1",
          usageInstructions: "Press and hold 3s to pair",
          seoKeywords: "หูฟังไร้สาย, wireless headphones",
          notes: "V1 formal release copy"
        }
      }
    });
    expect(savePdpRes.statusCode).toBe(200);

    const getPdp = async () => {
      const response = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/listings/${listing.id}/pdp`,
        headers: authHeaders
      });
      expect(response.statusCode).toBe(200);
      return response.json<ListingPdpResponse>();
    };
    const currentPdp = await getPdp();
    expect(currentPdp.draft.content.title).toBe(thaiTitle);
    expect(currentPdp.versions).toHaveLength(1);
    expect(currentPdp.versions[0]).toMatchObject({
      id: draftRelease.pdpVersionId,
      content: { title: "" }
    });

    expect(currentPdp.specDiff).toEqual([
      {
        specKey: "Battery",
        kind: "changed_in_product",
        productValue: "35",
        productUnit: "h",
        pdpValue: "40",
        pdpUnit: "h"
      },
      { specKey: "WaterResistance", kind: "only_in_pdp", pdpValue: "IPX5", pdpUnit: "" }
    ]);

    const latestVersionRead = /\bFROM pdp_versions WHERE listing_id = \? ORDER BY version_no DESC LIMIT 1$/i;
    const maxVersionRead = /\bMAX\(version_no\).*\bFROM pdp_versions WHERE listing_id = \?$/i;
    const summaryCount = /\bCOUNT\s*\([^)]*\)\s+FROM\s+(?:listing_skus|asset_set_items|pdp_versions)\b/i;
    const summaryPdpJoin = /\b\w+\.content_json\b.*\bJOIN\s+listing_pdp_drafts\b/i;
    const postWithPdpSql = async (endpoint: "validate" | "releases", payload: object) => {
      const prepare = vi.spyOn(runtime.db.raw, "prepare");
      try {
        const response = await runtime.app.inject({
          method: "POST",
          url: `/api/v1/listings/${listing.id}/${endpoint}`,
          headers: authHeaders,
          payload
        });
        const statements = prepare.mock.calls.map(([sql]) => sql.trim().replace(/\s+/g, " "));
        expect.soft(statements.filter((sql) => summaryCount.test(sql) || summaryPdpJoin.test(sql)), endpoint)
          .toEqual([]);
        const versionReads = statements.filter((sql) => /\b(?:FROM|JOIN) pdp_versions\b/i.test(sql));
        return { response, versionReads };
      } finally {
        prepare.mockRestore();
      }
    };

    const savedDraft = readStoredPdpDraft();
    const preflight = await postWithPdpSql("validate", { templateId: tpl.id });
    expect(preflight.response.statusCode).toBe(200);
    expect(preflight.versionReads).toEqual([]);
    expect(readStoredPdpDraft()).toEqual(savedDraft);
    const valClean = preflight.response.json<ListingValidationResult>();
    expect(valClean.canCreateFormalRelease).toBe(true);
    expect(valClean.blockers).toHaveLength(0);
    expect(valClean.warnings.map(({ code }) => code)).toContain("PDP_TITLE_TOO_LONG");
    expect(valClean.warnings.find(({ code }) => code === "PDP_SPEC_DIFF")?.message).toContain("存在 2 处差异");

    // 5. Create Formal Release & Export ZIP
    const publication = await postWithPdpSql("releases", {
      templateId: tpl.id, isDraftPackage: false, note: "双11泰国正式发布版"
    });
    const formalReleaseRes = publication.response;
    expect(formalReleaseRes.statusCode).toBe(201);
    expect(publication.versionReads).toHaveLength(2);
    expect(publication.versionReads).toEqual(expect.arrayContaining([
      expect.stringMatching(latestVersionRead),
      expect.stringMatching(maxVersionRead)
    ]));
    const formalRelease = formalReleaseRes.json<ReleaseDetail & { snapshot: ReleaseSnapshotData }>();
    expect(formalRelease.isDraftPackage).toBe(false);
    expect(formalRelease.snapshot.listing.shippingAttributes).toEqual(shippingAttributes);
    expect(formalRelease.snapshot.skus.map(({ listingSkuId }) => listingSkuId)).toEqual(
      listingSkus.map(({ id }) => id)
    );
    expect(formalRelease.pdpVersionId).toBeTruthy();
    expect(formalRelease.pdpVersionId).not.toBe(draftRelease.pdpVersionId);
    expect(formalRelease.snapshot.pdp).toMatchObject({
      versionId: formalRelease.pdpVersionId,
      content: currentPdp.draft.content
    });
    expect(formalRelease.snapshot.template.rules).not.toHaveProperty("review");
    expect(formalRelease.assets).toHaveLength(13); // 9 carousel + 3 SKU + 1 detail

    const listingDetailRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${listing.id}`,
      headers: authHeaders
    });
    expect(listingDetailRes.statusCode).toBe(200);
    expect(listingDetailRes.json<ListingDetail>()).toMatchObject({
      skuCount: 3,
      carouselCount: 9,
      detailCount: 1,
      skuImageCount: 3,
      videoCount: 0,
      pdpVersionCount: 2,
      pdpTitle: thaiTitle,
      shippingAttributes
    });

    const publishedPdp = await getPdp();
    expect(publishedPdp.versions.map(({ id, versionNo }) => ({ id, versionNo }))).toEqual([
      { id: formalRelease.pdpVersionId, versionNo: 2 },
      { id: draftRelease.pdpVersionId, versionNo: 1 }
    ]);

    const updateProductRes = await runtime.app.inject({
      method: "PATCH", url: `/api/v1/products/${product.id}`, headers: authHeaders,
      payload: { weightG: 230, packageHeightCm: null }
    });
    expect(updateProductRes.statusCode).toBe(200);
    const updatedListing = await runtime.app.inject({
      method: "GET", url: `/api/v1/listings/${listing.id}`, headers: authHeaders
    });
    expect(updatedListing.json<ListingDetail>().shippingAttributes).toEqual({
      ...shippingAttributes, weightG: 230, packageHeightCm: null
    });

    const formalExportRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${formalRelease.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    expect(formalExportRes.statusCode).toBe(202);
    const formalJob = await waitForJob(runtime, authHeaders, formalExportRes.json().job.id);
    expect(formalJob.status).toBe("succeeded");

    const formalZipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/exports/${formalExportRes.json().exportRecord.id}/download`,
      headers: authHeaders
    });
    expect(formalZipRes.statusCode).toBe(200);
    const entries = await readZipEntries(formalZipRes.rawPayload);
    expect(entries.has("DRAFT_NOTICE.txt")).toBe(false);
    expect(entries.has("manifest.json")).toBe(true);
    expect(entries.has("05_PDP/Title.txt")).toBe(true);
    expect(entries.has("05_PDP/Description.txt")).toBe(true);
    expect(entries.has("05_PDP/Specifications.json")).toBe(true);
    expect(entries.has("05_PDP/PDP_Full.json")).toBe(true);

    // Verify directory layout, ordering, UTF-8 text, SHA-256 of every file, and no secret/server path leaks
    const entryNames = Array.from(entries.keys());
    const carouselPaths = entryNames.filter((n) => n.startsWith("01_Carousel/")).sort();
    const skuPaths = entryNames.filter((n) => n.startsWith("02_SKU/")).sort();
    const detailPaths = entryNames.filter((n) => n.startsWith("03_Detail/")).sort();
    expect(carouselPaths).toHaveLength(9);
    expect(skuPaths).toHaveLength(3);
    expect(detailPaths).toHaveLength(1);
    expect(carouselPaths).toContain("01_Carousel/main.png");
    expect(carouselPaths.some((p) => p.startsWith("01_Carousel/02_"))).toBe(true);
    expect(carouselPaths.some((p) => p.startsWith("01_Carousel/09_"))).toBe(true);

    const titleTxt = entries.get("05_PDP/Title.txt")!.toString("utf8");
    const descTxt = entries.get("05_PDP/Description.txt")!.toString("utf8");
    const pdpJson = JSON.parse(entries.get("05_PDP/PDP_Full.json")!.toString("utf8"));
    expect(titleTxt).toContain(thaiTitle);
    expect(descTxt).toContain(thaiDesc);
    expect(pdpJson.content.title).toBe(thaiTitle);

    const manifestRaw = entries.get("manifest.json")!.toString("utf8");
    expect(manifestRaw).not.toContain("/tmp/");
    expect(manifestRaw).not.toContain("/var/");
    expect(manifestRaw).not.toContain("secretAccessKey");
    expect(manifestRaw).not.toContain("X-Amz-Signature");
    const manifest = JSON.parse(manifestRaw);
    expect(manifest.isDraftPackage).toBe(false);
    expect(manifest.product).toMatchObject(shippingAttributes);
    expect(manifest.assets).toHaveLength(13);

    const originalHashes = new Map<string, string>();
    for (const item of manifest.assets as Array<{ relativePath: string; sha256: string }>) {
      const buf = entries.get(item.relativePath);
      expect(buf).toBeDefined();
      const actualHash = sha256Hex(buf!);
      expect(actualHash).toBe(item.sha256);
      originalHashes.set(item.relativePath, actualHash);
    }

    // Insert a historical Release fixture with frozen review rules without changing any saved Release.
    const legacyReleaseId = crypto.randomUUID();
    const legacySnapshot = {
      ...formalRelease.snapshot,
      listing: { ...formalRelease.snapshot.listing },
      template: {
        ...formalRelease.snapshot.template,
        rules: { ...formalRelease.snapshot.template.rules, review: { requireApprovedForFormal: true } }
      }
    };
    delete legacySnapshot.listing.shippingAttributes;
    runtime.db.transaction(() => {
      runtime.db.raw.prepare(`
        INSERT INTO releases (
          id, listing_id, release_no, release_code, is_draft_package, template_id, template_version,
          pdp_version_id, validation_summary_json, immutable_snapshot_json, note, created_at
        )
        SELECT ?, listing_id, release_no + 1, ?, is_draft_package, template_id, template_version,
               pdp_version_id, validation_summary_json, ?, note, created_at
        FROM releases WHERE id = ?
      `).run(legacyReleaseId, `${formalRelease.releaseCode}-legacy`, JSON.stringify(legacySnapshot), formalRelease.id);
      runtime.db.raw.prepare(`
        INSERT INTO release_assets (
          id, release_id, asset_version_id, kind, listing_sku_code, position, export_relative_path, sha256, size_bytes
        )
        SELECT lower(hex(randomblob(16))), ?, asset_version_id, kind, listing_sku_code, position,
               export_relative_path, sha256, size_bytes
        FROM release_assets WHERE release_id = ?
      `).run(legacyReleaseId, formalRelease.id);
    });

    // 6. Changes to the live listing and asset version preserve the historical export's contents.
    await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/pdp/draft`,
      headers: authHeaders,
      payload: {
        content: {
          title: "MUTATED TITLE AFTER RELEASE",
          shortDescription: "",
          bullets: [],
          fullDescription: "MUTATED DESC",
          specs: [],
          packageList: "",
          usageInstructions: "",
          seoKeywords: "",
          notes: ""
        }
      }
    });

    const mpNewVer = buildMultipartPayload([
      { name: "changeNote", value: "Post-release v2" },
      { name: "setAsCurrent", value: "true" },
      {
        name: "file",
        filename: "carousel-01-v2.png",
        contentType: "image/png",
        data: await makePng(255, 0, 0, 800, 800)
      }
    ]);
    const newVerRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/assets/${carouselAssets[0]!.id}/versions`,
      headers: { ...authHeaders, "content-type": mpNewVer.contentType },
      payload: mpNewVer.body
    });
    expect(newVerRes.statusCode).toBe(201);

    const reExportRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${legacyReleaseId}/exports`,
      headers: authHeaders,
      payload: {}
    });
    expect(reExportRes.statusCode).toBe(202);
    const reJob = await waitForJob(runtime, authHeaders, reExportRes.json().job.id);
    expect(reJob.status).toBe("succeeded");

    const reZipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/exports/${reExportRes.json().exportRecord.id}/download`,
      headers: authHeaders
    });
    const reEntries = await readZipEntries(reZipRes.rawPayload);
    const legacyManifest = JSON.parse(reEntries.get("manifest.json")!.toString("utf8"));
    expect(legacyManifest.product).not.toHaveProperty("weightG");
    expect(reEntries.get("05_PDP/Title.txt")!.toString("utf8")).toContain(thaiTitle);
    expect(reEntries.get("05_PDP/Title.txt")!.toString("utf8")).not.toContain("MUTATED TITLE");
    for (const [expPath, expectedHash] of originalHashes.entries()) {
      expect(sha256Hex(reEntries.get(expPath)!)).toBe(expectedHash);
    }

    // 7. Database immutability triggers block UPDATE/DELETE on releases & release_assets
    expect(() =>
      runtime.db.raw
        .prepare("UPDATE releases SET note = 'hacked' WHERE id = ?")
        .run(formalRelease.id)
    ).toThrow(/immutable|cannot be (updated|deleted)/i);
    expect(() =>
      runtime.db.raw.prepare("DELETE FROM releases WHERE id = ?").run(formalRelease.id)
    ).toThrow(/immutable|cannot be (updated|deleted)/i);
    expect(() =>
      runtime.db.raw
        .prepare("DELETE FROM release_assets WHERE release_id = ?")
        .run(formalRelease.id)
    ).toThrow(/immutable|cannot be (updated|deleted)/i);

    // 8. Read the frozen historical snapshot and restore it as an independent draft.
    const legacyDetailRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/releases/${legacyReleaseId}`,
      headers: authHeaders
    });
    expect(legacyDetailRes.statusCode).toBe(200);
    expect(legacyDetailRes.json().snapshot).toEqual(legacySnapshot);

    const restoreDraftRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${legacyReleaseId}/restore-draft`,
      headers: authHeaders,
      payload: { displayName: "从 Release 恢复的新草稿" }
    });
    expect(restoreDraftRes.statusCode).toBe(201);
    const restoredDraft = restoreDraftRes.json();
    expect(restoredDraft.id).not.toBe(listing.id);
    expect(restoredDraft.status).toBe("draft");
    expect(restoredDraft.skus).toHaveLength(3);

    const restoredPdpRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${restoredDraft.id}/pdp`,
      headers: authHeaders
    });
    expect(restoredPdpRes.json().draft.content.title).toBe(thaiTitle);

    const restoredSetsRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/listings/${restoredDraft.id}/asset-sets`,
      headers: authHeaders
    });
    expect(restoredSetsRes.statusCode).toBe(200);
    expect(restoredSetsRes.json().sets.carousel.items.map((item: { assetVersionId: string }) => item.assetVersionId))
      .toEqual(carouselAssets.map((asset) => asset.currentVersionId));

    // 9. Standard Open Export ZIP (no vendor lock-in)
    const stdRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/export-standard",
      headers: authHeaders,
      payload: { productId: product.id, includeAllVersions: false }
    });
    expect(stdRes.statusCode).toBe(200);
    const stdEntries = await readZipEntries(stdRes.rawPayload);
    expect(stdEntries.has("manifest.json")).toBe(true);
    const stdManifest = JSON.parse(stdEntries.get("manifest.json")!.toString("utf8"));
    expect(stdManifest.fileCount).toBeGreaterThanOrEqual(13);
    for (const f of stdManifest.files as Array<{ relativePath: string; sha256: string }>) {
      expect(f).not.toHaveProperty("reviewStatus");
      expect(sha256Hex(stdEntries.get(f.relativePath)!)).toBe(f.sha256);
    }
  });

  it("cancels the active standard export read when an HTTP client disconnects", async () => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    const firstPng = await makePng(12, 34, 56, 32, 32);
    const first = await uploadAsset(runtime, authHeaders, { filename: "a-first.png", data: firstPng });
    const second = await uploadAsset(runtime, authHeaders, {
      filename: "b-second.png", data: await makePng(56, 34, 12, 32, 32)
    });
    const firstKey = buildOriginalObjectKey(first.sha256);
    const local = runtime.storageRegistry.require("local");
    const originalGet = local.get.bind(local);
    const stalledStream = new PassThrough();
    stalledStream.write(firstPng.subarray(0, 1));
    let signal: AbortSignal | undefined;
    const get = vi.spyOn(local, "get").mockImplementation(async (key, options) => {
      if (key !== firstKey) return originalGet(key, options);
      signal = options?.signal;
      return { stream: stalledStream, size: firstPng.length };
    });
    const abortController = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const address = await runtime.app.listen({ port: 0, host: "127.0.0.1" });
      const response = await fetch(`${address}/api/v1/assets/export-standard`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ assetIds: [first.id, second.id] }),
        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(5000)])
      });
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      expect(await reader.read()).toMatchObject({ done: false });
      await vi.waitFor(() => {
        expect(signal?.aborted).toBe(false);
        expect(stalledStream.readableLength).toBe(0);
        expect(stalledStream.destroyed).toBe(false);
      });

      abortController.abort();

      await vi.waitFor(() => {
        expect(signal?.aborted).toBe(true);
        expect(stalledStream.destroyed).toBe(true);
      });
      expect(get.mock.calls.map(([key]) => key)).toEqual([firstKey]);
    } finally {
      abortController.abort();
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      stalledStream.destroy();
      get.mockRestore();
      runtime.app.server.closeAllConnections();
      await runtime.close();
    }
  });

  it.each([
    { label: "a changed SHA-256", extraBytes: 0, expectedError: /actual sha=/ },
    { label: "an oversized object", extraBytes: 1, expectedError: /actual size=/ }
  ])("rejects a standard export with $label", async ({ extraBytes, expectedError }) => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    const png = await makePng(12, 34, 56, 32, 32);
    const asset = await uploadAsset(runtime, authHeaders, { filename: "integrity.png", data: png });
    const local = runtime.storageRegistry.require("local");
    const sourceStream = new PassThrough();
    const invalidData = Buffer.alloc(png.length + extraBytes);
    if (extraBytes > 0) {
      // Leave the source open to verify the size limit fails before EOF.
      sourceStream.write(invalidData);
    } else {
      sourceStream.end(invalidData);
    }
    const get = vi.spyOn(local, "get").mockResolvedValue({ stream: sourceStream, size: png.length });

    try {
      const { stream } = buildStandardOpenExportStream(runtime.db, runtime.storageRegistry, {
        assetIds: [asset.id],
        signal: AbortSignal.timeout(2000)
      });
      await expect(buffer(stream)).rejects.toThrow(expectedError);
      expect(sourceStream.destroyed).toBe(true);
    } finally {
      sourceStream.destroy();
      get.mockRestore();
    }
  });

  it("guards Release creation against PDP, asset set, SKU mapping, template, and listing changes during storage validation", async () => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    await runtime.worker.stop();
    async function request<T>(
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, status: number, payload?: object
    ): Promise<T> {
      const response = await runtime.app.inject({ method, url, headers: authHeaders, payload });
      expect(response.statusCode, response.body).toBe(status);
      return response.json<T>();
    }

    const store = await request<{ id: string }>("POST", "/api/v1/stores", 201, {
      name: "PDP Release Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await request<{ id: string }>("POST", "/api/v1/products", 201, {
      spu: "PDP-RELEASE", nameZh: "PDP 发布", status: "active"
    });
    const listing = await request<{ id: string }>("POST", "/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "PDP Release", language: "en"
    });
    const listingPath = `/api/v1/listings/${listing.id}`;
    const releasePath = `${listingPath}/releases`;
    const releasePayload = { isDraftPackage: true };
    const asset = await uploadAsset(runtime, authHeaders, {
      filename: "pdp-release.png", data: await makePng(12, 34, 56, 32, 32), productId: product.id
    });
    await request("PUT", `${listingPath}/asset-sets/carousel`, 200, {
      items: [{ assetVersionId: asset.currentVersionId }]
    });
    const skusPath = `/api/v1/products/${product.id}/skus`;
    const sku = await request<{ id: string }>("POST", skusPath, 201, {
      code: "RELEASE-SKU", name: "Release SKU"
    });
    const patchSku = (payload: object) => request("PATCH", `${skusPath}/${sku.id}`, 200, payload);
    const mapped = await request<ListingDetail>("PUT", `${listingPath}/skus`, 200, {
      items: [{ skuId: sku.id, channelCode: "RELEASE-SKU" }]
    });
    const secondAsset = await uploadAsset(runtime, authHeaders, {
      filename: "pdp-release-sku.png", data: await makePng(56, 34, 12, 32, 32), productId: product.id
    });
    const skuItems = [asset, secondAsset].map(({ currentVersionId }) => ({
      assetVersionId: currentVersionId, listingSkuId: mapped.skus[0]!.id
    }));
    const saveSkuImages = (items: typeof skuItems) => request<ListingAssetSetsResponse>(
      "PUT", `${listingPath}/asset-sets/sku`, 200, { items }
    );
    const originalSkuImages = (await saveSkuImages(skuItems)).sets.sku.items;
    const savePdp = (title: string) => request<ListingPdpResponse>(
      "PUT", `${listingPath}/pdp/draft`, 200, { content: { title } }
    );
    const originalPdp = await savePdp("Original PDP");

    const local = runtime.storageRegistry.require("local");
    const originalStat = local.stat.bind(local);
    const objectKey = buildOriginalObjectKey(asset.sha256);
    async function createWhileStatPaused(change: () => Promise<unknown>, templateId?: string) {
      let resumeStat!: () => void;
      const paused = new Promise<void>((resolve) => { resumeStat = resolve; });
      const stat = vi.spyOn(local, "stat").mockImplementation(async (key) => {
        if (key === objectKey) await paused;
        return originalStat(key);
      });
      const pending = runtime.app.inject({
        method: "POST", url: releasePath, headers: authHeaders, payload: { ...releasePayload, templateId }
      });
      try {
        await vi.waitFor(() => expect(stat).toHaveBeenCalledWith(objectKey), { timeout: 2000 });
        await change();
      } finally {
        resumeStat();
        stat.mockRestore();
        await pending;
      }
      return pending;
    }

    const conflict = await createWhileStatPaused(async () => {
      const saved = await savePdp("Revised PDP");
      expect(saved.draft.revision).toBe(originalPdp.draft.revision + 1);
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toMatchObject({ code: "CONFLICT", message: expect.stringContaining("重新检查") });
    expect(await request("GET", releasePath, 200)).toEqual({ items: [] });
    const currentPdp = await request<ListingPdpResponse>("GET", `${listingPath}/pdp`, 200);
    expect(currentPdp.versions).toEqual([]);
    expect(currentPdp.draft).toMatchObject({
      revision: originalPdp.draft.revision + 1,
      basedOnVersionId: originalPdp.draft.basedOnVersionId,
      content: { title: "Revised PDP" }
    });

    const readAssetSets = () => request<ListingAssetSetsResponse>("GET", `${listingPath}/asset-sets`, 200);
    async function expectReleaseConflict(message: string, change: () => Promise<unknown>) {
      const rejected = await createWhileStatPaused(change);
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().error).toEqual({ code: "CONFLICT", message });
      expect(await request("GET", releasePath, 200)).toEqual({ items: [] });
      expect(await request<ListingPdpResponse>("GET", `${listingPath}/pdp`, 200)).toEqual(currentPdp);
    }

    const assetConflict = "素材组在发布检查期间发生变化，请检查素材组后再创建 Release";
    const assetPath = `/api/v1/assets/${asset.id}`;
    const renamedAsset = "Renamed carousel asset";
    await expectReleaseConflict(assetConflict, () => request("PATCH", assetPath, 200, { name: renamedAsset }));

    const reorderedSkuItems = [...skuItems].reverse();
    await expectReleaseConflict(assetConflict, async () => {
      const reordered = (await saveSkuImages(reorderedSkuItems)).sets.sku.items;
      expect(reordered.map(({ id }) => id)).toEqual(originalSkuImages.map(({ id }) => id).reverse());
    });

    const beforeDelete = await readAssetSets();
    await expectReleaseConflict(assetConflict, async () => {
      await request("POST", "/api/v1/assets/batch", 200, { assetIds: [secondAsset.id], action: "soft_delete" });
      expect((await readAssetSets()).sets.sku.items).toEqual(
        beforeDelete.sets.sku.items.map((item) =>
          item.assetVersionId === secondAsset.currentVersionId ? { ...item, assetDeleted: true } : item
        )
      );
    });

    const skuConflict = "SKU 映射在发布检查期间发生变化，请检查 SKU 映射后再创建 Release";
    const mapping = { skuId: sku.id, channelCode: "CHANNEL-REVISED", displayName: "Channel SKU" };
    const productSku = { code: "PRODUCT-REVISED", name: "Product SKU" };
    const readSkuImageRefs = async () => (await readAssetSets()).sets.sku.items.map(
      ({ id, assetVersionId, listingSkuId }) => ({ id, assetVersionId, listingSkuId })
    );
    const skuImageRefs = await readSkuImageRefs();
    for (const change of [
      () => request("PUT", `${listingPath}/skus`, 200, { items: [mapping] }),
      () => patchSku(productSku)
    ]) {
      await expectReleaseConflict(skuConflict, async () => {
        await change();
        expect(await readSkuImageRefs()).toEqual(skuImageRefs);
      });
    }

    const listingConflict = "上架链接信息在发布检查期间发生变化，请重新检查后再创建 Release";
    const listingChanges = { displayName: "Revised Listing", externalId: "REVISED-ID" };
    const productChanges = { nameZh: "更新后的商品名", nameEn: "Revised Product" };
    const storeChanges = { name: "Revised Store" };
    for (const change of [
      () => request("PATCH", listingPath, 200, listingChanges),
      () => request("PATCH", `/api/v1/products/${product.id}`, 200, productChanges),
      () => request("PATCH", `/api/v1/stores/${store.id}`, 200, storeChanges)
    ]) {
      await expectReleaseConflict(listingConflict, change);
    }

    const retryResponse = await createWhileStatPaused(async () => {
      await request("PATCH", assetPath, 200, { notes: "Updated during storage validation" });
      await request("PATCH", listingPath, 200, { status: "ready" });
      await patchSku({ attributes: { color: "blue" }, status: "inactive" });
      const refresh = runtime.db.raw.prepare("UPDATE asset_sets SET updated_at = ? WHERE id = ?");
      expect(refresh.run("2000-01-01T00:00:00.000Z", beforeDelete.sets.detail.id).changes).toBe(1);
    });
    expect(retryResponse.statusCode, retryResponse.body).toBe(201);
    const retried = retryResponse.json<ReleaseDetail>();
    expect(retried.snapshot.assets).toContainEqual(expect.objectContaining({
      kind: "carousel", assetVersionId: asset.currentVersionId, assetName: renamedAsset
    }));
    expect(retried.snapshot.listing).toMatchObject({
      ...listingChanges, productNameZh: productChanges.nameZh, productNameEn: productChanges.nameEn,
      storeName: storeChanges.name
    });
    expect(retried.snapshot.skus).toEqual([{
      listingSkuId: mapped.skus[0]!.id, ...mapping, skuCode: productSku.code, skuName: productSku.name, position: 0
    }]);
    const frozenSkuImages = retried.assets.filter(({ kind }) => kind === "sku");
    expect(frozenSkuImages.map(({ assetVersionId }) => assetVersionId))
      .toEqual(reorderedSkuItems.map(({ assetVersionId }) => assetVersionId));
    expect(frozenSkuImages.map(({ exportRelativePath }) => exportRelativePath))
      .toEqual(["02_SKU/CHANNEL-REVISED.png", "02_SKU/CHANNEL-REVISED_2.png"]);
    expect(retried.validationSummary.blockers).toContainEqual(expect.objectContaining({
      code: "ASSET_DELETED", targetId: secondAsset.currentVersionId
    }));
    expect(retried.snapshot.pdp).toMatchObject({
      versionId: retried.pdpVersionId, content: { title: "Revised PDP" }
    });
    const frozenPdp = await request<ListingPdpResponse>("GET", `${listingPath}/pdp`, 200);
    expect(frozenPdp.versions).toHaveLength(1);
    expect(frozenPdp.versions[0]).toMatchObject({ id: retried.pdpVersionId, content: { title: "Revised PDP" } });
    expect(frozenPdp.draft.basedOnVersionId).toBe(retried.pdpVersionId);
    expect(frozenPdp.draft.revision).toBe(currentPdp.draft.revision);

    const templatesPath = "/api/v1/export-templates";
    const createDefaultTemplate = (name: string, market: string) => request<ExportTemplateRecord>(
      "POST", templatesPath, 201,
      { name, platform: "amazon", market, isDefault: true, rules: DEFAULT_TEMPLATE_RULES }
    );
    const readReleases = () => request<{ items: Array<{ id: string }> }>("GET", releasePath, 200);
    const readPdp = () => request<ListingPdpResponse>("GET", `${listingPath}/pdp`, 200);
    async function expectTemplateConflict(change: () => Promise<unknown>, templateId?: string) {
      const releases = await readReleases();
      const pdp = await readPdp();
      const rejected = await createWhileStatPaused(change, templateId);
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().error).toEqual({
        code: "CONFLICT", message: "导出模板在发布检查期间发生变化，请重新检查后再创建 Release"
      });
      expect(await readReleases()).toEqual(releases);
      expect(await readPdp()).toEqual(pdp);
    }

    const explicit = await createDefaultTemplate("跨渠道模板", "CA");
    await savePdp("Explicit template PDP");
    const revisedRules = {
      ...explicit.rules, naming: { ...explicit.rules.naming, mainImageName: "Revised_Main" }
    };
    await expectTemplateConflict(async () => {
      const updated = await request<ExportTemplateRecord>("PATCH", `${templatesPath}/${explicit.id}`, 200, {
        rules: revisedRules
      });
      expect(updated.version).toBe(explicit.version + 1);
    }, explicit.id);
    const explicitRetry = await createWhileStatPaused(
      () => createDefaultTemplate("加拿大新默认模板", "CA"), explicit.id
    );
    expect(explicitRetry.statusCode, explicitRetry.body).toBe(201);
    const explicitRelease = explicitRetry.json<ReleaseDetail>();
    expect(explicitRelease.snapshot.template).toMatchObject({
      id: explicit.id, version: explicit.version + 1, rules: revisedRules
    });
    expect(explicitRelease.assets[0]!.exportRelativePath).toBe("01_Carousel/Revised_Main.png");

    const originalDefault = await createDefaultTemplate("美国原默认模板", "US");
    await savePdp("Implicit template PDP");
    await expectTemplateConflict(async () => {
      const replacement = await createDefaultTemplate("美国新默认模板", "US");
      expect(replacement.version).toBe(originalDefault.version);
    });
    const implicitRelease = await request<ReleaseDetail>("POST", releasePath, 201, releasePayload);
    expect(implicitRelease.snapshot.template).toMatchObject({
      id: implicitRelease.templateId, name: "美国新默认模板", version: originalDefault.version
    });
    expect(implicitRelease.templateId).not.toBe(originalDefault.id);

    await expectTemplateConflict(async () => {
      expect(runtime.db.raw.prepare("DELETE FROM export_templates WHERE id = ?").run(originalDefault.id).changes)
        .toBe(1);
    }, originalDefault.id);
    await request("POST", releasePath, 404, { ...releasePayload, templateId: originalDefault.id });

    await expectTemplateConflict(() => request("PATCH", `/api/v1/stores/${store.id}`, 200, { market: "CA" }));
    const marketRelease = await request<ReleaseDetail>("POST", releasePath, 201, releasePayload);
    expect(marketRelease.snapshot.template).toMatchObject({ name: "加拿大新默认模板", market: "CA" });

    const deleted = await createWhileStatPaused(() => request("DELETE", listingPath, 200));
    expect(deleted.statusCode).toBe(404);
    expect(deleted.json().error).toEqual({ code: "NOT_FOUND", message: "上架链接不存在或已移入回收站" });
    const releases = await readReleases();
    expect(releases.items.map(({ id }) => id)).toEqual([
      marketRelease.id, implicitRelease.id, explicitRelease.id, retried.id
    ]);
  });

  it("restores SKU images by frozen identity and only falls back to unique historical codes", async () => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    async function request<T>(
      method: "GET" | "POST" | "PUT" | "DELETE", url: string, status: number, payload?: object
    ): Promise<T> {
      const response = await runtime.app.inject({ method, url, headers: authHeaders, payload });
      expect(response.statusCode, response.body).toBe(status);
      return response.json<T>();
    }

    const store = await request<{ id: string }>("POST", "/api/v1/stores", 201, {
      name: "Restore SKU Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await request<{ id: string }>("POST", "/api/v1/products", 201, {
      spu: "RESTORE-SKU", nameZh: "恢复 SKU", status: "active"
    });
    const skusPath = `/api/v1/products/${product.id}/skus`;
    const listingSkuItems: Array<{ skuId: string; channelCode: string }> = [];
    for (const [code, channelCode] of [
      ["SOURCE", "PAIR"], ["SURVIVOR", "SOURCE"], ["PAIR", "SOURCE"], ["UNIQUE", "UNIQUE-CHANNEL"]
    ] as const) {
      const sku = await request<{ id: string }>("POST", skusPath, 201, {
        code, name: code, attributes: { color: code }
      });
      listingSkuItems.push({ skuId: sku.id, channelCode });
    }
    type Draft = { id: string; skus: Array<{ id: string; skuId: string }> };
    const listing = await request<Draft>("POST", "/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "Restore SKU", language: "en"
    });
    const listingPath = `/api/v1/listings/${listing.id}`;
    const mapped = await request<Draft>("PUT", `${listingPath}/skus`, 200, { items: listingSkuItems });
    const skuAssets = [];
    for (const [index, sku] of mapped.skus.entries()) {
      const image = await uploadAsset(runtime, authHeaders, {
        filename: `restore-sku-${index}.png`, data: await makePng(index * 40, 80, 120, 32, 32), productId: product.id
      });
      skuAssets.push({ assetVersionId: image.currentVersionId, listingSkuId: sku.id });
    }
    await request("PUT", `${listingPath}/asset-sets/sku`, 200, { items: skuAssets });
    type FrozenRelease = { id: string; snapshot: ReleaseSnapshotData };
    const source = await request<FrozenRelease>("POST", `${listingPath}/releases`, 201, { isDraftPackage: true });
    expect(source.snapshot.assets).toHaveLength(4);
    const [deleted, skuOnly, full, unique] = source.snapshot.assets;
    if (!deleted || !skuOnly || !full || !unique) throw new Error("Missing frozen SKU image fixture");
    const codeOnly = (asset: ReleaseSnapshotData["assets"][number], listingSkuCode: string) => ({
      ...asset, listingSkuId: undefined, skuId: undefined, listingSkuCode
    });
    const historicalSnapshot = {
      ...source.snapshot,
      assets: [
        codeOnly(deleted, "PAIR"), // Ambiguous even though only one candidate survives.
        codeOnly(deleted, "SOURCE"), // Three distinct SKUs share this code.
        codeOnly(unique, "UNIQUE"),
        codeOnly(unique, "UNIQUE-CHANNEL"),
        { ...deleted, listingSkuId: undefined },
        { ...skuOnly, listingSkuId: crypto.randomUUID(), listingSkuCode: "UNIQUE" },
        { ...skuOnly, listingSkuId: undefined, listingSkuCode: "UNIQUE" },
        { ...full, skuId: undefined, listingSkuCode: "UNIQUE" },
        { ...full, skuId: skuOnly.skuId },
        codeOnly(deleted, "MISSING"),
        full
      ].map((asset, position) => ({ ...asset, position }))
    };
    const historicalId = crypto.randomUUID();
    const historicalJson = JSON.stringify(historicalSnapshot);
    runtime.db.raw.prepare(`
      INSERT INTO releases (
        id, listing_id, release_no, release_code, is_draft_package, template_id, template_version,
        pdp_version_id, validation_summary_json, immutable_snapshot_json, note, created_at
      )
      SELECT ?, listing_id, release_no + 1, release_code || '-legacy', is_draft_package, template_id, template_version,
             pdp_version_id, validation_summary_json, ?, note, created_at
      FROM releases WHERE id = ?
    `).run(historicalId, historicalJson, source.id);

    await request("PUT", `${listingPath}/skus`, 200, { items: listingSkuItems.slice(1) });
    const deletion = await request<{ deleted: boolean }>("DELETE", `${skusPath}/${deleted.skuId}`, 200);
    expect(deletion.deleted).toBe(true);

    async function expectRestored(releaseId: string, expectedAssets: ReleaseSnapshotData["assets"]) {
      const draft = await request<Draft>("POST", `/api/v1/releases/${releaseId}/restore-draft`, 201, {});
      expect(draft.skus.map((sku) => sku.skuId)).toEqual(listingSkuItems.slice(1).map((sku) => sku.skuId));
      type Item = { listingSkuId: string; assetVersionId: string; position: number };
      const { sets } = await request<{ sets: { sku: { items: Item[] } } }>(
        "GET", `/api/v1/listings/${draft.id}/asset-sets`, 200
      );
      expect(sets.sku.items.map(({ listingSkuId, assetVersionId, position }) => ({
        listingSkuId, assetVersionId, position
      }))).toEqual(expectedAssets.map(({ skuId, assetVersionId }, position) => ({
        listingSkuId: draft.skus.find((sku) => sku.skuId === skuId)?.id, assetVersionId, position
      })));
    }

    await expectRestored(source.id, [skuOnly, full, unique]);
    await expectRestored(historicalId, [unique, unique, skuOnly, full, full]);
    expect((await request<FrozenRelease>("GET", `/api/v1/releases/${source.id}`, 200)).snapshot)
      .toEqual(source.snapshot);
    expect((await request<FrozenRelease>("GET", `/api/v1/releases/${historicalId}`, 200)).snapshot)
      .toEqual(JSON.parse(historicalJson));
  });

  it("paginates authenticated ZIP export history within a Release in deterministic order", async () => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    async function create(url: string, payload: Record<string, unknown>): Promise<{ id: string }> {
      const response = await runtime.app.inject({ method: "POST", url, headers: authHeaders, payload });
      expect(response.statusCode).toBe(201);
      return response.json();
    }

    const store = await create("/api/v1/stores", {
      name: "ZIP History Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await create("/api/v1/products", { spu: "ZIP-HISTORY", nameZh: "导出历史", status: "active" });
    const listing = await create("/api/v1/listings", {
      productId: product.id, storeId: store.id, displayName: "ZIP History", language: "en"
    });
    const releasePath = `/api/v1/listings/${listing.id}/releases`;
    const get = (url: string) => runtime.app.inject({ method: "GET", url, headers: authHeaders });
    const readsExports = /\b(?:FROM|JOIN)\s+exports\b/i;
    async function getWithSql(url: string) {
      const prepare = vi.spyOn(runtime.db.raw, "prepare");
      try {
        const response = await get(url);
        return { response, sql: prepare.mock.calls.map(([statement]) => statement) };
      } finally {
        prepare.mockRestore();
      }
    }

    expect((await get(`/api/v1/listings/${crypto.randomUUID()}/releases`)).statusCode).toBe(404);
    const emptyList = await get(releasePath);
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ items: [] });

    const release = await create(releasePath, { isDraftPackage: true });
    const single = await getWithSql(releasePath);
    expect(single.response.statusCode).toBe(200);
    expect(single.response.json().items).toHaveLength(1);
    const sibling = await create(releasePath, { isDraftPackage: true });
    const empty = await create(releasePath, { isDraftPackage: true });

    const insertExport = runtime.db.raw.prepare(
      `INSERT INTO exports (id, release_id, status, file_name, size_bytes, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const older = "2020-01-01T00:00:00.000Z";
    const newer = "2020-01-02T00:00:00.000Z";
    const exportId = (index: number) => `export-${String(index).padStart(2, "0")}`;
    for (let index = 0; index < 23; index += 1) {
      const id = exportId(index);
      const createdAt = index % 2 === 0 ? newer : older;
      insertExport.run(id, release.id, index === 22 ? "failed" : "ready", `${id}.zip`,
        null, index === 20 ? older : null, createdAt, createdAt);
    }
    insertExport.run("sibling-export", sibling.id, "ready", "sibling.zip", 0, newer, older, older);

    const multiple = await getWithSql(releasePath);
    expect(multiple.response.statusCode).toBe(200);
    expect(multiple.response.json().items).toMatchObject([
      { id: empty.id, latestExport: null },
      { id: sibling.id, latestExport: { id: "sibling-export", releaseId: sibling.id, status: "expired", sizeBytes: 0 } },
      { id: release.id, latestExport: { id: exportId(22), releaseId: release.id, status: "failed", sizeBytes: null } }
    ]);
    expect(multiple.sql).toHaveLength(single.sql.length);
    expect([...single.sql, ...multiple.sql].join("\n")).not.toMatch(/immutable_snapshot_json/i);
    const exportQueries = multiple.sql.filter((sql) => readsExports.test(sql));
    expect(exportQueries).toHaveLength(1);
    const plan = runtime.db.raw.prepare(`EXPLAIN QUERY PLAN ${exportQueries[0]}`).all(listing.id);
    expect(plan.map((step) => step.detail).join("\n"))
      .toMatch(/SEARCH .*USING (?:COVERING )?INDEX idx_exports_release \(release_id=\?\)/);

    const exportsPath = (id: string) => `/api/v1/releases/${id}/exports`;
    const url = exportsPath(release.id);
    const first = await get(url);
    const second = await get(`${url}?page=2&pageSize=20`);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ total: 23, page: 1, pageSize: 20 });
    expect(second.json()).toMatchObject({ total: 23, page: 2, pageSize: 20 });
    const records = [...first.json().items, ...second.json().items];
    expect(first.json().items).toHaveLength(20);
    expect(second.json().items).toHaveLength(3);
    expect(records.map(({ id }) => id)).toEqual(
      [22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2, 0, 21, 19, 17, 15, 13, 11, 9, 7, 5, 3, 1].map(exportId)
    );
    expect(records.every(({ releaseId }) => releaseId === release.id)).toBe(true);
    expect(records[0].status).toBe("failed");
    expect(records[1].status).toBe("expired");

    const detail = await getWithSql(`/api/v1/releases/${release.id}`);
    expect(detail.response.statusCode).toBe(200);
    expect(detail.sql.filter((sql) => readsExports.test(sql))).toHaveLength(1);
    const { exports, latestExport } = detail.response.json();
    expect(exports).toEqual(first.json().items);
    expect(latestExport).toEqual(exports[0]);
    expect(multiple.response.json().items[2].latestExport).toEqual(latestExport);

    const emptyDetail = await getWithSql(`/api/v1/releases/${empty.id}`);
    expect(emptyDetail.response.statusCode).toBe(200);
    expect(emptyDetail.sql.filter((sql) => readsExports.test(sql))).toHaveLength(1);
    expect(emptyDetail.response.json()).toMatchObject({ latestExport: null, exports: [] });
    expect((await get(exportsPath(sibling.id))).json()).toMatchObject({ total: 1, items: [{ id: "sibling-export" }] });
    expect((await get(exportsPath(empty.id))).json()).toEqual({ total: 0, items: [], page: 1, pageSize: 20 });
    expect((await get(`${url}?page=9007199254740991&pageSize=100`)).json()).toEqual({
      total: 23, items: [], page: Number.MAX_SAFE_INTEGER, pageSize: 100
    });
    expect((await get(exportsPath(crypto.randomUUID()))).statusCode).toBe(404);
    expect((await runtime.app.inject({ method: "GET", url })).statusCode).toBe(401);
    for (const query of ["page=0", "page=-1", "page=1.5", "page=", "page=1&page=2", "page=9007199254740992",
      "pageSize=0", "pageSize=101", "pageSize=all", "unknown=1"]) {
      const response = await get(`${url}?${query}`);
      expect(response.statusCode, query).toBe(400);
      expect(response.json().error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("finalizes backup and ZIP export history when queued jobs are cancelled", async () => {
    const { runtime, authHeaders } = await bootApp({ startWorker: false });
    const { app, db, worker } = runtime;
    // Enqueue calls wake() even when the worker has never been started.
    await worker.stop();

    async function request<T>(
      method: "GET" | "POST", url: string, status: number, payload?: Record<string, unknown>
    ): Promise<T> {
      const response = await app.inject({ method, url, headers: authHeaders, payload });
      expect(response.statusCode, `${method} ${url}`).toBe(status);
      return response.json<T>();
    }

    const store = await request<StoreRecord>("POST", "/api/v1/stores", 201, {
      name: "Cancel ZIP Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await request<ProductDetail>("POST", "/api/v1/products", 201, {
      spu: "CANCEL-ZIP", nameZh: "取消导出", status: "active"
    });
    const listing = await request<ListingDetail>("POST", "/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "Cancel ZIP", language: "en"
    });
    const release = await request<ReleaseDetail>("POST", `/api/v1/listings/${listing.id}/releases`, 201, {
      isDraftPackage: true
    });
    const backupsUrl = "/api/v1/backups";
    const exportsUrl = `/api/v1/releases/${release.id}/exports`;
    type HistoryPage = PaginatedResponse<BackupRecord> | PaginatedResponse<ExportRecord>;
    const retried: Array<{ jobId: string; artifactId: string; total: number; list: () => Promise<HistoryPage> }> = [];

    for (const { table, pending, create, list } of [
      {
        table: "backups",
        pending: "creating",
        create: async () => {
          const { backup, job } = await request<{ backup: BackupRecord; job: JobRecord }>("POST", backupsUrl, 202);
          return { artifact: backup, job };
        },
        list: () => request<PaginatedResponse<BackupRecord>>("GET", backupsUrl, 200)
      },
      {
        table: "exports",
        pending: "queued",
        create: async () => {
          const { exportRecord, job } = await request<{ exportRecord: ExportRecord; job: JobRecord }>(
            "POST", exportsUrl, 202
          );
          return { artifact: exportRecord, job };
        },
        list: () => request<PaginatedResponse<ExportRecord>>("GET", exportsUrl, 200)
      }
    ]) {
      const target = await create();
      const sibling = await create();
      const jobUrl = `/api/v1/jobs/${target.job.id}`;
      const readyId = crypto.randomUUID();
      const runningId = table === "exports" ? crypto.randomUUID() : null;
      if (runningId) {
        const insertExport = db.raw.prepare(
          `INSERT INTO exports (id, release_id, job_id, status, file_path, file_name, size_bytes, created_at, updated_at)
           SELECT ?, release_id, job_id, ?, ?, ?, ?, created_at, '2020-01-01T00:00:00.000Z'
           FROM exports WHERE id = ?`
        );
        insertExport.run(readyId, "ready", `${readyId}.zip`, "ready-fixture.zip", 42, target.artifact.id);
        insertExport.run(runningId, "running", `${runningId}.zip`, "running-fixture.zip", null, target.artifact.id);
      } else {
        db.raw.prepare(
          `INSERT INTO backups (id, kind, job_id, file_path, size_bytes, schema_version, status, created_at)
           SELECT ?, kind, job_id, ?, 42, schema_version, 'ready', created_at FROM backups WHERE id = ?`
        ).run(readyId, `${readyId}.zip`, target.artifact.id);
      }

      const readReadyRow = db.raw.prepare(`SELECT * FROM ${table} WHERE id = ?`);
      const readyRow = readReadyRow.get(readyId);
      const before = await list();
      const ready = before.items.find((item) => item.id === readyId);
      expect(ready).toMatchObject({ jobId: target.job.id, status: "ready" });
      expect(target.job.status).toBe("queued");
      expect(target.artifact).toMatchObject({ status: pending, lastError: null });
      if (runningId) {
        expect(before.items.find((item) => item.id === runningId)).toMatchObject({
          jobId: target.job.id, status: "running", lastError: null
        });
      }

      db.raw.exec(`CREATE TEMP TRIGGER reject_job_cancel BEFORE INSERT ON activity_events
        WHEN NEW.action = 'job.cancel'
        BEGIN SELECT RAISE(ABORT, 'reject job cancel'); END`);
      try {
        await request<unknown>("POST", `${jobUrl}/cancel`, 500);
      } finally {
        db.raw.exec("DROP TRIGGER reject_job_cancel");
      }
      expect(await request<JobRecord>("GET", jobUrl, 200)).toEqual(target.job);
      expect(await list()).toEqual(before);

      const cancelled = await request<JobRecord>("POST", `${jobUrl}/cancel`, 200);
      expect(cancelled).toMatchObject({
        id: target.job.id, status: "cancelled", cancelRequested: true,
        progressStage: "cancelled", finishedAt: expect.any(String)
      });
      const history = await list();
      const total = runningId ? 4 : 3;
      const failed = { jobId: target.job.id, status: "failed", lastError: "任务已被取消" };
      expect(history.total).toBe(total);
      expect(history.items.find((item) => item.id === target.artifact.id)).toMatchObject({
        ...failed,
        ...(table === "exports" ? { updatedAt: cancelled.finishedAt } : {})
      });
      if (runningId) {
        expect(history.items.find((item) => item.id === runningId)).toMatchObject({
          ...failed, updatedAt: cancelled.finishedAt
        });
      }
      expect(history.items.find((item) => item.id === readyId)).toEqual(ready);
      expect(readReadyRow.get(readyId)).toEqual(readyRow);
      expect(history.items.find((item) => item.id === sibling.artifact.id)).toEqual(sibling.artifact);
      expect(await request<JobRecord>("GET", `/api/v1/jobs/${sibling.job.id}`, 200)).toEqual(sibling.job);
      if (table === "exports") {
        // Also exercise manual retry from a terminal failed job.
        db.raw.prepare("UPDATE jobs SET status = 'failed', cancel_requested = 0, last_error = ? WHERE id = ?")
          .run("导出失败", target.job.id);
        db.raw.prepare("UPDATE exports SET last_error = ?, updated_at = ? WHERE id = ?")
          .run("导出失败", "2020-01-01T00:00:00.000Z", target.artifact.id);
      }
      const jobBeforeRetry = await request<JobRecord>("GET", jobUrl, 200);
      const historyBeforeRetry = await list();
      db.raw.exec(`CREATE TEMP TRIGGER reject_job_retry BEFORE INSERT ON activity_events
        WHEN NEW.action = 'job.retry'
        BEGIN SELECT RAISE(ABORT, 'reject job retry'); END`);
      try {
        await request<unknown>("POST", `${jobUrl}/retry`, 500);
      } finally {
        db.raw.exec("DROP TRIGGER reject_job_retry");
      }
      expect(await request<JobRecord>("GET", jobUrl, 200)).toEqual(jobBeforeRetry);
      expect(await list()).toEqual(historyBeforeRetry);

      const retriedJob = await request<JobRecord>("POST", `${jobUrl}/retry`, 200);
      expect(retriedJob).toMatchObject({
        id: target.job.id, status: "queued", cancelRequested: false, lastError: null, payload: target.job.payload
      });
      const retryHistory = await list();
      expect(retryHistory.total).toBe(total);
      expect(retryHistory.items.find((item) => item.id === target.artifact.id)).toMatchObject({
        jobId: target.job.id, status: pending, lastError: null,
        ...(table === "exports" ? { updatedAt: retriedJob.updatedAt } : {})
      });
      expect(retryHistory.items.filter((item) => item.id !== target.artifact.id)).toEqual(
        history.items.filter((item) => item.id !== target.artifact.id)
      );
      expect(readReadyRow.get(readyId)).toEqual(readyRow);
      retried.push({ jobId: target.job.id, artifactId: target.artifact.id, total, list });
    }

    worker.start();
    for (const { jobId, artifactId, total, list } of retried) {
      expect((await waitForJob(runtime, authHeaders, jobId)).status).toBe("succeeded");
      const history = await list();
      expect(history.total).toBe(total);
      expect(history.items.find((item) => item.id === artifactId)).toMatchObject({
        jobId, status: "ready", lastError: null
      });
    }
  });

  it("cancels and retries release exports before and after publishing the ZIP", async () => {
    const { runtime, authHeaders, dataDir } = await bootApp();
    const { app, db, storageRegistry } = runtime;
    async function request<T>(
      method: "GET" | "POST" | "PUT", url: string, status: number, payload?: Record<string, unknown>
    ): Promise<T> {
      const response = await app.inject({ method, url, headers: authHeaders, payload });
      expect(response.statusCode, `${method} ${url}`).toBe(status);
      return response.json<T>();
    }

    const store = await request<StoreRecord>("POST", "/api/v1/stores", 201, {
      name: "Export Stream Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await request<ProductDetail>("POST", "/api/v1/products", 201, {
      spu: "EXPORT-STREAM", nameZh: "流式导出", status: "active"
    });
    const listing = await request<ListingDetail>("POST", "/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "Export Stream", language: "en"
    });
    const png = await makePng(12, 34, 56);
    const asset = await uploadAsset(runtime, authHeaders, { filename: "export.png", data: png, productId: product.id });
    await request("PUT", `/api/v1/listings/${listing.id}/asset-sets/carousel`, 200, {
      items: [{ assetVersionId: asset.currentVersionId }]
    });
    const release = await request<ReleaseDetail>("POST", `/api/v1/listings/${listing.id}/releases`, 201, {
      isDraftPackage: true
    });
    expect(release.assets).toHaveLength(1);

    const exportsUrl = `/api/v1/releases/${release.id}/exports`;
    const exportsDir = path.join(dataDir, "exports");
    const enqueue = () => request<{ exportRecord: ExportRecord; job: JobRecord }>("POST", exportsUrl, 202);
    const history = async (id: string) =>
      (await request<PaginatedResponse<ExportRecord>>("GET", exportsUrl, 200)).items.find((item) => item.id === id);
    const getExportPath = (id: string) =>
      (db.raw.prepare("SELECT file_path FROM exports WHERE id = ?").get(id) as { file_path: string | null }).file_path;
    const expectDownload = async (id: string) => {
      const download = await app.inject({ method: "GET", url: `/api/v1/exports/${id}/download`, headers: authHeaders });
      expect(download.statusCode).toBe(200);
      const entries = await readZipEntries(download.rawPayload);
      expect(entries.get(release.assets[0]!.exportRelativePath)).toEqual(png);
      expect(entries.has("manifest.json")).toBe(true);
    };
    const local = storageRegistry.require("local");
    const originalGet = local.get.bind(local);
    const stalledStream = new PassThrough();
    stalledStream.write(png.subarray(0, 16));
    let signal: AbortSignal | undefined;

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const get = vi.spyOn(local, "get").mockImplementation(async (key, options) => {
      if (key !== buildOriginalObjectKey(asset.sha256) || !options?.signal) {
        return originalGet(key, options);
      }
      signal = options.signal;
      return { stream: stalledStream, size: png.length };
    });
    let cancelled: Awaited<ReturnType<typeof enqueue>>;
    try {
      cancelled = await enqueue();
      await vi.waitFor(() => {
        expect(signal?.aborted).toBe(false);
        expect(stalledStream.readableLength).toBe(0);
        expect(stalledStream.destroyed).toBe(false);
      });
      const cancellation = await request<JobRecord>("POST", `/api/v1/jobs/${cancelled.job.id}/cancel`, 200);
      expect(cancellation).toMatchObject({ status: "running", cancelRequested: true });
      // Drive the worker's cancellation heartbeat while leaving stream I/O and polling on real time.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signal?.aborted).toBe(true);
      expect(stalledStream.destroyed).toBe(true);
      expect((await waitForJob(runtime, authHeaders, cancelled.job.id, 2000)).status).toBe("cancelled");
      expect(await history(cancelled.exportRecord.id)).toMatchObject({ status: "failed", sizeBytes: null });
      expect(await fsp.readdir(exportsDir)).toEqual([]);
    } finally {
      vi.useRealTimers();
      get.mockRestore();
      stalledStream.destroy();
    }

    const { job, exportRecord } = cancelled;
    expect(await request<JobRecord>("POST", `/api/v1/jobs/${job.id}/retry`, 200)).toMatchObject({ status: "queued" });
    expect((await waitForJob(runtime, authHeaders, job.id)).status).toBe("succeeded");
    expect(await history(exportRecord.id)).toMatchObject({ status: "ready", lastError: null });
    await expectDownload(exportRecord.id);
    const firstRelPath = getExportPath(exportRecord.id);

    const originalStat = fsp.stat.bind(fsp);
    const stat = vi.spyOn(fsp, "stat").mockImplementation(async (file, options) => {
      const result = await originalStat(file, options);
      if (typeof file === "string" && path.dirname(file) === exportsDir && file.endsWith(".zip.tmp")) {
        db.raw.prepare(
          `UPDATE jobs SET cancel_requested = 1 WHERE id = (
             SELECT job_id FROM exports WHERE ? GLOB '.' || id || '-*.zip.tmp'
           )`
        ).run(path.basename(file));
      }
      return result;
    });
    const rename = vi.spyOn(fsp, "rename");
    let late: Awaited<ReturnType<typeof enqueue>>;
    try {
      late = await enqueue();
      expect((await waitForJob(runtime, authHeaders, late.job.id, 2000)).status).toBe("cancelled");
      expect(rename.mock.calls.some(([source]) =>
        typeof source === "string" && source.startsWith(path.join(exportsDir, `.${late.exportRecord.id}-`))
      )).toBe(false);
      expect(await history(late.exportRecord.id)).toMatchObject({ status: "failed", sizeBytes: null });
      expect(await fsp.readdir(exportsDir)).toEqual([firstRelPath]);
    } finally {
      rename.mockRestore();
      stat.mockRestore();
    }

    const { id: lateExportId } = late.exportRecord;
    const retryUrl = `/api/v1/jobs/${late.job.id}/retry`;
    const previousRelPath = `${lateExportId}.zip`;
    const previousZipPath = path.join(exportsDir, previousRelPath);
    const previousZip = await buildZipBuffer([{ name: "previous.txt", data: Buffer.from("previous attempt") }]);
    db.raw.prepare("UPDATE exports SET file_path = ? WHERE id = ?").run(previousRelPath, lateExportId);
    await fsp.writeFile(previousZipPath, previousZip);

    const originalRename = fsp.rename.bind(fsp);
    let cancelledRelPath: string | undefined;
    const renameAndCancel = vi.spyOn(fsp, "rename").mockImplementation(async (source, destination) => {
      await originalRename(source, destination);
      if (typeof source === "string" && typeof destination === "string" &&
          source.startsWith(path.join(exportsDir, `.${lateExportId}-`))) {
        cancelledRelPath = path.basename(destination);
        db.raw.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ?").run(late.job.id);
      }
    });
    const attemptPathPattern = new RegExp(`^${lateExportId}-[0-9a-f-]{36}\\.zip$`);
    try {
      expect(await request<JobRecord>("POST", retryUrl, 200)).toMatchObject({ status: "queued" });
      expect((await waitForJob(runtime, authHeaders, late.job.id)).status).toBe("cancelled");
      expect(cancelledRelPath).toMatch(attemptPathPattern);
      expect(await history(lateExportId)).toMatchObject({ status: "failed", sizeBytes: null });
      expect(getExportPath(lateExportId)).toBe(previousRelPath);
      expect(await fsp.readFile(previousZipPath)).toEqual(previousZip);
      expect((await fsp.readdir(exportsDir)).sort()).toEqual([firstRelPath, previousRelPath].sort());
    } finally {
      renameAndCancel.mockRestore();
    }

    expect(await request<JobRecord>("POST", retryUrl, 200)).toMatchObject({ status: "queued" });
    expect((await waitForJob(runtime, authHeaders, late.job.id)).status).toBe("succeeded");
    expect(await history(lateExportId)).toMatchObject({ status: "ready", lastError: null });
    const publishedRelPath = getExportPath(lateExportId);
    expect(publishedRelPath).toMatch(attemptPathPattern);
    expect(publishedRelPath).not.toBe(cancelledRelPath);
    expect((await fsp.readdir(exportsDir)).sort()).toEqual([firstRelPath, publishedRelPath].sort());
    await expectDownload(lateExportId);
  });

  it("AC-11: protects release-referenced trashed assets from GC while purging expired export ZIPs without harming immutable releases", async () => {
    const { runtime, authHeaders } = await bootApp();

    const store = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/stores",
        headers: authHeaders,
        payload: { name: "US Store", platform: "amazon", market: "US", defaultLanguage: "en" }
      })
    ).json();
    const product = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/products",
        headers: authHeaders,
        payload: { spu: "SPU-GC-001", nameZh: "GC Test Item", status: "active" }
      })
    ).json();
    const sku = (
      await runtime.app.inject({
        method: "POST",
        url: `/api/v1/products/${product.id}/skus`,
        headers: authHeaders,
        payload: { code: "GC-SKU-1", name: "Default" }
      })
    ).json();
    const listing = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/listings",
        headers: authHeaders,
        payload: {
          productId: product.id,
          storeId: store.id,
          displayName: "US GC Listing",
          language: "en",
          skuIds: [sku.id]
        }
      })
    ).json();

    const protectedAsset = await uploadAsset(runtime, authHeaders, {
      filename: "protected.png",
      data: await makePng(12, 34, 56, 800, 800),
      productId: product.id
    });
    const orphanAsset = await uploadAsset(runtime, authHeaders, {
      filename: "orphan.png",
      data: await makePng(99, 88, 77, 800, 800),
      productId: product.id
    });

    await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: {
        items: [{ assetVersionId: protectedAsset.currentVersionId }]
      }
    });

    // Create a draft package release referencing protectedAsset
    const relRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/listings/${listing.id}/releases`,
      headers: authHeaders,
      payload: { isDraftPackage: true, note: "GC protection test" }
    });
    expect(relRes.statusCode).toBe(201);
    const release = relRes.json();

    // Generate an export ZIP for the release
    const expRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${release.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    const expId = expRes.json().exportRecord.id;
    const expJob = await waitForJob(runtime, authHeaders, expRes.json().job.id);
    expect(expJob.status).toBe("succeeded");

    const pastIso = new Date(Date.now() - 40 * 86400_000).toISOString();
    runtime.db.raw
      .prepare("UPDATE exports SET expires_at = ? WHERE id = ?")
      .run(pastIso, expId);

    const cancellation = new JobCancelledError();
    let exportCancellationChecks = 0;
    let cleaningExports = false;
    await expect(executeGcJob(runtime.db, runtime.config, runtime.storageRegistry, {}, {
      jobId: "cancel-gc-during-exports",
      type: "gc",
      attempts: 1,
      maxAttempts: 3,
      signal: new AbortController().signal,
      isCancelled: () => false,
      throwIfCancelled: () => {
        if (cleaningExports && ++exportCancellationChecks === 2) {
          throw cancellation;
        }
      },
      updateProgress: ({ stage }) => { cleaningExports = stage === "cleaning_expired_exports"; },
      acquireLock: () => true,
      releaseLock: () => {}
    })).rejects.toBe(cancellation);

    // Soft-delete both assets and backdate their retention dates.
    await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${protectedAsset.id}`,
      headers: authHeaders
    });
    await runtime.app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${orphanAsset.id}`,
      headers: authHeaders
    });
    runtime.db.raw
      .prepare("UPDATE assets SET deleted_at = ? WHERE id IN (?, ?)")
      .run(pastIso, protectedAsset.id, orphanAsset.id);

    // Run GC job
    const gcRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/gc",
      headers: authHeaders,
      payload: {}
    });
    expect(gcRes.statusCode).toBe(202);
    const gcJob = await waitForJob(runtime, authHeaders, gcRes.json().job.id);
    expect(gcJob.status).toBe("succeeded");
    expect((gcJob.result as { expiredExportsCleaned: number }).expiredExportsCleaned).toBeGreaterThanOrEqual(1);

    // Orphan asset purged, protected asset still exists in DB (status='deleted', protected by release_assets)
    const orphanRow = runtime.db.raw
      .prepare("SELECT id FROM assets WHERE id = ?")
      .get(orphanAsset.id);
    const protectedRow = runtime.db.raw
      .prepare("SELECT id, deleted_at FROM assets WHERE id = ?")
      .get(protectedAsset.id) as { id: string; deleted_at: string | null } | undefined;
    expect(orphanRow).toBeUndefined();
    expect(protectedRow).toBeDefined();
    expect(protectedRow!.deleted_at).toBeTruthy();

    // Expired export ZIP download returns 409
    const expiredDownload = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/exports/${expId}/download`,
      headers: authHeaders
    });
    expect(expiredDownload.statusCode).toBe(409);

    // Immutable Release still intact and can regenerate a fresh ZIP cleanly
    const regenRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${release.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    expect(regenRes.statusCode).toBe(202);
    const regenJob = await waitForJob(runtime, authHeaders, regenRes.json().job.id);
    expect(regenJob.status).toBe("succeeded");
    const regenDl = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/exports/${regenRes.json().exportRecord.id}/download`,
      headers: authHeaders
    });
    expect(regenDl.statusCode).toBe(200);
  });

  it("closes the release ZIP stream on HTTP disconnect and expires a ZIP removed before open", async () => {
    const { runtime, authHeaders, dataDir } = await bootApp();
    const { app, db } = runtime;
    async function post<T>(url: string, status: number, payload: Record<string, unknown> = {}): Promise<T> {
      const response = await app.inject({ method: "POST", url, headers: authHeaders, payload });
      expect(response.statusCode, response.body).toBe(status);
      return response.json<T>();
    }

    const store = await post<StoreRecord>("/api/v1/stores", 201, {
      name: "Download Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await post<ProductDetail>("/api/v1/products", 201, {
      spu: "DOWNLOAD-ZIP", nameZh: "Download ZIP", status: "active"
    });
    const listing = await post<ListingDetail>("/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "Download ZIP", language: "en"
    });
    const release = await post<ReleaseDetail>(`/api/v1/listings/${listing.id}/releases`, 201, { isDraftPackage: true });
    const { exportRecord, job } = await post<{ exportRecord: ExportRecord; job: JobRecord }>(
      `/api/v1/releases/${release.id}/exports`, 202
    );
    expect(await waitForJob(runtime, authHeaders, job.id)).toMatchObject({ status: "succeeded" });
    const getRow = () => db.raw.prepare("SELECT status, file_path FROM exports WHERE id = ?")
      .get(exportRecord.id) as { status: string; file_path: string };
    const row = getRow();
    expect(row.status).toBe("ready");
    const url = `/api/v1/exports/${exportRecord.id}/download`;
    const zipPath = path.join(dataDir, "exports", row.file_path);

    await expectDownloadToCloseOnDisconnect(runtime, authHeaders, url, zipPath);
    expect(getRow().status).toBe("ready");
    const missing = await downloadWithMissingFile(runtime, authHeaders, url, zipPath);
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ error: {
      code: "CONFLICT", message: "导出压缩包文件已清理或过期，请从历史 Release 重新生成"
    } });
    expect(getRow()).toMatchObject({ status: "expired", file_path: row.file_path });
  });

  it("closes the backup ZIP stream on HTTP disconnect and returns 404 if the ZIP disappears before open", async () => {
    const { runtime, authHeaders, dataDir } = await bootApp();
    const { app, db } = runtime;
    const created = await app.inject({
      method: "POST", url: "/api/v1/backups", headers: authHeaders, payload: { kind: "metadata" }
    });
    expect(created.statusCode).toBe(202);
    const { backup, job } = created.json<{ backup: BackupRecord; job: JobRecord }>();
    expect(await waitForJob(runtime, authHeaders, job.id)).toMatchObject({ status: "succeeded" });
    const row = db.raw.prepare("SELECT file_path FROM backups WHERE id = ?").get(backup.id) as { file_path: string };
    const zipPath = path.join(dataDir, "backups", row.file_path);
    const url = `/api/v1/backups/${backup.id}/download`;

    await expectDownloadToCloseOnDisconnect(runtime, authHeaders, url, zipPath);
    const missing = await downloadWithMissingFile(runtime, authHeaders, url, zipPath);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: {
      code: "NOT_FOUND", message: "备份文件已在磁盘上丢失，请重新创建备份"
    } });
  });

  it("cleans expired release ZIPs even when orphan object deletion fails", async () => {
    const { runtime, authHeaders, dataDir } = await bootApp({ workerRetryBaseDelayMs: 10 });
    const { app, db } = runtime;
    async function post<T>(url: string, status: number, payload: Record<string, unknown> = {}): Promise<T> {
      const response = await app.inject({ method: "POST", url, headers: authHeaders, payload });
      expect(response.statusCode, response.body).toBe(status);
      return response.json<T>();
    }

    const store = await post<StoreRecord>("/api/v1/stores", 201, {
      name: "GC ZIP Store", platform: "amazon", market: "US", defaultLanguage: "en"
    });
    const product = await post<ProductDetail>("/api/v1/products", 201, {
      spu: "GC-EXPIRED-ZIP", nameZh: "GC ZIP", status: "active"
    });
    const listing = await post<ListingDetail>("/api/v1/listings", 201, {
      productId: product.id, storeId: store.id, displayName: "GC ZIP", language: "en"
    });
    const release = await post<ReleaseDetail>(`/api/v1/listings/${listing.id}/releases`, 201, { isDraftPackage: true });
    const getReleaseRow = () => db.raw.prepare("SELECT * FROM releases WHERE id = ?").get(release.id);
    const originalRelease = getReleaseRow();
    expect(originalRelease).toBeDefined();

    const getExportRow = (id: string) => db.raw
      .prepare("SELECT status, file_path FROM exports WHERE id = ?")
      .get(id) as { status: string; file_path: string | null };
    async function createZip() {
      const { exportRecord, job } = await post<{ exportRecord: ExportRecord; job: JobRecord }>(
        `/api/v1/releases/${release.id}/exports`, 202
      );
      expect(await waitForJob(runtime, authHeaders, job.id)).toMatchObject({ status: "succeeded" });
      const row = getExportRow(exportRecord.id);
      expect(row.status).toBe("ready");
      expect(row.file_path).toBeTruthy();
      const zipPath = path.join(dataDir, "exports", row.file_path!);
      expect((await fsp.stat(zipPath)).isFile()).toBe(true);
      return { id: exportRecord.id, zipPath, filePath: row.file_path };
    }

    const expired = await createZip();
    const live = await createZip();
    db.raw.prepare("UPDATE exports SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 86_400_000).toISOString(), expired.id);

    const storageId = "offline-s3";
    const fileId = "gc-orphan-file";
    const sha256 = sha256Hex(Buffer.from(fileId));
    const objectKey = buildOriginalObjectKey(sha256);
    const now = new Date().toISOString();
    db.raw.prepare(`
      INSERT INTO storage_providers (id, name, type, config_ref, created_at, updated_at)
      VALUES (?, 'Offline S3', 's3', 'storage.providers.offline-s3', ?, ?)
    `).run(storageId, now, now);
    db.raw.prepare(`
      INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'application/octet-stream', 'ready', ?, ?)
    `).run(fileId, storageId, objectKey, sha256, fileId.length, now, now);

    const { job } = await post<{ job: JobRecord }>("/api/v1/trash/gc", 202);
    const finished = await waitForJob(runtime, authHeaders, job.id);
    expect(finished.status).toBe("failed");
    expect(finished.lastError).toContain(`已删除 0 个物理对象），但有 1 个远程对象删除失败并已保留待重试：存储空间 "${storageId}"`);
    expect(db.raw.prepare("SELECT state FROM files WHERE id = ?").get(fileId))
      .toMatchObject({ state: "delete_failed" });
    expect(db.raw.prepare(`
      SELECT status, reason, source_job_id FROM storage_cleanup_queue WHERE storage_id = ? AND object_key = ?
    `).get(storageId, objectKey)).toMatchObject({ status: "failed", reason: "gc_unreferenced", source_job_id: job.id });

    const download = (id: string) => app.inject({ url: `/api/v1/exports/${id}/download`, headers: authHeaders });
    await expect(fsp.stat(expired.zipPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(getExportRow(expired.id)).toEqual({ status: "expired", file_path: null });
    expect((await download(expired.id)).statusCode).toBe(409);

    expect(getExportRow(live.id)).toEqual({ status: "ready", file_path: live.filePath });
    const liveDownload = await download(live.id);
    expect(liveDownload.statusCode).toBe(200);
    expect(liveDownload.rawPayload).toEqual(await fsp.readFile(live.zipPath));
    expect(getReleaseRow()).toEqual(originalRelease);

    // Cancel arriving during the final expired ZIP rm still commits its DB cleanup before propagating cancellation.
    db.raw.prepare("DELETE FROM files WHERE id = ?").run(fileId);
    db.raw.prepare("UPDATE exports SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 86_400_000).toISOString(), live.id);
    let cancelledDuringRm = false;
    const originalRm = fsp.rm.bind(fsp);
    const rmSpy = vi.spyOn(fsp, "rm").mockImplementation(async (targetPath, options) => {
      await originalRm(targetPath, options);
      if (String(targetPath) === live.zipPath) {
        cancelledDuringRm = true;
      }
    });
    const lateCancel = new JobCancelledError();
    try {
      await expect(executeGcJob(db, runtime.config, runtime.storageRegistry, {}, {
        jobId: "cancel-gc-after-final-rm",
        type: "gc",
        attempts: 1,
        maxAttempts: 3,
        signal: new AbortController().signal,
        isCancelled: () => cancelledDuringRm,
        throwIfCancelled: () => {
          if (cancelledDuringRm) throw lateCancel;
        },
        updateProgress: () => {},
        acquireLock: () => true,
        releaseLock: () => {}
      })).rejects.toBe(lateCancel);
    } finally {
      rmSpy.mockRestore();
    }
    await expect(fsp.stat(live.zipPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(getExportRow(live.id)).toEqual({ status: "expired", file_path: null });
  });

  it("AC-12: restores full multi-storage backup onto a clean instance with FTS reindex & release re-export, and rejects tampered/malicious backups without data loss", async () => {
    const s3ServerA = await startTestS3Server();
    remoteCleanups.push(() => s3ServerA.close());
    const instA = await bootApp({ s3Server: s3ServerA });

    // Populate Instance A with Local + S3 assets, product, SKU, store, listing, and immutable release
    const store = (
      await instA.runtime.app.inject({
        method: "POST",
        url: "/api/v1/stores",
        headers: instA.authHeaders,
        payload: { name: "Lazada TH 恢复测试店", platform: "lazada", market: "TH", defaultLanguage: "th" }
      })
    ).json();
    const product = (
      await instA.runtime.app.inject({
        method: "POST",
        url: "/api/v1/products",
        headers: instA.authHeaders,
        payload: { spu: "SPU-RESTORE-99", nameZh: "便携咖啡机 泰文测试", status: "active" }
      })
    ).json();
    const sku = (
      await instA.runtime.app.inject({
        method: "POST",
        url: `/api/v1/products/${product.id}/skus`,
        headers: instA.authHeaders,
        payload: { code: "COFFEE-BLK", name: "曜石黑" }
      })
    ).json();

    const localAsset = await uploadAsset(instA.runtime, instA.authHeaders, {
      filename: "coffee-local.png",
      data: await makePng(40, 25, 15, 600, 600),
      productId: product.id,
      storageId: "local"
    });
    const s3Asset = await uploadAsset(instA.runtime, instA.authHeaders, {
      filename: "coffee-s3.png",
      data: await makePng(200, 150, 90, 600, 600),
      productId: product.id,
      storageId: "s3_main"
    });

    const listing = (
      await instA.runtime.app.inject({
        method: "POST",
        url: "/api/v1/listings",
        headers: instA.authHeaders,
        payload: {
          productId: product.id,
          storeId: store.id,
          displayName: "Lazada TH 恢复测试上架",
          language: "th",
          skuIds: [sku.id]
        }
      })
    ).json();
    await instA.runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: instA.authHeaders,
      payload: {
        items: [
          { assetVersionId: localAsset.currentVersionId },
          { assetVersionId: s3Asset.currentVersionId }
        ]
      }
    });
    const relA = (
      await instA.runtime.app.inject({
        method: "POST",
        url: `/api/v1/listings/${listing.id}/releases`,
        headers: instA.authHeaders,
        payload: { isDraftPackage: true, note: "Restore verification release" }
      })
    ).json();

    // Create Full Backup on Instance A
    const bkCreateRes = await instA.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups",
      headers: instA.authHeaders,
      payload: { kind: "full" }
    });
    expect(bkCreateRes.statusCode).toBe(202);
    const bkJob = await waitForJob(instA.runtime, instA.authHeaders, bkCreateRes.json().job.id);
    expect(bkJob.status).toBe("succeeded");
    const bkDlRes = await instA.runtime.app.inject({
      method: "GET",
      url: `/api/v1/backups/${bkCreateRes.json().backup.id}/download`,
      headers: instA.authHeaders
    });
    expect(bkDlRes.statusCode).toBe(200);
    const fullBackupZip = bkDlRes.rawPayload;

    // Boot brand-new clean Instance B with its own fresh S3 server & empty data dir
    const s3ServerB = await startTestS3Server();
    remoteCleanups.push(() => s3ServerB.close());
    const instB = await bootApp({ s3Server: s3ServerB });

    // Restore Full Backup ZIP onto Instance B via multipart upload
    const restoreMp = buildMultipartPayload([
      { name: "file", filename: "full-backup.zip", contentType: "application/zip", data: fullBackupZip }
    ]);
    const restoreRes = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...instB.authHeaders, "content-type": restoreMp.contentType },
      payload: restoreMp.body
    });
    expect(restoreRes.statusCode).toBe(200);
    const restoreBody = restoreRes.json();
    expect(restoreBody.kind).toBe("full");
    expect(restoreBody.restoredFileCount).toBeGreaterThanOrEqual(2);
    expect(restoreBody.reindexed.products).toBeGreaterThanOrEqual(1);
    expect(restoreBody.reindexed.assets).toBeGreaterThanOrEqual(2);
    const audit = instB.runtime.db.raw.prepare(
      "SELECT actor_user_id, details_json FROM activity_events WHERE action = 'backup.restore' AND object_id = ?"
    ).get(restoreBody.backupId);
    expect(audit?.actor_user_id).toBe("system-admin");
    expect(JSON.parse(String(audit?.details_json))).toMatchObject({
      restoredFileCount: restoreBody.restoredFileCount,
      reusedFileCount: restoreBody.reusedFileCount,
      reindexed: restoreBody.reindexed
    });

    // Re-login on Instance B (since restored DB has Instance A's user/session records)
    const loginB = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "x-assetnest-request": "1" },
      payload: { accessCode: "test-access-code" }
    });
    expect(loginB.statusCode).toBe(200);
    const headersB = {
      cookie: extractCookie(loginB.headers["set-cookie"]),
      "x-assetnest-request": "1"
    };

    // Verify FTS search works after restore
    const searchProdB = await instB.runtime.app.inject({
      method: "GET",
      url: `/api/v1/products?q=${encodeURIComponent("咖啡机")}`,
      headers: headersB
    });
    expect(searchProdB.statusCode).toBe(200);
    expect(searchProdB.json().items.some((p: { spu: string }) => p.spu === "SPU-RESTORE-99")).toBe(true);

    // Verify both Local and S3 asset files download with exact SHA-256 on Instance B
    const dlLocalB = await instB.runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${localAsset.id}/versions/${localAsset.currentVersionId}/content`,
      headers: headersB
    });
    expect(dlLocalB.statusCode).toBe(200);
    expect(sha256Hex(dlLocalB.rawPayload)).toBe(localAsset.sha256);

    const dlS3B = await instB.runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${s3Asset.id}/versions/${s3Asset.currentVersionId}/content`,
      headers: headersB
    });
    expect(dlS3B.statusCode).toBe(200);
    expect(sha256Hex(dlS3B.rawPayload)).toBe(s3Asset.sha256);

    // Verify historical Release from Instance A can be re-exported on Instance B
    const reExportB = await instB.runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${relA.id}/exports`,
      headers: headersB,
      payload: {}
    });
    expect(reExportB.statusCode).toBe(202);
    const reJobB = await waitForJob(instB.runtime, headersB, reExportB.json().job.id);
    expect(reJobB.status).toBe("succeeded");

    // Corrupt / malicious backups must be rejected cleanly with zero impact on live Instance B data
    const origEntries = await readZipEntries(fullBackupZip);

    // (a) Tampered DB bytes (SHA-256 mismatch)
    const tamperedDbEntries = Array.from(origEntries.entries()).map(([name, data]) => {
      if (name === "assetnest.db") {
        const copy = Buffer.from(data);
        copy[0] = (copy[0]! + 1) % 256;
        return { name, data: copy };
      }
      return { name, data };
    });
    const tamperedDbZip = await buildZipBuffer(tamperedDbEntries);
    const mpTamperedDb = buildMultipartPayload([
      { name: "file", filename: "tampered-db.zip", contentType: "application/zip", data: tamperedDbZip }
    ]);
    const resTamperedDb = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...headersB, "content-type": mpTamperedDb.contentType },
      payload: mpTamperedDb.body
    });
    expect(resTamperedDb.statusCode).toBeGreaterThanOrEqual(400);
    expect(resTamperedDb.statusCode).toBeLessThan(500);

    // (b) Tampered physical file bytes inside backup ZIP
    const tamperedFileEntries = Array.from(origEntries.entries()).map(([name, data]) => {
      if (name.startsWith("files/")) {
        const copy = Buffer.from(data);
        copy[0] = (copy[0]! + 7) % 256;
        return { name, data: copy };
      }
      return { name, data };
    });
    const tamperedFileZip = await buildZipBuffer(tamperedFileEntries);
    const mpTamperedFile = buildMultipartPayload([
      { name: "file", filename: "tampered-file.zip", contentType: "application/zip", data: tamperedFileZip }
    ]);
    const resTamperedFile = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...headersB, "content-type": mpTamperedFile.contentType },
      payload: mpTamperedFile.body
    });
    expect(resTamperedFile.statusCode).toBeGreaterThanOrEqual(400);
    expect(resTamperedFile.statusCode).toBeLessThan(500);

    // (c) ZIP-Slip traversal entry (patch placeholder "AA/evil.txt" -> "../evil.txt" in raw ZIP headers)
    const rawSlipZip = await buildZipBuffer([
      { name: "AA/evil.txt", data: Buffer.from("pwned") },
      ...Array.from(origEntries.entries()).map(([name, data]) => ({ name, data }))
    ]);
    const zipSlipBuf = Buffer.from(rawSlipZip);
    const needle = Buffer.from("AA/evil.txt");
    const replacement = Buffer.from("../evil.txt");
    let offset = 0;
    while ((offset = zipSlipBuf.indexOf(needle, offset)) !== -1) {
      replacement.copy(zipSlipBuf, offset);
      offset += replacement.length;
    }
    const mpSlip = buildMultipartPayload([
      { name: "file", filename: "slip.zip", contentType: "application/zip", data: zipSlipBuf }
    ]);
    const resSlip = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...headersB, "content-type": mpSlip.contentType },
      payload: mpSlip.body
    });
    expect(resSlip.statusCode).toBe(400);

    // (d) Symlink entry inside ZIP (POSIX S_IFLNK = 0o120777)
    const symlinkZipBuf = await buildZipBuffer([
      { name: "files/evil-link", data: Buffer.from("/etc/passwd"), mode: 0o120777 },
      ...Array.from(origEntries.entries()).map(([name, data]) => ({ name, data }))
    ]);
    const mpSymlink = buildMultipartPayload([
      { name: "file", filename: "symlink.zip", contentType: "application/zip", data: symlinkZipBuf }
    ]);
    const resSymlink = await instB.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...headersB, "content-type": mpSymlink.contentType },
      payload: mpSymlink.body
    });
    expect(resSymlink.statusCode).toBe(400);

    // Live Instance B data must remain completely intact after all rejected restores
    const verifyProdB = await instB.runtime.app.inject({
      method: "GET",
      url: "/api/v1/products",
      headers: headersB
    });
    expect(verifyProdB.statusCode).toBe(200);
    expect(verifyProdB.json().items.some((p: { spu: string }) => p.spu === "SPU-RESTORE-99")).toBe(true);
  });

  it("restores v0.2.0 full backups with post-snapshot files without accessing their storage", async () => {
    const source = await bootApp({ extraLocalStorageIds: ["second"] });
    const createFullBackup = async () => {
      const backup = await source.runtime.app.inject({
        method: "POST", url: "/api/v1/backups", headers: source.authHeaders, payload: { kind: "full" }
      });
      expect(backup.statusCode, backup.body).toBe(202);
      expect((await waitForJob(source.runtime, source.authHeaders, backup.json().job.id)).status).toBe("succeeded");
      const download = await source.runtime.app.inject({
        method: "GET", url: `/api/v1/backups/${backup.json().backup.id}/download`, headers: source.authHeaders
      });
      expect(download.statusCode).toBe(200);
      return readZipEntries(download.rawPayload);
    };

    const coveredBytes = await makePng(10, 20, 30, 32, 32);
    await uploadAsset(source.runtime, source.authHeaders, { filename: "before-snapshot.png", data: coveredBytes });
    const snapshot = await createFullBackup();
    await uploadAsset(source.runtime, source.authHeaders, {
      filename: "after-snapshot.png", data: await makePng(30, 20, 10, 32, 32), storageId: "second"
    });
    const entries = await createFullBackup();
    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as {
      appVersion: string;
      database: { zipPath: string };
      files: Array<{ fileId: string; storageId: string; objectKey: string; zipPath: string }>;
    };
    const originalAppVersion = manifest.appVersion;
    expect(manifest.files).toHaveLength(2);
    const covered = manifest.files[0]!;
    const extra = manifest.files[1]!;
    expect([covered.storageId, extra.storageId]).toEqual(["local", "second"]);

    // v0.2.0 packaged the earlier database snapshot with the later live file listing.
    const dbPath = manifest.database.zipPath;
    const snapshotDb = snapshot.get(dbPath)!;
    const nonReadyPath = path.join(source.dir, "non-ready.sqlite");
    fs.writeFileSync(nonReadyPath, entries.get(dbPath)!);
    const nonReadyDb = new DatabaseSync(nonReadyPath);
    try {
      nonReadyDb.prepare("UPDATE files SET state = 'staging' WHERE id = ?").run(extra.fileId);
    } finally {
      nonReadyDb.close();
    }

    const target = await bootApp({ extraLocalStorageIds: ["second"] });
    const restore = async (files: typeof manifest.files, appVersion = "0.2.0", database = snapshotDb) => {
      const restoreManifest = {
        ...manifest, appVersion, files, fileCount: files.length,
        database: { zipPath: dbPath, sha256: sha256Hex(database), sizeBytes: database.length }
      };
      const zip = await buildZipBuffer([
        { name: dbPath, data: database },
        { name: "manifest.json", data: Buffer.from(JSON.stringify(restoreManifest)) },
        ...Array.from(new Set(files.map((file) => file.zipPath)),
          (name) => ({ name, data: entries.get(name)! }))
      ]);
      const multipart = buildMultipartPayload([
        { name: "file", filename: "restore.zip", contentType: "application/zip", data: zip }
      ]);
      return target.runtime.app.inject({
        method: "POST", url: "/api/v1/backups/restore",
        headers: { ...target.authHeaders, "content-type": multipart.contentType }, payload: multipart.body
      });
    };

    const local = target.runtime.storageRegistry.require("local");
    const second = target.runtime.storageRegistry.require("second");
    const spies = [vi.spyOn(second, "testConnection"), vi.spyOn(second, "exists"), vi.spyOn(second, "put")];
    try {
      const missing = await restore([extra]);
      expect(missing.statusCode, missing.body).toBe(400);
      expect(missing.json().error.message).toContain("缺少数据库中的就绪文件");
      for (const result of [
        await restore([covered, extra, extra]),
        await restore([{ ...covered, objectKey: extra.objectKey }, extra]),
        await restore([covered, extra], originalAppVersion),
        await restore([covered, extra], "0.2.0", fs.readFileSync(nonReadyPath))
      ]) {
        expect(result.statusCode, result.body).toBe(400);
        expect(result.json().error.message).toContain("与数据库原始文件记录不一致或重复");
      }
      expect(await local.exists(covered.objectKey)).toBe(false);

      const restored = await restore([covered, extra]);
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.json()).toMatchObject({ restoredFileCount: 1, reusedFileCount: 0 });
      expect(target.runtime.db.raw.prepare("SELECT id FROM files").all()).toEqual([{ id: covered.fileId }]);
      const { stream } = await local.get(covered.objectKey);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(coveredBytes);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it.each(["chain", "swap"] as const)("restores full backup objects and file rows with a one-hop %s mapping", async (mode) => {
    const source = await bootApp({ extraLocalStorageIds: ["second"] });
    const sharedBytes = await makePng(10, 20, 30, 32, 32);
    const localAsset = await uploadAsset(source.runtime, source.authHeaders, {
      filename: "local.png", data: sharedBytes
    });
    const secondAsset = await uploadAsset(source.runtime, source.authHeaders, {
      filename: "second.png", data: sharedBytes, storageId: "second"
    });
    const distinctAsset = await uploadAsset(source.runtime, source.authHeaders, {
      filename: "distinct.png", data: await makePng(30, 20, 10, 32, 32), storageId: "second"
    });
    const backup = await source.runtime.app.inject({
      method: "POST", url: "/api/v1/backups", headers: source.authHeaders, payload: { kind: "full" }
    });
    expect(backup.statusCode).toBe(202);
    expect((await waitForJob(source.runtime, source.authHeaders, backup.json().job.id)).status).toBe("succeeded");
    const download = await source.runtime.app.inject({
      method: "GET", url: `/api/v1/backups/${backup.json().backup.id}/download`, headers: source.authHeaders
    });
    expect(download.statusCode).toBe(200);

    const target = await bootApp({ extraLocalStorageIds: ["second", "third"] });
    const restore = (mapping: Record<string, string>) => {
      const multipart = buildMultipartPayload([
        { name: "file", filename: "restore.zip", contentType: "application/zip", data: download.rawPayload },
        { name: "targetStorageMapping", value: JSON.stringify(mapping) }
      ]);
      return target.runtime.app.inject({
        method: "POST", url: "/api/v1/backups/restore",
        headers: { ...target.authHeaders, "content-type": multipart.contentType }, payload: multipart.body
      });
    };
    const fetchContent = (asset: typeof localAsset, headers: Record<string, string>) => target.runtime.app.inject({
      method: "GET", url: `/api/v1/assets/${asset.id}/versions/${asset.currentVersionId}/content`, headers
    });

    if (mode === "chain") {
      const liveAsset = await uploadAsset(target.runtime, target.authHeaders, {
        filename: "live.png", data: await makePng(40, 50, 60, 32, 32), storageId: "second"
      });
      const put = vi.spyOn(target.runtime.storageRegistry.require("second"), "put");
      try {
        const conflict = await restore({ local: "second" });
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().error).toMatchObject({
          code: "CONFLICT", message: expect.stringContaining("违反文件唯一约束")
        });
        expect(put.mock.calls.map(([key]) => key)).toEqual([expect.stringMatching(/^_assetnest_probe\//)]);
        expect(target.runtime.db.raw.prepare("SELECT id FROM assets WHERE id = ?").get(liveAsset.id))
          .toEqual({ id: liveAsset.id });
        const liveContent = await fetchContent(liveAsset, target.authHeaders);
        expect(liveContent.statusCode).toBe(200);
        expect(sha256Hex(liveContent.rawPayload)).toBe(liveAsset.sha256);
      } finally {
        put.mockRestore();
      }
    }

    const secondTarget = mode === "chain" ? "third" : "local";
    const restored = await restore({ local: "second", second: secondTarget });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().restoredFileCount).toBe(3);
    const login = await target.runtime.app.inject({
      method: "POST", url: "/api/v1/auth/login", headers: { "x-assetnest-request": "1" },
      payload: { accessCode: "test-access-code" }
    });
    expect(login.statusCode).toBe(200);
    const headers = { cookie: extractCookie(login.headers["set-cookie"]) };
    const storageByVersion = target.runtime.db.raw.prepare(`
      SELECT f.storage_id FROM asset_versions v JOIN files f ON f.id = v.file_id WHERE v.id = ?
    `);
    for (const [asset, storageId] of [[localAsset, "second"], [secondAsset, secondTarget], [distinctAsset, secondTarget]] as const) {
      expect(storageByVersion.get(asset.currentVersionId)).toEqual({ storage_id: storageId });
      const content = await fetchContent(asset, headers);
      expect(content.statusCode).toBe(200);
      expect(sha256Hex(content.rawPayload)).toBe(asset.sha256);
    }
  });

  it("rejects invalid and unavailable explicit mappings for metadata restores through both entry points", async () => {
    const { runtime, authHeaders } = await bootApp({ extraLocalStorageIds: ["disabled"] });
    const liveAsset = await uploadAsset(runtime, authHeaders, {
      filename: "metadata.png", data: await makePng(10, 20, 30, 32, 32)
    });
    const backup = await runtime.app.inject({
      method: "POST", url: "/api/v1/backups", headers: authHeaders, payload: { kind: "metadata" }
    });
    expect(backup.statusCode).toBe(202);
    expect((await waitForJob(runtime, authHeaders, backup.json().job.id)).status).toBe("succeeded");
    const backupId = backup.json().backup.id;
    const download = await runtime.app.inject({
      method: "GET", url: `/api/v1/backups/${backupId}/download`, headers: authHeaders
    });
    expect(download.statusCode).toBe(200);

    for (const [mapping, message] of [
      [{ local: "missing" }, "missing"],
      [{ local: "disabled" }, "disabled"],
      [{ "": "local" }, "ID 不能为空"],
      [{ local: " " }, "ID 不能为空"],
      [{ local: 1 }, "number"],
      [[], "array"]
    ] as const) {
      const multipart = buildMultipartPayload([
        { name: "file", filename: "metadata.zip", contentType: "application/zip", data: download.rawPayload },
        { name: "targetStorageMapping", value: JSON.stringify(mapping) }
      ]);
      for (const response of await Promise.all([
        runtime.app.inject({
          method: "POST", url: "/api/v1/backups/restore", headers: authHeaders,
          payload: { backupId, targetStorageMapping: mapping }
        }),
        runtime.app.inject({
          method: "POST", url: "/api/v1/backups/restore",
          headers: { ...authHeaders, "content-type": multipart.contentType }, payload: multipart.body
        })
      ])) {
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().error).toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining(message) });
      }
    }
    expect(runtime.db.raw.prepare("SELECT id FROM backups WHERE id = ?").get(backupId)).toEqual({ id: backupId });
    expect(runtime.db.raw.prepare("SELECT storage_id FROM files WHERE sha256 = ?").get(liveAsset.sha256))
      .toEqual({ storage_id: "local" });
    expect(runtime.db.raw.prepare("SELECT id FROM activity_events WHERE action = 'backup.restore'").get())
      .toBeUndefined();
  });

  it.each([
    "search", "audit", "shared-entry", "aliased-entry", "manifest-source", "manifest-key"
  ] as const)("keeps live data readable without writing restore objects on %s failure", async (failure) => {
    const source = await bootApp();
    const asset = await uploadAsset(source.runtime, source.authHeaders, {
      filename: "restore-source.png",
      data: await makePng(20, 40, 60, 32, 32)
    });
    const backup = await source.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups",
      headers: source.authHeaders,
      payload: { kind: "full" }
    });
    expect(backup.statusCode).toBe(202);
    expect((await waitForJob(source.runtime, source.authHeaders, backup.json().job.id)).status)
      .toBe("succeeded");
    const download = await source.runtime.app.inject({
      method: "GET",
      url: `/api/v1/backups/${backup.json().backup.id}/download`,
      headers: source.authHeaders
    });
    expect(download.statusCode).toBe(200);

    const entries = await readZipEntries(download.rawPayload);
    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8"));
    const dbBytes = entries.get(manifest.database.zipPath)!;
    const target = await bootApp();
    const overlapsDb = failure === "shared-entry" || failure === "aliased-entry";
    if (failure === "search") {
      const brokenPath = path.join(source.dir, "broken.sqlite");
      fs.writeFileSync(brokenPath, dbBytes);
      const broken = new DatabaseSync(brokenPath);
      try {
        broken.exec("DROP TABLE search_documents;");
        expect(broken.prepare("PRAGMA integrity_check;").get()).toEqual({ integrity_check: "ok" });
      } finally {
        broken.close();
      }
      const brokenBytes = fs.readFileSync(brokenPath);
      manifest.database.sha256 = sha256Hex(brokenBytes);
      manifest.database.sizeBytes = brokenBytes.length;
      entries.set(manifest.database.zipPath, brokenBytes);
    } else if (overlapsDb) {
      const restoreObject = manifest.files.find((file: { sha256: string }) => file.sha256 === asset.sha256);
      let zipPath = manifest.database.zipPath;
      if (failure === "aliased-entry") {
        const caseInsensitive = fs.existsSync(path.join(target.dir, "CONFIG.YAML"));
        zipPath = `./${caseInsensitive ? zipPath.toUpperCase() : zipPath}`;
      }
      entries.delete(restoreObject.zipPath);
      entries.set(zipPath, dbBytes);
      restoreObject.zipPath = zipPath;
      restoreObject.sha256 = manifest.database.sha256;
      restoreObject.sizeBytes = manifest.database.sizeBytes;
    } else if (failure === "manifest-source") {
      manifest.files[0].storageId = "other";
    } else if (failure === "manifest-key") {
      manifest.files[0].objectKey = "originals/wrong-key";
    }
    entries.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
    const zip = failure === "audit"
      ? download.rawPayload
      : await buildZipBuffer(Array.from(entries, ([name, data]) => ({ name, data })));
    const marker = await target.runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers: target.authHeaders,
      payload: { spu: "RESTORE-TARGET-MARKER", nameZh: "目标库标记" }
    });
    expect(marker.statusCode).toBe(201);
    const local = target.runtime.storageRegistry.require("local");
    for (const file of manifest.files) {
      expect(await local.exists(file.objectKey)).toBe(false);
    }
    expect(target.runtime.worker.isRunning()).toBe(true);

    const multipart = buildMultipartPayload([
      { name: "file", filename: "restore.zip", contentType: "application/zip", data: zip }
    ]);
    const put = vi.spyOn(local, "put");
    const audit = failure === "audit"
      ? vi.spyOn(activity, "recordActivity").mockImplementationOnce(() => {
          throw new Error("Injected restore audit failure");
        })
      : undefined;
    try {
      const restore = await target.runtime.app.inject({
        method: "POST",
        url: "/api/v1/backups/restore",
        headers: { ...target.authHeaders, "content-type": multipart.contentType },
        payload: multipart.body
      });
      if (overlapsDb) {
        expect(restore.statusCode).toBe(400);
        expect(restore.json().error.message).toContain("与数据库暂存路径重合");
        expect(put).not.toHaveBeenCalled();
      } else if (failure === "manifest-source" || failure === "manifest-key") {
        expect(restore.statusCode).toBe(400);
        expect(restore.json().error.message).toContain("与数据库原始文件记录不一致");
        expect(put).not.toHaveBeenCalled();
      } else {
        expect(restore.statusCode).toBe(500);
      }
      if (audit) {
        expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          action: "backup.restore",
          details: expect.objectContaining({ restoredFileCount: manifest.files.length, reusedFileCount: 0 })
        }));
      }
      const writtenKeys = put.mock.calls.map(([key]) => key);
      for (const file of manifest.files) {
        expect(writtenKeys).not.toContain(file.objectKey);
        expect(await local.exists(file.objectKey)).toBe(false);
      }
    } finally {
      audit?.mockRestore();
      put.mockRestore();
    }
    expect(target.runtime.db.raw.prepare("SELECT spu FROM products WHERE id = ?").get(marker.json().id))
      .toEqual({ spu: "RESTORE-TARGET-MARKER" });
    const products = await target.runtime.app.inject({
      method: "GET",
      url: "/api/v1/products",
      headers: target.authHeaders
    });
    expect(products.statusCode).toBe(200);
    expect(products.json().items).toEqual([expect.objectContaining({ spu: "RESTORE-TARGET-MARKER" })]);
    expect(target.runtime.worker.isRunning()).toBe(true);
    expect(target.runtime.db.raw.prepare(
      "SELECT id FROM activity_events WHERE action = 'backup.restore' AND object_id = ?"
    ).get(manifest.backupId)).toBeUndefined();
  });

  it.each(["put", "cutover", "snapshot", "sidecar", "rollback", "rollback-put"] as const)(
    "keeps the active database and rolls back full restore objects on %s failure", async (failure) => {
      const recoveryFailure = failure === "rollback-put";
      const snapshotFailure = failure === "snapshot" || failure === "sidecar";
      const source = await bootApp();
      const sourceAssets = [];
      for (const color of recoveryFailure ? [40, 80, 120, 160] : [40, 80, 120]) {
        sourceAssets.push(await uploadAsset(source.runtime, source.authHeaders, {
          filename: `restore-${color}.png`, data: await makePng(color, 60, 100, 32, 32)
        }));
      }
      const backup = await source.runtime.app.inject({
        method: "POST", url: "/api/v1/backups", headers: source.authHeaders, payload: { kind: "full" }
      });
      expect(backup.statusCode).toBe(202);
      expect((await waitForJob(source.runtime, source.authHeaders, backup.json().job.id)).status).toBe("succeeded");
      const download = await source.runtime.app.inject({
        method: "GET", url: `/api/v1/backups/${backup.json().backup.id}/download`, headers: source.authHeaders
      });
      expect(download.statusCode).toBe(200);
      const entries = await readZipEntries(download.rawPayload);
      const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8"));
      expect(manifest.files).toHaveLength(recoveryFailure ? 4 : 3);
      const [overwritten, created, reused, otherOverwrite] = recoveryFailure
        ? [manifest.files[2], manifest.files[0], manifest.files[3], manifest.files[1]]
        : manifest.files;
      const backupBytes = entries.get(overwritten.zipPath)!;
      const oldBytes = Buffer.from(backupBytes);
      oldBytes[oldBytes.length - 1] ^= 0xff;
      const reusedBytes = entries.get(reused.zipPath)!;
      const otherOldBytes = Buffer.from("second pre-restore object");

      const target = await bootApp();
      const { app, db, storageRegistry, worker } = target.runtime;
      const provider = storageRegistry.require("local");
      const liveAsset = await uploadAsset(target.runtime, target.authHeaders, {
        filename: "live.png", data: backupBytes
      });
      // Let the worker finish using the good image before simulating pre-existing corruption.
      await worker.waitForIdle();
      await provider.delete(overwritten.objectKey);
      await provider.put(overwritten.objectKey, Readable.from(oldBytes), { contentLength: oldBytes.length });
      await provider.put(reused.objectKey, Readable.from(reusedBytes), { contentLength: reusedBytes.length });
      if (recoveryFailure) {
        await provider.put(otherOverwrite.objectKey, Readable.from(otherOldBytes), { contentLength: otherOldBytes.length });
      }
      expect(await provider.exists(created.objectKey)).toBe(false);

      const restore = () => {
        const multipart = buildMultipartPayload([
          { name: "file", filename: "restore.zip", contentType: "application/zip", data: download.rawPayload }
        ]);
        return app.inject({
          method: "POST", url: "/api/v1/backups/restore",
          headers: { ...target.authHeaders, "content-type": multipart.contentType }, payload: multipart.body
        });
      };
      const fetchContent = (asset: typeof liveAsset, headers: Record<string, string>) => app.inject({
        method: "GET", headers,
        url: `/api/v1/assets/${asset.id}/versions/${asset.currentVersionId}/content`
      });
      const copy = fs.copyFileSync;
      const originalPut = provider.put.bind(provider);
      const originalGet = provider.get.bind(provider);
      const originalDelete = provider.delete.bind(provider);
      const effects: Array<[string, string]> = [];
      const tempDir = target.config.uploads.tempDir;
      const restoreTempEntries = () => fs.readdirSync(tempDir).filter((name) => name.startsWith("restore-"));
      const sidecarsBeforePut: Array<{ relativePath: string }> = [];
      let recoveryPath: string | undefined;
      let sidecarPath: string | undefined;
      let lockRead: Promise<Buffer> | undefined;
      let contenderEntered = false;
      let contenderEnteredBeforeRollback = false;
      const privateError = "injected error with private endpoint credentials";
      const put = vi.spyOn(provider, "put").mockImplementation(async (key, stream, options) => {
        if (key.startsWith("originals/")) effects.push(["put", key]);
        const overwrite = recoveryFailure ? [otherOverwrite, overwritten].find((entry) => entry.objectKey === key) : undefined;
        if (overwrite && options?.sha256 === overwrite.sha256) {
          const recoveryDir = path.join(tempDir, restoreTempEntries().find((name) => name.startsWith("restore-recovery-"))!);
          const sidecar = fs.readdirSync(recoveryDir).filter((name) => name.endsWith(".json"))
            .map((name) => JSON.parse(fs.readFileSync(path.join(recoveryDir, name), "utf8")))
            .find((record) => record.objectKey === key);
          expect(sidecar).toBeDefined();
          expect(fs.readFileSync(path.join(recoveryDir, sidecar.relativePath)))
            .toEqual(key === overwritten.objectKey ? oldBytes : otherOldBytes);
          sidecarsBeforePut.push(sidecar);
        }
        if (recoveryFailure && key === overwritten.objectKey) {
          if (options?.sha256 !== sha256Hex(oldBytes)) await originalPut(key, stream, options);
          throw new Error(privateError);
        }
        await originalPut(key, stream, options);
        if (key !== created.objectKey) return;
        if (failure === "put") {
          lockRead = storageRegistry.withObjectLock("local", overwritten.objectKey, async () => {
            contenderEntered = true;
            return buffer((await originalGet(overwritten.objectKey)).stream);
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          contenderEnteredBeforeRollback = contenderEntered;
        }
        if (failure === "put" || failure === "rollback") throw new Error(privateError);
      });
      const remove = vi.spyOn(provider, "delete").mockImplementation(async (key) => {
        if (key.startsWith("originals/")) effects.push(["delete", key]);
        if (failure === "rollback" && key === created.objectKey) throw new Error(privateError);
        await originalDelete(key);
      });
      const get = vi.spyOn(provider, "get").mockImplementation(async (key, options) => {
        if (key === overwritten.objectKey && failure === "snapshot") throw new Error(privateError);
        const result = await originalGet(key, options);
        return key === overwritten.objectKey ? { ...result, contentType: "application/x-original" } : result;
      });
      const writeFile = fsp.writeFile;
      const writeSidecar = failure === "sidecar" ? vi.spyOn(fsp, "writeFile").mockImplementation(async (file, data, options) => {
        if (typeof file === "string" && path.basename(path.dirname(file)).startsWith("restore-recovery-")) {
          throw new Error(privateError);
        }
        await writeFile(file, data, options);
      }) : undefined;
      const cutover = vi.spyOn(fs, "copyFileSync").mockImplementation((sourcePath, destination, mode) => {
        if (failure === "cutover" && destination === db.path) throw new Error(privateError);
        copy(sourcePath, destination, mode);
      });
      const originalProbe = provider.testConnection.bind(provider);
      const probe = vi.spyOn(provider, "testConnection");
      if (failure === "cutover") {
        probe.mockImplementationOnce(async () => {
          // Both requests can reach the restore handler during preflight, before maintenance mode.
          const overlapping = await restore();
          expect(overlapping.statusCode, overlapping.body).toBe(409);
          expect(overlapping.json().error.message).toContain("已有恢复任务");
          expect(worker.isRunning()).toBe(true);
          expect(effects).toEqual([]);
          return originalProbe();
        });
      }
      try {
        const rejected = await restore();
        expect(rejected.statusCode, rejected.body).toBe(500);
        expect(rejected.body).not.toContain(privateError);
        expect(rejected.body).not.toContain(tempDir);
        expect(rejected.json().error.message).toContain({
          put: "写入或核对目标对象失败", cutover: "切换数据库失败",
          snapshot: "保存覆盖前的原对象失败", sidecar: "保存覆盖前的原对象失败",
          rollback: "1 个对象回滚失败", "rollback-put": "1 个对象回滚失败"
        }[failure]);
        if (failure === "rollback") {
          expect(rejected.json().error.details.rollbackFailures).toEqual([
            { storageId: "local", objectKey: created.objectKey, action: "delete" }
          ]);
        }
        if (recoveryFailure) {
          const failures = rejected.json().error.details.rollbackFailures;
          recoveryPath = failures[0].recovery.relativePath;
          sidecarPath = failures[0].recovery.sidecarRelativePath;
          expect(recoveryPath).toMatch(/^restore-recovery-[^/\\]+[/\\]\d+$/);
          expect(sidecarPath).toBe(`${recoveryPath}.json`);
          expect(rejected.json().error.message).toContain(`上传临时目录下的恢复目录：${path.dirname(recoveryPath!)}`);
          expect(failures).toEqual([{
            storageId: "local", objectKey: overwritten.objectKey, action: "restore",
            recovery: { relativePath: recoveryPath, sidecarRelativePath: sidecarPath, sha256: sha256Hex(oldBytes), sizeBytes: oldBytes.length }
          }]);
          expect(effects).toEqual([
            ["put", created.objectKey], ["put", otherOverwrite.objectKey], ["put", overwritten.objectKey],
            ["put", overwritten.objectKey], ["put", otherOverwrite.objectKey], ["delete", created.objectKey]
          ]);
        } else if (snapshotFailure) {
          expect(effects).toEqual([]);
        } else {
          expect(effects).toEqual([
            ["put", overwritten.objectKey], ["put", created.objectKey],
            ["delete", created.objectKey], ["put", overwritten.objectKey]
          ]);
        }
        if (!snapshotFailure) {
          expect(put).toHaveBeenCalledWith(overwritten.objectKey, expect.anything(), {
            contentLength: oldBytes.length, contentType: "application/x-original", sha256: sha256Hex(oldBytes), overwrite: true
          });
        }
      } finally {
        probe.mockRestore();
        cutover.mockRestore();
        writeSidecar?.mockRestore();
        get.mockRestore();
        remove.mockRestore();
        put.mockRestore();
      }

      if (failure === "put") {
        expect(await lockRead).toEqual(oldBytes);
        expect(contenderEnteredBeforeRollback).toBe(false);
      }
      expect(await provider.exists(created.objectKey)).toBe(failure === "rollback");
      const reusedObject = await provider.get(reused.objectKey);
      expect(await buffer(reusedObject.stream)).toEqual(reusedBytes);
      const live = await fetchContent(liveAsset, target.authHeaders);
      expect(live.statusCode, live.body).toBe(200);
      expect(live.rawPayload).toEqual(recoveryFailure ? backupBytes : oldBytes);
      expect((await app.inject({ url: "/healthz" })).json()).toMatchObject({ status: "ok", dbReady: true });
      expect(worker.isRunning()).toBe(true);
      expect(db.raw.prepare("SELECT id FROM activity_events WHERE action = 'backup.restore' AND object_id = ?")
        .get(manifest.backupId)).toBeUndefined();
      if (recoveryFailure) {
        expect(await buffer((await provider.get(otherOverwrite.objectKey)).stream)).toEqual(otherOldBytes);
        const snapshot = path.join(tempDir, recoveryPath!);
        const sidecar = path.join(tempDir, sidecarPath!);
        const recoveryDir = path.dirname(snapshot);
        const expectedSidecar = {
          storageId: "local", objectKey: overwritten.objectKey, relativePath: path.basename(snapshot),
          sha256: sha256Hex(oldBytes), sizeBytes: oldBytes.length, contentType: "application/x-original"
        };
        expect(sidecarsBeforePut).toEqual([{
          storageId: "local", objectKey: otherOverwrite.objectKey, relativePath: expect.stringMatching(/^\d+$/),
          sha256: sha256Hex(otherOldBytes), sizeBytes: otherOldBytes.length
        }, expectedSidecar]);
        const expectRecoveryPair = () => {
          expect(fs.readdirSync(recoveryDir).sort()).toEqual([path.basename(snapshot), path.basename(sidecar)]);
          expect(fs.readFileSync(snapshot)).toEqual(oldBytes);
          expect(JSON.parse(fs.readFileSync(sidecar, "utf8"))).toEqual(expectedSidecar);
        };
        expect(restoreTempEntries()).toEqual([path.basename(recoveryDir)]);
        expect(fs.statSync(recoveryDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(snapshot).mode & 0o777).toBe(0o600);
        expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
        expectRecoveryPair();

        const cacheDir = target.config.cache.path;
        const outsideThumbs = path.join(cacheDir, "keep.txt");
        fs.writeFileSync(outsideThumbs, "unrelated to thumbnails");
        const thumbs = path.join(cacheDir, "thumbs");
        const overlappingUploads = path.join(thumbs, "uploads");
        fs.renameSync(tempDir, overlappingUploads);
        fs.symlinkSync(overlappingUploads, tempDir, "dir");
        const pendingUpload = path.join(tempDir, "pending.part");
        fs.writeFileSync(pendingUpload, "pending upload bytes");
        const cachedFile = path.join(thumbs, "test.webp");
        fs.writeFileSync(cachedFile, "thumbnail");
        const cleared = await app.inject({ method: "POST", url: "/api/v1/cache/clear", headers: target.authHeaders });
        expect(cleared.statusCode, cleared.body).toBe(200);
        expect(cleared.json().clearedFiles).toBeGreaterThanOrEqual(1);
        expect(cleared.json().freedBytes).toBeGreaterThanOrEqual(9);
        expect(fs.existsSync(cachedFile)).toBe(false);
        expect(fs.readFileSync(pendingUpload, "utf8")).toBe("pending upload bytes");
        expectRecoveryPair();

        fs.writeFileSync(cachedFile, "thumbnail");
        const restored = await restore();
        expect(restored.statusCode, restored.body).toBe(200);
        expect(fs.existsSync(cachedFile)).toBe(false);
        expect(fs.readFileSync(outsideThumbs, "utf8")).toBe("unrelated to thumbnails");
        expect(restoreTempEntries()).toEqual([path.basename(recoveryDir)]);
        expectRecoveryPair();

        const relocatedThumbs = path.join(target.dir, "relocated-thumbs");
        fs.renameSync(thumbs, relocatedThumbs);
        fs.unlinkSync(tempDir);
        fs.symlinkSync(path.join(relocatedThumbs, "uploads"), tempDir, "dir");
        for (const aliasTarget of [tempDir, recoveryDir]) {
          fs.symlinkSync(aliasTarget, thumbs, "dir");
          const clearedAlias = await app.inject({ method: "POST", url: "/api/v1/cache/clear", headers: source.authHeaders });
          expect(clearedAlias.statusCode, clearedAlias.body).toBe(200);
          expect(clearedAlias.json()).toMatchObject({ clearedFiles: 0, freedBytes: 0 });
          expect(fs.readFileSync(pendingUpload, "utf8")).toBe("pending upload bytes");
          expectRecoveryPair();
          fs.unlinkSync(thumbs);
        }
      } else {
        expect(restoreTempEntries()).toEqual([]);
      }

      if (failure === "cutover") {
        effects.length = 0;
        const retryPut = vi.spyOn(provider, "put").mockImplementation(async (key, stream, options) => {
          if (key.startsWith("originals/")) effects.push(["put", key]);
          await originalPut(key, stream, options);
        });
        const retryDelete = vi.spyOn(provider, "delete");
        try {
          const restored = await restore();
          expect(restored.statusCode, restored.body).toBe(200);
          expect(restored.json()).toMatchObject({ restoredFileCount: 2, reusedFileCount: 1 });
          expect(effects).toEqual([["put", overwritten.objectKey], ["put", created.objectKey]]);
          expect(restoreTempEntries()).toEqual([]);
          expect(retryDelete.mock.calls.map(([key]) => key)).not.toContain(created.objectKey);
          const audit = db.raw.prepare("SELECT details_json FROM activity_events WHERE action = 'backup.restore' AND object_id = ?")
            .get(manifest.backupId);
          expect(JSON.parse(String(audit?.details_json))).toMatchObject({ restoredFileCount: 2, reusedFileCount: 1 });
          for (const asset of sourceAssets) {
            const content = await fetchContent(asset, source.authHeaders);
            expect(content.statusCode, content.body).toBe(200);
            expect(sha256Hex(content.rawPayload)).toBe(asset.sha256);
          }
          expect((await app.inject({ url: "/healthz" })).json()).toMatchObject({ status: "ok", dbReady: true });
          expect(worker.isRunning()).toBe(true);
        } finally {
          retryDelete.mockRestore();
          retryPut.mockRestore();
        }
      }
    }
  );

  it("restores and upgrades a legacy metadata backup even if cache cleanup fails", async () => {
    const target = await bootApp();
    const currentVersion = getCurrentSchemaVersion(target.runtime.db);
    const migrationsDir = getDefaultMigrationsDir();
    const legacyMigrationsDir = fs.mkdtempSync(path.join(target.dir, "legacy-migrations-"));
    for (const name of fs.readdirSync(migrationsDir).filter((file) => /^000[1-7]_.*\.sql$/.test(file))) {
      fs.copyFileSync(path.join(migrationsDir, name), path.join(legacyMigrationsDir, name));
    }
    const legacyPath = path.join(target.dir, "legacy.sqlite");
    const legacy = openDatabase({ dbPath: legacyPath });
    try {
      runMigrations(legacy, legacyMigrationsDir);
      expect(getCurrentSchemaVersion(legacy)).toBe(7);
      legacy.raw.exec(`
        INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
        VALUES ('legacy-admin', 'admin', 'Legacy admin', 'access_code_managed', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO products (id, spu, name_zh, created_at, updated_at)
        VALUES ('legacy-product', 'LEGACY-SPU', 'legacysearchtoken', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO storage_providers (id, name, type, config_ref, created_at, updated_at)
        VALUES ('legacy-storage', 'Legacy storage', 'local', 'storage.providers.legacy-storage', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, state, created_at, updated_at)
        VALUES ('legacy-file', 'legacy-storage', 'originals/legacy', 'legacy-hash', 1, 'image/png', 'ready', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
    } finally {
      legacy.close();
    }

    const dbBytes = fs.readFileSync(legacyPath);
    const zip = await buildZipBuffer([
      { name: "assetnest.db", data: dbBytes },
      { name: "manifest.json", data: Buffer.from(JSON.stringify({
        formatVersion: 1,
        backupId: "legacy-metadata",
        kind: "metadata",
        schemaVersion: 7,
        createdAt: new Date().toISOString(),
        database: { zipPath: "assetnest.db", sizeBytes: dbBytes.length, sha256: sha256Hex(dbBytes) },
        fileCount: 0,
        files: []
      })) }
    ]);
    const multipart = buildMultipartPayload([
      { name: "file", filename: "legacy.zip", contentType: "application/zip", data: zip }
    ]);
    fs.rmdirSync(target.config.cache.path);
    fs.writeFileSync(target.config.cache.path, "cache path is a regular file");
    const readCachePath = vi.spyOn(fsp, "lstat");
    const restore = await target.runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups/restore",
      headers: { ...target.authHeaders, "content-type": multipart.contentType },
      payload: multipart.body
    }).finally(() => {
      const lookup = readCachePath.mock.calls.findIndex(([file]) => file === path.join(target.config.cache.path, "thumbs"));
      const result = readCachePath.mock.results[lookup];
      readCachePath.mockRestore();
      return expect(result?.value).rejects.toMatchObject({ code: "ENOTDIR" });
    });
    expect(restore.statusCode).toBe(200);
    expect(restore.json()).toMatchObject({
      kind: "metadata", schemaVersion: 7, restoredFileCount: 0, reusedFileCount: 0,
      reindexed: { products: 1, assets: 0, listings: 0 }
    });
    const { db } = target.runtime;
    expect(getCurrentSchemaVersion(db)).toBe(currentVersion);
    expect(db.raw.prepare("SELECT storage_id FROM files WHERE id = 'legacy-file'").get())
      .toEqual({ storage_id: "legacy-storage" });
    expect(db.raw.prepare("SELECT enabled, status FROM storage_providers WHERE id = 'legacy-storage'").get())
      .toEqual({ enabled: 0, status: "missing_config" });
    expect(db.raw.prepare("SELECT purchase_price FROM products WHERE id = 'legacy-product'").get())
      .toEqual({ purchase_price: null });
    expect(db.raw.prepare("SELECT entity_id FROM search_fts WHERE search_fts MATCH 'legacysearchtoken'").all())
      .toEqual([{ entity_id: "legacy-product" }]);
    expect(db.raw.prepare("SELECT actor_user_id FROM activity_events WHERE action = 'backup.restore'").get())
      .toEqual({ actor_user_id: null });
  });

  it("AC-13 & AC-14: enforces auth/CSRF on M4 routes, blocks/recovers cleanly when remote storage goes offline, rejects oversized uploads with 413, and regenerates thumbnails after cache clear", async () => {
    const s3Server = await startTestS3Server();
    remoteCleanups.push(() => s3Server.close());
    const { runtime, cookie, authHeaders, dataDir } = await bootApp({
      s3Server,
      maxFileSizeMb: 1
    });

    // AC-13: Unauthenticated access blocked (401)
    const unauthRoutes = [
      { method: "GET" as const, url: "/api/v1/export-templates" },
      { method: "POST" as const, url: "/api/v1/assets/export-standard" },
      { method: "POST" as const, url: "/api/v1/backups/restore" }
    ];
    for (const r of unauthRoutes) {
      const res = await runtime.app.inject({
        method: r.method,
        url: r.url,
        headers: { "x-assetnest-request": "1" },
        payload: r.method === "POST" ? {} : undefined
      });
      expect(res.statusCode).toBe(401);
    }

    // AC-13: Missing CSRF header on state-changing M4 route blocked (403)
    const csrfRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/export-standard",
      headers: { cookie },
      payload: {}
    });
    expect(csrfRes.statusCode).toBe(403);

    // AC-14: Oversized upload (> 1MB) returns 413
    const oversizedMp = buildMultipartPayload([
      {
        name: "file",
        filename: "too-big.bin",
        contentType: "application/octet-stream",
        data: Buffer.alloc(1.5 * 1024 * 1024, 0x42)
      }
    ]);
    const oversizedRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/upload",
      headers: { ...authHeaders, "content-type": oversizedMp.contentType },
      payload: oversizedMp.body
    });
    expect(oversizedRes.statusCode).toBe(413);

    // AC-14: Remote storage offline during validation & export, then recovers when online
    const store = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/stores",
        headers: authHeaders,
        payload: { name: "S3 Offline Test Store", platform: "shopee", market: "SG", defaultLanguage: "en" }
      })
    ).json();
    const product = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/products",
        headers: authHeaders,
        payload: { spu: "SPU-OFFLINE-1", nameZh: "Offline Resilient Item", status: "active" }
      })
    ).json();
    const sku = (
      await runtime.app.inject({
        method: "POST",
        url: `/api/v1/products/${product.id}/skus`,
        headers: authHeaders,
        payload: { code: "OFF-1", name: "Default" }
      })
    ).json();
    const s3Asset = await uploadAsset(runtime, authHeaders, {
      filename: "remote-pic.png",
      data: await makePng(60, 120, 180, 800, 800),
      productId: product.id,
      storageId: "s3_main"
    });
    const listing = (
      await runtime.app.inject({
        method: "POST",
        url: "/api/v1/listings",
        headers: authHeaders,
        payload: {
          productId: product.id,
          storeId: store.id,
          displayName: "S3 Offline Listing",
          language: "en",
          skuIds: [sku.id]
        }
      })
    ).json();
    await runtime.app.inject({
      method: "PUT",
      url: `/api/v1/listings/${listing.id}/asset-sets/carousel`,
      headers: authHeaders,
      payload: { items: [{ assetVersionId: s3Asset.currentVersionId }] }
    });

    const rel = (
      await runtime.app.inject({
        method: "POST",
        url: `/api/v1/listings/${listing.id}/releases`,
        headers: authHeaders,
        payload: { isDraftPackage: true, note: "S3 release before outage" }
      })
    ).json();

    // Take S3 offline
    s3Server.setOffline(true);

    // Validation detects offline storage and flags blocker
    const valOffline = (
      await runtime.app.inject({
        method: "POST",
        url: `/api/v1/listings/${listing.id}/validate`,
        headers: authHeaders,
        payload: {}
      })
    ).json();
    expect(valOffline.canCreateFormalRelease).toBe(false);
    const offlineIssue = valOffline.blockers.find(
      (issue: { code: string }) => issue.code === "STORAGE_OFFLINE" || issue.code === "STORAGE_READ_FAILED"
    );
    expect(offlineIssue).toMatchObject({
      targetKind: "storage",
      targetId: s3Asset.currentVersionId,
      details: { assetGroup: "carousel" }
    });

    // Export job fails cleanly with no leftover .tmp files
    const expFailRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${rel.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    expect(expFailRes.statusCode).toBe(202);
    const failJob = await waitForJob(runtime, authHeaders, expFailRes.json().job.id);
    expect(failJob.status).toBe("failed");
    expect(failJob.lastError).toBeTruthy();

    const exportsDir = path.join(dataDir, "exports");
    if (fs.existsSync(exportsDir)) {
      const tmpFiles = fs.readdirSync(exportsDir).filter((f) => f.endsWith(".tmp"));
      expect(tmpFiles).toHaveLength(0);
    }

    // Bring S3 back online -> export succeeds & cache clear + lazy thumbnail regen works
    s3Server.setOffline(false);
    const expOkRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/releases/${rel.id}/exports`,
      headers: authHeaders,
      payload: {}
    });
    const okJob = await waitForJob(runtime, authHeaders, expOkRes.json().job.id);
    expect(okJob.status).toBe("succeeded");

    const clearCacheRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/cache/clear",
      headers: authHeaders,
      payload: {}
    });
    expect(clearCacheRes.statusCode).toBe(200);

    const thumbRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${s3Asset.id}/versions/${s3Asset.currentVersionId}/thumbnail`,
      headers: authHeaders
    });
    expect(thumbRes.statusCode).toBe(200);
    expect(thumbRes.headers["content-type"]).toContain("image/webp");
  }, 30000);
});

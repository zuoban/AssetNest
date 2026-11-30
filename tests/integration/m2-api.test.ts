import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import sharp from "sharp";
import yauzl from "yauzl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageCleanupQueueResponse } from "../../src/shared/types.js";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { JobCancelledError, type JobContext } from "../../src/server/modules/jobs/worker.js";
import { executeStorageMigrationJob } from "../../src/server/modules/storage-ops/service.js";
import {
  startTestS3Server,
  startTestWebDavServer,
  type TestS3Server,
  type TestWebDavServer
} from "../helpers/remote-storage-servers.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];
const remoteCleanups: Array<() => Promise<void>> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-m2-"));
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

async function makePng(r: number, g: number, b: number, width = 32, height = 32): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } }
  })
    .png()
    .toBuffer();
}

function buildMultipartPayload(
  parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  >
): { body: Buffer; contentType: string } {
  const boundary = `----AssetNestM2Test${crypto.randomUUID().replace(/-/g, "")}`;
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

async function bootThreeStorageApp(options?: {
  dir?: string;
  s3Server?: TestS3Server;
  davServer?: TestWebDavServer;
  startWorker?: boolean;
  skipSetup?: boolean;
}) {
  const dir = options?.dir ?? makeTempDir();
  const dataDir = path.join(dir, "data");
  const configPath = path.join(dir, "config.yaml");

  let s3Server = options?.s3Server;
  if (!s3Server) {
    s3Server = await startTestS3Server();
    remoteCleanups.push(() => s3Server!.close());
  }
  let davServer = options?.davServer;
  if (!davServer) {
    davServer = await startTestWebDavServer();
    remoteCleanups.push(() => davServer!.close());
  }

  const yaml = `
storage:
  default: local
  providers:
    local:
      type: local
      name: 本地存储
      root: ./data/storage
    s3_main:
      type: s3
      name: 测试对象存储
      endpoint: ${s3Server.endpoint}
      region: us-east-1
      bucket: ${s3Server.bucket}
      prefix: assetnest/
      accessKeyId: \${TEST_S3_AK}
      secretAccessKey: \${TEST_S3_SK}
      forcePathStyle: true
    webdav_nas:
      type: webdav
      name: 测试 WebDAV
      endpoint: ${davServer.endpoint}
      root: /nested/assets
      username: \${TEST_DAV_USER}
      password: \${TEST_DAV_PASS}
`;
  fs.writeFileSync(configPath, yaml, "utf8");

  const config = loadConfig({
    cwd: dir,
    configPath,
    env: {
      ASSETNEST_DATA_DIR: dataDir,
      ASSETNEST_ACCESS_CODE: "test-access-code",
      TEST_S3_AK: s3Server.accessKeyId,
      TEST_S3_SK: s3Server.secretAccessKey,
      TEST_DAV_USER: davServer.username,
      TEST_DAV_PASS: davServer.password
    }
  });

  const runtime = await createApp({
    config,
    logger: false,
    startWorker: options?.startWorker ?? true,
    workerPollIntervalMs: 50,
    workerRetryBaseDelayMs: 50
  });
  runtimes.push(runtime);

  const loginRes = await runtime.app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-assetnest-request": "1" },
    payload: { accessCode: "test-access-code" }
  });
  expect(loginRes.statusCode).toBe(200);
  const cookie = extractCookie(loginRes.headers["set-cookie"]);

  return { dir, dataDir, config, runtime, cookie, s3Server, davServer };
}

async function uploadAsset(
  runtime: AppRuntime,
  cookie: string,
  params: {
    filename: string;
    contentType: string;
    data: Buffer;
    productIds?: string[];
    storageId?: string;
  }
) {
  const parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer }
  > = [];
  if (params.productIds && params.productIds.length > 0) {
    parts.push({ name: "productIds", value: JSON.stringify(params.productIds) });
  }
  if (params.storageId) {
    parts.push({ name: "storageId", value: params.storageId });
  }
  parts.push({
    name: "file",
    filename: params.filename,
    contentType: params.contentType,
    data: params.data
  });
  const multipart = buildMultipartPayload(parts);
  const res = await runtime.app.inject({
    method: "POST",
    url: "/api/v1/assets/upload",
    headers: {
      cookie,
      "x-assetnest-request": "1",
      "content-type": multipart.contentType
    },
    payload: multipart.body
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    items: Array<{
      id: string;
      currentVersionId: string;
      storageId: string;
      sha256: string;
    }>;
    uploadedCount: number;
    deduplicatedCount: number;
  };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (remoteCleanups.length > 0) {
    await remoteCleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M2 API integration (S3/WebDAV, Migration, Cleanup, Offline Degradation, GC, Backups)", () => {
  it("paginates backup history with a stable order and keeps the legacy 100-item default", async () => {
    const { runtime, cookie } = await bootThreeStorageApp({ startWorker: false });
    const getBackups = (query = "") => runtime.app.inject({
      method: "GET",
      url: `/api/v1/backups${query}`,
      headers: { cookie }
    });

    const empty = await getBackups();
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [], total: 0, page: 1, pageSize: 100 });

    const insert = runtime.db.raw.prepare(`
      INSERT INTO backups (id, kind, file_path, schema_version, status, created_at)
      VALUES (?, 'metadata', 'fixture.zip', 1, ?, ?)
    `);
    const ids = Array.from({ length: 105 }, (_, i) => `backup-${String(i).padStart(3, "0")}`);
    for (const id of ids) insert.run(id, "ready", "2025-01-01T00:00:00.000Z");
    insert.run("newer-backup", "creating", "2025-01-02T00:00:00.000Z");
    insert.run("deleted-backup", "deleted", "2025-01-03T00:00:00.000Z");
    const orderedIds = ["newer-backup", ...ids.reverse()];

    for (const [query, page, pageSize] of [
      ["", 1, 100],
      ["?page=2", 2, 100],
      ["?pageSize=20", 1, 20],
      ["?page=2&pageSize=20", 2, 20],
      ["?page=6&pageSize=20", 6, 20],
      ["?page=7&pageSize=20", 7, 20],
      ["?page=9007199254740991&pageSize=100", Number.MAX_SAFE_INTEGER, 100]
    ] as const) {
      const response = await getBackups(query);
      expect(response.statusCode, query).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ page, pageSize, total: orderedIds.length });
      expect(body.items.map((item: { id: string }) => item.id)).toEqual(
        orderedIds.slice((page - 1) * pageSize, page * pageSize)
      );
    }

    for (const query of [
      "?page=0", "?page=-1", "?page=1.5", "?page=abc", "?page=", "?page=1&page=2",
      "?page=9007199254740992", "?pageSize=0", "?pageSize=101", "?pageSize=1e1"
    ]) {
      const response = await getBackups(query);
      expect(response.statusCode, query).toBe(400);
      expect(response.json().error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("paginates cleanup history without narrowing global totals or confirmations", async () => {
    const { runtime, cookie } = await bootThreeStorageApp({ startWorker: false });
    await runtime.worker.stop();
    const url = "/api/v1/storage/cleanup-queue";
    const readQueue = async (query = "") => {
      const response = await runtime.app.inject({ url: `${url}${query}`, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      return response.json<StorageCleanupQueueResponse>();
    };
    const confirm = (payload: { ids?: string[]; allAwaiting?: boolean }) => runtime.app.inject({
      method: "POST", url: `${url}/confirm`, headers: { cookie, "x-assetnest-request": "1" }, payload
    });
    const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const createdAt = "2025-01-01T00:00:00.000Z";
    const newer = "2025-01-02T00:00:00.000Z";
    const insert = runtime.db.raw.prepare(
      `INSERT INTO storage_cleanup_queue (
         id, storage_id, object_key, sha256, size_bytes, reason, status, created_at, updated_at
       ) VALUES (?, 'local', ?, ?, 2, 'migration_source', ?, ?, ?)`
    );
    const addRow = (index: number, status: string, date = createdAt) =>
      insert.run(id(index), `fixture/${index}`, "a".repeat(64), status, date, date);
    for (let index = 0; index < 205; index++) {
      addRow(index, "awaiting_confirmation", index === 0 ? newer : createdAt);
    }
    addRow(205, "failed");
    addRow(206, "queued");
    addRow(207, "deleted");

    const legacy = await readQueue();
    expect(legacy).toMatchObject({
      total: 208, page: 1, pageSize: 200,
      summary: { awaitingCount: 205, failedCount: 1, queuedCount: 1, deletedCount: 1, reclaimableBytes: 414 }
    });
    const orderedIds = [id(0), ...Array.from({ length: 207 }, (_, index) => id(207 - index))];
    expect(legacy.items.map((item) => item.id)).toEqual(orderedIds.slice(0, 200));
    const older = await readQueue("?page=2");
    expect(older.items.map((item) => item.id)).toEqual(orderedIds.slice(200));
    expect(older).toMatchObject({ total: 208, page: 2, pageSize: 200 });

    const legacyFiltered = await readQueue("?status=awaiting_confirmation");
    expect(legacyFiltered.items).toHaveLength(200);
    expect(legacyFiltered).toMatchObject({ total: 205, page: 1, pageSize: 200, summary: legacy.summary });
    const filtered = await readQueue("?status=awaiting_confirmation&page=5&pageSize=50");
    expect(filtered).toMatchObject({ total: 205, page: 5, pageSize: 50, summary: legacy.summary });
    expect(filtered.items.map((item) => [item.id, item.status])).toEqual(
      [5, 4, 3, 2, 1].map((index) => [id(index), "awaiting_confirmation"])
    );
    const hugePage = Number.MAX_SAFE_INTEGER;
    expect(await readQueue(`?status=failed&page=${hugePage}`)).toEqual({
      items: [], total: 1, page: hugePage, pageSize: 200, summary: legacy.summary
    });
    for (const query of ["page=0", "page=1&page=2", "page=9007199254740992", "pageSize=1e1", "pageSize=201"]) {
      const response = await runtime.app.inject({ url: `${url}?${query}`, headers: { cookie } });
      expect(response.statusCode).toBe(400);
    }

    const olderId = older.items[0]!.id;
    const explicit = await confirm({ ids: [olderId] });
    expect(explicit.statusCode).toBe(202);
    expect(explicit.json()).toMatchObject({ queuedCount: 1, job: { payload: { itemIds: [olderId] } } });
    const queued = await readQueue("?status=queued");
    expect(queued.items.map((item) => item.id)).toEqual([id(206), olderId]);

    const global = await confirm({ allAwaiting: true });
    expect(global.statusCode).toBe(202);
    expect(global.json().queuedCount).toBe(205);
    expect((await readQueue()).summary).toMatchObject({ awaitingCount: 0, failedCount: 0, queuedCount: 207, deletedCount: 1 });
  });

  it("T1: probes all 3 providers with zero secret leaks, switches default storage, enforces delete guard, and differentiates Range capabilities", async () => {
    const { runtime, cookie, s3Server, davServer } = await bootThreeStorageApp();
    const headers = { cookie, "x-assetnest-request": "1" };

    // Check zero secrets in API response and SQLite storage_providers table
    const listRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/storage/providers",
      headers: { cookie }
    });
    expect(listRes.statusCode).toBe(200);
    const listText = listRes.body;
    expect(listText).not.toContain(s3Server.secretAccessKey);
    expect(listText).not.toContain(davServer.password);

    const dbDump = JSON.stringify(
      runtime.db.raw.prepare("SELECT * FROM storage_providers").all()
    );
    expect(dbDump).not.toContain(s3Server.secretAccessKey);
    expect(dbDump).not.toContain(davServer.password);

    // Probe all 3 providers
    for (const providerId of ["local", "s3_main", "webdav_nas"]) {
      const probeRes = await runtime.app.inject({
        method: "POST",
        url: `/api/v1/storage/providers/${providerId}/test`,
        headers
      });
      expect(probeRes.statusCode).toBe(200);
      const probeBody = probeRes.json();
      expect(probeBody.result.ok).toBe(true);
      expect(probeBody.result.code).toBe("OK");
      expect(probeBody.provider.status).toBe("healthy");
    }
    expect(s3Server.objects.size).toBe(0);
    expect(davServer.files.size).toBe(0);

    // Upload to local (current default)
    const localPng = await makePng(220, 40, 40);
    const upLocal = await uploadAsset(runtime, cookie, {
      filename: "local-item.png",
      contentType: "image/png",
      data: localPng
    });
    expect(upLocal.items[0]!.storageId).toBe("local");

    // Switch default storage to s3_main
    const switchRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/default",
      headers,
      payload: { storageId: "s3_main" }
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json().defaultStorageId).toBe("s3_main");

    // New upload lands on s3_main; old local upload stays on local
    const s3Png = await makePng(40, 180, 90, 64, 64);
    const upS3 = await uploadAsset(runtime, cookie, {
      filename: "s3-item.png",
      contentType: "image/png",
      data: s3Png
    });
    expect(upS3.items[0]!.storageId).toBe("s3_main");

    // Upload directly to webdav_nas
    const davPng = await makePng(50, 90, 220, 48, 48);
    const upDav = await uploadAsset(runtime, cookie, {
      filename: "dav-item.png",
      contentType: "image/png",
      data: davPng,
      storageId: "webdav_nas"
    });
    expect(upDav.items[0]!.storageId).toBe("webdav_nas");

    // Verify intact downloads across all 3 backends
    const dlLocal = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${upLocal.items[0]!.id}/versions/${upLocal.items[0]!.currentVersionId}/content`,
      headers: { cookie }
    });
    expect(dlLocal.statusCode).toBe(200);
    expect(sha256Hex(dlLocal.rawPayload)).toBe(sha256Hex(localPng));

    // S3 supports Range 206
    const s3Range = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${upS3.items[0]!.id}/versions/${upS3.items[0]!.currentVersionId}/content?preview=1`,
      headers: { cookie, range: "bytes=0-31" }
    });
    expect(s3Range.statusCode).toBe(206);
    expect(s3Range.headers["accept-ranges"]).toBe("bytes");
    expect(s3Range.rawPayload.length).toBe(32);
    expect(s3Range.rawPayload.equals(s3Png.subarray(0, 32))).toBe(true);

    // WebDAV degrades Range to full 200 stream with Accept-Ranges: none
    const davRange = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${upDav.items[0]!.id}/versions/${upDav.items[0]!.currentVersionId}/content?preview=1`,
      headers: { cookie, range: "bytes=0-31" }
    });
    expect(davRange.statusCode).toBe(200);
    expect(davRange.headers["accept-ranges"]).toBe("none");
    expect(sha256Hex(davRange.rawPayload)).toBe(sha256Hex(davPng));

    // Provider deletion blocked when default or referenced by files
    const delDefault = await runtime.app.inject({
      method: "DELETE",
      url: "/api/v1/storage/providers/s3_main",
      headers
    });
    expect(delDefault.statusCode).toBe(409);

    const delReferenced = await runtime.app.inject({
      method: "DELETE",
      url: "/api/v1/storage/providers/local",
      headers
    });
    expect(delReferenced.statusCode).toBe(409);
  });

  it.each([
    { name: "cancels during source staging", phase: "source" },
    { name: "cancels during target read-back verification", phase: "readback" },
    { name: "cancels during target read-back without close events and non-Error reason", phase: "readback-no-close" },
    { name: "rejects an oversized source before EOF", phase: "oversized" }
  ] as const)("migration $name", async ({ phase }) => {
    const { runtime, config, cookie } = await bootThreeStorageApp({ startWorker: false });
    // The migration route wakes the worker even when polling was never started.
    await runtime.worker.stop();
    const data = await makePng(25, 50, 75);
    await uploadAsset(runtime, cookie, { filename: "migration.png", contentType: "image/png", data });
    const payload = { sourceStorageId: "local", targetStorageId: "s3_main", scope: { mode: "all" } };
    const response = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations",
      headers: { cookie, "x-assetnest-request": "1" },
      payload
    });
    expect(response.statusCode).toBe(202);
    const { job } = response.json<{ job: { id: string } }>();

    const controller = new AbortController();
    const ctx: JobContext = {
      jobId: job.id,
      type: "storage_migrate",
      attempts: 1,
      maxAttempts: 5,
      signal: controller.signal,
      isCancelled: () => controller.signal.aborted,
      throwIfCancelled: () => {
        if (controller.signal.aborted) throw new JobCancelledError();
      },
      updateProgress: () => {},
      acquireLock: () => true,
      releaseLock: () => {}
    };
    const { db, storageRegistry } = runtime;
    const source = storageRegistry.require(payload.sourceStorageId);
    const target = storageRegistry.require(payload.targetStorageId);
    const isReadback = phase === "readback" || phase === "readback-no-close";
    const isNoCloseReadback = phase === "readback-no-close";
    const isOversized = phase === "oversized";
    const stream = new PassThrough(isNoCloseReadback ? { emitClose: false } : undefined);
    stream.write(Buffer.alloc(isOversized ? data.length + 1 : 1));
    const get = vi.spyOn(isReadback ? target : source, "get").mockResolvedValue({ stream });
    const put = vi.spyOn(target, "put");
    const migration = executeStorageMigrationJob(db, config, storageRegistry, payload, ctx);
    void migration.catch(() => {});

    try {
      if (isOversized) {
        await vi.waitFor(() => expect(stream.destroyed).toBe(true), { timeout: 2000 });
        await expect(migration).rejects.toThrow("来源文件完整性校验失败");
      } else {
        // The buffered byte must be consumed before triggering cancellation.
        await vi.waitFor(() => expect(stream.readableDidRead).toBe(true), { timeout: 2000 });
        expect(stream.destroyed).toBe(false);
        const reason = phase === "readback" ? new JobCancelledError() : isNoCloseReadback ? "cancelled" : undefined;
        controller.abort(reason);
        expect(stream.destroyed).toBe(true);
        if (reason instanceof JobCancelledError) {
          // A swallowed verification error would be replaced by a new cancellation error.
          await expect(migration).rejects.toBe(reason);
        } else {
          await expect(migration).rejects.toBeInstanceOf(JobCancelledError);
        }
        if (isReadback) {
          await vi.waitFor(() => {
            expect(stream.listeners("error").map((fn) => fn.name)).not.toContain("ignoreStreamError");
            expect(stream.listeners("close").map((fn) => fn.name)).not.toContain("detachErrorListener");
          }, { timeout: 2000 });
          if (!isNoCloseReadback) {
            expect(stream.closed).toBe(true);
          }
        }
      }

      expect(stream.writableEnded).toBe(false);
      expect(put).toHaveBeenCalledTimes(isReadback ? 1 : 0);
      expect(fs.readdirSync(config.uploads.tempDir).filter((name) => /^migrate-.*\.part$/.test(name))).toEqual([]);
      expect(db.raw.prepare(`
        SELECT files.storage_id, storage_migration_items.status
        FROM storage_migration_items JOIN files ON files.id = storage_migration_items.file_id
        WHERE storage_migration_items.job_id = ?
      `).get(job.id)).toEqual({ storage_id: payload.sourceStorageId, status: isOversized ? "failed" : "pending" });
      expect(db.raw.prepare("SELECT id FROM storage_cleanup_queue").all()).toEqual([]);
    } finally {
      get.mockRestore();
      put.mockRestore();
      controller.abort();
      if (!stream.destroyed) {
        stream.destroy(new Error("test cleanup"));
      }
      await migration.catch(() => {});
    }
  });

  it("T2: executes Local -> S3 -> WebDAV -> Local migration chain with shared-file dry-run, secondary cleanup confirmation, crash/retry resume, and dedup merge", async () => {
    const env = await bootThreeStorageApp();
    const { dir, dataDir, s3Server, davServer } = env;
    let { runtime, cookie } = env;
    let headers = { cookie, "x-assetnest-request": "1" };

    // Create two products sharing one physical file
    const prodARes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers,
      payload: { spu: "SPU-MIG-A", nameZh: "迁移商品A", status: "active" }
    });
    expect(prodARes.statusCode).toBe(201);
    const prodA = prodARes.json() as { id: string };

    const prodBRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/products",
      headers,
      payload: { spu: "SPU-MIG-B", nameZh: "迁移商品B", status: "active" }
    });
    expect(prodBRes.statusCode).toBe(201);
    const prodB = prodBRes.json() as { id: string };

    const pngShared = await makePng(10, 120, 200);
    const pngSingle = await makePng(200, 120, 10);

    const upShared = await uploadAsset(runtime, cookie, {
      filename: "shared-a.png",
      contentType: "image/png",
      data: pngShared,
      productIds: [prodA.id]
    });
    const upSharedB = await uploadAsset(runtime, cookie, {
      filename: "shared-b.png",
      contentType: "image/png",
      data: pngShared,
      productIds: [prodB.id]
    });
    expect(upSharedB.deduplicatedCount).toBe(1);
    const upSingle = await uploadAsset(runtime, cookie, {
      filename: "single.png",
      contentType: "image/png",
      data: pngSingle,
      productIds: [prodA.id]
    });

    const sharedSha = upShared.items[0]!.sha256;
    const singleSha = upSingle.items[0]!.sha256;
    const localSharedPath = path.join(dataDir, "storage", "originals", sharedSha.slice(0, 2), sharedSha);
    expect(fs.existsSync(localSharedPath)).toBe(true);

    // Step 1: Dry-run preview Local -> S3 scoped to Product A must reveal shared file impacting Product B
    const previewRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations/preview",
      headers,
      payload: {
        sourceStorageId: "local",
        targetStorageId: "s3_main",
        scope: { mode: "product", productId: prodA.id }
      }
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.fileCount).toBe(2);
    expect(preview.sharedFileCount).toBe(1);
    expect(preview.affectedProducts.map((p: { spu: string }) => p.spu).sort()).toEqual([
      "SPU-MIG-A",
      "SPU-MIG-B"
    ]);

    // Start Local -> S3 migration
    const mig1Res = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations",
      headers,
      payload: {
        sourceStorageId: "local",
        targetStorageId: "s3_main",
        scope: { mode: "all" }
      }
    });
    expect(mig1Res.statusCode).toBe(202);
    const mig1JobId = mig1Res.json().job.id as string;
    await runtime.worker.waitForIdle();

    const mig1Status = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${mig1JobId}`,
      headers: { cookie }
    });
    expect(mig1Status.json().status).toBe("succeeded");
    expect(s3Server.objects.size).toBe(2);

    // Source files on local must NOT be auto-deleted before secondary confirmation
    expect(fs.existsSync(localSharedPath)).toBe(true);
    const queueBefore = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/storage/cleanup-queue?status=awaiting_confirmation",
      headers: { cookie }
    });
    expect(queueBefore.json().items.length).toBe(2);

    // Secondary confirmation deletes source objects from local
    const confirmRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/cleanup-queue/confirm",
      headers,
      payload: { allAwaiting: true }
    });
    expect(confirmRes.statusCode).toBe(202);
    await runtime.worker.waitForIdle();
    expect(fs.existsSync(localSharedPath)).toBe(false);

    // Step 2: S3 -> WebDAV migration with mid-flight outage + simulated process restart + resume
    // Stop current worker before creating job so we can deterministically take WebDAV offline right after probe passes
    await runtime.close();
    runtimes.pop();

    const pausedBoot = await bootThreeStorageApp({
      dir,
      s3Server,
      davServer,
      startWorker: false,
      skipSetup: true
    });
    runtime = pausedBoot.runtime;
    cookie = pausedBoot.cookie;
    headers = { cookie, "x-assetnest-request": "1" };
    // Enqueue wakes the worker even without polling. Pause it until the failure is configured.
    await runtime.worker.stop();

    const mig2Res = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations",
      headers,
      payload: {
        sourceStorageId: "s3_main",
        targetStorageId: "webdav_nas",
        scope: { mode: "all" }
      }
    });
    expect(mig2Res.statusCode).toBe(202);
    const mig2JobId = mig2Res.json().job.id as string;

    // Take WebDAV offline before starting worker -> job fails after retries
    davServer.setOffline(true);
    // Force max_attempts = 1 so it deterministically lands in failed state quickly for manual retry after restart
    runtime.db.raw.prepare("UPDATE jobs SET max_attempts = 1 WHERE id = ?").run(mig2JobId);
    runtime.worker.start();
    await runtime.worker.waitForIdle();

    const failedJobRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${mig2JobId}`,
      headers: { cookie }
    });
    expect(failedJobRes.json().status).toBe("failed");

    // Simulate server restart on same SQLite DB
    await runtime.close();
    runtimes.pop();
    davServer.setOffline(false);

    const resumedBoot = await bootThreeStorageApp({
      dir,
      s3Server,
      davServer,
      startWorker: true,
      skipSetup: true
    });
    runtime = resumedBoot.runtime;
    cookie = resumedBoot.cookie;
    headers = { cookie, "x-assetnest-request": "1" };

    const retryRes = await runtime.app.inject({
      method: "POST",
      url: `/api/v1/jobs/${mig2JobId}/retry`,
      headers
    });
    expect(retryRes.statusCode).toBe(200);
    await runtime.worker.waitForIdle();

    const mig2Done = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${mig2JobId}`,
      headers: { cookie }
    });
    expect(mig2Done.json().status).toBe("succeeded");
    expect(davServer.files.size).toBe(2);

    // Step 3: WebDAV -> Local migration with target deduplication merge
    // First upload pngShared directly to local so the same SHA-256 already exists on target
    const upDupOnLocal = await uploadAsset(runtime, cookie, {
      filename: "shared-copy-on-local.png",
      contentType: "image/png",
      data: pngShared,
      storageId: "local"
    });
    expect(upDupOnLocal.items[0]!.storageId).toBe("local");

    const previewBack = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations/preview",
      headers,
      payload: {
        sourceStorageId: "webdav_nas",
        targetStorageId: "local",
        scope: { mode: "all" }
      }
    });
    expect(previewBack.statusCode).toBe(200);
    expect(previewBack.json().fileCount).toBe(2);
    expect(previewBack.json().alreadyOnTargetCount).toBe(1);

    const mig3Res = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/migrations",
      headers,
      payload: {
        sourceStorageId: "webdav_nas",
        targetStorageId: "local",
        scope: { mode: "all" }
      }
    });
    expect(mig3Res.statusCode).toBe(202);
    const mig3JobId = mig3Res.json().job.id as string;
    await runtime.worker.waitForIdle();

    const mig3Done = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/jobs/${mig3JobId}`,
      headers: { cookie }
    });
    expect(mig3Done.json().status).toBe("succeeded");

    // Both active files on local should be deduplicated (only 1 active row per SHA-256)
    const activeSharedRows = runtime.db.raw
      .prepare("SELECT id, storage_id FROM files WHERE sha256 = ? AND state = 'ready'")
      .all(sharedSha) as Array<{ id: string; storage_id: string }>;
    expect(activeSharedRows).toHaveLength(1);
    expect(activeSharedRows[0]!.storage_id).toBe("local");

    // Verify downloads of original migrated assets still return exact bytes
    const dlBack1 = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${upShared.items[0]!.id}/versions/${upShared.items[0]!.currentVersionId}/content`,
      headers: { cookie }
    });
    expect(dlBack1.statusCode).toBe(200);
    expect(sha256Hex(dlBack1.rawPayload)).toBe(sharedSha);

    const dlBack2 = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${upSingle.items[0]!.id}/versions/${upSingle.items[0]!.currentVersionId}/content`,
      headers: { cookie }
    });
    expect(dlBack2.statusCode).toBe(200);
    expect(sha256Hex(dlBack2.rawPayload)).toBe(singleSha);
  });

  it("T3: supports offline degraded browsing, GC remote-failure retention & retry, cache clear + lazy regen, and verified metadata/full backups", async () => {
    const { dir, runtime, cookie, s3Server, davServer } = await bootThreeStorageApp();
    const headers = { cookie, "x-assetnest-request": "1" };

    // Upload one asset to s3_main and one to local
    const s3Png = await makePng(120, 60, 180, 64, 64);
    const upS3 = await uploadAsset(runtime, cookie, {
      filename: "s3-offline-test.png",
      contentType: "image/png",
      data: s3Png,
      storageId: "s3_main"
    });
    const s3Asset = upS3.items[0]!;

    const localPng = await makePng(30, 160, 90, 48, 48);
    const upLocal = await uploadAsset(runtime, cookie, {
      filename: "local-backup-test.png",
      contentType: "image/png",
      data: localPng,
      storageId: "local"
    });
    const localAsset = upLocal.items[0]!;

    // Warm thumbnail for S3 asset
    const thumbBefore = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${s3Asset.id}/versions/${s3Asset.currentVersionId}/thumbnail`,
      headers: { cookie }
    });
    expect(thumbBefore.statusCode).toBe(200);
    expect(thumbBefore.headers["content-type"]).toBe("image/webp");

    // Take S3 offline -> asset list & cached thumbnail still work, original content returns 503
    s3Server.setOffline(true);
    const listWhileOffline = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/assets",
      headers: { cookie }
    });
    expect(listWhileOffline.statusCode).toBe(200);
    expect(listWhileOffline.json().total).toBe(2);

    const thumbWhileOffline = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${s3Asset.id}/versions/${s3Asset.currentVersionId}/thumbnail`,
      headers: { cookie }
    });
    expect(thumbWhileOffline.statusCode).toBe(200);

    const contentWhileOffline = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${s3Asset.id}/versions/${s3Asset.currentVersionId}/content`,
      headers: { cookie }
    });
    expect(contentWhileOffline.statusCode).toBe(503);
    expect(contentWhileOffline.json().error.code).toBe("STORAGE_OFFLINE");

    // Soft-delete S3 asset and run GC while S3 is still offline -> must record delete_failed & cleanup queue entry
    const delAssetRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/assets/batch",
      headers,
      payload: {
        assetIds: [s3Asset.id],
        action: "soft_delete"
      }
    });
    expect(delAssetRes.statusCode).toBe(200);

    const gcRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/trash/gc",
      headers,
      payload: { forceIgnoreRetention: true }
    });
    expect(gcRes.statusCode).toBe(202);
    await runtime.worker.waitForIdle();

    const failedQueueRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/storage/cleanup-queue?status=failed",
      headers: { cookie }
    });
    expect(failedQueueRes.statusCode).toBe(200);
    expect(failedQueueRes.json().items.length).toBe(1);
    expect(failedQueueRes.json().items[0].reason).toBe("gc_unreferenced");
    expect(s3Server.objects.size).toBe(1);

    // Bring S3 back online and retry failed cleanup queue item -> remote object actually deleted
    s3Server.setOffline(false);
    const retryCleanup = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/storage/cleanup-queue/confirm",
      headers,
      payload: { allAwaiting: true }
    });
    expect(retryCleanup.statusCode).toBe(202);
    await runtime.worker.waitForIdle();
    expect(s3Server.objects.size).toBe(0);

    // Clear thumbnail cache & verify lazy regeneration on next thumbnail request
    const clearCacheRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/cache/clear",
      headers
    });
    expect(clearCacheRes.statusCode).toBe(200);
    expect(clearCacheRes.json().clearedFiles).toBeGreaterThanOrEqual(1);

    const regenThumb = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/assets/${localAsset.id}/versions/${localAsset.currentVersionId}/thumbnail`,
      headers: { cookie }
    });
    expect(regenThumb.statusCode).toBe(200);
    expect(regenThumb.headers["content-type"]).toBe("image/webp");

    // Create metadata backup and full backup, download ZIPs, verify SQLite integrity & SHA-256 & zero secrets
    const metaBackupRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups",
      headers,
      payload: { kind: "metadata" }
    });
    expect(metaBackupRes.statusCode).toBe(202);
    const metaBackupId = metaBackupRes.json().backup.id as string;

    const fullBackupRes = await runtime.app.inject({
      method: "POST",
      url: "/api/v1/backups",
      headers,
      payload: { kind: "full" }
    });
    expect(fullBackupRes.statusCode).toBe(202);
    const fullBackupId = fullBackupRes.json().backup.id as string;

    await runtime.worker.waitForIdle();

    const listBackupsRes = await runtime.app.inject({
      method: "GET",
      url: "/api/v1/backups",
      headers: { cookie }
    });
    expect(listBackupsRes.statusCode).toBe(200);
    const backups = listBackupsRes.json().items as Array<{
      id: string;
      status: string;
      kind: string;
      fileCount: number;
    }>;
    expect(backups.find((b) => b.id === metaBackupId)?.status).toBe("ready");
    expect(backups.find((b) => b.id === fullBackupId)?.status).toBe("ready");

    // Inspect metadata backup ZIP
    const metaZipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/backups/${metaBackupId}/download`,
      headers: { cookie }
    });
    expect(metaZipRes.statusCode).toBe(200);
    const metaEntries = await readZipEntries(metaZipRes.rawPayload);
    expect(metaEntries.has("manifest.json")).toBe(true);
    expect(metaEntries.has("assetnest.db")).toBe(true);
    const metaManifestText = metaEntries.get("manifest.json")!.toString("utf8");
    expect(metaManifestText).not.toContain(s3Server.secretAccessKey);
    expect(metaManifestText).not.toContain(davServer.password);

    // Inspect full backup ZIP: manifest + SQLite integrity_check + verified original file bytes
    const fullZipRes = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/backups/${fullBackupId}/download`,
      headers: { cookie }
    });
    expect(fullZipRes.statusCode).toBe(200);
    const fullEntries = await readZipEntries(fullZipRes.rawPayload);
    const fullManifest = JSON.parse(fullEntries.get("manifest.json")!.toString("utf8")) as {
      kind: string;
      schemaVersion: number;
      database: { zipPath: string; sha256: string; sizeBytes: number };
      files: Array<{ zipPath: string; sha256: string }>;
    };
    expect(fullManifest.kind).toBe("full");
    expect(fullManifest.schemaVersion).toBeGreaterThanOrEqual(3);

    const dbBuf = fullEntries.get("assetnest.db")!;
    expect(sha256Hex(dbBuf)).toBe(fullManifest.database.sha256);

    const extractedDbPath = path.join(dir, "restored-check.db");
    fs.writeFileSync(extractedDbPath, dbBuf);
    const restoredDb = new DatabaseSync(extractedDbPath);
    try {
      const integrity = restoredDb.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe("ok");
    } finally {
      restoredDb.close();
    }

    expect(fullManifest.files.length).toBe(1);
    const archivedFile = fullEntries.get(fullManifest.files[0]!.zipPath)!;
    expect(archivedFile).toBeDefined();
    expect(sha256Hex(archivedFile)).toBe(localAsset.sha256);
  });
});

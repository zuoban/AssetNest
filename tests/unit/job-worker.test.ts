import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { openDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import { executeBackupJob } from "../../src/server/modules/backups/service.js";
import {
  acquireJobLock,
  cancelJob,
  enqueueJob,
  getJobById
} from "../../src/server/modules/jobs/service.js";
import { JobWorker } from "../../src/server/modules/jobs/worker.js";
import { StorageRegistry } from "../../src/server/storage/registry.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-worker-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  return db;
}

describe("Persistent JobWorker", () => {
  it("claims runnable jobs by priority, creation time, and ID", async () => {
    const db = createTempDb();
    const worker = new JobWorker(db, { concurrency: 1 });
    const handled: string[] = [];
    worker.registerHandler("search_reindex", async (_payload, ctx) => {
      handled.push(ctx.jobId);
    });

    try {
      const enqueue = (priority: number) => enqueueJob(db, { type: "search_reindex", payload: {}, priority }).id;
      const tied = [enqueue(100), enqueue(100)].sort();
      const earlier = enqueue(100);
      const urgent = enqueue(10);
      const future = enqueue(1);
      const past = "2025-01-01T00:00:00.000Z";
      const sameTime = "2025-01-02T00:00:00.000Z";
      const later = "2025-01-03T00:00:00.000Z";
      const update = db.raw.prepare("UPDATE jobs SET rowid = ?, created_at = ?, run_after = ? WHERE id = ?");
      // Put the greater ID first both in row order and in the runnable-time index.
      update.run(101, sameTime, past, tied[1]);
      update.run(102, sameTime, sameTime, tied[0]);
      update.run(103, past, sameTime, earlier);
      update.run(104, later, later, urgent);
      update.run(105, past, "2099-01-01T00:00:00.000Z", future);

      await worker.waitForIdle();
      expect(handled).toEqual([urgent, earlier, ...tied]);
      expect(getJobById(db, future)).toMatchObject({ status: "queued", attempts: 0 });
    } finally {
      await worker.stop();
      db.close();
    }
  });

  it("shares the pending stop promise even when there are no active jobs", async () => {
    const db = createTempDb();
    const worker = new JobWorker(db);
    const stopped = worker.stop();
    try {
      await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
      expect(worker.stop()).toBe(stopped);
      await stopped;
    } finally {
      await worker.stop();
      db.close();
    }
  });

  it("blocks startup until the previous stop has drained active work", async () => {
    const db = createTempDb();
    vi.useFakeTimers();
    const worker = new JobWorker(db, { pollIntervalMs: 1000 });
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    const handled = vi.fn();
    let stopFromAbort: Promise<void> | undefined;
    worker.registerHandler("search_reindex", async (_payload, ctx) => {
      handled(ctx.jobId);
      ctx.signal.addEventListener("abort", () => {
        stopFromAbort = worker.stop();
      }, { once: true });
      await releaseJob;
      ctx.throwIfCancelled();
    });

    try {
      const active = enqueueJob(db, { type: "search_reindex", payload: {} });
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(handled).toHaveBeenCalledExactlyOnceWith(active.id);

      const stopped = worker.stop();
      const queued = enqueueJob(db, { type: "search_reindex", payload: {} });
      expect(() => worker.start()).toThrow("JobWorker 正在停止，请等待停止完成后再启动");
      expect(worker.stop()).toBe(stopped);
      expect(stopFromAbort).toBe(stopped);
      expect(worker.isRunning()).toBe(false);
      worker.wake();
      await vi.advanceTimersByTimeAsync(1000);
      expect(handled).toHaveBeenCalledTimes(1);
      expect(getJobById(db, queued.id)).toMatchObject({ status: "queued", attempts: 0 });

      finishJob();
      await stopped;
      expect(getJobById(db, active.id)).toMatchObject({ status: "queued", attempts: 0 });
      expect(vi.getTimerCount()).toBe(0);

      worker.start();
      await worker.waitForIdle();
      expect(handled.mock.calls.slice(1).map(([id]) => id).sort()).toEqual([active.id, queued.id].sort());
      expect(getJobById(db, active.id)).toMatchObject({ status: "succeeded", attempts: 1 });
      expect(getJobById(db, queued.id)).toMatchObject({ status: "succeeded", attempts: 1 });
    } finally {
      finishJob();
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it.each(["fresh", "stopped"])("can retry startup recovery on a %s worker", async (initialState) => {
    const db = createTempDb();
    vi.useFakeTimers();
    const worker = new JobWorker(db, { pollIntervalMs: 1000 });
    const handler = vi.fn(async () => ({ recovered: true }));
    worker.registerHandler("search_reindex", handler);

    try {
      if (initialState === "stopped") {
        worker.start();
        await vi.advanceTimersByTimeAsync(0);
        await worker.stop();
      }

      const job = enqueueJob(db, { type: "search_reindex", payload: {} });
      db.raw.prepare(
        "UPDATE jobs SET status = 'running', lease_owner = 'previous-worker', lease_until = ? WHERE id = ?"
      ).run(new Date(Date.now() + 60_000).toISOString(), job.id);
      const recoveryError = new Error("Simulated startup recovery failure");
      const recover = vi.spyOn(worker, "recoverStaleJobs").mockImplementationOnce(() => {
        throw recoveryError;
      });

      expect(() => worker.start()).toThrow(recoveryError);
      expect(worker.isRunning()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      if (initialState === "stopped") worker.wake();
      await vi.advanceTimersByTimeAsync(1000);
      expect(recover).toHaveBeenCalledExactlyOnceWith(true);
      expect(handler).not.toHaveBeenCalled();
      expect(getJobById(db, job.id).status).toBe("running");

      worker.start();
      worker.start();
      expect(worker.isRunning()).toBe(true);
      expect(recover.mock.calls).toEqual([[true], [true]]);
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledOnce();
      expect(getJobById(db, job.id)).toMatchObject({ status: "succeeded", attempts: 1 });
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it.each(["wake", "poll"])("continues after a claim failure on background %s", async (entry) => {
    const db = createTempDb();
    vi.useFakeTimers();
    const onError = vi.fn();
    const worker = new JobWorker(db, { pollIntervalMs: 1000, onError });
    const handler = vi.fn(async () => ({ completed: true }));
    worker.registerHandler("search_reindex", handler);
    const claimError = new Error("Simulated SQLite claim failure");
    const originalPrepare = db.raw.prepare.bind(db.raw);
    let failClaim = true;

    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      const job = enqueueJob(db, { type: "search_reindex", payload: {} });
      vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
        if (failClaim && sql.includes("WHERE status = 'queued' AND run_after <=")) {
          failClaim = false;
          throw claimError;
        }
        return originalPrepare(sql);
      });

      if (entry === "wake") worker.wake();
      await vi.advanceTimersByTimeAsync(entry === "wake" ? 0 : 1000);
      expect(onError).toHaveBeenCalledExactlyOnceWith(claimError, undefined);
      expect(handler).not.toHaveBeenCalled();
      expect(getJobById(db, job.id)).toMatchObject({ status: "queued", attempts: 0 });

      await vi.advanceTimersByTimeAsync(1000);
      expect(handler).toHaveBeenCalledOnce();
      expect(getJobById(db, job.id)).toMatchObject({ status: "succeeded", attempts: 1 });
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("times out while a manually claimed handler is still running", async () => {
    const db = createTempDb();
    vi.useFakeTimers();
    const worker = new JobWorker(db);
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    const started = vi.fn<(signal: AbortSignal) => void>();
    worker.registerHandler("search_reindex", async (_payload, ctx) => {
      started(ctx.signal);
      await releaseJob;
      ctx.throwIfCancelled();
      return { completed: true };
    });

    try {
      const job = enqueueJob(db, { type: "search_reindex", payload: {} });
      const rejected = vi.fn();
      const waiting = worker.waitForIdle(100).catch(rejected);
      expect(started).toHaveBeenCalledOnce();
      const prepare = vi.spyOn(db.raw, "prepare");
      vi.setSystemTime(Date.now() - 60_000);
      await vi.advanceTimersByTimeAsync(99);
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        new Error("JobWorker.waitForIdle 超时 (100ms)")
      );
      await waiting;
      await vi.advanceTimersByTimeAsync(100);
      expect(prepare).not.toHaveBeenCalled();
      expect(started.mock.calls[0][0].aborted).toBe(false);
      expect(getJobById(db, job.id).status).toBe("running");

      finishJob();
      await vi.advanceTimersByTimeAsync(0);
      expect(getJobById(db, job.id)).toMatchObject({
        status: "succeeded",
        result: { completed: true }
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finishJob();
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("rejects idle waits on stop and requeues failed history after draining the backup handler", async () => {
    const db = createTempDb();
    const dir = tempDirs.at(-1)!;
    const configPath = path.join(dir, "config.yaml");
    fs.writeFileSync(configPath, "{}\n");
    const config = loadConfig({ configPath, cwd: dir, env: { ASSETNEST_DATA_DIR: dir } });
    const storageRegistry = new StorageRegistry(config);
    const now = "2026-01-01T00:00:00.000Z";
    vi.useFakeTimers({ now: new Date(now) });
    const worker = new JobWorker(db);
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    const history = db.raw.prepare("SELECT status, last_error FROM backups WHERE id = 'target'");
    const failedHistory = vi.fn();
    worker.registerHandler("backup", async (payload, ctx) => {
      await releaseJob;
      try {
        return await executeBackupJob(db, config, storageRegistry, "test", payload, ctx);
      } catch (error) {
        failedHistory(history.get());
        throw error;
      }
    });

    try {
      const job = enqueueJob(db, { type: "backup", payload: { backupId: "target" }, maxAttempts: 1 });
      db.raw.prepare(
        `INSERT INTO backups (id, kind, job_id, file_path, schema_version, created_at)
         VALUES ('target', 'metadata', ?, 'target.zip', 1, ?)`
      ).run(job.id, now);
      const rejected = vi.fn();
      const waiting = worker.waitForIdle().catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      const drained = vi.fn();
      const stopped = worker.stop().then(drained);
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(new Error("JobWorker 已停止或正在停止"));
      expect(drained).not.toHaveBeenCalled();
      expect(getJobById(db, job.id).status).toBe("running");
      await waiting;

      finishJob();
      await stopped;
      expect(failedHistory).toHaveBeenCalledExactlyOnceWith({ status: "failed", last_error: "任务已被取消" });
      expect(getJobById(db, job.id)).toMatchObject({
        status: "queued",
        progressStage: "paused_for_shutdown",
        attempts: 0
      });
      expect(db.raw.prepare("SELECT run_after, lease_owner, lease_until FROM jobs WHERE id = ?").get(job.id))
        .toEqual({ run_after: now, lease_owner: null, lease_until: null });
      expect(history.get()).toEqual({ status: "creating", last_error: null });
      expect(vi.getTimerCount()).toBe(0);

      worker.registerHandler("backup", async () => { throw new Error("恢复后提前失败"); });
      worker.start();
      await worker.waitForIdle();
      expect(getJobById(db, job.id)).toMatchObject({ status: "failed", attempts: 1 });
      expect(history.get()).toEqual({ status: "failed", last_error: "恢复后提前失败" });
    } finally {
      finishJob();
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("clears a pending idle retry before the database closes", async () => {
    const db = createTempDb();
    vi.useFakeTimers();
    const worker = new JobWorker(db);
    // A failed recovery leaves a runnable job queued and makes the idle wait retry.
    vi.spyOn(worker, "recoverStaleJobs").mockImplementationOnce(() => {
      throw new Error("Simulated recovery failure");
    });

    try {
      enqueueJob(db, { type: "search_reindex", payload: {} });
      const rejected = vi.fn();
      const waiting = worker.waitForIdle().catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).not.toHaveBeenCalled();

      await worker.stop();
      const prepare = vi.spyOn(db.raw, "prepare");
      db.close();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(prepare).not.toHaveBeenCalled();
      expect(rejected).toHaveBeenCalledExactlyOnceWith(new Error("JobWorker 已停止或正在停止"));
      await waiting;
      await expect(worker.waitForIdle()).rejects.toThrow("JobWorker 已停止或正在停止");
      expect(prepare).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("finishes job bookkeeping when the error reporter throws", async () => {
    const db = createTempDb();
    const jobError = new Error("Handler failure");
    const onError = vi.fn(() => { throw new Error("Reporter failure"); });
    const worker = new JobWorker(db, { onError });
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    worker.registerHandler("search_reindex", async (_payload, ctx) => {
      expect(ctx.acquireLock("file:failing-job")).toBe(true);
      await releaseJob;
      throw jobError;
    });

    try {
      const job = enqueueJob(db, { type: "search_reindex", payload: {}, maxAttempts: 1 });
      const waiting = worker.waitForIdle();
      expect(getJobById(db, job.id).status).toBe("running");
      finishJob();
      await waiting;
      expect(onError).toHaveBeenCalledExactlyOnceWith(jobError, job.id);
      expect(getJobById(db, job.id)).toMatchObject({ status: "failed", lastError: jobError.message });
      expect(db.raw.prepare("SELECT job_id FROM job_locks WHERE job_id = ?").get(job.id)).toBeUndefined();
    } finally {
      finishJob();
      await worker.stop();
      db.close();
    }
  });

  it.each([
    ["start", "backup"],
    ["poll", "export_zip"]
  ] as const)("finalizes an abandoned cancellation during %s recovery (%s)", async (recovery, type) => {
    const db = createTempDb();
    const createdAt = "2026-01-01T00:00:00.000Z";
    vi.useFakeTimers({ now: new Date(createdAt) });
    const worker = new JobWorker(db, { pollIntervalMs: 1000 });
    const tick = vi.spyOn(worker, "tick");
    const recover = vi.spyOn(worker, "recoverStaleJobs");
    const handler = vi.fn(async () => ({ completed: true }));
    worker.registerHandler(type, handler);

    try {
      if (recovery === "poll") {
        worker.start();
        await vi.advanceTimersByTimeAsync(0);
      }

      const job = enqueueJob(db, { type, payload: {} });
      if (type === "backup") {
        db.raw.prepare(
          `INSERT INTO backups (id, kind, job_id, file_path, schema_version, created_at)
           VALUES ('backup', 'metadata', ?, 'backup.zip', 1, ?)`
        ).run(job.id, createdAt);
      } else {
        db.raw.exec(`
          INSERT INTO products (id, spu, name_zh, created_at, updated_at)
          VALUES ('product', 'TEST', '测试商品', '${createdAt}', '${createdAt}');
          INSERT INTO stores (id, name, platform, market, default_language, created_at, updated_at)
          VALUES ('store', 'Test store', 'shopee', 'PH', 'en', '${createdAt}', '${createdAt}');
          INSERT INTO listings (id, product_id, store_id, display_name, language, created_at, updated_at)
          VALUES ('listing', 'product', 'store', 'Test listing', 'en', '${createdAt}', '${createdAt}');
          INSERT INTO releases (id, listing_id, release_no, release_code, template_id, template_version,
                                validation_summary_json, immutable_snapshot_json, created_at)
          VALUES ('release', 'listing', 1, 'TEST-1', 'tpl_shopee_ph_default', 1, '{}', '{}', '${createdAt}');
        `);
        db.raw.prepare(
          `INSERT INTO exports (id, release_id, job_id, status, file_name, created_at, updated_at)
           VALUES ('export', 'release', ?, 'running', 'export.zip', ?, ?)`
        ).run(job.id, createdAt, createdAt);
      }
      const history = db.raw.prepare(type === "backup"
        ? "SELECT status, last_error FROM backups WHERE job_id = ?"
        : "SELECT status, last_error, updated_at FROM exports WHERE job_id = ?");
      const pending = {
        status: type === "backup" ? "creating" : "running",
        last_error: null,
        ...(type === "export_zip" ? { updated_at: createdAt } : {})
      };
      expect(history.get(job.id)).toEqual(pending);

      const leaseUntil = new Date(Date.now() + 2000).toISOString();
      db.raw.prepare(
        `UPDATE jobs SET status = 'running', cancel_requested = 1, attempts = 1,
                         progress_stage = 'cancelling', lease_owner = 'dead-worker', lease_until = ?,
                         updated_at = '2025-12-31T23:59:59.000Z'
         WHERE id = ?`
      ).run(leaseUntil, job.id);
      expect(acquireJobLock(db, "file:cancelled-job", job.id)).toBe(true);
      const getLock = db.raw.prepare("SELECT job_id FROM job_locks WHERE job_id = ?");

      if (recovery === "poll") {
        await vi.advanceTimersByTimeAsync(1000);
        expect(getJobById(db, job.id)).toMatchObject({ status: "running", attempts: 1 });
        expect(getLock.get(job.id)).toEqual({ job_id: job.id });
        expect(history.get(job.id)).toEqual(pending);
      }
      tick.mockClear();
      recover.mockClear();

      if (recovery === "start") {
        worker.start();
        expect(getJobById(db, job.id).status).toBe("cancelled");
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(1000);
      }

      expect(recover).toHaveBeenCalledWith(recovery === "start");
      expect(recover).toHaveReturnedWith(1);
      await expect(tick.mock.results[0]?.value).resolves.toBe(0);
      expect(handler).not.toHaveBeenCalled();
      const now = new Date().toISOString();
      expect(getJobById(db, job.id)).toMatchObject({
        status: "cancelled",
        progressStage: "cancelled",
        cancelRequested: true,
        attempts: 1,
        lastError: "任务已被取消",
        finishedAt: now,
        updatedAt: now
      });
      expect(db.raw.prepare("SELECT lease_owner, lease_until FROM jobs WHERE id = ?").get(job.id))
        .toEqual({ lease_owner: null, lease_until: null });
      expect(getLock.get(job.id)).toBeUndefined();
      expect(history.get(job.id)).toEqual({
        status: "failed",
        last_error: "任务已被取消",
        ...(type === "export_zip" ? { updated_at: now } : {})
      });
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("finalizes unfinished backup history when a running job acknowledges user cancellation", async () => {
    const db = createTempDb();
    const worker = new JobWorker(db);
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    worker.registerHandler("backup", async (_payload, ctx) => {
      await releaseJob;
      ctx.throwIfCancelled();
    });

    try {
      const job = enqueueJob(db, { type: "backup", payload: {} });
      db.raw.prepare(
        `INSERT INTO backups (id, kind, job_id, file_path, schema_version, status, last_error, created_at)
         VALUES ('unfinished', 'metadata', ?, 'backup.zip', 1, 'creating', NULL, ?),
                ('failed', 'metadata', ?, 'failed.zip', 1, 'failed', '处理器错误', ?)`
      ).run(job.id, job.createdAt, job.id, job.createdAt);
      db.raw.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
         VALUES ('admin', 'admin', 'Admin', 'hash', 'admin', ?, ?)`
      ).run(job.createdAt, job.createdAt);
      const history = db.raw.prepare("SELECT status, last_error FROM backups WHERE id = ?");

      expect(await worker.tick()).toBe(1);
      expect(cancelJob(db, "admin", job.id)).toMatchObject({ status: "running", cancelRequested: true });
      expect(history.get("unfinished")).toEqual({ status: "creating", last_error: null });
      finishJob();
      await worker.waitForIdle();

      expect(getJobById(db, job.id).status).toBe("cancelled");
      expect(history.get("unfinished")).toEqual({ status: "failed", last_error: "任务已被取消" });
      expect(history.get("failed")).toEqual({ status: "failed", last_error: "处理器错误" });
    } finally {
      finishJob();
      await worker.stop();
      db.close();
    }
  });

  it.each(["start", "expired lease"])("keeps an active job tracked during recovery on %s", async (recovery) => {
    const db = createTempDb();
    const worker = new JobWorker(db);
    const signals: AbortSignal[] = [];
    const { promise: releaseJob, resolve: finishJob } = Promise.withResolvers<void>();
    worker.registerHandler("search_reindex", async (_payload, ctx) => {
      signals.push(ctx.signal);
      expect(ctx.acquireLock("file:active-job")).toBe(true);
      await releaseJob;
      ctx.throwIfCancelled();
    });

    try {
      const job = enqueueJob(db, { type: "search_reindex", payload: {} });
      expect(await worker.tick()).toBe(1);
      if (recovery === "start") {
        worker.start();
      } else {
        db.raw.prepare("UPDATE jobs SET lease_until = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", job.id);
      }
      await worker.tick();
      expect(signals).toHaveLength(1);
      expect(getJobById(db, job.id)).toMatchObject({ status: "running", attempts: 1 });
      const lock = db.raw.prepare("SELECT job_id FROM job_locks WHERE resource_key = ?")
        .get("file:active-job");
      expect(lock).toEqual({ job_id: job.id });

      const stopped = worker.stop();
      expect(signals[0]?.aborted).toBe(true);
      finishJob();
      await stopped;
      expect(getJobById(db, job.id)).toMatchObject({
        status: "queued",
        progressStage: "paused_for_shutdown",
        attempts: 0
      });

      worker.registerHandler("search_reindex", async () => ({ resumed: true }));
      worker.start();
      await worker.waitForIdle();
      expect(getJobById(db, job.id)).toMatchObject({ status: "succeeded", attempts: 1 });
    } finally {
      finishJob();
      await worker.stop();
      db.close();
    }
  });

  it.each(["start", "expired lease"])("requeues failed backup history during %s recovery", async (recovery) => {
    const db = createTempDb();
    const startedAt = "2026-01-01T00:00:00.000Z";
    vi.useFakeTimers({ now: new Date(startedAt) });
    const worker = new JobWorker(db);
    worker.registerHandler("backup", async () => { throw new Error("恢复后提前失败"); });

    try {
      const job = enqueueJob(db, { type: "backup", payload: { backupId: "target" }, maxAttempts: 2 });
      db.raw.prepare(
        `INSERT INTO backups (id, kind, job_id, file_path, schema_version, status, last_error, created_at)
         VALUES ('target', 'metadata', ?, 'target.zip', 1, 'failed', '进程中断前失败', ?),
                ('other', 'metadata', ?, 'other.zip', 1, 'failed', '其他备份失败', ?)`
      ).run(job.id, startedAt, job.id, startedAt);
      const history = db.raw.prepare("SELECT status, last_error FROM backups WHERE id = ?");
      const leaseUntil = "2026-01-01T00:00:01.000Z";
      db.raw.prepare(
        `UPDATE jobs SET status = 'running', attempts = 1, lease_owner = 'dead-worker', lease_until = ?
         WHERE id = ?`
      ).run(leaseUntil, job.id);
      expect(worker.recoverStaleJobs(false)).toBe(0);
      expect(history.get("target")).toEqual({ status: "failed", last_error: "进程中断前失败" });

      if (recovery === "start") {
        worker.start();
      } else {
        vi.setSystemTime(new Date(leaseUntil));
        expect(worker.recoverStaleJobs(false)).toBe(1);
      }
      expect(getJobById(db, job.id)).toMatchObject({
        status: "queued",
        progressStage: "recovered_after_restart",
        attempts: 1
      });
      expect(db.raw.prepare("SELECT run_after, lease_owner, lease_until FROM jobs WHERE id = ?").get(job.id))
        .toEqual({ run_after: new Date().toISOString(), lease_owner: null, lease_until: null });
      expect(history.get("target")).toEqual({ status: "creating", last_error: null });
      expect(history.get("other")).toEqual({ status: "failed", last_error: "其他备份失败" });

      await worker.waitForIdle();
      expect(getJobById(db, job.id)).toMatchObject({ status: "failed", attempts: 2 });
      expect(history.get("target")).toEqual({ status: "failed", last_error: "恢复后提前失败" });
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it.each(["paused_for_shutdown", "recovered_after_restart"])(
    "repairs a legacy queued backup at %s only on startup",
    async (stage) => {
      const db = createTempDb();
      const now = "2026-01-01T00:00:00.000Z";
      vi.useFakeTimers({ now: new Date(now) });
      const worker = new JobWorker(db);
      const handler = vi.fn(async () => { throw new Error("恢复后提前失败"); });
      worker.registerHandler("backup", handler);
      const recover = vi.spyOn(worker, "recoverStaleJobs");

      try {
        const insertHistory = db.raw.prepare(
          `INSERT INTO backups (id, kind, job_id, file_path, schema_version, status, last_error, created_at)
           VALUES (?, 'metadata', ?, ?, 1, 'failed', '旧版失败原因', ?)`
        );
        const history = db.raw.prepare("SELECT status, last_error FROM backups WHERE id = ?");
        const oldFailure = { status: "failed", last_error: "旧版失败原因" };
        const job = enqueueJob(db, { type: "backup", payload: { backupId: "target" }, progressStage: stage, maxAttempts: 1 });
        insertHistory.run("target", job.id, "target.zip", now);

        const excluded = [
          ["ordinary", "queued", "queued"],
          ["backoff", "queued", "waiting_retry"],
          ["terminal", "failed", stage]
        ] as const;
        for (const [id, status, progressStage] of excluded) {
          const other = enqueueJob(db, {
            type: "backup", payload: { backupId: id }, progressStage, runAfter: "2099-01-01T00:00:00.000Z"
          });
          db.raw.prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, other.id);
          insertHistory.run(id, other.id, `${id}.zip`, now);
        }

        expect(worker.recoverStaleJobs(false)).toBe(0);
        expect(history.get("target")).toEqual(oldFailure);

        db.raw.exec(`
          CREATE TEMP TRIGGER fail_legacy_backup_update AFTER UPDATE ON backups
          WHEN OLD.id = 'target'
          BEGIN
            SELECT RAISE(FAIL, 'legacy backup update failed');
          END;
        `);
        try {
          expect(() => worker.start()).toThrow("legacy backup update failed");
          expect(history.get("target")).toEqual(oldFailure);
          expect(worker.isRunning()).toBe(false);
        } finally {
          db.raw.exec("DROP TRIGGER fail_legacy_backup_update");
        }

        worker.start();
        expect(recover).toHaveBeenLastCalledWith(true);
        expect(recover).toHaveLastReturnedWith(0);
        expect(getJobById(db, job.id)).toEqual(job);
        expect(history.get("target")).toEqual({ status: "creating", last_error: null });

        await worker.waitForIdle();
        expect(handler).toHaveBeenCalledTimes(1);
        expect(getJobById(db, job.id)).toMatchObject({ status: "failed", attempts: 1 });
        expect(history.get("target")).toEqual({ status: "failed", last_error: "恢复后提前失败" });
        for (const [id] of excluded) {
          expect(history.get(id)).toEqual(oldFailure);
        }
      } finally {
        await worker.stop();
        vi.useRealTimers();
        db.close();
      }
    }
  );

  it("requeues backup history during backoff and finalizes it when the retry fails early", async () => {
    const db = createTempDb();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
    const worker = new JobWorker(db, { pollIntervalMs: 500, retryBaseDelayMs: 1000 });
    const handler = vi.fn(async () => {
      throw new Error("重试提前失败");
    }).mockImplementationOnce(async () => {
      db.raw.prepare("UPDATE backups SET status = 'failed', last_error = ? WHERE id = ?")
        .run("首次暂时失败", "target");
      throw new Error("首次暂时失败");
    });
    worker.registerHandler("backup", handler);

    try {
      const job = enqueueJob(db, { type: "backup", payload: { backupId: "target" }, maxAttempts: 2 });
      const otherJob = enqueueJob(db, {
        type: "backup", payload: { backupId: "unrelated" }, runAfter: "2025-01-02T00:00:00.000Z"
      });
      db.raw.prepare(
        `INSERT INTO backups (id, kind, job_id, file_path, schema_version, status, last_error, created_at)
         VALUES ('target', 'metadata', ?, 'target.zip', 1, 'creating', NULL, ?),
                ('failed', 'metadata', ?, 'failed.zip', 1, 'failed', '处理器错误', ?),
                ('ready', 'metadata', ?, 'ready.zip', 1, 'ready', NULL, ?),
                ('unrelated', 'metadata', ?, 'unrelated.zip', 1, 'creating', NULL, ?)`
      ).run(job.id, job.createdAt, job.id, job.createdAt, job.id, job.createdAt, otherJob.id, otherJob.createdAt);
      const history = db.raw.prepare("SELECT status, last_error FROM backups WHERE id = 'target'");
      const otherHistory = db.raw.prepare("SELECT * FROM backups WHERE id <> 'target' ORDER BY id");
      const otherRows = otherHistory.all();

      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(getJobById(db, job.id)).toMatchObject({
        status: "queued",
        progressStage: "waiting_retry",
        attempts: 1,
        lastError: "首次暂时失败"
      });
      expect(db.raw.prepare("SELECT run_after FROM jobs WHERE id = ?").get(job.id))
        .toEqual({ run_after: "2025-01-01T00:00:01.000Z" });
      expect(history.get()).toEqual({ status: "creating", last_error: null });
      expect(otherHistory.all()).toEqual(otherRows);

      await vi.advanceTimersByTimeAsync(999);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(history.get()).toEqual({ status: "creating", last_error: null });

      await vi.advanceTimersByTimeAsync(1);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(getJobById(db, job.id)).toMatchObject({ status: "failed", attempts: 2, lastError: "重试提前失败" });
      expect(history.get()).toEqual({ status: "failed", last_error: "重试提前失败" });
      expect(otherHistory.all()).toEqual(otherRows);
    } finally {
      await worker.stop();
      vi.useRealTimers();
      db.close();
    }
  });

  it("enforces concurrency cap, retries transient failures, supports cancel, and recovers expired leases", async () => {
    const db = createTempDb();
    try {
      const worker = new JobWorker(db, {
        concurrency: 2,
        pollIntervalMs: 50,
        retryBaseDelayMs: 40
      });

      let active = 0;
      let maxActive = 0;
      let transientAttempts = 0;

      worker.registerHandler("search_reindex", async (payload, ctx) => {
        if (payload.mode === "concurrency") {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 60));
          active -= 1;
          return { ok: true };
        }
        if (payload.mode === "transient") {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            throw new Error("Simulated transient error");
          }
          return { recoveredOnAttempt: transientAttempts };
        }
        if (payload.mode === "cancellable") {
          for (let step = 0; step < 20; step += 1) {
            ctx.throwIfCancelled();
            await new Promise((r) => setTimeout(r, 20));
          }
          return { finished: true };
        }
        return { ok: true };
      });

      // 1. Concurrency cap test (enqueue 4 jobs with concurrency 2)
      const cJobs = [1, 2, 3, 4].map((idx) =>
        enqueueJob(db, { type: "search_reindex", payload: { mode: "concurrency", idx } })
      );
      await worker.waitForIdle();
      expect(maxActive).toBeLessThanOrEqual(2);
      expect(maxActive).toBeGreaterThanOrEqual(1);
      for (const j of cJobs) {
        expect(getJobById(db, j.id).status).toBe("succeeded");
      }

      // 2. Retry with backoff on transient failure
      const tJob = enqueueJob(db, {
        type: "search_reindex",
        payload: { mode: "transient" },
        maxAttempts: 3
      });
      await worker.waitForIdle();
      // Wait slightly beyond backoff delay (40ms) then tick again
      await new Promise((r) => setTimeout(r, 80));
      await worker.waitForIdle();
      const tFinal = getJobById(db, tJob.id);
      expect(tFinal.status).toBe("succeeded");
      expect(tFinal.attempts).toBe(2);
      expect(tFinal.result).toEqual({ recoveredOnAttempt: 2 });

      // 3. Cooperative cancel of a queued job
      const queuedToCancel = enqueueJob(db, {
        type: "search_reindex",
        payload: { mode: "cancellable" }
      });
      // Insert a dummy admin user for activity log
      const now = new Date().toISOString();
      db.raw
        .prepare(
          "INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, 'admin', ?, ?)"
        )
        .run("u1", "admin", "Admin", "hash", now, now);
      const cancelled = cancelJob(db, "u1", queuedToCancel.id);
      expect(cancelled.status).toBe("cancelled");

      // 4. Stale lease recovery on simulated crash
      const crashedJob = enqueueJob(db, {
        type: "search_reindex",
        payload: { mode: "recovered" }
      });
      const pastLease = new Date(Date.now() - 60_000).toISOString();
      db.raw
        .prepare(
          "UPDATE jobs SET status = 'running', lease_owner = 'dead-worker', lease_until = ? WHERE id = ?"
        )
        .run(pastLease, crashedJob.id);
      expect(acquireJobLock(db, "file:test-lock", crashedJob.id)).toBe(true);

      const recoveredCount = worker.recoverStaleJobs(false);
      expect(recoveredCount).toBe(1);
      const lockLeft = db.raw
        .prepare("SELECT COUNT(*) AS count FROM job_locks WHERE job_id = ?")
        .get(crashedJob.id) as { count: number };
      expect(Number(lockLeft.count)).toBe(0);

      await worker.waitForIdle();
      expect(getJobById(db, crashedJob.id).status).toBe("succeeded");
      await worker.stop();
    } finally {
      db.close();
    }
  });
});

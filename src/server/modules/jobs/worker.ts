import crypto from "node:crypto";
import type { JobType } from "../../../shared/types.js";
import type { AppDatabase } from "../../db/database.js";
import {
  acquireJobLock,
  failUnfinishedJobArtifacts,
  JOB_CANCELLED_MESSAGE,
  releaseAllJobLocks,
  releaseJobLock,
  requeueFailedJobArtifact,
  type JobRow
} from "./service.js";

export class JobCancelledError extends Error {
  constructor(message: string = JOB_CANCELLED_MESSAGE) {
    super(message);
    this.name = "JobCancelledError";
  }
}

export class NonRetryableJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableJobError";
  }
}

export interface JobProgressUpdate {
  stage?: string;
  current?: number;
  total?: number | null;
}

export interface JobContext {
  jobId: string;
  type: JobType;
  attempts: number;
  maxAttempts: number;
  signal: AbortSignal;
  isCancelled(): boolean;
  throwIfCancelled(): void;
  updateProgress(update: JobProgressUpdate): void;
  acquireLock(resourceKey: string): boolean;
  releaseLock(resourceKey: string): void;
}

export type JobHandler = (
  payload: Record<string, unknown>,
  ctx: JobContext
) => Promise<Record<string, unknown> | void>;

export interface JobWorkerOptions {
  concurrency?: number;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  retryBaseDelayMs?: number;
  onError?: (err: unknown, jobId?: string) => void;
}

export class JobWorker {
  private readonly workerId: string;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly onError?: (err: unknown, jobId?: string) => void;

  private readonly handlers = new Map<JobType, JobHandler>();
  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly idleWaiters = new Set<(error?: Error) => void>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopPromise: Promise<void> | null = null;
  private started = false;
  private stopping = false;

  constructor(
    private readonly db: AppDatabase,
    options: JobWorkerOptions = {}
  ) {
    this.workerId = `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 3_000;
    this.onError = options.onError;
  }

  public registerHandler(type: JobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  private reportError(error: unknown, jobId?: string): void {
    try {
      this.onError?.(error, jobId);
    } catch {
      // Keep reporting failures from interrupting job bookkeeping.
    }
  }

  public recoverStaleJobs(includeUnexpired = false): number {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const rows = (
        includeUnexpired
          ? this.db.raw
              .prepare("SELECT id, type, cancel_requested, payload_json FROM jobs WHERE status = 'running'")
              .all()
          : this.db.raw
              .prepare("SELECT id, type, cancel_requested, payload_json FROM jobs WHERE status = 'running' AND lease_until <= ?")
              .all(now)
      ) as Array<Pick<JobRow, "id" | "type" | "cancel_requested" | "payload_json">>;

      // A locally tracked job can still be running at startup or after a delayed heartbeat.
      const staleJobs = rows.filter(({ id }) => !this.activeJobs.has(id));
      if (includeUnexpired) {
        // Older workers could requeue these jobs without resetting their failed artifacts.
        const legacyQueuedJobs = this.db.raw.prepare(
          `SELECT id, type, payload_json FROM jobs
           WHERE status = 'queued' AND type IN ('backup', 'export_zip')
             AND progress_stage IN ('paused_for_shutdown', 'recovered_after_restart')`
        ).all() as Array<Pick<JobRow, "id" | "type" | "payload_json">>;
        for (const job of legacyQueuedJobs) {
          requeueFailedJobArtifact(this.db, job, now);
        }
      }

      if (staleJobs.length === 0) {
        return 0;
      }

      const delLock = this.db.raw.prepare("DELETE FROM job_locks WHERE job_id = ?");
      const resetJob = this.db.raw.prepare(
        `UPDATE jobs
         SET status = 'queued',
             lease_owner = NULL,
             lease_until = NULL,
             run_after = ?,
             progress_stage = 'recovered_after_restart',
             updated_at = ?
         WHERE id = ? AND status = 'running'`
      );

      const cancelJob = this.db.raw.prepare(
        `UPDATE jobs
         SET status = 'cancelled',
             lease_owner = NULL,
             lease_until = NULL,
             progress_stage = 'cancelled',
             last_error = ?,
             finished_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'running'`
      );

      for (const job of staleJobs) {
        delLock.run(job.id);
        if (job.cancel_requested === 1) {
          const { changes } = cancelJob.run(JOB_CANCELLED_MESSAGE, now, now, job.id);
          if (changes > 0) {
            failUnfinishedJobArtifacts(this.db, job, now, JOB_CANCELLED_MESSAGE);
          }
        } else {
          const { changes } = resetJob.run(now, now, job.id);
          if (changes > 0) {
            requeueFailedJobArtifact(this.db, job, now);
          }
        }
      }
      return staleJobs.length;
    });
  }

  public start(): void {
    if (this.stopPromise) {
      throw new Error("JobWorker 正在停止，请等待停止完成后再启动");
    }
    if (this.started) {
      return;
    }
    this.recoverStaleJobs(true);
    this.pollTimer = setInterval(() => this.runBackgroundTick(), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.started = true;
    this.stopping = false;
    this.wake();
  }

  public isRunning(): boolean {
    return this.started && !this.stopping;
  }

  public wake(): void {
    if (this.stopping) {
      return;
    }
    queueMicrotask(() => this.runBackgroundTick());
  }

  private runBackgroundTick(): void {
    void this.tick().catch((error) => this.reportError(error));
  }

  public stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;

    this.stopping = true;
    this.started = false;
    // Block reentrant calls from abort listeners and let a current tick finish tracking its job.
    const stopping = Promise.resolve()
      .then(() => Promise.allSettled(this.activeJobs.values()))
      .then(() => {
        this.stopPromise = null;
      });
    this.stopPromise = stopping;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.idleWaiters.size > 0) {
      const error = new Error("JobWorker 已停止或正在停止");
      for (const notify of this.idleWaiters) {
        notify(error);
      }
    }
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    return stopping;
  }

  public async waitForIdle(timeoutMs = 15_000): Promise<void> {
    if (this.stopping) {
      throw new Error("JobWorker 已停止或正在停止");
    }

    const deadline = performance.now() + timeoutMs;
    const timeoutError = new Error(`JobWorker.waitForIdle 超时 (${timeoutMs}ms)`);
    let interrupted: Error | undefined;
    let resume: (() => void) | undefined;
    const notify = (error?: Error) => {
      interrupted ??= error;
      resume?.();
    };
    const checkWaiting = () => {
      if (interrupted) throw interrupted;
      if (!(performance.now() < deadline)) throw timeoutError;
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onDeadline = () => {
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        // Node clamps delays above its timer limit to 1ms.
        timeout = setTimeout(onDeadline, Math.min(Math.ceil(remaining), 2_147_483_647));
      } else {
        notify(timeoutError);
      }
    };

    this.idleWaiters.add(notify);
    try {
      if (Number.isFinite(deadline)) onDeadline();
      while (true) {
        checkWaiting();
        await this.tick();
        checkWaiting();

        const hasActiveJobs = this.activeJobs.size > 0;
        if (!hasActiveJobs) {
          const pending = this.db.raw
            .prepare(
              `SELECT COUNT(*) AS count
               FROM jobs
               WHERE status = 'queued' AND run_after <= ?`
            )
            .get(new Date().toISOString()) as { count: number };
          if (Number(pending.count) === 0) {
            return;
          }
        }

        let retry: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          resume = resolve;
          // Active jobs notify us on completion. Retry only if runnable work stayed queued.
          if (!hasActiveJobs) retry = setTimeout(resolve, 25);
        });
        clearTimeout(retry);
        resume = undefined;
      }
    } finally {
      clearTimeout(timeout);
      this.idleWaiters.delete(notify);
    }
  }

  public async tick(): Promise<number> {
    if (this.stopping) {
      return 0;
    }
    try {
      this.recoverStaleJobs(false);
    } catch (err) {
      this.reportError(err);
      return 0;
    }

    let claimedCount = 0;
    while (!this.stopping && this.activeJobs.size < this.concurrency) {
      const job = this.claimNextJob();
      if (!job) {
        break;
      }
      claimedCount += 1;
      const promise = this.executeJob(job)
        .catch((err) => this.reportError(err, job.id))
        .finally(() => {
          this.activeJobs.delete(job.id);
          this.abortControllers.delete(job.id);
          if (!this.stopping) {
            this.wake();
          }
          if (this.activeJobs.size === 0) {
            for (const notify of this.idleWaiters) {
              notify();
            }
          }
        });
      this.activeJobs.set(job.id, promise);
    }
    return claimedCount;
  }

  private claimNextJob(): JobRow | null {
    const now = new Date().toISOString();
    const leaseUntil = new Date(Date.now() + this.leaseDurationMs).toISOString();

    return this.db.transaction(() => {
      const candidate = this.db.raw
        .prepare(
          `SELECT id, type, status, priority, payload_json, result_json,
                  progress_stage, progress_current, progress_total,
                  attempts, max_attempts, run_after, lease_owner, lease_until,
                  cancel_requested, last_error, created_at, updated_at, started_at, finished_at
           FROM jobs
           WHERE status = 'queued' AND run_after <= ?
           ORDER BY priority ASC, created_at ASC, id ASC
           LIMIT 1`
        )
        .get(now) as JobRow | undefined;

      if (!candidate) {
        return null;
      }

      const res = this.db.raw
        .prepare(
          `UPDATE jobs
           SET status = 'running',
               attempts = attempts + 1,
               lease_owner = ?,
               lease_until = ?,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE id = ? AND status = 'queued'`
        )
        .run(this.workerId, leaseUntil, now, now, candidate.id);

      if (res.changes === 0) {
        return null;
      }

      return {
        ...candidate,
        status: "running",
        attempts: candidate.attempts + 1,
        lease_owner: this.workerId,
        lease_until: leaseUntil
      };
    });
  }

  private renewLease(jobId: string): void {
    const now = new Date().toISOString();
    const leaseUntil = new Date(Date.now() + this.leaseDurationMs).toISOString();
    try {
      this.db.raw
        .prepare(
          `UPDATE jobs
           SET lease_until = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?`
        )
        .run(leaseUntil, now, jobId, this.workerId);
    } catch (err) {
      this.reportError(err, jobId);
    }
  }

  private isCancelRequested(jobId: string): boolean {
    if (this.stopping) {
      return true;
    }
    try {
      const row = this.db.raw
        .prepare("SELECT cancel_requested FROM jobs WHERE id = ?")
        .get(jobId) as { cancel_requested: number } | undefined;
      return row?.cancel_requested === 1;
    } catch {
      return false;
    }
  }

  private async executeJob(job: JobRow): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(job.id, controller);

    const heartbeat = setInterval(() => {
      this.renewLease(job.id);
      if (this.isCancelRequested(job.id)) {
        controller.abort();
      }
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();

    try {
      const handler = this.handlers.get(job.type);
      if (!handler) {
        throw new NonRetryableJobError(`未注册任务类型 "${job.type}" 的处理器`);
      }

      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(job.payload_json) as Record<string, unknown>;
      } catch {
        throw new NonRetryableJobError("任务载荷 JSON 解析失败");
      }

      const ctx: JobContext = {
        jobId: job.id,
        type: job.type,
        attempts: job.attempts,
        maxAttempts: job.max_attempts,
        signal: controller.signal,
        isCancelled: () => controller.signal.aborted || this.isCancelRequested(job.id),
        throwIfCancelled: () => {
          if (controller.signal.aborted || this.isCancelRequested(job.id)) {
            throw new JobCancelledError();
          }
        },
        updateProgress: (update) => {
          const now = new Date().toISOString();
          const parts: string[] = ["updated_at = ?"];
          const params: Array<string | number | null> = [now];
          if (update.stage !== undefined) {
            parts.push("progress_stage = ?");
            params.push(update.stage);
          }
          if (update.current !== undefined) {
            parts.push("progress_current = ?");
            params.push(update.current);
          }
          if (update.total !== undefined) {
            parts.push("progress_total = ?");
            params.push(update.total);
          }
          params.push(job.id);
          this.db.raw
            .prepare(`UPDATE jobs SET ${parts.join(", ")} WHERE id = ?`)
            .run(...params);
        },
        acquireLock: (resourceKey) => acquireJobLock(this.db, resourceKey, job.id),
        releaseLock: (resourceKey) => releaseJobLock(this.db, resourceKey, job.id)
      };

      ctx.throwIfCancelled();
      const result = await handler(payload, ctx);

      const now = new Date().toISOString();
      this.db.transaction(() => {
        releaseAllJobLocks(this.db, job.id);
        this.db.raw
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 result_json = ?,
                 progress_stage = 'completed',
                 lease_owner = NULL,
                 lease_until = NULL,
                 last_error = NULL,
                 finished_at = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(result ? JSON.stringify(result) : null, now, now, job.id);
      });
    } catch (err) {
      const now = new Date().toISOString();
      const message = err instanceof Error ? err.message : String(err);

      if (err instanceof JobCancelledError || this.isCancelRequested(job.id)) {
        // If shutdown aborted the job (not explicit user cancel), leave it queued to resume on next boot
        const dbRow = this.db.raw
          .prepare("SELECT cancel_requested FROM jobs WHERE id = ?")
          .get(job.id) as { cancel_requested: number } | undefined;
        const userCancelled = dbRow?.cancel_requested === 1;

        this.db.transaction(() => {
          releaseAllJobLocks(this.db, job.id);
          if (userCancelled) {
            this.db.raw
              .prepare(
                `UPDATE jobs
                 SET status = 'cancelled',
                     progress_stage = 'cancelled',
                     lease_owner = NULL,
                     lease_until = NULL,
                     last_error = ?,
                     finished_at = ?,
                     updated_at = ?
                 WHERE id = ?`
              )
              .run(message, now, now, job.id);
            failUnfinishedJobArtifacts(this.db, job, now, JOB_CANCELLED_MESSAGE);
          } else {
            this.db.raw
              .prepare(
                `UPDATE jobs
                 SET status = 'queued',
                     attempts = MAX(0, attempts - 1),
                     progress_stage = 'paused_for_shutdown',
                     lease_owner = NULL,
                     lease_until = NULL,
                     run_after = ?,
                     updated_at = ?
                 WHERE id = ?`
              )
              .run(now, now, job.id);
            requeueFailedJobArtifact(this.db, job, now);
          }
        });
        return;
      }

      this.reportError(err, job.id);
      const canRetry = !(err instanceof NonRetryableJobError) && job.attempts < job.max_attempts;

      this.db.transaction(() => {
        releaseAllJobLocks(this.db, job.id);
        if (canRetry) {
          const delayMs = Math.min(
            60_000,
            this.retryBaseDelayMs * Math.pow(2, Math.max(0, job.attempts - 1))
          );
          const runAfter = new Date(Date.now() + delayMs).toISOString();
          this.db.raw
            .prepare(
              `UPDATE jobs
               SET status = 'queued',
                   progress_stage = 'waiting_retry',
                   lease_owner = NULL,
                   lease_until = NULL,
                   run_after = ?,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(runAfter, message, now, job.id);
          requeueFailedJobArtifact(this.db, job, now);
        } else {
          this.db.raw
            .prepare(
              `UPDATE jobs
               SET status = 'failed',
                   progress_stage = 'failed',
                   lease_owner = NULL,
                   lease_until = NULL,
                   last_error = ?,
                   finished_at = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(message, now, now, job.id);
          failUnfinishedJobArtifacts(this.db, job, now, message);
        }
      });
    } finally {
      clearInterval(heartbeat);
    }
  }
}

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ResolvedAppConfig } from "../../config/schema.js";
import type { AppDatabase } from "../../db/database.js";
import { AppError } from "../../http/errors.js";
import { createRequireAuthHook } from "../../http/security.js";
import { getResponseAbortSignal, sendAbortableFile } from "../../http/stream.js";
import type { StorageRegistry } from "../../storage/registry.js";
import type { JobWorker } from "../jobs/worker.js";
import { restoreFromBackupZip } from "./restore.js";
import { createBackupJob, getBackupDownloadInfo, listBackups } from "./service.js";

const positiveIntegerQuery = z.string().regex(/^\d+$/).transform(Number);
const listBackupsSchema = z.object({
  page: positiveIntegerQuery.pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).default("1"),
  pageSize: positiveIntegerQuery.pipe(z.number().int().min(1).max(100)).default("100")
});

const createBackupSchema = z.object({
  kind: z.enum(["metadata", "full"]).default("metadata")
});

const storageIdSchema = z.string().refine((id) => id.trim().length > 0, "存储空间 ID 不能为空");
const targetStorageMappingSchema = z.record(
  storageIdSchema.refine((id) => id !== "__proto__", "无效的来源存储空间 ID"),
  storageIdSchema
);

const restoreByIdSchema = z.object({
  backupId: z.string().trim().min(1),
  targetStorageMapping: targetStorageMappingSchema.optional()
});

export function registerBackupRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: ResolvedAppConfig,
  storageRegistry: StorageRegistry,
  worker: JobWorker,
  setMaintenanceMode: (enabled: boolean) => void
): void {
  const requireAuth = createRequireAuthHook(db, config);

  app.get("/api/v1/backups", { preHandler: requireAuth }, async (request) => {
    const { page, pageSize } = listBackupsSchema.parse(request.query);
    return listBackups(db, page, pageSize);
  });

  app.post("/api/v1/backups", { preHandler: requireAuth }, async (request, reply) => {
    const body = createBackupSchema.parse(request.body ?? {});
    const created = createBackupJob(db, worker, request.authUser!.id, body.kind);
    return reply.status(202).send(created);
  });

  app.get("/api/v1/backups/:id/download", { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const signal = getResponseAbortSignal(reply);
    if (signal.aborted) return reply;
    const info = getBackupDownloadInfo(db, config, id, { verifyFile: false });
    try {
      return await sendAbortableFile(reply, info.absPath, signal, (sizeBytes) => {
        reply
          .header("Content-Type", "application/zip")
          .header("Content-Disposition", `attachment; filename="${info.filename}"`)
          .header("Content-Length", String(sizeBytes))
          .header("Cache-Control", "no-store");
      });
    } catch (err) {
      if (signal.aborted) return reply;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AppError(404, "NOT_FOUND", "备份文件已在磁盘上丢失，请重新创建备份");
      }
      throw err;
    }
  });

  app.post("/api/v1/backups/restore", { preHandler: requireAuth }, async (request) => {
    if (request.isMultipart()) {
      await fsp.mkdir(config.uploads.tempDir, { recursive: true });
      const tempZipPath = path.join(
        config.uploads.tempDir,
        `restore-upload-${crypto.randomUUID()}.zip`
      );
      let receivedFile = false;
      let ownsTempZip = false;
      let targetStorageMapping: Record<string, string> | undefined;

      try {
        const parts = request.parts();
        for await (const part of parts) {
          if (part.fieldname === "targetStorageMapping") {
            if (part.type !== "field" || part.valueTruncated) {
              throw new AppError(400, "VALIDATION_ERROR", "targetStorageMapping 必须是完整的 JSON 字段");
            }
            let parsed: unknown = part.value;
            if (typeof part.value === "string" && part.mimetype !== "application/json") {
              try {
                parsed = JSON.parse(part.value);
              } catch {
                throw new AppError(400, "VALIDATION_ERROR", "targetStorageMapping JSON 格式无效");
              }
            }
            targetStorageMapping = targetStorageMappingSchema.parse(parsed);
          } else if (part.type === "file") {
            if (receivedFile) {
              for await (const _chunk of part.file) {
                // discard
              }
              continue;
            }
            receivedFile = true;
            const writer = fs.createWriteStream(tempZipPath, { flags: "wx", mode: 0o600 });
            writer.once("open", () => {
              ownsTempZip = true;
            });
            await pipeline(part.file, writer);
            if (part.file.truncated) {
              throw new AppError(413, "PAYLOAD_TOO_LARGE", "上传的备份文件超出最大限制");
            }
          }
        }

        if (!receivedFile) {
          throw new AppError(400, "VALIDATION_ERROR", "请上传 .zip 格式的备份文件");
        }

        return await restoreFromBackupZip({
          db,
          config,
          storageRegistry,
          worker,
          setMaintenanceMode,
          actorUserId: request.authUser!.id,
          zipPath: tempZipPath,
          targetStorageMapping
        });
      } finally {
        if (ownsTempZip) await fsp.rm(tempZipPath, { force: true }).catch(() => {});
      }
    }

    const body = restoreByIdSchema.parse(request.body ?? {});
    const info = getBackupDownloadInfo(db, config, body.backupId);
    return await restoreFromBackupZip({
      db,
      config,
      storageRegistry,
      worker,
      setMaintenanceMode,
      actorUserId: request.authUser!.id,
      zipPath: info.absPath,
      targetStorageMapping: body.targetStorageMapping
    });
  });
}

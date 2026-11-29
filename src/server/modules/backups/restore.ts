import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import type { BackupKind, RestoreBackupResult } from "../../../shared/types.js";
import type { ResolvedAppConfig } from "../../config/schema.js";
import { openDatabase, type AppDatabase } from "../../db/database.js";
import { getDefaultMigrationsDir, runMigrations } from "../../db/migrator.js";
import { AppError } from "../../http/errors.js";
import type { StorageRegistry } from "../../storage/registry.js";
import type { PutOptions, StorageProvider } from "../../storage/types.js";
import type { JobWorker } from "../jobs/worker.js";
import { clearThumbnailCacheFiles } from "../media/thumbnail.js";
import { rebuildAllSearchDocuments } from "../search/service.js";
import { recordActivity } from "../system/activity.js";
import { syncSystemBootstrapState } from "../system/service.js";

interface BackupManifestFileEntry {
  fileId: string;
  storageId: string;
  objectKey: string;
  zipPath: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}

interface BackupManifest {
  formatVersion: number;
  backupId: string;
  kind: BackupKind;
  appVersion?: string;
  schemaVersion: number;
  createdAt: string;
  database: {
    zipPath: string;
    sha256: string;
    sizeBytes: number;
  };
  fileCount: number;
  files: BackupManifestFileEntry[];
}

function getMaxSupportedSchemaVersion(): number {
  const migrationsDir = getDefaultMigrationsDir();
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_.+\.sql$/.test(f));
  return files.reduce((max, name) => Math.max(max, Number(name.split("_")[0])), 0);
}

function assertSafeZipEntryPath(entryName: string): string {
  if (
    !entryName ||
    entryName.includes("\0") ||
    entryName.includes("\\") ||
    entryName.startsWith("/") ||
    /^[A-Za-z]:/.test(entryName)
  ) {
    throw new AppError(400, "PATH_TRAVERSAL", `备份包包含非法路径条目 "${entryName}"，已中止恢复`);
  }
  const segments = entryName.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new AppError(400, "PATH_TRAVERSAL", `备份包包含路径穿越条目 "${entryName}"，已中止恢复`);
    }
  }
  return entryName;
}

function isSymlinkZipEntry(entry: yauzl.Entry): boolean {
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = crypto.createHash("sha256");
  let sizeBytes = 0;
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    sizeBytes += buf.length;
    hash.update(buf);
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function hashReadableSha256(
  stream: NodeJS.ReadableStream
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = crypto.createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk);
    sizeBytes += buf.length;
    hash.update(buf);
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function extractZipSafely(zipPath: string, stagingDir: string): Promise<Set<string>> {
  const extracted = new Set<string>();

  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(
          new AppError(
            400,
            "VALIDATION_ERROR",
            `无法打开备份 ZIP 文件，文件可能已损坏：${openErr?.message ?? "unknown error"}`
          )
        );
        return;
      }

      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      zipfile.on("error", (err) => {
        fail(new AppError(400, "VALIDATION_ERROR", `备份 ZIP 解析失败：${err.message}`));
      });

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        try {
          const safeName = assertSafeZipEntryPath(entry.fileName);
          if (isSymlinkZipEntry(entry)) {
            fail(
              new AppError(
                400,
                "PATH_TRAVERSAL",
                `备份包包含符号链接条目 "${safeName}"，出于安全限制已拒绝恢复`
              )
            );
            return;
          }

          const targetPath = path.resolve(stagingDir, safeName);
          const rel = path.relative(stagingDir, targetPath);
          if (rel.startsWith("..") || path.isAbsolute(rel)) {
            fail(
              new AppError(
                400,
                "PATH_TRAVERSAL",
                `备份包条目 "${safeName}" 解析超出临时目录边界，已中止恢复`
              )
            );
            return;
          }

          if (safeName.endsWith("/")) {
            fs.mkdirSync(targetPath, { recursive: true });
            zipfile.readEntry();
            return;
          }

          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr || !readStream) {
              fail(
                new AppError(
                  400,
                  "VALIDATION_ERROR",
                  `无法读取备份包内文件 "${safeName}"：${streamErr?.message ?? "unknown"}`
                )
              );
              return;
            }
            const out = fs.createWriteStream(targetPath);
            pipeline(readStream, out)
              .then(() => {
                extracted.add(safeName);
                zipfile.readEntry();
              })
              .catch((pipeErr) => {
                fail(
                  new AppError(
                    400,
                    "VALIDATION_ERROR",
                    `解压备份包条目 "${safeName}" 失败：${
                      pipeErr instanceof Error ? pipeErr.message : String(pipeErr)
                    }`
                  )
                );
              });
          });
        } catch (err) {
          fail(err);
        }
      });

      zipfile.on("end", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      zipfile.readEntry();
    });
  });

  return extracted;
}

function validateManifestObject(raw: unknown): BackupManifest {
  if (!raw || typeof raw !== "object") {
    throw new AppError(400, "VALIDATION_ERROR", "备份清单 manifest.json 格式无效");
  }
  const obj = raw as Partial<BackupManifest>;
  if (obj.formatVersion !== 1) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `不支持的备份清单格式版本：${String(obj.formatVersion)}`
    );
  }
  if (obj.kind !== "metadata" && obj.kind !== "full") {
    throw new AppError(400, "VALIDATION_ERROR", `无效的备份类型：${String(obj.kind)}`);
  }
  if (typeof obj.schemaVersion !== "number" || !Number.isInteger(obj.schemaVersion) || obj.schemaVersion < 1) {
    throw new AppError(400, "VALIDATION_ERROR", "备份清单缺少有效的 schemaVersion");
  }
  if (
    !obj.database ||
    typeof obj.database.zipPath !== "string" ||
    typeof obj.database.sha256 !== "string" ||
    typeof obj.database.sizeBytes !== "number"
  ) {
    throw new AppError(400, "VALIDATION_ERROR", "备份清单缺少数据库校验信息");
  }
  if (!Array.isArray(obj.files)) {
    throw new AppError(400, "VALIDATION_ERROR", "备份清单缺少 files 列表");
  }
  return obj as BackupManifest;
}

function verifySqliteIntegrity(db: DatabaseSync): void {
  const integrity = db.prepare("PRAGMA integrity_check;").get() as
    | { integrity_check: string }
    | undefined;
  if (!integrity || integrity.integrity_check !== "ok") {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `备份数据库 SQLite 完整性校验失败：${integrity?.integrity_check ?? "unknown"}`
    );
  }
}

function verifyStagedSqliteDatabase(stagedDbPath: string, kind: BackupKind, allowPostSnapshotFiles: boolean) {
  let probe: DatabaseSync | null = null;
  try {
    probe = new DatabaseSync(stagedDbPath, { readOnly: true });
    verifySqliteIntegrity(probe);

    const requiredTables = [
      "schema_migrations",
      "users",
      "settings",
      "storage_providers",
      "files",
      "assets",
      "asset_versions",
      "products"
    ];
    const existing = new Set(
      (
        probe
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );
    for (const table of requiredTables) {
      if (!existing.has(table)) {
        throw new AppError(
          400,
          "VALIDATION_ERROR",
          `备份数据库缺少核心表 "${table}"，已拒绝恢复`
        );
      }
    }

    const snapshotFiles = kind === "full"
      ? probe.prepare(`SELECT id, storage_id, object_key, sha256, size_bytes, state FROM files
                       ${allowPostSnapshotFiles ? "" : "WHERE state = 'ready'"}`).all()
      : [];
    return new Map(snapshotFiles.map((row) => [row.id as string, row]));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `备份数据库无法打开或已损坏：${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    try {
      probe?.close();
    } catch {
      // ignore
    }
  }
}

function remapStagedFileStorage(db: AppDatabase, mapping: ReadonlyMap<string, string>): void {
  const moves = Array.from(mapping).filter(([sourceId, targetId]) => sourceId !== targetId);
  if (moves.length === 0) return;

  const reservedIds = new Set([...mapping.keys(), ...mapping.values()]);
  const hasFiles = db.raw.prepare("SELECT 1 FROM files WHERE storage_id = ? LIMIT 1");
  const update = db.raw.prepare("UPDATE files SET storage_id = ? WHERE storage_id = ?");

  // Temporary IDs and targets first introduced by bootstrap have no parent row yet.
  db.raw.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.transaction(() => {
      const finalMoves = moves.map(([sourceId, targetId]) => {
        let temporaryId: string;
        do {
          temporaryId = `restore:${crypto.randomUUID()}`;
        } while (reservedIds.has(temporaryId) || hasFiles.get(temporaryId));
        reservedIds.add(temporaryId);
        update.run(temporaryId, sourceId);
        return { temporaryId, targetId };
      });

      for (const { temporaryId, targetId } of finalMoves) {
        try {
          update.run(targetId, temporaryId);
        } catch (err) {
          // SQLITE_CONSTRAINT_UNIQUE
          if (err instanceof Error && "errcode" in err && err.errcode === 2067) {
            throw new AppError(409, "CONFLICT", `映射到目标存储空间 "${targetId}" 后违反文件唯一约束（storage_id, sha256），已中止恢复`);
          }
          throw err;
        }
      }
    });
  } finally {
    db.raw.exec("PRAGMA foreign_keys = ON;");
  }
}

interface RestoreObjectRollback {
  provider: StorageProvider;
  objectKey: string;
  original?: {
    path: string;
    sidecarPath: string;
    options: PutOptions & { contentLength: number; sha256: string };
  };
}

async function cleanRestoreRecoveryDirectory(dir: string, retainedFiles: Set<string>): Promise<boolean> {
  try {
    if (retainedFiles.size === 0) {
      await fsp.rm(dir, { recursive: true, force: true });
      return true;
    }

    const entries = await fsp.readdir(dir);
    const cleanup = await Promise.allSettled(
      entries.filter((entry) => !retainedFiles.has(entry))
        .map((entry) => fsp.rm(path.join(dir, entry), { force: true }))
    );
    return cleanup.every((result) => result.status === "fulfilled");
  } catch {
    return false;
  }
}

async function snapshotRestoreObject(
  provider: StorageProvider,
  objectKey: string,
  snapshotPath: string
): Promise<RestoreObjectRollback> {
  const stat = await provider.stat(objectKey).catch((err: unknown) => {
    if (err instanceof AppError && err.code === "STORAGE_OBJECT_NOT_FOUND") return undefined;
    throw err;
  });
  if (!stat) return { provider, objectKey };

  const original = await provider.get(objectKey);
  await pipeline(original.stream, fs.createWriteStream(snapshotPath, { flags: "wx", mode: 0o600, flush: true }));
  const { sizeBytes, sha256 } = await hashFileSha256(snapshotPath);
  if (sizeBytes !== stat.size || (original.size !== undefined && sizeBytes !== original.size)) {
    throw new Error("原对象快照字节数不符");
  }
  const contentType = original.contentType ?? stat.contentType;
  const sidecarPath = `${snapshotPath}.json`;
  const sidecar = { storageId: provider.id, objectKey, relativePath: path.basename(snapshotPath), sha256, sizeBytes, contentType };
  await fsp.writeFile(sidecarPath, JSON.stringify(sidecar), { flag: "wx", mode: 0o600, flush: true });
  return {
    provider,
    objectKey,
    original: {
      path: snapshotPath,
      sidecarPath,
      options: { contentLength: sizeBytes, contentType, sha256 }
    }
  };
}

async function putRestoreObject(
  provider: StorageProvider,
  objectKey: string,
  sourcePath: string,
  options: PutOptions
): Promise<void> {
  const stream = fs.createReadStream(sourcePath);
  try {
    await provider.put(objectKey, stream, { ...options, overwrite: true });
  } finally {
    stream.destroy();
  }
  if ((await provider.stat(objectKey)).size !== options.contentLength) {
    throw new Error("写入后字节数核对失败");
  }
}

const activeRestoreDatabases = new Set<string>();

export interface RestoreFromBackupZipParams {
  db: AppDatabase;
  config: ResolvedAppConfig;
  storageRegistry: StorageRegistry;
  worker: JobWorker;
  setMaintenanceMode: (enabled: boolean) => void;
  actorUserId: string;
  zipPath: string;
  targetStorageMapping?: Record<string, string>;
}

export async function restoreFromBackupZip(
  params: RestoreFromBackupZipParams
): Promise<RestoreBackupResult> {
  const {
    db,
    config,
    storageRegistry,
    worker,
    setMaintenanceMode,
    actorUserId,
    zipPath,
    targetStorageMapping
  } = params;

  if (!fs.existsSync(zipPath)) {
    throw new AppError(404, "NOT_FOUND", "指定的备份压缩包不存在");
  }

  const storageMapping = new Map(Object.entries(targetStorageMapping ?? {}));
  const targetFor = (sourceId: string) => storageMapping.get(sourceId) ?? sourceId;
  for (const targetId of new Set(storageMapping.values())) {
    const providers = config.storage.providers;
    if (!Object.hasOwn(providers, targetId) || !providers[targetId]?.enabled) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        `映射目标存储空间 "${targetId}" 未配置或未启用`
      );
    }
  }

  const stagingRoot = path.join(
    config.uploads.tempDir,
    `restore-staging-${crypto.randomUUID()}`
  );
  const databasePath = path.resolve(db.path);
  if (activeRestoreDatabases.has(databasePath)) {
    throw new AppError(409, "CONFLICT", "此数据库已有恢复任务正在执行");
  }
  activeRestoreDatabases.add(databasePath);

  try {
    await fsp.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const extracted = await extractZipSafely(zipPath, stagingRoot);

    if (!extracted.has("manifest.json")) {
      throw new AppError(400, "VALIDATION_ERROR", "备份包缺少 manifest.json 清单文件");
    }
    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(await fsp.readFile(path.join(stagingRoot, "manifest.json"), "utf8"));
    } catch {
      throw new AppError(400, "VALIDATION_ERROR", "备份包内 manifest.json JSON 解析失败");
    }
    const manifest = validateManifestObject(manifestRaw);

    const maxSupported = getMaxSupportedSchemaVersion();
    if (manifest.schemaVersion > maxSupported) {
      throw new AppError(
        409,
        "CONFLICT",
        `备份数据库 Schema 版本（v${manifest.schemaVersion}）高于当前程序支持版本（v${maxSupported}），无法恢复`
      );
    }

    const dbZipEntry = assertSafeZipEntryPath(manifest.database.zipPath);
    if (!extracted.has(dbZipEntry)) {
      throw new AppError(400, "VALIDATION_ERROR", `备份包缺少数据库文件 "${dbZipEntry}"`);
    }
    const stagedDbPath = path.resolve(stagingRoot, dbZipEntry);
    const dbHash = await hashFileSha256(stagedDbPath);
    if (dbHash.sizeBytes !== manifest.database.sizeBytes || dbHash.sha256 !== manifest.database.sha256) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "备份数据库 SHA-256 或字节大小校验失败，备份文件可能已损坏或被篡改，现网数据未受影响"
      );
    }
    if (["-wal", "-shm", "-journal"].some((suffix) => fs.existsSync(`${stagedDbPath}${suffix}`))) {
      throw new AppError(400, "VALIDATION_ERROR", "备份数据库必须是独立的 SQLite 文件，不能包含日志附属文件");
    }
    // v0.2.0 listed ready files from the live database after taking the snapshot.
    const allowPostSnapshotFiles = manifest.kind === "full" && manifest.appVersion === "0.2.0";
    const snapshotFiles = verifyStagedSqliteDatabase(stagedDbPath, manifest.kind, allowPostSnapshotFiles);

    const verifiedFiles: Array<{
      entry: BackupManifestFileEntry;
      stagedPath: string;
      targetStorageId: string;
    }> = [];

    if (manifest.kind === "full") {
      const stagedDbStat = await fsp.stat(stagedDbPath, { bigint: true });
      const seenFileIds = new Set<string>();

      for (const fileEntry of manifest.files) {
        const { fileId } = fileEntry;
        const source = snapshotFiles.get(fileId);
        const duplicate = seenFileIds.has(fileId);
        seenFileIds.add(fileId);
        if (allowPostSnapshotFiles && !source && !duplicate && typeof fileId === "string" && fileId.length > 0) {
          continue;
        }

        const safeZipPath = assertSafeZipEntryPath(fileEntry.zipPath);
        if (!extracted.has(safeZipPath)) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            `完整备份缺少物理文件条目 "${safeZipPath}"，已中止恢复且未改动现网数据`
          );
        }
        const stagedFilePath = path.resolve(stagingRoot, safeZipPath);
        // Use the extracted file identity so aliases follow the staging filesystem's rules.
        const stagedFileStat = await fsp.stat(stagedFilePath, { bigint: true });
        if (stagedFileStat.dev === stagedDbStat.dev && stagedFileStat.ino === stagedDbStat.ino) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            `备份文件条目 "${safeZipPath}" 与数据库暂存路径重合，已中止恢复`
          );
        }
        const fileHash = await hashFileSha256(stagedFilePath);
        if (fileHash.sizeBytes !== fileEntry.sizeBytes || fileHash.sha256 !== fileEntry.sha256) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            `备份文件 "${safeZipPath}" SHA-256 校验失败，备份已损坏，现网数据保持不变`
          );
        }

        if (
          duplicate ||
          source?.state !== "ready" ||
          source.storage_id !== fileEntry.storageId ||
          source.object_key !== fileEntry.objectKey ||
          source.sha256 !== fileEntry.sha256 ||
          source.size_bytes !== fileEntry.sizeBytes
        ) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            `备份清单文件 "${fileEntry.fileId}" 与数据库原始文件记录不一致或重复，已中止恢复`
          );
        }
        verifiedFiles.push({
          entry: fileEntry,
          stagedPath: stagedFilePath,
          targetStorageId: targetFor(fileEntry.storageId)
        });
      }
      for (const [fileId, file] of snapshotFiles) {
        if (file.state === "ready" && !seenFileIds.has(fileId)) {
          throw new AppError(400, "VALIDATION_ERROR", "完整备份清单缺少数据库中的就绪文件，已中止恢复");
        }
      }

      for (const targetStorageId of new Set(verifiedFiles.map((item) => item.targetStorageId))) {
        const provider = storageRegistry.get(targetStorageId);
        if (!provider) {
          throw new AppError(
            503,
            "STORAGE_OFFLINE",
            `恢复目标存储空间 "${targetStorageId}" 当前不可用或未在配置中启用，请先配置该存储或指定映射`
          );
        }

        const probe = await provider.testConnection();
        if (!probe.ok) {
          throw new AppError(
            503,
            "STORAGE_OFFLINE",
            `恢复目标存储空间 "${targetStorageId}" 写入权限或连通性校验失败：${probe.message}`
          );
        }
      }
    }

    const wasWorkerRunning = worker.isRunning();
    setMaintenanceMode(true);
    try {
      await worker.stop();

      const lockTargets = verifiedFiles.map(({ targetStorageId, entry }) => ({
        storageId: targetStorageId,
        objectKey: entry.objectKey
      }));
      return await storageRegistry.withObjectLocks(lockTargets, async () => {
        const filesToWrite: typeof verifiedFiles = [];
        const scheduledWrites = new Map<string, BackupManifestFileEntry>();
        for (const item of verifiedFiles) {
          const { entry, targetStorageId } = item;
          const destination = JSON.stringify([targetStorageId, entry.objectKey]);
          const scheduled = scheduledWrites.get(destination);
          // A mapped destination can recur. Compare against the last write planned for it.
          if (scheduled) {
            if (scheduled.sizeBytes === entry.sizeBytes && scheduled.sha256 === entry.sha256) {
              continue;
            }
          } else {
            const provider = storageRegistry.require(targetStorageId);
            if (await provider.exists(entry.objectKey)) {
              try {
                const existingStat = await provider.stat(entry.objectKey);
                if (existingStat.size === entry.sizeBytes) {
                  const existingRead = await provider.get(entry.objectKey);
                  const existingHash = await hashReadableSha256(existingRead.stream);
                  if (existingHash.sizeBytes === entry.sizeBytes && existingHash.sha256 === entry.sha256) {
                    continue;
                  }
                }
              } catch {
                // Rewrite an object when its existing contents could not be verified.
              }
            }
          }
          filesToWrite.push(item);
          scheduledWrites.set(destination, entry);
        }
        const restoredFileCount = filesToWrite.length;
        const reusedFileCount = verifiedFiles.length - restoredFileCount;
        let reindexed: RestoreBackupResult["reindexed"];
        const stagedDb = openDatabase({ dbPath: stagedDbPath, wal: false });
        try {
          // Disabling WAL in openDatabase only skips enabling it. Switch explicitly for a single-file copy.
          const journal = stagedDb.raw.prepare("PRAGMA journal_mode = DELETE;").get();
          if (journal?.journal_mode !== "delete") {
            throw new Error("无法将暂存数据库切换到 DELETE 日志模式");
          }

          remapStagedFileStorage(stagedDb, storageMapping);
          runMigrations(stagedDb);
          syncSystemBootstrapState(stagedDb, config);
          if (storageMapping.size > 0 && stagedDb.raw.prepare("PRAGMA foreign_key_check(files);").get()) {
            throw new AppError(400, "VALIDATION_ERROR", "恢复后的文件记录存在无效的存储空间引用，已中止恢复");
          }
          reindexed = rebuildAllSearchDocuments(stagedDb);
          verifySqliteIntegrity(stagedDb.raw);

          const actorExists = stagedDb.raw
            .prepare("SELECT id FROM users WHERE id = ?")
            .get(actorUserId) as { id: string } | undefined;

          recordActivity(stagedDb, {
            actorUserId: actorExists ? actorUserId : null,
            action: "backup.restore",
            objectType: "backup",
            objectId: manifest.backupId,
            details: {
              kind: manifest.kind,
              schemaVersion: manifest.schemaVersion,
              restoredFileCount,
              reusedFileCount,
              reindexed
            }
          });
        } finally {
          stagedDb.close();
        }

        const rollback = new Map<string, RestoreObjectRollback>();
        let recoveryDir: string | undefined;
        let failure = "创建对象回滚暂存目录失败";
        try {
          for (const { entry, stagedPath, targetStorageId } of filesToWrite) {
            recoveryDir ??= await fsp.mkdtemp(path.join(config.uploads.tempDir, "restore-recovery-"));
            const { objectKey } = entry;
            const destination = JSON.stringify([targetStorageId, objectKey]);
            const provider = storageRegistry.require(targetStorageId);
            failure = "保存覆盖前的原对象失败";
            const previous = rollback.get(destination) ?? await snapshotRestoreObject(
              provider, objectKey, path.join(recoveryDir, String(rollback.size))
            );
            // A provider can apply a put before rejecting. Roll back each destination once,
            // in reverse order of its last attempted write, using its first snapshot.
            rollback.delete(destination);
            rollback.set(destination, previous);
            failure = "写入或核对目标对象失败";
            await putRestoreObject(provider, objectKey, stagedPath, {
              contentLength: entry.sizeBytes,
              contentType: entry.mimeType,
              sha256: entry.sha256
            });
          }

          failure = "切换数据库失败";
          db.replaceFileAndReopen(stagedDbPath);
        } catch {
          const rollbackFailures = [];
          const retainedFiles = new Set<string>();
          for (const { provider, objectKey, original } of Array.from(rollback.values()).reverse()) {
            try {
              if (original) {
                await putRestoreObject(provider, objectKey, original.path, original.options);
              } else {
                await provider.delete(objectKey);
              }
            } catch {
              const target = { storageId: provider.id, objectKey };
              if (original) {
                retainedFiles.add(path.basename(original.path));
                retainedFiles.add(path.basename(original.sidecarPath));
                rollbackFailures.push({
                  ...target,
                  action: "restore",
                  recovery: {
                    relativePath: path.relative(config.uploads.tempDir, original.path),
                    sidecarRelativePath: path.relative(config.uploads.tempDir, original.sidecarPath),
                    sha256: original.options.sha256,
                    sizeBytes: original.options.contentLength
                  }
                });
              } else {
                rollbackFailures.push({ ...target, action: "delete" });
              }
            }
          }
          const recoveryCleanupFailure = recoveryDir && !(await cleanRestoreRecoveryDirectory(recoveryDir, retainedFiles))
            ? { relativePath: path.relative(config.uploads.tempDir, recoveryDir) }
            : undefined;
          const recoveryLocation = recoveryDir && (retainedFiles.size > 0 || recoveryCleanupFailure)
            ? `，上传临时目录下的恢复目录：${path.basename(recoveryDir)}`
            : "";
          throw new AppError(500, "INTERNAL_ERROR",
            `恢复备份失败：${failure}${rollbackFailures.length ? `，${rollbackFailures.length} 个对象回滚失败` : ""}${recoveryLocation}`,
            rollbackFailures.length || recoveryCleanupFailure
              ? { rollbackFailures, ...(recoveryCleanupFailure ? { recoveryCleanupFailure } : {}) }
              : undefined
          );
        }
        if (recoveryDir) await cleanRestoreRecoveryDirectory(recoveryDir, new Set());
        // Cache contents are disposable and cleanup is best effort after a successful swap.
        await clearThumbnailCacheFiles(config.cache.path, config.uploads.tempDir).catch(() => {});

        return {
          backupId: manifest.backupId,
          kind: manifest.kind,
          schemaVersion: manifest.schemaVersion,
          restoredFileCount,
          reusedFileCount,
          reindexed,
          restoredAt: new Date().toISOString()
        };
      });
    } finally {
      try {
        if (wasWorkerRunning) {
          worker.start();
        }
      } finally {
        setMaintenanceMode(false);
      }
    }
  } finally {
    await fsp.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    activeRestoreDatabases.delete(databasePath);
  }
}

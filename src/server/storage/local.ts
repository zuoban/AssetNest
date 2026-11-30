import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AppError } from "../http/errors.js";
import {
  assertSafeObjectKey,
  type ConnectionResult,
  type FileStat,
  type GetOptions,
  type GetResult,
  type PutOptions,
  type StorageCapabilities,
  type StorageProvider
} from "./types.js";

export interface LocalStorageOptions {
  id: string;
  name: string;
  rootDir: string;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const error = new Error("本地存储操作已取消", reason !== undefined ? { cause: reason } : undefined);
  error.name = "AbortError";
  return error;
}

function destroyReadableSafely(stream: Readable): void {
  function ignoreDestroyError() {}
  function detach() {
    stream.off("error", ignoreDestroyError);
    stream.off("close", detach);
  }

  const alreadyClosed = stream.closed;
  const emitsClose =
    (stream as { _readableState?: { emitClose?: boolean } })._readableState?.emitClose !== false;
  if (!alreadyClosed && emitsClose) {
    stream.on("error", ignoreDestroyError);
    stream.once("close", detach);
  } else {
    stream.once("error", ignoreDestroyError);
    if (alreadyClosed) {
      setImmediate(detach);
    }
  }

  if (!stream.destroyed) {
    stream.destroy();
  }
}

export class LocalStorageProvider implements StorageProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly type = "local" as const;
  public readonly capabilities: StorageCapabilities = {
    rangeRead: true,
    presignedUrl: false,
    multipartUpload: false
  };

  private readonly rootDir: string;

  constructor(options: LocalStorageOptions) {
    this.id = options.id;
    this.name = options.name;
    this.rootDir = path.resolve(options.rootDir);
  }

  private async ensureBaseDirectories(): Promise<{ realRoot: string; tmpDir: string }> {
    await fsp.mkdir(this.rootDir, { recursive: true });
    const realRoot = await fsp.realpath(this.rootDir);
    const tmpDir = path.join(realRoot, ".tmp");
    let tmpStat: fs.Stats;
    try {
      tmpStat = await fsp.lstat(tmpDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await fsp.mkdir(tmpDir).catch((mkdirErr: NodeJS.ErrnoException) => {
        if (mkdirErr.code !== "EEXIST") throw mkdirErr;
      });
      tmpStat = await fsp.lstat(tmpDir);
    }
    if (tmpStat.isSymbolicLink()) {
      throw new AppError(400, "PATH_TRAVERSAL", "临时目录禁止为符号链接");
    }
    if (!tmpStat.isDirectory()) {
      throw new AppError(400, "STORAGE_INVALID_OBJECT", "临时目录路径不是有效目录");
    }
    return { realRoot, tmpDir };
  }

  private async resolvePathWithSafeParents(
    key: string,
    createParents: boolean
  ): Promise<{ targetPath: string; tmpDir: string }> {
    assertSafeObjectKey(key);
    const { realRoot, tmpDir } = await this.ensureBaseDirectories();
    const resolvedTarget = path.resolve(realRoot, key);
    const relative = path.relative(realRoot, resolvedTarget);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new AppError(400, "PATH_TRAVERSAL", "目标路径越界，已拒绝访问");
    }

    let parentDir = realRoot;
    for (const segment of relative.split(path.sep).slice(0, -1)) {
      parentDir = path.join(parentDir, segment);
      let parentStat: fs.Stats;
      try {
        parentStat = await fsp.lstat(parentDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        if (!createParents) break;
        await fsp.mkdir(parentDir).catch((mkdirErr: NodeJS.ErrnoException) => {
          if (mkdirErr.code !== "EEXIST") throw mkdirErr;
        });
        parentStat = await fsp.lstat(parentDir);
      }
      if (parentStat.isSymbolicLink()) {
        throw new AppError(400, "PATH_TRAVERSAL", "检测到父目录符号链接越界，已拒绝访问");
      }
      if (!parentStat.isDirectory()) {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标对象的父路径不是目录");
      }
    }

    return { targetPath: resolvedTarget, tmpDir };
  }

  private async resolveSafePath(
    key: string,
    createParents: boolean
  ): Promise<{ targetPath: string; tmpDir: string }> {
    const resolved = await this.resolvePathWithSafeParents(key, createParents);
    try {
      const targetStat = await fsp.lstat(resolved.targetPath);
      if (targetStat.isSymbolicLink()) {
        throw new AppError(400, "PATH_TRAVERSAL", "目标对象禁止为符号链接");
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new AppError(400, "PATH_TRAVERSAL", "目标对象禁止为符号链接");
      }
      if (code === "ENOTDIR") {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标对象的父路径不是目录");
      }
      if (code !== "ENOENT") throw err;
    }

    return resolved;
  }

  public async put(key: string, body: Readable, options?: PutOptions): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) {
      destroyReadableSafely(body);
      throw createAbortError(signal.reason);
    }

    let tempPath: string | undefined;
    let setupError: unknown = null;
    // Record any source error emitted before pipeline attaches its listener.
    function onSetupError(err: unknown) {
      setupError ??= err;
    }
    body.on("error", onSetupError);
    try {
      const { targetPath, tmpDir } = await this.resolveSafePath(key, true);
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (setupError !== null) throw setupError;
      if (body.errored) throw body.errored;

      const candidatePath = path.join(tmpDir, `${crypto.randomUUID()}.part`);
      const writeStream = fs.createWriteStream(candidatePath, { flags: "wx", mode: 0o640 });
      writeStream.once("open", () => {
        tempPath = candidatePath;
      });
      body.off("error", onSetupError);
      await pipeline(body, writeStream, options?.signal ? { signal: options.signal } : {});

      const handle = await fsp.open(candidatePath, "r+");
      let syncErr: unknown;
      try {
        if (signal?.aborted) throw createAbortError(signal.reason);
        await handle.sync();
      } catch (err) {
        syncErr = err;
        throw err;
      } finally {
        await handle.close().catch((closeErr) => {
          if (syncErr === undefined) throw closeErr;
        });
      }

      const existingStat = await fsp.lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return undefined;
      });
      if (existingStat?.isSymbolicLink()) {
        throw new AppError(400, "PATH_TRAVERSAL", "目标对象为符号链接，已拒绝覆盖");
      }
      if (existingStat !== undefined && !existingStat.isFile()) {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标存储对象不是常规文件");
      }
      const sameSize =
        existingStat !== undefined && !options?.overwrite && existingStat.size === (await fsp.stat(candidatePath)).size;

      if (signal?.aborted) throw createAbortError(signal.reason);
      if (sameSize) {
        await fsp.rm(candidatePath, { force: true });
      } else {
        await fsp.rename(candidatePath, targetPath);
      }
      tempPath = undefined;
    } catch (err) {
      destroyReadableSafely(body);
      if (tempPath !== undefined) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
      }
      throw err;
    } finally {
      body.off("error", onSetupError);
    }
  }

  public async get(key: string, options?: GetOptions): Promise<GetResult> {
    const signal = options?.signal;
    if (signal?.aborted) throw createAbortError(signal.reason);
    const { targetPath } = await this.resolveSafePath(key, false);
    if (signal?.aborted) throw createAbortError(signal.reason);

    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const handle = await fsp.open(targetPath, openFlags).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        throw new AppError(404, "STORAGE_OBJECT_NOT_FOUND", "底层存储对象不存在");
      }
      if (err.code === "ELOOP") {
        throw new AppError(400, "PATH_TRAVERSAL", "目标对象禁止为符号链接");
      }
      if (err.code === "EISDIR") {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标存储对象不是常规文件");
      }
      if (err.code === "ENOTDIR") {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标对象的父路径不是目录");
      }
      throw err;
    });

    let stream: Readable;
    let size: number;
    let contentRange: GetResult["contentRange"];
    try {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const stat = await handle.stat();
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (!stat.isFile()) {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标存储对象不是常规文件");
      }

      const total = stat.size;
      size = total;
      if (options?.range) {
        const rawStart = options.range.start;
        const rawEnd = options.range.end;
        if (
          !Number.isSafeInteger(rawStart) ||
          (rawEnd !== undefined && !Number.isSafeInteger(rawEnd))
        ) {
          throw new AppError(416, "RANGE_NOT_SATISFIABLE", "请求字节区间超出文件范围");
        }
        const start = Math.max(0, rawStart);
        const end = Math.min(rawEnd ?? total - 1, total - 1);
        if (total === 0 || start > end || start >= total) {
          throw new AppError(416, "RANGE_NOT_SATISFIABLE", "请求字节区间超出文件范围");
        }
        contentRange = { start, end, total };
        size = end - start + 1;
      }

      if (signal?.aborted) throw createAbortError(signal.reason);
      stream = handle.createReadStream(contentRange
        ? { start: contentRange.start, end: contentRange.end, autoClose: true }
        : { autoClose: true });
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }

    if (signal) {
      const onAbort = () => {
        if (stream.destroyed) return;
        // The caller may not have attached an error listener yet.
        stream.once("error", () => {});
        stream.destroy(createAbortError(signal.reason));
      };
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        stream.off("end", cleanup);
        stream.off("close", cleanup);
      };
      stream.once("end", cleanup);
      stream.once("close", cleanup);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    return { stream, size, ...(contentRange ? { contentRange } : {}) };
  }

  public async stat(key: string): Promise<FileStat> {
    const { targetPath } = await this.resolvePathWithSafeParents(key, false);
    const info = await fsp.lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        throw new AppError(404, "STORAGE_OBJECT_NOT_FOUND", "底层存储对象不存在");
      }
      if (err.code === "ELOOP") {
        throw new AppError(400, "PATH_TRAVERSAL", "目标对象禁止为符号链接");
      }
      if (err.code === "ENOTDIR") {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标对象的父路径不是目录");
      }
      throw err;
    });
    if (info.isSymbolicLink()) {
      throw new AppError(400, "PATH_TRAVERSAL", "目标对象禁止为符号链接");
    }
    if (!info.isFile()) {
      throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标存储对象不是常规文件");
    }
    return {
      size: info.size,
      lastModified: info.mtime
    };
  }

  public async exists(key: string): Promise<boolean> {
    const { targetPath } = await this.resolveSafePath(key, false);
    try {
      const info = await fsp.lstat(targetPath);
      return info.isFile() && !info.isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
      throw err;
    }
  }

  public async delete(key: string): Promise<void> {
    const { targetPath } = await this.resolveSafePath(key, false);
    try {
      await fsp.unlink(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return;
      }
      if (code === "EISDIR" || code === "ENOTDIR") {
        throw new AppError(400, "STORAGE_INVALID_OBJECT", "目标存储对象不是常规文件");
      }
      throw err;
    }
  }

  public async testConnection(): Promise<ConnectionResult> {
    const startedAt = Date.now();
    const probeKey = `_assetnest_probe/${crypto.randomUUID()}.tmp`;
    const payload = Buffer.from(`assetnest-probe-${crypto.randomUUID()}`);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");

    let probePutSucceeded = false;
    try {
      await this.put(probeKey, Readable.from(payload), {
        contentLength: payload.length,
        sha256: expectedHash
      });
      probePutSucceeded = true;

      const info = await this.stat(probeKey);
      if (info.size !== payload.length) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          code: "INTEGRITY_MISMATCH",
          message: `探针文件大小不匹配（预期 ${payload.length}，实际 ${info.size}）`
        };
      }

      const { stream } = await this.get(probeKey);
      const hash = crypto.createHash("sha256");
      try {
        for await (const chunk of stream) {
          hash.update(chunk as Buffer);
        }
      } finally {
        destroyReadableSafely(stream);
      }
      const actualHash = hash.digest("hex");
      await this.delete(probeKey);
      probePutSucceeded = false;

      if (actualHash !== expectedHash) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          code: "INTEGRITY_MISMATCH",
          message: "探针文件读取内容哈希校验不一致"
        };
      }

      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        code: "OK",
        message: "本地存储读写与完整性探针验证通过"
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        code: code === "EACCES" || code === "EPERM" ? "PERMISSION_DENIED" : "NETWORK_ERROR",
        message: err instanceof Error ? err.message : "本地存储探针测试失败"
      };
    } finally {
      if (probePutSucceeded) {
        await this.delete(probeKey).catch(() => {});
      }
    }
  }
}

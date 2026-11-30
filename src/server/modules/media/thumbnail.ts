import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import type { ThumbStatus } from "../../../shared/types.js";
import { isRasterImageMime } from "./detect.js";

const MAX_INPUT_PIXELS = 64_000_000;
const THUMB_MAX_DIMENSION = 480;

export interface ImageDimensions {
  width: number | null;
  height: number | null;
}

export interface ThumbnailGenerationResult {
  thumbStatus: ThumbStatus;
  thumbKey: string | null;
}

export async function inspectImageDimensions(filePath: string, mimeType: string): Promise<ImageDimensions> {
  if (!isRasterImageMime(mimeType)) {
    return { width: null, height: null };
  }
  try {
    const metadata = await sharp(filePath, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: "warning"
    }).metadata();
    return {
      width: typeof metadata.width === "number" ? metadata.width : null,
      height: typeof metadata.height === "number" ? metadata.height : null
    };
  } catch {
    return { width: null, height: null };
  }
}

export function buildThumbnailRelPath(sha256: string): string {
  const normalized = sha256.toLowerCase();
  return path.join("thumbs", normalized.slice(0, 2), `${normalized}.webp`);
}

export function resolveThumbnailAbsPath(cacheDir: string, thumbKey: string): string {
  const root = path.resolve(cacheDir);
  const resolved = path.resolve(root, thumbKey);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("缩略图缓存路径越界");
  }
  return resolved;
}

export async function isValidThumbnailFile(absPath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(absPath);
    if (!stat.isFile() || stat.size < 16) {
      return false;
    }
    const fd = await fsp.open(absPath, "r");
    try {
      const header = Buffer.alloc(12);
      await fd.read(header, 0, 12, 0);
      return (
        header[0] === 0x52 &&
        header[1] === 0x49 &&
        header[2] === 0x46 &&
        header[3] === 0x46 &&
        header[8] === 0x57 &&
        header[9] === 0x45 &&
        header[10] === 0x42 &&
        header[11] === 0x50
      );
    } finally {
      await fd.close();
    }
  } catch {
    return false;
  }
}

export async function clearThumbnailCacheFiles(cacheDir: string, uploadsTempDir: string) {
  const thumbsPath = path.join(cacheDir, "thumbs");
  const thumbs = await fsp.lstat(thumbsPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  let clearedFiles = 0;
  let freedBytes = 0;
  if (!thumbs?.isDirectory()) return { clearedFiles, freedBytes };
  const thumbsRoot = await fsp.realpath(thumbsPath);

  const uploads = await fsp.stat(uploadsTempDir, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  async function isUploadTempDir(dir: string): Promise<boolean> {
    if (!uploads) return false;
    const stat = await fsp.stat(dir, { bigint: true });
    return stat.dev === uploads.dev && stat.ino === uploads.ino;
  }

  // An overlapping cache configuration must never clear upload or recovery files.
  for (let dir = thumbsRoot; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (await isUploadTempDir(dir)) return { clearedFiles, freedBytes };
  }

  async function walk(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (await isUploadTempDir(fullPath)) continue;
        await walk(fullPath);
        await fsp.rmdir(fullPath).catch(() => {});
      } else if (entry.isFile()) {
        const stat = await fsp.stat(fullPath).catch(() => null);
        await fsp.rm(fullPath, { force: true }).catch(() => {});
        clearedFiles += 1;
        freedBytes += stat?.size ?? 0;
      }
    }
  }

  await walk(thumbsRoot);
  return { clearedFiles, freedBytes };
}

function isAbortError(error: unknown): error is Error {
  return error instanceof Error && error.name === "AbortError";
}

export function createAbortError(reason?: unknown): Error {
  if (isAbortError(reason)) return reason;
  const error = new Error("The operation was aborted", reason === undefined ? undefined : { cause: reason });
  error.name = "AbortError";
  return error;
}

function destroyStreamSafely(stream: Readable): void {
  function ignoreDestroyError() {}
  function detachErrorListener() {
    stream.off("error", ignoreDestroyError);
    stream.off("close", detachErrorListener);
  }

  const emitsClose =
    (stream as { _readableState?: { emitClose?: boolean } })._readableState?.emitClose !== false;
  const alreadyClosed = stream.closed;
  const alreadyDestroyed = stream.destroyed;

  if (!alreadyClosed && emitsClose) {
    stream.on("error", ignoreDestroyError);
    stream.once("close", detachErrorListener);
  } else {
    stream.once("error", ignoreDestroyError);
    if (alreadyClosed || alreadyDestroyed) {
      setImmediate(detachErrorListener);
    }
  }

  if (!alreadyDestroyed) {
    stream.destroy();
  }
}

async function enforceCacheLimit(
  cacheDir: string,
  maxSizeMB: number,
  protectedPath?: string,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) return;
  const thumbsRoot = path.join(path.resolve(cacheDir), "thumbs");
  const protectedAbsPath = protectedPath === undefined ? undefined : path.resolve(protectedPath);
  const protectedStat = protectedAbsPath
    ? await fsp.stat(protectedAbsPath, { bigint: true }).catch(() => null)
    : null;
  if (!fs.existsSync(thumbsRoot)) {
    return;
  }
  const maxBytes = maxSizeMB * 1024 * 1024;
  const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    if (signal?.aborted) return;
    const items = await fsp.readdir(dir, { withFileTypes: true });
    for (const item of items) {
      if (signal?.aborted) return;
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        await walk(fullPath);
      } else if (item.isFile() && item.name.endsWith(".webp")) {
        const stat = await fsp.stat(fullPath, { bigint: true }).catch(() => null);
        if (stat) {
          const size = Number(stat.size);
          totalBytes += size;
          const isProtected =
            protectedStat !== null
              ? stat.dev === protectedStat.dev && stat.ino === protectedStat.ino
              : fullPath === protectedAbsPath;
          if (!isProtected) {
            entries.push({ filePath: fullPath, size, mtimeMs: Number(stat.mtimeMs) });
          }
        }
      }
    }
  }

  await walk(thumbsRoot);
  if (signal?.aborted) return;
  if (totalBytes <= maxBytes) {
    return;
  }

  entries.sort(
    (left, right) =>
      left.mtimeMs - right.mtimeMs ||
      (left.filePath < right.filePath ? -1 : left.filePath > right.filePath ? 1 : 0)
  );
  const targetBytes = Math.floor(maxBytes * 0.85);
  for (const entry of entries) {
    if (totalBytes <= targetBytes) {
      break;
    }
    if (signal?.aborted) return;
    const removed = await fsp
      .rm(entry.filePath, { force: true })
      .then(() => true)
      .catch(() => false);
    if (removed) {
      totalBytes -= entry.size;
    }
  }
}

export async function generateThumbnailFromFile(
  sourcePath: string,
  mimeType: string,
  sha256: string,
  cacheDir: string,
  maxCacheSizeMB: number
): Promise<ThumbnailGenerationResult> {
  if (!isRasterImageMime(mimeType)) {
    return { thumbStatus: "unsupported", thumbKey: null };
  }
  const thumbKey = buildThumbnailRelPath(sha256);
  const targetPath = resolveThumbnailAbsPath(cacheDir, thumbKey);
  const parentDir = path.dirname(targetPath);
  const tempPath = path.join(parentDir, `.${crypto.randomUUID()}.webp.tmp`);

  try {
    await fsp.mkdir(parentDir, { recursive: true });
    await sharp(sourcePath, {
      limitInputPixels: MAX_INPUT_PIXELS,
      animated: false
    })
      .rotate()
      .resize(THUMB_MAX_DIMENSION, THUMB_MAX_DIMENSION, {
        fit: "inside",
        withoutEnlargement: true
      })
      .webp({ quality: 82 })
      .toFile(tempPath);

    await fsp.rename(tempPath, targetPath);
    await enforceCacheLimit(cacheDir, maxCacheSizeMB, targetPath).catch(() => {});
    return { thumbStatus: "ready", thumbKey };
  } catch {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    return { thumbStatus: "failed", thumbKey: null };
  }
}

export async function generateThumbnailFromStream(
  stream: Readable,
  mimeType: string,
  sha256: string,
  cacheDir: string,
  maxCacheSizeMB: number,
  signal?: AbortSignal
): Promise<ThumbnailGenerationResult> {
  if (signal?.aborted) {
    destroyStreamSafely(stream);
    throw createAbortError(signal.reason);
  }
  if (!isRasterImageMime(mimeType)) {
    destroyStreamSafely(stream);
    return { thumbStatus: "unsupported", thumbKey: null };
  }

  let tempPath: string | undefined;
  // Cover source errors during setup, before pipeline installs its listeners.
  function ignoreSetupError() {}
  stream.on("error", ignoreSetupError);
  try {
    const thumbKey = buildThumbnailRelPath(sha256);
    const targetPath = resolveThumbnailAbsPath(cacheDir, thumbKey);
    const parentDir = path.dirname(targetPath);
    tempPath = path.join(parentDir, `.${crypto.randomUUID()}.webp.tmp`);
    await fsp.mkdir(parentDir, { recursive: true });
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (stream.errored) {
      throw stream.errored;
    }
    const transformer = sharp({
      limitInputPixels: MAX_INPUT_PIXELS,
      animated: false
    })
      .rotate()
      .resize(THUMB_MAX_DIMENSION, THUMB_MAX_DIMENSION, {
        fit: "inside",
        withoutEnlargement: true
      })
      .webp({ quality: 82 });

    await pipeline(stream, transformer, fs.createWriteStream(tempPath), signal ? { signal } : {});

    if (signal?.aborted) throw createAbortError(signal.reason);
    // Renaming publishes the thumbnail. Eviction is best-effort after this point.
    await fsp.rename(tempPath, targetPath);
    tempPath = undefined;
    await enforceCacheLimit(cacheDir, maxCacheSizeMB, targetPath, signal).catch(() => {});
    return { thumbStatus: "ready", thumbKey };
  } catch {
    destroyStreamSafely(stream);
    if (tempPath !== undefined) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
    if (signal?.aborted) throw createAbortError(signal.reason);
    return { thumbStatus: "failed", thumbKey: null };
  } finally {
    stream.off("error", ignoreSetupError);
  }
}

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectFileType,
  isActiveMimeOrExt,
  isSafePlainTextMime,
  sanitizeFilename
} from "../../src/server/modules/media/detect.js";
import {
  buildThumbnailRelPath,
  generateThumbnailFromFile,
  generateThumbnailFromStream,
  inspectImageDimensions,
  isValidThumbnailFile,
  resolveThumbnailAbsPath
} from "../../src/server/modules/media/thumbnail.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-media-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Media detection and thumbnail generation", () => {
  it("detects magic bytes, sanitizes filenames, and classifies active SVG/HTML safely", async () => {
    const pngBuf = await sharp({
      create: { width: 120, height: 80, channels: 4, background: { r: 37, g: 99, b: 235, alpha: 1 } }
    })
      .png()
      .toBuffer();

    const pngDetected = detectFileType(pngBuf, "hero.png", "image/png");
    expect(pngDetected.mimeType).toBe("image/png");
    expect(pngDetected.assetType).toBe("image");

    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgDetected = detectFileType(svgBuf, "icon.svg", "image/svg+xml");
    expect(svgDetected.mimeType).toBe("image/svg+xml");
    expect(isActiveMimeOrExt(svgDetected.mimeType, svgDetected.ext)).toBe(true);
    expect(isSafePlainTextMime(svgDetected.mimeType, svgDetected.ext)).toBe(false);

    const htmlBuf = Buffer.from("<!doctype html><html><body>hi</body></html>");
    const htmlDetected = detectFileType(htmlBuf, "page.html", "text/html");
    expect(isActiveMimeOrExt(htmlDetected.mimeType, htmlDetected.ext)).toBe(true);

    const txtDetected = detectFileType(Buffer.from("hello ไทย 中文"), "notes.txt", "text/plain");
    expect(isSafePlainTextMime(txtDetected.mimeType, txtDetected.ext)).toBe(true);

    expect(sanitizeFilename("../../evil\u0000/name?.png")).not.toContain("..");
    expect(sanitizeFilename("../../evil\u0000/name?.png")).not.toContain("/");
  });

  it("generates WebP thumbnails, reads dimensions, and detects corrupted cached thumbnails", async () => {
    const dir = makeTempDir();
    const sourcePath = path.join(dir, "sample.png");
    const cacheDir = path.join(dir, "cache");

    const pngBuf = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 220, g: 120, b: 40 } }
    })
      .png()
      .toBuffer();
    fs.writeFileSync(sourcePath, pngBuf);
    const sha = crypto.createHash("sha256").update(pngBuf).digest("hex");

    const dims = await inspectImageDimensions(sourcePath, "image/png");
    expect(dims).toEqual({ width: 800, height: 600 });

    const thumb = await generateThumbnailFromFile(sourcePath, "image/png", sha, cacheDir, 50);
    expect(thumb.thumbStatus).toBe("ready");
    expect(thumb.thumbKey).toBeTruthy();

    const absPath = resolveThumbnailAbsPath(cacheDir, thumb.thumbKey!);
    expect(await isValidThumbnailFile(absPath)).toBe(true);

    // Corrupt the cached thumbnail file and verify detection
    fs.writeFileSync(absPath, "CORRUPTED_BYTES");
    expect(await isValidThumbnailFile(absPath)).toBe(false);

    // Re-generate and verify recovery
    const recovered = await generateThumbnailFromFile(sourcePath, "image/png", sha, cacheDir, 50);
    expect(recovered.thumbStatus).toBe("ready");
    expect(await isValidThumbnailFile(absPath)).toBe(true);
  });

  it("writes a valid WebP from a PNG stream without leaving a temp file", async () => {
    const cacheDir = makeTempDir();
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
    const sha = crypto.createHash("sha256").update(png).digest("hex");
    const thumbKey = buildThumbnailRelPath(sha);
    const targetPath = resolveThumbnailAbsPath(cacheDir, thumbKey);

    const result = await generateThumbnailFromStream(Readable.from([png]), "image/png", sha, cacheDir, 50);

    expect(result).toEqual({ thumbStatus: "ready", thumbKey });
    expect(await isValidThumbnailFile(targetPath)).toBe(true);
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual([path.basename(targetPath)]);
  });

  it.each(["before generation", "during piping"])("cleans up when cancelled %s", async (timing) => {
    const cacheDir = makeTempDir();
    const sha = "a".repeat(64);
    const targetPath = resolveThumbnailAbsPath(cacheDir, buildThumbnailRelPath(sha));
    const input = new PassThrough();
    const controller = new AbortController();
    const reason = new Error("request cancelled");
    const closed = new Promise<void>((resolve) => input.once("close", resolve));
    const reading = new Promise<void>((resolve) => input.once("resume", resolve));
    if (timing === "before generation") controller.abort(reason);

    const generation = generateThumbnailFromStream(input, "image/png", sha, cacheDir, 50, controller.signal);
    const rejection = expect(generation).rejects.toMatchObject({ name: "AbortError", cause: reason });
    if (timing === "during piping") {
      input.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await reading;
      controller.abort(reason);
    }

    await rejection;
    expect(input.destroyed).toBe(true);
    await closed;
    expect(fs.existsSync(targetPath)).toBe(false);
    const parentDir = path.dirname(targetPath);
    expect(fs.existsSync(parentDir) ? fs.readdirSync(parentDir) : []).toEqual([]);
  });

  it("treats an upstream AbortError as a generation failure when the caller is still active", async () => {
    const controller = new AbortController();
    const input = new PassThrough();
    const generation = generateThumbnailFromStream(input, "image/png", "a".repeat(64), makeTempDir(), 50,
      controller.signal);
    input.once("resume", () => input.destroy(Object.assign(new Error("upstream stopped"), { name: "AbortError" })));

    await expect(generation).resolves.toEqual({ thumbStatus: "failed", thumbKey: null });
    expect(controller.signal.aborted).toBe(false);
    expect(input.destroyed).toBe(true);
  });

  it("keeps a published thumbnail and stops further eviction when cancelled during eviction", async () => {
    const cacheDir = makeTempDir();
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } }).png().toBuffer();
    const sha = "a".repeat(64);
    const thumbKey = buildThumbnailRelPath(sha);
    const targetPath = resolveThumbnailAbsPath(cacheDir, thumbKey);
    const oldest = path.join(path.dirname(targetPath), "oldest.webp");
    const newer = path.join(path.dirname(targetPath), "newer.webp");
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(oldest, Buffer.alloc(1024));
    fs.writeFileSync(newer, Buffer.alloc(1024));
    fs.utimesSync(oldest, 1, 1);
    fs.utimesSync(newer, 2, 2);

    const controller = new AbortController();
    const rm = fsp.rm;
    const eviction = vi.spyOn(fsp, "rm").mockImplementation(async (filePath, options) => {
      await rm(filePath, options);
      controller.abort();
    });
    try {
      const result = await generateThumbnailFromStream(Readable.from([png]), "image/png", sha, cacheDir, 0,
        controller.signal);

      expect(result).toEqual({ thumbStatus: "ready", thumbKey });
      expect(controller.signal.aborted).toBe(true);
      expect(eviction).toHaveBeenCalledExactlyOnceWith(oldest, { force: true });
      expect(fs.existsSync(oldest)).toBe(false);
      expect(fs.existsSync(newer)).toBe(true);
      expect(await isValidThumbnailFile(targetPath)).toBe(true);
    } finally {
      eviction.mockRestore();
    }
  });

  it.each(["file", "stream"])("keeps a published %s thumbnail when eviction throws", async (source) => {
    const cacheDir = makeTempDir();
    const sourcePath = path.join(cacheDir, "source.png");
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } }).png().toBuffer();
    fs.writeFileSync(sourcePath, png);
    const sha = "a".repeat(64);
    const thumbKey = buildThumbnailRelPath(sha);
    const listing = vi.spyOn(fsp, "readdir").mockRejectedValueOnce(new Error("cache listing failed"));
    try {
      const result = source === "file"
        ? await generateThumbnailFromFile(sourcePath, "image/png", sha, cacheDir, 50)
        : await generateThumbnailFromStream(Readable.from([png]), "image/png", sha, cacheDir, 50);

      expect(listing).toHaveBeenCalledOnce();
      expect(result).toEqual({ thumbStatus: "ready", thumbKey });
      expect(await isValidThumbnailFile(resolveThumbnailAbsPath(cacheDir, thumbKey))).toBe(true);
    } finally {
      listing.mockRestore();
    }
  });

  it("destroys and closes an unsupported stream without reading it to the end", async () => {
    const input = new PassThrough();
    const closed = new Promise<void>((resolve) => input.once("close", resolve));
    const result = await generateThumbnailFromStream(input, "video/mp4", "a".repeat(64), makeTempDir(), 50);

    expect(result).toEqual({ thumbStatus: "unsupported", thumbKey: null });
    expect(input.destroyed).toBe(true);
    await closed;
    expect(input.closed).toBe(true);
    expect(input.readableEnded).toBe(false);
    expect(input.listenerCount("error")).toBe(0);
  });

  it.each(["corrupt image", "source error during piping"])("cleans up the failed stream for %s", async (failure) => {
    const cacheDir = makeTempDir();
    const sha = "a".repeat(64);
    const targetPath = resolveThumbnailAbsPath(cacheDir, buildThumbnailRelPath(sha));
    const input = new PassThrough({ autoDestroy: false });
    if (failure === "corrupt image") {
      input.end(Buffer.from("not an image"));
    } else {
      input.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      input.once("resume", () => setImmediate(() => input.destroy(new Error("source read failed"))));
    }

    const result = await generateThumbnailFromStream(input, "image/png", sha, cacheDir, 50);

    expect(result).toEqual({ thumbStatus: "failed", thumbKey: null });
    expect(input.destroyed).toBe(true);
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual([]);
  });

  it("destroys the source when creating the thumbnail directory fails", async () => {
    const cacheDir = makeTempDir();
    fs.writeFileSync(path.join(cacheDir, "thumbs"), "blocks directory creation");
    const input = new PassThrough();
    const result = await generateThumbnailFromStream(input, "image/png", "a".repeat(64), cacheDir, 50);

    expect(result).toEqual({ thumbStatus: "failed", thumbKey: null });
    expect(input.destroyed).toBe(true);
    expect(input.closed).toBe(true);
    expect(input.listenerCount("error")).toBe(0);
  });

  it("handles a source error before pipeline starts when close events are disabled", async () => {
    const cacheDir = makeTempDir();
    const sha = "a".repeat(64);
    const input = new PassThrough({ emitClose: false });
    const closing = vi.fn();
    input.on("close", closing);
    const generation = generateThumbnailFromStream(input, "image/png", sha, cacheDir, 50);
    input.destroy(new Error("source failed during setup"));

    expect(await generation).toEqual({ thumbStatus: "failed", thumbKey: null });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closing).not.toHaveBeenCalled();
    expect(input.listenerCount("error")).toBe(0);
    const targetPath = resolveThumbnailAbsPath(cacheDir, buildThumbnailRelPath(sha));
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual([]);
  });

  it.each(["unsupported", "mkdir failure"])(
    "absorbs delayed async _destroy errors when emitClose is false (%s)",
    async (mode) => {
      const cacheDir = makeTempDir();
      if (mode === "mkdir failure") {
        fs.writeFileSync(path.join(cacheDir, "thumbs"), "blocks directory creation");
      }
      let releaseDestroy!: (err?: Error | null) => void;
      const destroyStarted = new Promise<void>((resolve) => {
        releaseDestroy = () => resolve();
      });
      let finishDestroy!: (err: Error) => void;
      const input = new Readable({
        emitClose: false,
        read() {},
        destroy(_err, callback) {
          releaseDestroy();
          finishDestroy = callback;
        }
      });

      const result = await generateThumbnailFromStream(
        input,
        mode === "unsupported" ? "video/mp4" : "image/png",
        "a".repeat(64),
        cacheDir,
        50
      );
      expect(result).toEqual({
        thumbStatus: mode === "unsupported" ? "unsupported" : "failed",
        thumbKey: null
      });
      await destroyStarted;
      // Wait beyond setImmediate so a premature detach would leave the error uncaught.
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      finishDestroy(new Error("async destroy failure"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(input.listenerCount("error")).toBe(0);
    }
  );

  it.each(["file", "stream"])("evicts older thumbnails and protects the newly generated %s thumbnail", async (source) => {
    const dir = makeTempDir();
    const sourcePath = path.join(dir, "sample.png");
    const cacheDir = path.join(dir, "cache");
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
    fs.writeFileSync(sourcePath, png);
    const sha = "ab" + crypto.createHash("sha256").update(png).digest("hex").slice(2);
    const thumbKey = buildThumbnailRelPath(sha);
    const targetPath = resolveThumbnailAbsPath(cacheDir, thumbKey);
    const parentDir = path.dirname(targetPath);
    // Pre-create uppercase shard dir so case-insensitive filesystems return "AB" while targetPath uses "ab".
    fs.mkdirSync(path.join(cacheDir, "thumbs", "AB"), { recursive: true });
    fs.mkdirSync(parentDir, { recursive: true });

    const firstTiePath = path.join(parentDir, "a.webp");
    const secondTiePath = path.join(parentDir, "b.webp");
    const oldestPath = path.join(parentDir, "z.webp");
    for (const filePath of [firstTiePath, secondTiePath, oldestPath]) {
      const mtime = filePath === oldestPath ? 1 : 2;
      fs.writeFileSync(filePath, Buffer.alloc(1024));
      fs.utimesSync(filePath, mtime, mtime);
    }
    expect(fs.statSync(firstTiePath).mtimeMs).toBe(fs.statSync(secondTiePath).mtimeMs);

    const generate = (maxCacheSizeMB: number) =>
      source === "file"
        ? generateThumbnailFromFile(sourcePath, "image/png", sha, cacheDir, maxCacheSizeMB)
        : generateThumbnailFromStream(Readable.from([png]), "image/png", sha, cacheDir, maxCacheSizeMB);

    // Force the tied entries to be visited in reverse path order on any filesystem.
    const cacheFs: { readdir(dir: string, options: { withFileTypes: true }): Promise<fs.Dirent[]> } = fsp;
    const readdir = cacheFs.readdir;
    const listing = vi.spyOn(cacheFs, "readdir").mockImplementation(async (dir, options) => {
      const entries = await readdir(dir, options);
      return entries.sort((left, right) => right.name.localeCompare(left.name));
    });
    try {
      expect(await generate(1536 / 1024 ** 2)).toEqual({ thumbStatus: "ready", thumbKey });
    } finally {
      listing.mockRestore();
    }
    expect(fs.existsSync(oldestPath)).toBe(false);
    expect(fs.existsSync(firstTiePath)).toBe(false);
    expect(fs.existsSync(secondTiePath)).toBe(true);
    expect(await isValidThumbnailFile(targetPath)).toBe(true);

    expect(await generate(1 / 1024 ** 2)).toEqual({ thumbStatus: "ready", thumbKey });
    expect(await isValidThumbnailFile(targetPath)).toBe(true);
    expect(fs.readdirSync(parentDir)).toEqual([path.basename(targetPath)]);
  });
});

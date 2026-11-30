import crypto from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStorageProvider } from "../../src/server/storage/local.js";
import { assertSafeObjectKey, buildOriginalObjectKey } from "../../src/server/storage/types.js";

const tempDirs: string[] = [];
const objectKey = "originals/aa/object.txt";

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-local-store-")));
  tempDirs.push(dir);
  return dir;
}

function makeStore(payload?: Buffer) {
  const rootDir = path.join(makeTempDir(), "objects");
  const targetPath = path.join(rootDir, objectKey);
  const provider = new LocalStorageProvider({ id: "local-default", name: "本地存储", rootDir });
  if (payload !== undefined) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, payload);
  }
  return { provider, rootDir, targetPath };
}

function expectAbortedPut(body: Readable, rootDir: string, targetPath: string): void {
  const tmpDir = path.join(rootDir, ".tmp");
  expect(body.destroyed).toBe(true);
  expect(fs.existsSync(targetPath)).toBe(false);
  expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []).toEqual([]);
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("LocalStorageProvider", () => {
  it("supports atomic put, stat, full/range get, delete, and 4-step testConnection", async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider({
      id: "local-default",
      name: "本地存储",
      rootDir: path.join(dir, "objects")
    });

    const conn = await provider.testConnection();
    expect(conn.ok).toBe(true);
    expect(conn.latencyMs).toBeGreaterThanOrEqual(0);

    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const key = buildOriginalObjectKey(sha);

    await provider.put(key, Readable.from([payload]), {
      contentLength: payload.length,
      contentType: "application/octet-stream",
      sha256: sha
    });
    const stat = await provider.stat(key);
    expect(stat?.size).toBe(payload.length);
    expect(await provider.exists(key)).toBe(true);

    const full = await provider.get(key);
    expect((await readStreamToBuffer(full.stream)).equals(payload)).toBe(true);

    const range = await provider.get(key, { range: { start: 10, end: 15 } });
    const rangeBuf = await readStreamToBuffer(range.stream);
    expect(range.contentRange).toEqual({ start: 10, end: 15, total: payload.length });
    expect(range.size).toBe(6);
    expect(rangeBuf.toString("utf8")).toBe("abcdef");

    await expect(provider.get(key, { range: { start: 999, end: 1000 } })).rejects.toThrow();

    await provider.delete(key);
    expect(await provider.exists(key)).toBe(false);
  });

  it("rejects path traversal keys and symlink escapes", async () => {
    expect(() => assertSafeObjectKey("../etc/passwd")).toThrow();
    expect(() => assertSafeObjectKey("/etc/passwd")).toThrow();
    expect(() => assertSafeObjectKey("originals\\aa\\bb")).toThrow();
    expect(() => assertSafeObjectKey("originals/a\u0000b")).toThrow();

    const { provider, rootDir } = makeStore();
    const outsideDir = makeTempDir();
    const escapePath = path.join(rootDir, "originals", "escape");
    fs.mkdirSync(path.dirname(escapePath), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
    fs.symlinkSync(outsideDir, escapePath);

    const expectedError = {
      statusCode: 400,
      code: "PATH_TRAVERSAL",
      message: "检测到父目录符号链接越界，已拒绝访问"
    };
    const body = Readable.from([Buffer.from("x")]);
    await expect(provider.get("originals/escape/secret.txt")).rejects.toMatchObject(expectedError);
    await expect(provider.put("originals/escape/nested/pwn.txt", body)).rejects.toMatchObject(expectedError);
    expect(fs.existsSync(path.join(outsideDir, "nested"))).toBe(false);
    expect(body.destroyed).toBe(true);
  });

  it("preserves an existing AbortError and safely destroys a pre-cancelled put body", async () => {
    const { provider, rootDir, targetPath } = makeStore();
    const controller = new AbortController();
    const reason = Object.assign(new Error("cancelled"), { name: "AbortError" });
    controller.abort(reason);

    let failDestroy!: () => void;
    const body = new Readable({
      emitClose: false,
      read() {},
      destroy(_err, callback) {
        failDestroy = () => callback(new Error("delayed destroy failure"));
      }
    });
    await expect(provider.put(objectKey, body, { signal: controller.signal })).rejects.toBe(reason);
    expectAbortedPut(body, rootDir, targetPath);
    expect(fs.existsSync(rootDir)).toBe(false);

    await new Promise<void>((resolve) => setImmediate(resolve));
    failDestroy();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(body.listenerCount("error")).toBe(0);
  });

  it("cleans up an interrupted put after part of the body was written", async () => {
    const { provider, rootDir, targetPath } = makeStore();
    const controller = new AbortController();
    const body = new PassThrough();
    const chunk = Buffer.alloc(256 * 1024);
    body.write(chunk);

    const createWriteStream = fs.createWriteStream;
    let bytesWritten = 0;
    vi.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
      const writer = createWriteStream(...args);
      writer.once("drain", () => {
        bytesWritten = writer.bytesWritten;
        controller.abort();
      });
      return writer;
    });

    await expect(provider.put(objectKey, body, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError"
    });
    expect(bytesWritten).toBe(chunk.length);
    expectAbortedPut(body, rootDir, targetPath);
  });

  it("cleans up an aborted put before syncing the temporary file", async () => {
    const { provider, rootDir, targetPath } = makeStore();
    const controller = new AbortController();
    const reason = new Error("cancelled before sync");
    const body = Readable.from([Buffer.from("some content")]);
    const open = fsp.open;
    const sync = vi.fn(async () => {});
    vi.spyOn(fsp, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "sync").mockImplementation(sync);
      controller.abort(reason);
      return handle;
    });

    await expect(provider.put(objectKey, body, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
      message: "本地存储操作已取消",
      cause: reason
    });
    expect(sync).not.toHaveBeenCalled();
    expectAbortedPut(body, rootDir, targetPath);
  });

  it("cleans up an aborted put before renaming the temporary file", async () => {
    const { provider, rootDir, targetPath } = makeStore();
    const controller = new AbortController();
    const reason = new Error("cancelled before rename");
    const body = Readable.from([Buffer.from("some content")]);
    const lstat = fsp.lstat;
    let targetChecks = 0;
    vi.spyOn(fsp, "lstat").mockImplementation(async (file, options) => {
      if (file === targetPath && ++targetChecks === 2) controller.abort(reason);
      return lstat(file, options);
    });
    const rename = vi.spyOn(fsp, "rename");

    await expect(provider.put(objectKey, body, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
      cause: reason
    });
    expect(rename).not.toHaveBeenCalled();
    expectAbortedPut(body, rootDir, targetPath);
  });

  it("preserves a temporary file created by another writer on EEXIST", async () => {
    const { provider, rootDir, targetPath } = makeStore();
    const id = "00000000-0000-4000-8000-000000000000";
    const tempPath = path.join(rootDir, ".tmp", `${id}.part`);
    fs.mkdirSync(path.dirname(tempPath), { recursive: true });
    fs.writeFileSync(tempPath, "another writer");
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(id);

    const body = Readable.from([Buffer.from("new content")]);
    await expect(provider.put(objectKey, body)).rejects.toMatchObject({ code: "EEXIST" });
    expect(body.destroyed).toBe(true);
    expect(fs.readFileSync(tempPath, "utf8")).toBe("another writer");
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it("skips a same-size replacement unless overwrite is enabled", async () => {
    const { provider, rootDir, targetPath } = makeStore(Buffer.from("old"));
    await provider.put(objectKey, Readable.from([Buffer.from("new")]));
    expect(fs.readFileSync(targetPath, "utf8")).toBe("old");
    expect(fs.readdirSync(path.join(rootDir, ".tmp"))).toEqual([]);

    await provider.put(objectKey, Readable.from([Buffer.from("new")]), { overwrite: true });
    expect(fs.readFileSync(targetPath, "utf8")).toBe("new");
    expect(fs.readdirSync(path.join(rootDir, ".tmp"))).toEqual([]);
  });

  it.each(["replaced", "removed"])("reads from the opened file after its path is %s", async (change) => {
    const payload = Buffer.from("original file contents");
    const { provider, targetPath } = makeStore(payload);
    const open = vi.spyOn(fsp, "open");
    const { size, stream } = await provider.get(objectKey);

    try {
      fs.unlinkSync(targetPath);
      if (change === "replaced") fs.writeFileSync(targetPath, "replacement");
      expect(await readStreamToBuffer(stream)).toEqual(payload);
      expect(size).toBe(payload.length);
      expect(open).toHaveBeenCalledExactlyOnceWith(
        targetPath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
      );
    } finally {
      stream.destroy();
    }
  });

  it.each(["before path resolution", "during path resolution"])("does not open an object when cancelled %s", async (phase) => {
    const { provider } = makeStore();
    const controller = new AbortController();
    const reason = new Error("cancelled before open");
    const open = vi.spyOn(fsp, "open");
    const realpath = fsp.realpath;
    const resolveRoot = vi.spyOn(fsp, "realpath").mockImplementationOnce(async (...args) => {
      const root = await realpath(...args);
      controller.abort(reason);
      return root;
    });
    if (phase === "before path resolution") controller.abort(reason);

    await expect(provider.get(objectKey, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
      cause: reason
    });
    expect(open).not.toHaveBeenCalled();
    expect(resolveRoot).toHaveBeenCalledTimes(phase === "before path resolution" ? 0 : 1);
  });

  it("aborts an active get stream and closes its handle", async () => {
    const payload = Buffer.alloc(256 * 1024);
    const { provider } = makeStore(payload);
    const controller = new AbortController();
    const reason = Object.assign(new Error("cancelled while reading"), { name: "AbortError" });
    const open = vi.spyOn(fsp, "open");
    const { stream } = await provider.get(objectKey, { signal: controller.signal });
    const closed = new Promise<void>((resolve) => stream.once("close", resolve));

    try {
      const handle = await open.mock.results[0]!.value;
      const iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value.length).toBeLessThan(payload.length);
      controller.abort(reason);
      await expect(iterator.next()).rejects.toBe(reason);
      await closed;
      expect(stream.destroyed).toBe(true);
      expect(handle.fd).toBe(-1);
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    } finally {
      stream.destroy();
      await closed;
    }
  });

  it("removes the abort listener after a normal read", async () => {
    const payload = Buffer.from("some content");
    const { provider } = makeStore(payload);
    const controller = new AbortController();
    const { stream } = await provider.get(objectKey, { signal: controller.signal });

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    expect(await readStreamToBuffer(stream)).toEqual(payload);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  });

  it.each([
    { scenario: "empty file", contents: "", range: { start: 0 } },
    { scenario: "start after end", contents: "abc", range: { start: 1, end: 0 } },
    { scenario: "start beyond EOF", contents: "abc", range: { start: 3 } },
    { scenario: "fractional offset", contents: "abc", range: { start: 0.5 } },
    { scenario: "negative fractional start", contents: "abc", range: { start: -0.5 } },
    { scenario: "fractional end beyond EOF", contents: "abc", range: { start: 0, end: 10.5 } },
    { scenario: "infinite end", contents: "abc", range: { start: 0, end: Number.POSITIVE_INFINITY } }
  ])("closes the handle for a rejected range ($scenario)", async ({ contents, range }) => {
    const { provider } = makeStore(Buffer.from(contents));
    const open = vi.spyOn(fsp, "open");
    await expect(provider.get(objectKey, { range })).rejects.toMatchObject({
      statusCode: 416,
      code: "RANGE_NOT_SATISFIABLE"
    });
    const handle = await open.mock.results[0]!.value;
    expect(handle.fd).toBe(-1);
  });

  it("rejects directories and closes the handle opened by get", async () => {
    const { provider, targetPath } = makeStore();
    fs.mkdirSync(targetPath, { recursive: true });
    const open = vi.spyOn(fsp, "open");
    const expectedError = { statusCode: 400, code: "STORAGE_INVALID_OBJECT" };

    await expect(provider.get(objectKey)).rejects.toMatchObject(expectedError);
    const handle = await open.mock.results[0]!.value;
    expect(handle.fd).toBe(-1);
    await expect(provider.stat(objectKey)).rejects.toMatchObject(expectedError);
  });

  it("checks a stat target once and rejects a symbolic link", async () => {
    const { provider, targetPath } = makeStore();
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.symlinkSync(path.join(makeTempDir(), "missing"), targetPath);
    const lstat = vi.spyOn(fsp, "lstat");

    await expect(provider.stat(objectKey)).rejects.toMatchObject({ statusCode: 400, code: "PATH_TRAVERSAL" });
    expect(lstat.mock.calls.filter(([file]) => file === targetPath)).toHaveLength(1);
  });

  it("closes the handle when creating a read stream fails", async () => {
    const { provider, targetPath } = makeStore(Buffer.from("some content"));
    const handle = await fsp.open(targetPath, "r");
    const failure = new Error("createReadStream failed");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    vi.spyOn(handle, "createReadStream").mockImplementationOnce(() => {
      throw failure;
    });

    try {
      await expect(provider.get(objectKey)).rejects.toBe(failure);
      expect(handle.fd).toBe(-1);
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("destroys the probe stream and removes the probe file after a read error", async () => {
    const { provider, rootDir } = makeStore();
    const failure = new Error("probe read failed");
    const stream = new Readable({
      autoDestroy: false,
      read() {
        this.emit("error", failure);
      }
    });
    vi.spyOn(provider, "get").mockResolvedValueOnce({ stream });

    await expect(provider.testConnection()).resolves.toMatchObject({
      ok: false,
      code: "NETWORK_ERROR",
      message: failure.message
    });
    expect(stream.destroyed).toBe(true);
    expect(fs.readdirSync(path.join(rootDir, "_assetnest_probe"))).toEqual([]);
  });

  it("does not delete a probe when put fails", async () => {
    const { provider } = makeStore();
    const failure = Object.assign(new Error("put failed"), { code: "EACCES" });
    vi.spyOn(provider, "put").mockRejectedValueOnce(failure);
    const deleteProbe = vi.spyOn(provider, "delete");

    await expect(provider.testConnection()).resolves.toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(deleteProbe).not.toHaveBeenCalled();
  });

  it("rejects a symlinked .tmp directory and writes through a canonical symlinked rootDir", async () => {
    const { provider, rootDir } = makeStore();
    const outsideTmp = makeTempDir();
    fs.mkdirSync(rootDir, { recursive: true });
    fs.symlinkSync(outsideTmp, path.join(rootDir, ".tmp"));

    const body = Readable.from([Buffer.from("payload")]);
    await expect(provider.put(objectKey, body)).rejects.toMatchObject({
      statusCode: 400,
      code: "PATH_TRAVERSAL"
    });
    expect(body.destroyed).toBe(true);
    expect(fs.readdirSync(outsideTmp)).toEqual([]);

    const realTargetRoot = path.join(makeTempDir(), "real-objects");
    fs.mkdirSync(realTargetRoot, { recursive: true });
    const symlinkRoot = path.join(makeTempDir(), "linked-objects");
    fs.symlinkSync(realTargetRoot, symlinkRoot);
    const linkedProvider = new LocalStorageProvider({
      id: "local-linked",
      name: "本地符号根",
      rootDir: symlinkRoot
    });

    const data = Buffer.from("via-symlink-root");
    await linkedProvider.put(objectKey, Readable.from([data]));
    const { stream } = await linkedProvider.get(objectKey);
    expect(await readStreamToBuffer(stream)).toEqual(data);
  });

  it("captures source errors emitted during put setup and rejects putting onto a directory", async () => {
    const { provider, targetPath } = makeStore();
    const setupErr = new Error("emitted during setup");
    const body = new PassThrough();
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, "lstat").mockImplementationOnce(async (p) => {
      body.emit("error", setupErr);
      return realLstat(p);
    });

    await expect(provider.put(objectKey, body)).rejects.toBe(setupErr);
    expect(body.destroyed).toBe(true);

    vi.restoreAllMocks();
    fs.mkdirSync(targetPath, { recursive: true });
    const dirBody = Readable.from([Buffer.from("x")]);
    await expect(provider.put(objectKey, dirBody)).rejects.toMatchObject({
      statusCode: 400,
      code: "STORAGE_INVALID_OBJECT"
    });
    expect(dirBody.destroyed).toBe(true);
  });

  it("aborts get right after open and before caller attaches listeners without unhandled errors", async () => {
    const payload = Buffer.from("abortable payload");
    const { provider, targetPath } = makeStore(payload);

    // 1. Abort right after open (before stat/range checks)
    const afterOpenCtrl = new AbortController();
    const realOpen = fsp.open.bind(fsp);
    let openedHandle: fsp.FileHandle | undefined;
    vi.spyOn(fsp, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      openedHandle = handle;
      afterOpenCtrl.abort("cancelled after open");
      return handle;
    });
    await expect(
      provider.get(objectKey, { signal: afterOpenCtrl.signal, range: { start: 999 } })
    ).rejects.toMatchObject({ name: "AbortError", cause: "cancelled after open" });
    expect(openedHandle?.fd).toBe(-1);

    // 2. Abort after get() resolves before caller attaches any listener
    const beforeListenCtrl = new AbortController();
    const openSpy = vi.spyOn(fsp, "open");
    const { stream } = await provider.get(objectKey, { signal: beforeListenCtrl.signal });
    const handle = await openSpy.mock.results[0]!.value;
    const closed = new Promise<void>((resolve) => stream.once("close", resolve));
    beforeListenCtrl.abort("caller never listened");
    await closed;
    expect(stream.destroyed).toBe(true);
    expect(handle.fd).toBe(-1);
    expect(getEventListeners(beforeListenCtrl.signal, "abort")).toEqual([]);

    // 3. exists() propagates non-ENOENT filesystem errors instead of returning false
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, "lstat").mockImplementation(async (p) => {
      if (String(p) === targetPath) {
        const count = vi.mocked(fsp.lstat).mock.calls.filter(([arg]) => String(arg) === targetPath).length;
        if (count >= 2) throw eacces;
      }
      return realLstat(p);
    });
    await expect(provider.exists(objectKey)).rejects.toBe(eacces);
  });

  it("rejects non-directory .tmp, preserves sync error over close error, and maps directory delete error", async () => {
    // 1. .tmp as a regular file is rejected
    const { provider: badTmpProvider, rootDir: badTmpRoot } = makeStore();
    fs.mkdirSync(badTmpRoot, { recursive: true });
    fs.writeFileSync(path.join(badTmpRoot, ".tmp"), "not a dir");
    const tmpBody = Readable.from([Buffer.from("x")]);
    await expect(badTmpProvider.put(objectKey, tmpBody)).rejects.toMatchObject({
      statusCode: 400,
      code: "STORAGE_INVALID_OBJECT"
    });
    expect(tmpBody.destroyed).toBe(true);

    // 2. sync() error is preserved even if handle.close() also rejects
    const { provider: syncProvider, rootDir: syncRoot, targetPath: syncTarget } = makeStore();
    const syncFailure = new Error("fsync failed");
    const closeFailure = new Error("close failed");
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(syncFailure);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await realClose();
        throw closeFailure;
      });
      return handle;
    });
    await expect(syncProvider.put(objectKey, Readable.from([Buffer.from("sync-test")]))).rejects.toBe(syncFailure);
    expect(fs.existsSync(syncTarget)).toBe(false);
    expect(fs.readdirSync(path.join(syncRoot, ".tmp"))).toEqual([]);

    // 3. delete() maps EISDIR to STORAGE_INVALID_OBJECT
    const { provider: delProvider, targetPath: delTarget } = makeStore();
    fs.mkdirSync(delTarget, { recursive: true });
    vi.spyOn(fsp, "unlink").mockRejectedValueOnce(Object.assign(new Error("is a directory"), { code: "EISDIR" }));
    await expect(delProvider.delete(objectKey)).rejects.toMatchObject({
      statusCode: 400,
      code: "STORAGE_INVALID_OBJECT"
    });
  });
});

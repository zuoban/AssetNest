import crypto from "node:crypto";
import { getEventListeners, once } from "node:events";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { S3StorageProvider } from "../../src/server/storage/s3.js";
import { buildOriginalObjectKey } from "../../src/server/storage/types.js";
import { WebDavStorageProvider } from "../../src/server/storage/webdav.js";
import {
  startTestS3Server,
  startTestWebDavServer,
  type TestS3Server,
  type TestWebDavServer
} from "../helpers/remote-storage-servers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

describe("S3StorageProvider (real HTTP S3-compatible server)", () => {
  it("supports streaming put, stat, Range get, delete, 4-step probe, and error classification", async () => {
    const s3Server: TestS3Server = await startTestS3Server();
    cleanups.push(() => s3Server.close());

    const provider = new S3StorageProvider({
      id: "s3_test",
      name: "Test S3",
      endpoint: s3Server.endpoint,
      region: "auto",
      bucket: s3Server.bucket,
      prefix: "assetnest/",
      accessKeyId: s3Server.accessKeyId,
      secretAccessKey: s3Server.secretAccessKey,
      forcePathStyle: true
    });

    const probe = await provider.testConnection();
    expect(probe.ok).toBe(true);
    expect(probe.code).toBe("OK");
    // Probe must clean up temporary object
    expect(s3Server.objects.size).toBe(0);

    const payload = Buffer.from("AssetNest S3 streaming content 0123456789", "utf8");
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const key = buildOriginalObjectKey(sha);

    await provider.put(key, Readable.from([payload]), {
      contentType: "text/plain",
      contentLength: payload.length,
      sha256: sha
    });

    expect(await provider.exists(key)).toBe(true);
    const info = await provider.stat(key);
    expect(info.size).toBe(payload.length);

    const full = await provider.get(key);
    expect((await readStream(full.stream)).equals(payload)).toBe(true);

    const ranged = await provider.get(key, { range: { start: 0, end: 8 } });
    expect(ranged.contentRange).toEqual({ start: 0, end: 8, total: payload.length });
    expect((await readStream(ranged.stream)).toString("utf8")).toBe("AssetNest");

    await provider.delete(key);
    expect(await provider.exists(key)).toBe(false);
    // Idempotent delete
    await provider.delete(key);

    // Invalid credentials classify as AUTH_FAILED
    const badAuth = new S3StorageProvider({
      id: "s3_bad",
      name: "Bad Auth",
      endpoint: s3Server.endpoint,
      region: "auto",
      bucket: s3Server.bucket,
      accessKeyId: "wrong-key",
      secretAccessKey: "wrong-secret",
      forcePathStyle: true
    });
    const badProbe = await badAuth.testConnection();
    expect(badProbe.ok).toBe(false);
    expect(badProbe.code).toBe("AUTH_FAILED");
  });

  it("destroys put streams on invalid key, pre-abort, or mid-upload abort without misreporting timeout", async () => {
    const s3Server: TestS3Server = await startTestS3Server();
    cleanups.push(() => s3Server.close());

    const provider = new S3StorageProvider({
      id: "s3_put_abort",
      name: "Test S3 Put Abort",
      endpoint: s3Server.endpoint,
      region: "auto",
      bucket: s3Server.bucket,
      accessKeyId: s3Server.accessKeyId,
      secretAccessKey: s3Server.secretAccessKey,
      forcePathStyle: true
    });

    // Invalid key destroys body
    const invalidBody = Readable.from([Buffer.from("invalid-key")]);
    await expect(provider.put("../escape.txt", invalidBody)).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_OBJECT_KEY"
    });
    expect(invalidBody.destroyed).toBe(true);

    // Pre-aborted signal destroys body and rejects as cancelled (not timeout)
    const preAbort = new AbortController();
    preAbort.abort("cancelled before start");
    const preBody = Readable.from([Buffer.from("pre-aborted")]);
    await expect(
      provider.put("originals/aa/pre.bin", preBody, { signal: preAbort.signal })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "S3 上传已取消"
    });
    expect(preBody.destroyed).toBe(true);
    expect(s3Server.objects.size).toBe(0);

    // Mid-upload abort destroys body and rejects as cancelled (not timeout)
    const midAbort = new AbortController();
    const slowBody = new PassThrough();
    const uploadPromise = provider.put("originals/aa/mid.bin", slowBody, {
      signal: midAbort.signal,
      contentType: "application/octet-stream"
    });
    slowBody.write(Buffer.from("part-1"));
    midAbort.abort("cancelled mid-upload");
    await expect(uploadPromise).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "S3 上传已取消"
    });
    expect(slowBody.destroyed).toBe(true);
    expect(getEventListeners(midAbort.signal, "abort")).toEqual([]);
  });

  it("clears header timeout once streaming starts, propagates mid-stream/in-flight aborts, and maps 416 InvalidRange", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let requestCount = 0;
    let releaseSlowBody!: () => void;
    const slowBodyGate = new Promise<void>((resolve) => { releaseSlowBody = resolve; });
    let inFlightPutStarted!: () => void;
    const inFlightPutArrived = new Promise<void>((resolve) => { inFlightPutStarted = resolve; });
    let inFlightPutAborted!: () => void;
    const inFlightPutClosed = new Promise<void>((resolve) => { inFlightPutAborted = resolve; });

    const server = http.createServer((req, res) => {
      requestCount += 1;
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "PUT" && pathname === "/test-bucket/originals/aa/inflight-put.bin") {
        req.resume();
        req.once("end", () => {
          inFlightPutStarted();
        });
        res.once("close", () => {
          if (!res.writableEnded) {
            inFlightPutAborted();
          }
        });
        return;
      }
      if (pathname === "/test-bucket/originals/aa/range416.bin") {
        res.statusCode = 416;
        res.setHeader("Content-Type", "application/xml");
        res.end("<Error><Code>InvalidRange</Code><Message>The requested range is not satisfiable</Message></Error>");
        return;
      }
      if (pathname === "/test-bucket/originals/aa/slow-body.bin") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", "10");
        res.write("hello");
        void slowBodyGate.then(() => {
          if (!res.destroyed) {
            res.end("world");
          }
        });
        return;
      }
      if (pathname === "/test-bucket/originals/aa/infinite.bin") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.write("chunk-1");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      releaseSlowBody();
      for (const t of timers) clearTimeout(t);
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider = new S3StorageProvider({
      id: "s3_stream_test",
      name: "Test S3 Stream",
      endpoint: `http://127.0.0.1:${addr.port}`,
      region: "auto",
      bucket: "test-bucket",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      forcePathStyle: true,
      requestTimeoutMs: 250
    });

    // 1. Pre-aborted get rejects cleanly as cancelled without hitting network
    const preGetAbort = new AbortController();
    preGetAbort.abort();
    await expect(
      provider.get("originals/aa/slow-body.bin", { signal: preGetAbort.signal })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "S3 读取已取消"
    });
    expect(requestCount).toBe(0);

    // 2. In-flight PutObject request is aborted on the wire even if a listener calls stopImmediatePropagation()
    const putAbort = new AbortController();
    putAbort.signal.addEventListener("abort", (ev) => {
      ev.stopImmediatePropagation();
    });
    const putBody = Readable.from([Buffer.from("inflight-payload")]);
    const inFlightPut = provider.put("originals/aa/inflight-put.bin", putBody, {
      signal: putAbort.signal,
      contentType: "application/octet-stream"
    });
    await inFlightPutArrived;
    putAbort.abort("cancel inflight put");
    await expect(inFlightPut).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "S3 上传已取消"
    });
    await inFlightPutClosed;
    expect(putBody.destroyed).toBe(true);
    expect(getEventListeners(putAbort.signal, "abort")).toHaveLength(1);

    // 3. Slow body (> requestTimeoutMs after headers arrive) succeeds and cleans up abort listener
    const okAbort = new AbortController();
    const slowRes = await provider.get("originals/aa/slow-body.bin", { signal: okAbort.signal });
    expect(getEventListeners(okAbort.signal, "abort")).toHaveLength(1);
    const delayTimer = setTimeout(() => releaseSlowBody(), 320);
    timers.push(delayTimer);
    expect((await readStream(slowRes.stream)).toString("utf8")).toBe("helloworld");
    expect(getEventListeners(okAbort.signal, "abort")).toEqual([]);

    // 4. Mid-stream abort works even if an earlier listener calls stopImmediatePropagation()
    const midAbort = new AbortController();
    midAbort.signal.addEventListener("abort", (ev) => {
      ev.stopImmediatePropagation();
    });
    const abortReason = Object.assign(new Error("client left"), { name: "AbortError" });
    const infRes = await provider.get("originals/aa/infinite.bin", { signal: midAbort.signal });
    const closed = new Promise<void>((resolve) => infRes.stream.once("close", resolve));
    try {
      const iter = infRes.stream[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      midAbort.abort(abortReason);
      await expect(iter.next()).rejects.toBe(abortReason);
      await closed;
      expect(infRes.stream.destroyed).toBe(true);
      expect(getEventListeners(midAbort.signal, "abort")).toHaveLength(1);
    } finally {
      infRes.stream.destroy();
    }

    // 5. Invalid range arguments and server 416 both map to 416 RANGE_NOT_SATISFIABLE
    await expect(
      provider.get("originals/aa/slow-body.bin", { range: { start: -1, end: 5 } })
    ).rejects.toMatchObject({ statusCode: 416, code: "RANGE_NOT_SATISFIABLE" });
    await expect(
      provider.get("originals/aa/slow-body.bin", { range: { start: 5, end: 2 } })
    ).rejects.toMatchObject({ statusCode: 416, code: "RANGE_NOT_SATISFIABLE" });
    await expect(
      provider.get("originals/aa/range416.bin", { range: { start: 999, end: 1000 } })
    ).rejects.toMatchObject({ statusCode: 416, code: "RANGE_NOT_SATISFIABLE" });
  });

  it("destroys probe read stream, enforces probe readback timeout, and cleans up probe object", async () => {
    const s3Server: TestS3Server = await startTestS3Server();
    cleanups.push(() => s3Server.close());

    const provider = new S3StorageProvider({
      id: "s3_probe_err",
      name: "Test S3 Probe Err",
      endpoint: s3Server.endpoint,
      region: "auto",
      bucket: s3Server.bucket,
      accessKeyId: s3Server.accessKeyId,
      secretAccessKey: s3Server.secretAccessKey,
      forcePathStyle: true,
      requestTimeoutMs: 120
    });

    const failure = new Error("s3 probe stream failed");
    const brokenStream = new Readable({
      autoDestroy: false,
      read() {
        this.emit("error", failure);
      }
    });
    vi.spyOn(provider, "get").mockResolvedValueOnce({ stream: brokenStream });

    const probe = await provider.testConnection();
    expect(probe.ok).toBe(false);
    expect(probe.code).toBe("NETWORK_ERROR");
    expect(brokenStream.destroyed).toBe(true);
    expect(s3Server.objects.size).toBe(0);

    // Probe readback timeout destroys stalled stream, returns TIMEOUT, and cleans up probe object
    const stalledStream = new PassThrough();
    vi.spyOn(provider, "get").mockImplementationOnce(async (_key, opts) => {
      opts?.signal?.addEventListener("abort", () => {
        stalledStream.destroy(new DOMException("Aborted", "AbortError"));
      }, { once: true });
      return { stream: stalledStream };
    });

    const timedOutProbe = await provider.testConnection();
    expect(timedOutProbe.ok).toBe(false);
    expect(timedOutProbe.code).toBe("TIMEOUT");
    expect(stalledStream.destroyed).toBe(true);
    expect(s3Server.objects.size).toBe(0);
  });
});

describe("WebDavStorageProvider (real HTTP WebDAV server)", () => {
  it("releases every non-streaming response body, including redirects and errors", async () => {
    const routes: Record<string, [status: number, location?: string]> = {
      "MKCOL /mount/": [405],
      "MKCOL /mount/root/": [409],
      "MKCOL /mount/root/originals/": [405],
      "MKCOL /mount/root/originals/dir/": [301, "/mount/root/originals/dir"],
      "MKCOL /mount/root/originals/dir": [201],
      "MKCOL /mount/root/originals/broken/": [500],
      "PUT /mount/root/originals/dir/created": [201],
      "PUT /mount/root/originals/failed": [500],
      "PUT /mount/root/originals/redirect": [301, "/mount/root/originals/redirect/"],
      "GET /mount/root/originals/missing": [404],
      "GET /mount/root/originals/failed": [500],
      "GET /mount/root/originals/cross-origin": [302, "http://localhost/elsewhere"],
      "GET /mount/root/originals/no-location": [302],
      "HEAD /mount/root/originals/missing": [404],
      "HEAD /mount/root/originals/fallback": [405],
      "PROPFIND /mount/root/originals/fallback": [500],
      "HEAD /mount/root/originals/prop-missing": [405],
      "PROPFIND /mount/root/originals/prop-missing": [404],
      "DELETE /mount/root/originals/deleted": [200],
      "DELETE /mount/root/originals/missing": [404],
      "DELETE /mount/root/originals/failed": [500]
    };
    const server = http.createServer((req, res) => {
      req.resume();
      req.once("end", () => {
        const route = `${req.method} ${req.url}`;
        const [status, location] = routes[route] ?? [400];
        if (route === "MKCOL /mount/") {
          routes["MKCOL /mount/root/"] = [405];
        }
        res.statusCode = status;
        if (location) {
          res.setHeader("Location", location);
        }
        res.end(req.method === "HEAD" ? undefined : `<response>${status}</response>`);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP server address");
    }

    const provider = new WebDavStorageProvider({
      id: "webdav_cleanup",
      name: "WebDAV cleanup",
      endpoint: `http://127.0.0.1:${address.port}/mount`,
      root: "/root",
      username: "test",
      password: "test"
    });
    const responses: Array<{ route: string; response: Response }> = [];
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input, init);
      responses.push({ route: `${init?.method} ${new URL(response.url).pathname}`, response });
      return response;
    });

    const put = (key: string) => provider.put(`originals/${key}`, Readable.from([Buffer.from("data")]));
    const missing = { statusCode: 404, code: "STORAGE_OBJECT_NOT_FOUND", message: "WebDAV 存储对象不存在" };
    const offline = { statusCode: 503, code: "STORAGE_OFFLINE" };
    const serverError = { ...offline, message: "WebDAV 服务端返回异常状态码 HTTP 500" };
    try {
      await expect(put("dir/created")).resolves.toBeUndefined();
      expect(responses.map(({ route, response }) => [route, response.status])).toEqual([
        ["MKCOL /mount/root/", 409],
        ["MKCOL /mount/", 405],
        ["MKCOL /mount/root/", 405],
        ["MKCOL /mount/root/originals/", 405],
        ["MKCOL /mount/root/originals/dir/", 301],
        ["MKCOL /mount/root/originals/dir", 201],
        ["PUT /mount/root/originals/dir/created", 201]
      ]);
      await expect(put("broken/file")).rejects.toMatchObject({
        ...offline,
        message: `${serverError.message}（MKCOL originals/broken）`
      });
      await expect(put("failed")).rejects.toMatchObject(serverError);
      await expect(put("redirect")).rejects.toMatchObject({
        ...offline,
        message: expect.stringContaining("WebDAV 禁止跨源或非目录斜杠重定向")
      });

      await expect(provider.get("originals/missing")).rejects.toMatchObject(missing);
      await expect(provider.get("originals/failed")).rejects.toMatchObject(serverError);
      await expect(provider.get("originals/cross-origin")).rejects.toMatchObject({
        ...offline,
        message: "WebDAV 禁止跨源或非目录斜杠重定向（拒绝跳转至 http://localhost/elsewhere）"
      });
      await expect(provider.get("originals/no-location")).rejects.toMatchObject({
        ...offline,
        message: "WebDAV 返回了无效的重定向响应"
      });

      await expect(provider.stat("originals/missing")).rejects.toMatchObject(missing);
      await expect(provider.stat("originals/fallback")).rejects.toMatchObject(serverError);
      expect(responses.slice(-2).map(({ route, response }) => [route, response.status])).toEqual([
        ["HEAD /mount/root/originals/fallback", 405],
        ["PROPFIND /mount/root/originals/fallback", 500]
      ]);
      await expect(provider.stat("originals/prop-missing")).rejects.toMatchObject(missing);
      await expect(provider.delete("originals/deleted")).resolves.toBeUndefined();
      await expect(provider.delete("originals/missing")).resolves.toBeUndefined();
      await expect(provider.delete("originals/failed")).rejects.toMatchObject(serverError);

      const undiscarded = responses
        .filter(({ route, response }) => !route.startsWith("HEAD ") && !response.bodyUsed)
        .map(({ route, response }) => `${route} → ${response.status}`);
      expect(undiscarded).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("supports recursive MKCOL, streaming put, HEAD/PROPFIND fallback, delete, probe, and SSRF redirect guard", async () => {
    const davServer: TestWebDavServer = await startTestWebDavServer();
    cleanups.push(() => davServer.close());

    const provider = new WebDavStorageProvider({
      id: "webdav_test",
      name: "Test WebDAV",
      endpoint: davServer.endpoint,
      root: "/assets-root",
      username: davServer.username,
      password: davServer.password
    });

    const probe = await provider.testConnection();
    expect(probe.ok).toBe(true);
    expect(probe.code).toBe("OK");
    expect(davServer.files.size).toBe(0);

    const payload = Buffer.from("WebDAV streaming payload สวัสดี 你好", "utf8");
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const key = buildOriginalObjectKey(sha);

    await provider.put(key, Readable.from([payload]), {
      contentType: "text/plain; charset=utf-8",
      contentLength: payload.length,
      sha256: sha
    });

    expect(await provider.exists(key)).toBe(true);
    expect((await provider.stat(key)).size).toBe(payload.length);

    // Verify PROPFIND Depth: 0 fallback when HEAD returns 405
    davServer.setDisableHead(true);
    const propStat = await provider.stat(key);
    expect(propStat.size).toBe(payload.length);
    davServer.setDisableHead(false);

    const read = await provider.get(key);
    expect((await readStream(read.stream)).equals(payload)).toBe(true);

    await provider.delete(key);
    expect(await provider.exists(key)).toBe(false);
    await provider.delete(key);

    // Cross-origin redirect SSRF protection
    davServer.setCrossOriginRedirect("http://169.254.169.254/latest/meta-data/");
    const redirectProbe = await provider.testConnection();
    expect(redirectProbe.ok).toBe(false);
    expect(redirectProbe.code).toBe("INVALID_CONFIG");
    davServer.setCrossOriginRedirect(null);

    // Wrong password classification
    const badCreds = new WebDavStorageProvider({
      id: "webdav_bad",
      name: "Bad Dav",
      endpoint: davServer.endpoint,
      root: "/assets-root",
      username: davServer.username,
      password: "wrong-password"
    });
    const authProbe = await badCreds.testConnection();
    expect(authProbe.ok).toBe(false);
    expect(authProbe.code).toBe("AUTH_FAILED");
  });

  it("isolates header timeout from slow streams, propagates put/get aborts past stopImmediatePropagation, and bounds PROPFIND/probe reads", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let requestCount = 0;
    let releaseSlowBody!: () => void;
    const slowBodyGate = new Promise<void>((resolve) => { releaseSlowBody = resolve; });
    let inFlightPutStarted!: () => void;
    const inFlightPutArrived = new Promise<void>((resolve) => { inFlightPutStarted = resolve; });
    let inFlightPutAborted!: () => void;
    const inFlightPutClosed = new Promise<void>((resolve) => { inFlightPutAborted = resolve; });

    const server = http.createServer((req, res) => {
      requestCount += 1;
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "MKCOL") {
        if (pathname.includes("/slow-mkcol/")) {
          req.resume();
          return;
        }
        req.resume();
        req.once("end", () => {
          res.statusCode = pathname.includes("/forbidden/") ? 403 : 201;
          res.end();
        });
        return;
      }
      if (req.method === "PUT" && pathname === "/dav/originals/aa/inflight-put.bin") {
        req.resume();
        req.once("end", () => {
          inFlightPutStarted();
        });
        res.once("close", () => {
          if (!res.writableEnded) {
            inFlightPutAborted();
          }
        });
        return;
      }
      if (req.method === "PUT" && pathname === "/dav/originals/aa/slow-put.bin") {
        req.resume();
        req.once("end", () => {
          res.statusCode = 201;
          res.end();
        });
        return;
      }
      if (req.method === "GET" && pathname === "/dav/originals/aa/slow-body.bin") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", "10");
        res.write("hello");
        void slowBodyGate.then(() => {
          if (!res.destroyed) {
            res.end("world");
          }
        });
        return;
      }
      if (req.method === "GET" && pathname === "/dav/originals/aa/infinite.bin") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.write("chunk-1");
        return;
      }
      if (req.method === "HEAD" && pathname === "/dav/originals/aa/stalled-propfind.bin") {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (req.method === "PROPFIND" && pathname === "/dav/originals/aa/stalled-propfind.bin") {
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml");
        res.write("<D:multistatus><D:response>");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      releaseSlowBody();
      for (const t of timers) clearTimeout(t);
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider = new WebDavStorageProvider({
      id: "webdav_stream_test",
      name: "Test WebDAV Stream",
      endpoint: `http://127.0.0.1:${addr.port}/dav`,
      username: "u",
      password: "p",
      requestTimeoutMs: 250
    });

    // 1. Pre-aborted put/get make 0 network requests and destroy put body
    const preAbort = new AbortController();
    preAbort.abort("cancelled");
    const preBody = Readable.from([Buffer.from("pre")]);
    await expect(
      provider.put("originals/aa/pre.bin", preBody, { signal: preAbort.signal })
    ).rejects.toMatchObject({ statusCode: 503, code: "STORAGE_OFFLINE", message: "WebDAV 上传已取消" });
    expect(preBody.destroyed).toBe(true);

    await expect(
      provider.get("originals/aa/slow-body.bin", { signal: preAbort.signal })
    ).rejects.toMatchObject({ statusCode: 503, code: "STORAGE_OFFLINE", message: "WebDAV 读取已取消" });
    expect(requestCount).toBe(0);

    // 2. MKCOL failure destroys put body, and source error during slow MKCOL aborts MKCOL immediately
    const mkcolFailBody = Readable.from([Buffer.from("mkcol-fail")]);
    await expect(provider.put("originals/forbidden/file.bin", mkcolFailBody)).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE"
    });
    expect(mkcolFailBody.destroyed).toBe(true);

    const mkcolSourceErr = new Error("source failed during MKCOL");
    const mkcolErrBody = new PassThrough();
    const slowMkcolPut = provider.put("originals/slow-mkcol/file.bin", mkcolErrBody);
    const errTimer = setTimeout(() => mkcolErrBody.emit("error", mkcolSourceErr), 25);
    timers.push(errTimer);
    await expect(slowMkcolPut).rejects.toBe(mkcolSourceErr);
    expect(mkcolErrBody.destroyed).toBe(true);

    // 3. In-flight PUT abort tears down request even with stopImmediatePropagation
    const putAbort = new AbortController();
    putAbort.signal.addEventListener("abort", (ev) => ev.stopImmediatePropagation());
    const putBody = Readable.from([Buffer.from("inflight-dav-put")]);
    const inFlightPut = provider.put("originals/aa/inflight-put.bin", putBody, {
      signal: putAbort.signal,
      contentLength: 16
    });
    await inFlightPutArrived;
    putAbort.abort("cancel dav put");
    await expect(inFlightPut).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "WebDAV 上传已取消"
    });
    await inFlightPutClosed;
    expect(putBody.destroyed).toBe(true);
    expect(getEventListeners(putAbort.signal, "abort")).toHaveLength(1);

    // 4. Slow streaming PUT (> requestTimeoutMs) succeeds without being killed by header timeout
    const slowPutStream = new PassThrough();
    const slowPutPromise = provider.put("originals/aa/slow-put.bin", slowPutStream);
    slowPutStream.write(Buffer.from("part-a"));
    const putDelay = setTimeout(() => slowPutStream.end(Buffer.from("part-b")), 320);
    timers.push(putDelay);
    await expect(slowPutPromise).resolves.toBeUndefined();

    // 5. Slow streaming GET (> requestTimeoutMs after headers) succeeds and cleans up listener
    const okAbort = new AbortController();
    const slowRes = await provider.get("originals/aa/slow-body.bin", { signal: okAbort.signal });
    expect(getEventListeners(okAbort.signal, "abort")).toHaveLength(1);
    const getDelay = setTimeout(() => releaseSlowBody(), 320);
    timers.push(getDelay);
    expect((await readStream(slowRes.stream)).toString("utf8")).toBe("helloworld");
    expect(getEventListeners(okAbort.signal, "abort")).toEqual([]);

    // 6. Mid-stream GET abort bypasses stopImmediatePropagation and destroys returned stream
    const midAbort = new AbortController();
    midAbort.signal.addEventListener("abort", (ev) => ev.stopImmediatePropagation());
    const abortReason = Object.assign(new Error("dav client left"), { name: "AbortError" });
    const infRes = await provider.get("originals/aa/infinite.bin", { signal: midAbort.signal });
    const closed = new Promise<void>((resolve) => infRes.stream.once("close", resolve));
    try {
      const iter = infRes.stream[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      midAbort.abort(abortReason);
      await expect(iter.next()).rejects.toBe(abortReason);
      await closed;
      expect(infRes.stream.destroyed).toBe(true);
      expect(getEventListeners(midAbort.signal, "abort")).toHaveLength(1);
    } finally {
      infRes.stream.destroy();
    }

    // 7. Stalled PROPFIND XML body times out promptly at requestTimeoutMs
    const propStart = Date.now();
    await expect(provider.stat("originals/aa/stalled-propfind.bin")).rejects.toMatchObject({
      statusCode: 503,
      code: "STORAGE_OFFLINE",
      message: "WebDAV 请求超时"
    });
    expect(Date.now() - propStart).toBeLessThan(2000);
  });

  it("deletes the saved WebDAV probe object when PUT stalls before responding", async () => {
    const stored = new Set<string>();
    const saved: string[] = [];
    const deleted: string[] = [];
    const stallPutServer = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "MKCOL") {
        req.resume();
        req.once("end", () => {
          res.statusCode = 201;
          res.end();
        });
        return;
      }
      if (req.method === "PUT") {
        req.resume();
        req.once("end", () => {
          stored.add(pathname);
          saved.push(pathname);
          // Stall response so client hits probe PUT timeout after server saved object
        });
        return;
      }
      if (req.method === "DELETE") {
        stored.delete(pathname);
        deleted.push(pathname);
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    stallPutServer.listen(0, "127.0.0.1");
    await once(stallPutServer, "listening");
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          stallPutServer.close((err) => (err ? reject(err) : resolve()));
          stallPutServer.closeAllConnections();
        })
    );
    const stallAddr = stallPutServer.address();
    if (!stallAddr || typeof stallAddr === "string") throw new Error("Expected TCP address");

    const stallPutProvider = new WebDavStorageProvider({
      id: "webdav_probe_put_timeout",
      name: "Test WebDAV Probe PUT Timeout",
      endpoint: `http://127.0.0.1:${stallAddr.port}/dav`,
      username: "u",
      password: "p",
      requestTimeoutMs: 1000
    });
    const putTimedOut = await stallPutProvider.testConnection();
    expect(putTimedOut).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(saved).toHaveLength(1);
    expect(deleted).toEqual(saved);
    expect(stored.size).toBe(0);
  });
});

describe("WebDavStorageProvider probe readback", () => {
  it("destroys the stalled GET stream and deletes the probe object on read timeout", async () => {
    const requestTimeoutMs = 120;
    const provider = new WebDavStorageProvider({
      id: "webdav_probe_read_timeout",
      name: "Test WebDAV Probe Read Timeout",
      endpoint: "http://127.0.0.1/dav",
      username: "u",
      password: "p",
      requestTimeoutMs
    });

    const stalledStream = new PassThrough();
    const put = vi.spyOn(provider, "put").mockResolvedValue(undefined);
    vi.spyOn(provider, "stat").mockResolvedValue({ size: 64 });
    const get = vi.spyOn(provider, "get").mockImplementation(async (_key, opts) => {
      const signal = opts?.signal;
      signal?.addEventListener("abort", () => stalledStream.destroy(signal.reason), { once: true });
      return { stream: stalledStream };
    });
    const remove = vi.spyOn(provider, "delete").mockResolvedValue(undefined);

    vi.useFakeTimers();
    try {
      const probe = provider.testConnection();
      await vi.advanceTimersByTimeAsync(0);
      const probeKey = put.mock.calls[0]?.[0];
      expect(probeKey).toMatch(/^_assetnest_probe\/.*\.tmp$/);
      expect(get).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledWith(probeKey, { signal: expect.any(AbortSignal) });
      expect(stalledStream.destroyed).toBe(false);
      expect(remove).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(requestTimeoutMs);
      await expect(probe).resolves.toMatchObject({
        ok: false,
        code: "TIMEOUT",
        message: "WebDAV 探针对象读取超时"
      });
      expect(stalledStream.destroyed).toBe(true);
      expect(remove.mock.calls).toEqual([[probeKey]]);
    } finally {
      vi.useRealTimers();
      stalledStream.destroy();
    }
  });
});

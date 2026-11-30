import crypto from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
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
});

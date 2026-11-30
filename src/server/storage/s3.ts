import crypto from "node:crypto";
import { addAbortListener } from "node:events";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { AppError } from "../http/errors.js";
import {
  assertSafeObjectKey,
  type ConnectionErrorCode,
  type ConnectionResult,
  type FileStat,
  type GetOptions,
  type GetResult,
  type PutOptions,
  type StorageCapabilities,
  type StorageProvider
} from "./types.js";

export interface S3StorageOptions {
  id: string;
  name: string;
  endpoint: string;
  region?: string;
  bucket: string;
  prefix?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  requestTimeoutMs?: number;
}

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) {
    return "";
  }
  const cleaned = prefix
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..");
  if (cleaned.length === 0) {
    return "";
  }
  return `${cleaned.join("/")}/`;
}

function parseContentRangeHeader(
  header: string | undefined
): { start: number; end: number; total: number } | undefined {
  if (!header) {
    return undefined;
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) {
    return undefined;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? end + 1 : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) {
    return undefined;
  }
  return { start, end, total };
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const err = new Error("S3 存储操作已取消", reason !== undefined ? { cause: reason } : undefined);
  err.name = "AbortError";
  return err;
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
  }

  if (!stream.destroyed) {
    stream.destroy();
  }

  if (stream.closed) {
    setImmediate(detach);
  }
}

function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) {
    return body;
  }
  if (body && typeof (body as { transformToWebStream?: () => WebReadableStream }).transformToWebStream === "function") {
    return Readable.fromWeb((body as { transformToWebStream: () => WebReadableStream }).transformToWebStream());
  }
  if (body && typeof (body as WebReadableStream).getReader === "function") {
    return Readable.fromWeb(body as WebReadableStream);
  }
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return Readable.from([Buffer.from(body)]);
  }
  throw new AppError(503, "STORAGE_OFFLINE", "S3 响应流格式异常，无法读取对象内容");
}

function isInvalidRangeError(err: unknown): boolean {
  const e = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = e?.name ?? e?.Code ?? "";
  return name === "InvalidRange" || e?.$metadata?.httpStatusCode === 416;
}

function classifyS3Error(err: unknown): { code: ConnectionErrorCode; status: number; message: string } {
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = e?.name ?? e?.Code ?? "";
  const httpStatus = e?.$metadata?.httpStatusCode;
  const rawMessage = e?.message ?? "S3 存储操作失败";

  if (
    name === "InvalidAccessKeyId" ||
    name === "SignatureDoesNotMatch" ||
    name === "ExpiredToken" ||
    httpStatus === 401
  ) {
    return {
      code: "AUTH_FAILED",
      status: 503,
      message: `S3 认证失败（${name || httpStatus}）：请检查 AccessKey / SecretKey`
    };
  }

  if (name === "AccessDenied" || httpStatus === 403) {
    return {
      code: "PERMISSION_DENIED",
      status: 503,
      message: "S3 权限不足（403 AccessDenied）：请检查存储桶读写删权限"
    };
  }

  if (name === "NoSuchBucket" || name === "NoSuchKey" || name === "NotFound" || httpStatus === 404) {
    return {
      code: "NOT_FOUND",
      status: 404,
      message: name === "NoSuchBucket" ? "S3 存储桶不存在（NoSuchBucket）" : "S3 存储对象不存在"
    };
  }

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    e?.code === "ETIMEDOUT" ||
    rawMessage.toLowerCase().includes("timeout")
  ) {
    return {
      code: "TIMEOUT",
      status: 503,
      message: "S3 存储请求超时"
    };
  }

  return {
    code: "NETWORK_ERROR",
    status: 503,
    message: `S3 存储访问失败：${rawMessage}`
  };
}

export class S3StorageProvider implements StorageProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly type = "s3" as const;
  public readonly capabilities: StorageCapabilities = {
    rangeRead: true,
    presignedUrl: true,
    multipartUpload: true
  };

  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly requestTimeoutMs: number;

  constructor(options: S3StorageOptions) {
    this.id = options.id;
    this.name = options.name;
    this.bucket = options.bucket;
    this.prefix = normalizePrefix(options.prefix);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;

    const parsed = new URL(options.endpoint);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError(400, "VALIDATION_ERROR", "S3 endpoint 仅允许 http:// 或 https:// 协议");
    }

    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region || "auto",
      forcePathStyle: options.forcePathStyle ?? false,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        sessionToken: options.sessionToken
      },
      maxAttempts: 2
    });
  }

  private resolveKey(key: string): string {
    assertSafeObjectKey(key);
    return `${this.prefix}${key}`;
  }

  private createHeaderSignal(callerSignal?: AbortSignal): {
    signal: AbortSignal;
    isCallerAbort: () => boolean;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let abortOrigin: "caller" | "timeout" | null = null;
    let callerSub: Disposable | undefined;

    const onCallerAbort = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (!controller.signal.aborted) {
        abortOrigin = "caller";
        controller.abort(callerSignal?.reason);
      }
    };

    if (callerSignal?.aborted) {
      abortOrigin = "caller";
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, isCallerAbort: () => true, cleanup: () => {} };
    }

    if (callerSignal) {
      callerSub = addAbortListener(callerSignal, onCallerAbort);
    }
    timeoutId = setTimeout(() => {
      timeoutId = undefined;
      if (!controller.signal.aborted) {
        abortOrigin = "timeout";
        controller.abort(new DOMException("S3 request timed out", "TimeoutError"));
      }
    }, this.requestTimeoutMs);
    timeoutId.unref?.();

    const cleanup = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      callerSub?.[Symbol.dispose]();
      callerSub = undefined;
    };

    return {
      signal: controller.signal,
      isCallerAbort: () => abortOrigin === "caller",
      cleanup
    };
  }

  public async put(key: string, body: Readable, options?: PutOptions): Promise<void> {
    const callerSignal = options?.signal;
    let setupError: unknown = null;
    function onSetupError(err: unknown) {
      setupError ??= err;
    }
    body.on("error", onSetupError);
    try {
      const s3Key = this.resolveKey(key);
      if (callerSignal?.aborted) {
        throw new AppError(503, "STORAGE_OFFLINE", "S3 上传已取消");
      }
      if (setupError !== null) {
        throw setupError;
      }
      if (body.errored) {
        throw body.errored;
      }

      // @aws-sdk/lib-storage Upload.abort() races __abortTimeout but does not forward
      // abortSignal to in-flight PutObject/UploadPart requests; inject a private upload
      // AbortSignal bridged via addAbortListener (immune to stopImmediatePropagation on
      // callerSignal), while letting AbortMultipartUploadCommand complete with its own timeout.
      const uploadAbort = callerSignal ? new AbortController() : undefined;
      const uploadClient: S3Client = uploadAbort
        ? Object.assign(Object.create(this.client) as S3Client, {
            send: async (command: unknown, cmdOptions?: Record<string, unknown>) => {
              if (command instanceof AbortMultipartUploadCommand) {
                const { signal, cleanup } = this.createHeaderSignal();
                try {
                  return await this.client.send(command as never, { ...cmdOptions, abortSignal: signal } as never);
                } finally {
                  cleanup();
                }
              }
              return this.client.send(
                command as never,
                { ...cmdOptions, abortSignal: uploadAbort.signal } as never
              );
            }
          })
        : this.client;

      const upload = new Upload({
        client: uploadClient,
        params: {
          Bucket: this.bucket,
          Key: s3Key,
          Body: body,
          ContentType: options?.contentType || "application/octet-stream",
          Metadata: options?.sha256 ? { sha256: options.sha256 } : undefined
        },
        partSize: 8 * 1024 * 1024,
        queueSize: 2,
        leavePartsOnError: false
      });

      // Re-check after Upload constructor in case synchronous getters on body emitted an error or aborted.
      if (callerSignal?.aborted) {
        throw new AppError(503, "STORAGE_OFFLINE", "S3 上传已取消");
      }
      if (setupError !== null) {
        throw setupError;
      }
      if (body.errored) {
        throw body.errored;
      }

      const abortSub =
        callerSignal && uploadAbort
          ? addAbortListener(callerSignal, () => {
              if (!uploadAbort.signal.aborted) {
                uploadAbort.abort(callerSignal.reason);
              }
              void upload.abort().catch(() => {});
            })
          : undefined;

      body.off("error", onSetupError);
      try {
        await upload.done();
      } finally {
        abortSub?.[Symbol.dispose]();
      }
    } catch (err) {
      destroyReadableSafely(body);
      if (err instanceof AppError) {
        throw err;
      }
      if (callerSignal?.aborted) {
        throw new AppError(503, "STORAGE_OFFLINE", "S3 上传已取消");
      }
      const classified = classifyS3Error(err);
      throw new AppError(classified.status, "STORAGE_OFFLINE", classified.message);
    } finally {
      body.off("error", onSetupError);
    }
  }

  public async get(key: string, options?: GetOptions): Promise<GetResult> {
    const callerSignal = options?.signal;
    const s3Key = this.resolveKey(key);
    if (callerSignal?.aborted) {
      throw new AppError(503, "STORAGE_OFFLINE", "S3 读取已取消");
    }

    let rangeHeader: string | undefined;
    if (options?.range) {
      const { start, end } = options.range;
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start))
      ) {
        throw new AppError(416, "RANGE_NOT_SATISFIABLE", "请求字节区间超出文件范围");
      }
      rangeHeader = end !== undefined ? `bytes=${start}-${end}` : `bytes=${start}-`;
    }

    const {
      signal: headerSignal,
      isCallerAbort,
      cleanup: cleanupHeaderSignal
    } = this.createHeaderSignal(callerSignal);
    let res;
    try {
      res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: s3Key,
          Range: rangeHeader
        }),
        { abortSignal: headerSignal }
      );
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (isCallerAbort()) {
        throw new AppError(503, "STORAGE_OFFLINE", "S3 读取已取消");
      }
      if (isInvalidRangeError(err)) {
        throw new AppError(416, "RANGE_NOT_SATISFIABLE", "请求字节区间超出文件范围");
      }
      const classified = classifyS3Error(err);
      if (classified.code === "NOT_FOUND") {
        throw new AppError(404, "STORAGE_OBJECT_NOT_FOUND", classified.message);
      }
      throw new AppError(503, "STORAGE_OFFLINE", classified.message);
    } finally {
      cleanupHeaderSignal();
    }

    if (!res.Body) {
      throw new AppError(404, "STORAGE_OBJECT_NOT_FOUND", "S3 存储对象内容为空");
    }

    const stream = toNodeReadable(res.Body);
    if (callerSignal?.aborted) {
      destroyReadableSafely(stream);
      throw new AppError(503, "STORAGE_OFFLINE", "S3 读取已取消");
    }

    if (callerSignal) {
      let abortSub: Disposable | undefined;
      const cleanup = () => {
        abortSub?.[Symbol.dispose]();
        abortSub = undefined;
        stream.off("end", cleanup);
        stream.off("close", cleanup);
      };
      abortSub = addAbortListener(callerSignal, () => {
        cleanup();
        if (stream.destroyed) return;
        if (stream.listenerCount("error") === 0) {
          stream.once("error", () => {});
        }
        stream.destroy(createAbortError(callerSignal.reason));
      });
      stream.once("end", cleanup);
      stream.once("close", cleanup);
    }

    return {
      stream,
      size: res.ContentLength !== undefined ? Number(res.ContentLength) : undefined,
      contentRange: parseContentRangeHeader(res.ContentRange),
      contentType: res.ContentType
    };
  }

  public async stat(key: string): Promise<FileStat> {
    const s3Key = this.resolveKey(key);
    const { signal, cleanup } = this.createHeaderSignal();
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: s3Key
        }),
        { abortSignal: signal }
      );
      return {
        size: res.ContentLength !== undefined ? Number(res.ContentLength) : 0,
        etag: res.ETag?.replace(/^"|"$/g, ""),
        lastModified: res.LastModified,
        contentType: res.ContentType
      };
    } catch (err) {
      const classified = classifyS3Error(err);
      if (classified.code === "NOT_FOUND") {
        throw new AppError(404, "STORAGE_OBJECT_NOT_FOUND", classified.message);
      }
      throw new AppError(503, "STORAGE_OFFLINE", classified.message);
    } finally {
      cleanup();
    }
  }

  public async exists(key: string): Promise<boolean> {
    try {
      await this.stat(key);
      return true;
    } catch (err) {
      if (err instanceof AppError && err.code === "STORAGE_OBJECT_NOT_FOUND") {
        return false;
      }
      throw err;
    }
  }

  public async delete(key: string): Promise<void> {
    const s3Key = this.resolveKey(key);
    const { signal, cleanup } = this.createHeaderSignal();
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: s3Key
        }),
        { abortSignal: signal }
      );
    } catch (err) {
      const classified = classifyS3Error(err);
      if (classified.code === "NOT_FOUND") {
        return;
      }
      throw new AppError(503, "STORAGE_OFFLINE", classified.message);
    } finally {
      cleanup();
    }
  }

  public async testConnection(): Promise<ConnectionResult> {
    const startedAt = Date.now();
    const probeKey = `_assetnest_probe/${crypto.randomUUID()}.tmp`;
    const payload = crypto.randomBytes(64);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");

    let probePutSucceeded = false;
    try {
      await this.put(probeKey, Readable.from([payload]), {
        contentType: "application/octet-stream",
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
          message: `S3 探针对象大小不匹配（预期 ${payload.length}，实际 ${info.size}）`
        };
      }

      const probeReadAbort = new AbortController();
      let probeReadTimedOut = false;
      const probeReadTimer = setTimeout(() => {
        probeReadTimedOut = true;
        probeReadAbort.abort(new DOMException("S3 probe read timed out", "TimeoutError"));
      }, this.requestTimeoutMs);
      probeReadTimer.unref?.();

      const hash = crypto.createHash("sha256");
      try {
        const readRes = await this.get(probeKey, { signal: probeReadAbort.signal });
        try {
          for await (const chunk of readRes.stream) {
            hash.update(chunk as Buffer);
          }
        } finally {
          destroyReadableSafely(readRes.stream);
        }
      } catch (readErr) {
        if (probeReadTimedOut) {
          return {
            ok: false,
            latencyMs: Date.now() - startedAt,
            code: "TIMEOUT",
            message: "S3 探针对象读取超时"
          };
        }
        throw readErr;
      } finally {
        clearTimeout(probeReadTimer);
      }
      const actualHash = hash.digest("hex");
      if (actualHash !== expectedHash) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          code: "INTEGRITY_MISMATCH",
          message: "S3 探针对象读回 SHA-256 校验不一致"
        };
      }

      await this.delete(probeKey);
      probePutSucceeded = false;

      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        code: "OK",
        message: "S3 存储四步读写删与完整性探针验证通过"
      };
    } catch (err) {
      if (err instanceof AppError) {
        const msg = err.message;
        const code: ConnectionErrorCode = msg.includes("认证")
          ? "AUTH_FAILED"
          : msg.includes("权限")
            ? "PERMISSION_DENIED"
            : msg.includes("不存在")
              ? "NOT_FOUND"
              : msg.includes("超时")
                ? "TIMEOUT"
                : "NETWORK_ERROR";
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          code,
          message: msg
        };
      }
      const classified = classifyS3Error(err);
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        code: classified.code,
        message: classified.message
      };
    } finally {
      if (probePutSucceeded) {
        await this.delete(probeKey).catch(() => {});
      }
    }
  }
}

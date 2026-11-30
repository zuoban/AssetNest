import fsp from "node:fs/promises";
import type { Readable } from "node:stream";
import type { FastifyReply } from "fastify";

export function createResponseAbortController(reply: FastifyReply): { controller: AbortController; signal: AbortSignal } {
  const controller = new AbortController();
  const { signal } = controller;
  const raw = reply.raw;
  if (raw.writableFinished) {
    return { controller, signal };
  }
  if (raw.destroyed || raw.closed || raw.socket?.destroyed === true) {
    controller.abort();
    return { controller, signal };
  }
  let finished = false;
  function cleanup() {
    raw.off("close", onClose);
    raw.off("finish", onFinish);
  }
  function onFinish() {
    finished = true;
    cleanup();
  }
  function onClose() {
    cleanup();
    if (!finished && !raw.writableFinished) {
      controller.abort();
    }
  }
  raw.once("close", onClose);
  raw.once("finish", onFinish);
  return { controller, signal };
}

export function getResponseAbortSignal(reply: FastifyReply): AbortSignal {
  return createResponseAbortController(reply).signal;
}

export function sendAbortableStream(
  reply: FastifyReply,
  stream: Readable,
  signal: AbortSignal,
  setHeaders: () => void
): FastifyReply {
  let destroyedByRoute = false;
  const cleanup = () => {
    signal.removeEventListener("abort", destroyStream);
    stream.off("end", cleanup);
    stream.off("close", cleanup);
  };
  const destroyStream = () => {
    cleanup();
    if (destroyedByRoute) return;
    destroyedByRoute = true;
    const ignoreStreamError = () => {};
    let detached = false;
    const detachError = () => {
      if (detached) return;
      detached = true;
      stream.off("error", ignoreStreamError);
      stream.off("close", detachError);
    };
    const alreadyClosed = stream.closed;
    const emitsClose =
      (stream as { _readableState?: { emitClose?: boolean } })._readableState?.emitClose !== false;
    if (!alreadyClosed && emitsClose) {
      stream.on("error", ignoreStreamError);
      stream.once("close", detachError);
    } else {
      stream.once("error", ignoreStreamError);
      if (alreadyClosed) {
        setImmediate(detachError);
      }
    }
    if (!stream.destroyed) {
      stream.destroy();
    }
  };
  if (signal.aborted) {
    destroyStream();
    return reply;
  }

  signal.addEventListener("abort", destroyStream, { once: true });
  stream.once("end", cleanup);
  stream.once("close", cleanup);

  try {
    setHeaders();
    if (signal.aborted) {
      destroyStream();
      return reply;
    }
    return reply.send(stream);
  } catch (err) {
    destroyStream();
    throw err;
  }
}

export async function sendAbortableFile(
  reply: FastifyReply,
  absPath: string,
  signal: AbortSignal,
  setHeaders: (sizeBytes: number) => void
): Promise<FastifyReply> {
  if (signal.aborted) return reply;
  const handle = await fsp.open(absPath, "r");
  let stream: Readable;
  let sizeBytes: number;
  try {
    const stat = await handle.stat();
    if (signal.aborted) {
      await handle.close().catch(() => {});
      return reply;
    }
    sizeBytes = stat.size;
    stream = handle.createReadStream({ autoClose: true });
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
  return sendAbortableStream(reply, stream, signal, () => setHeaders(sizeBytes));
}

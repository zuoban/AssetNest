import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { FastifyReply } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createResponseAbortController,
  sendAbortableFile,
  sendAbortableStream
} from "../../src/server/http/stream.js";

function mockReply() {
  const raw = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableFinished: false,
    destroyed: false,
    closed: false,
    socket: { destroyed: false }
  });
  const send = vi.fn<(stream: Readable) => FastifyReply>();
  const reply = { raw, send } as unknown as FastifyReply;
  send.mockReturnValue(reply);
  return { raw, send, reply };
}

describe("createResponseAbortController", () => {
  it.each([
    { closed: true },
    { destroyed: true },
    { socket: { destroyed: true } }
  ])("aborts without listeners when the response has already disconnected (%j)", (state) => {
    const { raw, reply } = mockReply();
    Object.assign(raw, state);
    const { controller, signal } = createResponseAbortController(reply);
    expect(signal).toBe(controller.signal);
    expect(signal.aborted).toBe(true);
    expect(raw.listenerCount("close")).toBe(0);
    expect(raw.listenerCount("finish")).toBe(0);
  });

  it("does not abort or attach listeners when the response already finished", () => {
    const finishedMock = mockReply();
    finishedMock.raw.writableFinished = true;
    const finishedCtrl = createResponseAbortController(finishedMock.reply);
    expect(finishedCtrl.signal.aborted).toBe(false);
    expect(finishedMock.raw.listenerCount("close")).toBe(0);
    expect(finishedMock.raw.listenerCount("finish")).toBe(0);
  });

  it("aborts without listeners when end() was called and the response closed before finish", () => {
    const endedClosedMock = mockReply();
    endedClosedMock.raw.writableEnded = true;
    endedClosedMock.raw.closed = true;
    const endedClosedCtrl = createResponseAbortController(endedClosedMock.reply);
    expect(endedClosedCtrl.signal.aborted).toBe(true);
    expect(endedClosedMock.raw.listenerCount("close")).toBe(0);
    expect(endedClosedMock.raw.listenerCount("finish")).toBe(0);
  });

  it("cleans up the close listener on finish and ignores subsequent close", () => {
    const { raw, reply } = mockReply();
    const { signal } = createResponseAbortController(reply);
    expect(raw.listenerCount("close")).toBe(1);
    raw.emit("finish");
    expect(raw.listenerCount("close")).toBe(0);
    expect(raw.listenerCount("finish")).toBe(0);
    raw.emit("close");
    expect(signal.aborted).toBe(false);
  });

  it("aborts on premature close even if end() was called before finish", () => {
    const { raw, reply } = mockReply();
    raw.writableEnded = true;
    const { signal } = createResponseAbortController(reply);
    raw.emit("close");
    expect(signal.aborted).toBe(true);
    expect(raw.listenerCount("finish")).toBe(0);
    expect(raw.listenerCount("close")).toBe(0);
  });
});

describe("sendAbortableStream", () => {
  it("absorbs delayed async _destroy errors on emitClose: false streams without uncaughtException", async () => {
    const { reply, send } = mockReply();
    const controller = new AbortController();
    let destroyFinished!: () => void;
    const destroyedDone = new Promise<void>((resolve) => { destroyFinished = resolve; });
    const stream = new Readable({
      emitClose: false,
      read() {},
      destroy(_err, cb) {
        setTimeout(() => {
          cb(new Error("delayed destroy failure"));
          destroyFinished();
        }, 20);
      }
    });

    sendAbortableStream(reply, stream, controller.signal, vi.fn());
    expect(send).toHaveBeenCalledWith(stream);
    controller.abort();
    await destroyedDone;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stream.destroyed).toBe(true);
  });

  it("destroys the stream and skips reply.send if setHeaders aborts synchronously", () => {
    const { reply, send } = mockReply();
    const controller = new AbortController();
    const stream = new Readable({ read() {} });

    const returned = sendAbortableStream(reply, stream, controller.signal, () => {
      controller.abort();
    });
    expect(returned).toBe(reply);
    expect(stream.destroyed).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sendAbortableFile", () => {
  let tempDir: string | undefined;

  async function createFile() {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "assetnest-http-stream-"));
    const absPath = path.join(tempDir, "download.zip");
    const contents = Buffer.from("original file contents");
    await fsp.writeFile(absPath, contents);
    return { absPath, contents };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("uses one file handle for Content-Length and the body even if the path is replaced", async () => {
    const { absPath, contents } = await createFile();
    const { reply, send } = mockReply();
    const open = vi.spyOn(fsp, "open");
    const headers = new Map<string, string>();

    await sendAbortableFile(reply, absPath, new AbortController().signal, (sizeBytes) => {
      headers.set("Content-Length", String(sizeBytes));
      fs.renameSync(absPath, `${absPath}.original`);
      fs.writeFileSync(absPath, "replacement");
    });

    expect(open).toHaveBeenCalledExactlyOnceWith(absPath, "r");
    expect(headers.get("Content-Length")).toBe(String(contents.length));
    expect(await buffer(send.mock.calls[0]![0])).toEqual(contents);
  });

  it("closes the handle when stat fails", async () => {
    const { absPath } = await createFile();
    const { reply, send } = mockReply();
    const failure = new Error("stat failed");
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    vi.spyOn(handle, "stat").mockRejectedValueOnce(failure);
    const close = vi.spyOn(handle, "close");

    try {
      await expect(sendAbortableFile(reply, absPath, new AbortController().signal, vi.fn())).rejects.toBe(failure);
      expect(close).toHaveBeenCalledTimes(1);
      expect(handle.fd).toBe(-1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("closes the handle when aborted after open", async () => {
    const { absPath } = await createFile();
    const { reply, send } = mockReply();
    const controller = new AbortController();
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockImplementationOnce(async () => {
      controller.abort();
      return handle;
    });
    const close = vi.spyOn(handle, "close");
    const setHeaders = vi.fn();

    try {
      await expect(sendAbortableFile(reply, absPath, controller.signal, setHeaders)).resolves.toBe(reply);
      expect(close).toHaveBeenCalledTimes(1);
      expect(handle.fd).toBe(-1);
      expect(setHeaders).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("lets the stream close the handle if setting headers throws", async () => {
    const { absPath } = await createFile();
    const { reply, send } = mockReply();
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    const createReadStream = vi.spyOn(handle, "createReadStream");
    const close = vi.spyOn(handle, "close");
    const failure = new Error("invalid header");
    let closed: Promise<unknown> | undefined;

    try {
      await expect(sendAbortableFile(reply, absPath, new AbortController().signal, () => {
        closed = once(createReadStream.mock.results[0]!.value, "close");
        throw failure;
      })).rejects.toBe(failure);
      await closed;
      expect(handle.fd).toBe(-1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("propagates ENOENT when open fails", async () => {
    const { reply, send } = mockReply();
    const missingPath = path.join(os.tmpdir(), `assetnest-missing-${Date.now()}.zip`);
    await expect(
      sendAbortableFile(reply, missingPath, new AbortController().signal, vi.fn())
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(send).not.toHaveBeenCalled();
  });

  it("closes the handle when createReadStream throws", async () => {
    const { absPath } = await createFile();
    const { reply, send } = mockReply();
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    const failure = new Error("createReadStream failed");
    vi.spyOn(handle, "createReadStream").mockImplementationOnce(() => {
      throw failure;
    });
    const close = vi.spyOn(handle, "close");

    try {
      await expect(
        sendAbortableFile(reply, absPath, new AbortController().signal, vi.fn())
      ).rejects.toBe(failure);
      expect(close).toHaveBeenCalledTimes(1);
      expect(handle.fd).toBe(-1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("destroys the stream and closes the handle when reply.send throws synchronously", async () => {
    const { absPath } = await createFile();
    const { reply, send } = mockReply();
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    const createReadStream = vi.spyOn(handle, "createReadStream");
    const close = vi.spyOn(handle, "close");
    const failure = new Error("reply.send failed");
    let closed: Promise<unknown> | undefined;
    send.mockImplementationOnce(() => {
      closed = once(createReadStream.mock.results[0]!.value, "close");
      throw failure;
    });

    try {
      await expect(
        sendAbortableFile(reply, absPath, new AbortController().signal, vi.fn())
      ).rejects.toBe(failure);
      await closed;
      expect(handle.fd).toBe(-1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      if (handle.fd !== -1) await handle.close();
    }
  });

  it("destroys and closes the file stream on disconnect", async () => {
    const { absPath } = await createFile();
    const { raw, reply, send } = mockReply();
    const { signal } = createResponseAbortController(reply);
    const handle = await fsp.open(absPath, "r");
    vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
    await sendAbortableFile(reply, absPath, signal, vi.fn());
    const stream = send.mock.calls[0]![0];
    const closed = once(stream, "close");

    try {
      expect(stream.destroyed).toBe(false);
      raw.emit("close");
      await closed;
      expect(stream.destroyed).toBe(true);
      expect(handle.fd).toBe(-1);
      expect(stream.listenerCount("error")).toBe(0);
    } finally {
      stream.destroy();
    }
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  readBoundedTextResponse,
  TEXT_PREVIEW_TRUNCATION_SUFFIX
} from "../../src/web/utils/textPreview.js";

const encoder = new TextEncoder();

function streamedResponse(...chunks: Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }));
}

describe("readBoundedTextResponse", () => {
  it.each(["abc", "abcde"])("returns %s intact at or below the limit", async (text) => {
    const response = streamedResponse(encoder.encode(text));
    await expect(readBoundedTextResponse(response, { maxChars: 5 })).resolves.toBe(text);
  });

  it("decodes Chinese and emoji across UTF-8 chunk boundaries", async () => {
    const text = "中文🙂";
    const bytes = encoder.encode(text);
    const response = streamedResponse(bytes.slice(0, 2), bytes.slice(2, 8), bytes.slice(8));

    await expect(readBoundedTextResponse(response, { maxChars: text.length })).resolves.toBe(text);
  });

  it("cancels the stream as soon as a chunk exceeds the limit", async () => {
    const chunks = ["abcde", "fg", "remaining content"];
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode(chunks[pulls++]));
        if (pulls === chunks.length) controller.close();
      },
      cancel
    }, { highWaterMark: 0 });

    await expect(readBoundedTextResponse(new Response(stream), { maxChars: 5 }))
      .resolves.toBe(`abcde${TEXT_PREVIEW_TRUNCATION_SUFFIX}`);
    expect(pulls).toBe(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("truncates before an emoji when the limit falls inside its surrogate pair", async () => {
    const response = streamedResponse(encoder.encode("abcd"), encoder.encode("🙂e"));

    await expect(readBoundedTextResponse(response, { maxChars: 5 }))
      .resolves.toBe(`abcd${TEXT_PREVIEW_TRUNCATION_SUFFIX}`);
  });

  it("flushes an incomplete UTF-8 sequence at the end and applies the limit", async () => {
    const bytes = encoder.encode("a中").slice(0, -1);

    await expect(readBoundedTextResponse(streamedResponse(bytes), { maxChars: 2 })).resolves.toBe("a�");
    await expect(readBoundedTextResponse(streamedResponse(bytes), { maxChars: 1 }))
      .resolves.toBe(`a${TEXT_PREVIEW_TRUNCATION_SUFFIX}`);
  });

  it("uses response.text() when the body is null and safely truncates the result", async () => {
    const response = new Response(null);
    const readText = vi.spyOn(response, "text").mockResolvedValue("abcd🙂e");

    expect(response.body).toBeNull();
    await expect(readBoundedTextResponse(response, { maxChars: 5 }))
      .resolves.toBe(`abcd${TEXT_PREVIEW_TRUNCATION_SUFFIX}`);
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending reader on abort, rejects with the reason and releases the lock", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const controller = new AbortController();
    const reason = new Error("preview cancelled");
    const result = readBoundedTextResponse(new Response(stream), { signal: controller.signal });
    expect(stream.locked).toBe(true);

    controller.abort(reason);

    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toBe(reason);
    expect(stream.locked).toBe(false);
  });

  it.each([0, -1, -10])("clamps non-positive maxChars (%d) to zero without leaking body text", async (maxChars) => {
    await expect(readBoundedTextResponse(streamedResponse(encoder.encode("")), { maxChars })).resolves.toBe("");
    await expect(readBoundedTextResponse(streamedResponse(encoder.encode("abcde")), { maxChars }))
      .resolves.toBe(TEXT_PREVIEW_TRUNCATION_SUFFIX);

    const nullBody = new Response(null);
    vi.spyOn(nullBody, "text").mockResolvedValue("abcde");
    await expect(readBoundedTextResponse(nullBody, { maxChars }))
      .resolves.toBe(TEXT_PREVIEW_TRUNCATION_SUFFIX);
  });

  it("unblocks and releases the lock if abort fires while early reader.cancel() is hanging", async () => {
    let cancelStarted!: () => void;
    const cancelCalled = new Promise<void>((resolve) => {
      cancelStarted = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("abcdef"));
      },
      cancel() {
        cancelStarted();
        return new Promise<void>(() => {});
      }
    });
    const abortController = new AbortController();
    const timeoutError = new Error("cancel timed out");

    const pending = readBoundedTextResponse(new Response(stream), {
      maxChars: 5,
      signal: abortController.signal
    });
    await cancelCalled;
    abortController.abort(timeoutError);

    await expect(pending).rejects.toBe(timeoutError);
    expect(stream.locked).toBe(false);
  });
});

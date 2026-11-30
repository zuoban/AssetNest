export const TEXT_PREVIEW_MAX_CHARS = 200_000;
export const TEXT_PREVIEW_TRUNCATION_SUFFIX = "\n\n...（文件较大，仅展示前 200KB）";

function normalizeMaxChars(maxChars: number): number {
  if (Number.isNaN(maxChars) || maxChars === Infinity) return TEXT_PREVIEW_MAX_CHARS;
  return Math.max(0, Math.floor(maxChars));
}

function truncateTextPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars === 0) return TEXT_PREVIEW_TRUNCATION_SUFFIX;

  const before = text.charCodeAt(maxChars - 1);
  const after = text.charCodeAt(maxChars);
  const splitsSurrogatePair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  const end = splitsSurrogatePair ? maxChars - 1 : maxChars;
  return text.slice(0, end) + TEXT_PREVIEW_TRUNCATION_SUFFIX;
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<void> {
  const cancelPromise = reader.cancel().catch(() => {});
  if (!signal) {
    await cancelPromise;
    return;
  }
  if (signal.aborted) {
    signal.throwIfAborted();
  }
  let onCancelAbort: (() => void) | undefined;
  try {
    await Promise.race([
      cancelPromise,
      new Promise<void>((resolve) => {
        onCancelAbort = () => resolve();
        signal.addEventListener("abort", onCancelAbort, { once: true });
      })
    ]);
  } finally {
    if (onCancelAbort) {
      signal.removeEventListener("abort", onCancelAbort);
    }
  }
  signal.throwIfAborted();
}

export async function readBoundedTextResponse(
  response: Response,
  { maxChars = TEXT_PREVIEW_MAX_CHARS, signal }: { maxChars?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const limit = normalizeMaxChars(maxChars);
  signal?.throwIfAborted();
  if (!response.body) {
    const text = await response.text();
    signal?.throwIfAborted();
    return truncateTextPreview(text, limit);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;

      text += decoder.decode(value, { stream: true });
      if (text.length > limit) {
        await cancelReader(reader, signal);
        return truncateTextPreview(text, limit);
      }
    }
    return truncateTextPreview(text + decoder.decode(), limit);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
    signal?.throwIfAborted();
  }
}

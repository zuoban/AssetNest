import { useEffect, useReducer } from "react";
import type { ExportRecord, ExportStatus } from "../../shared/types";

type ExportExpiry = Pick<ExportRecord, "status" | "expiresAt">;
const CLOCK_CHECK_INTERVAL = 60_000;

function readyExpiry(record: ExportExpiry | null): number {
  return record?.status === "ready" && record.expiresAt ? Date.parse(record.expiresAt) : NaN;
}

export function getEffectiveExportStatus(record: ExportExpiry, now: number): ExportStatus {
  return readyExpiry(record) <= now ? "expired" : record.status;
}

export function useExportExpiryClock(records: readonly (ExportExpiry | null)[] = []): number {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const now = Date.now();
  let hasDeadline = false;
  let nextExpiry = Infinity;
  for (const record of records) {
    const expiry = readyExpiry(record);
    if (!Number.isFinite(expiry)) continue;
    hasDeadline = true;
    if (expiry > now) nextExpiry = Math.min(nextExpiry, expiry);
  }

  useEffect(() => {
    if (!hasDeadline) return;

    // Recheck wall time even when every raw ready export is locally expired.
    const timer = document.visibilityState === "visible"
      ? window.setTimeout(refresh, Math.min(Math.max(1, nextExpiry - Date.now()), CLOCK_CHECK_INTERVAL))
      : undefined;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [hasDeadline, nextExpiry, revision]);

  return now;
}

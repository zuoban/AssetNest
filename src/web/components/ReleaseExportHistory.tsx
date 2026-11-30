import { useCallback, useLayoutEffect, useState } from "react";
import type { ExportRecord, PaginatedResponse } from "../../shared/types";
import { api, ApiClientError, isAbortError } from "../api/client";
import { LatestRequestController, startSafePolling } from "../utils/asyncControl";
import { getEffectiveExportStatus, useExportExpiryClock } from "../utils/exportExpiry";
import { formatDateTime } from "../utils/format";

const PAGE_SIZE = 20;
const EXPORT_HISTORY_TIMEOUT_MS = 15_000;
const EXPORT_HISTORY_REFRESH_MS = 1500;
const STATUS_LABELS: Record<ExportRecord["status"], string> = {
  queued: "排队中",
  running: "打包中",
  ready: "可下载",
  expired: "已过期",
  failed: "打包失败"
};

export function ReleaseExportHistory({ releaseId, latestExport }: {
  releaseId: string;
  latestExport: ExportRecord | null;
}) {
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<PaginatedResponse<ExportRecord> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [pollingPaused, setPollingPaused] = useState(false);
  const [retryPending, setRetryPending] = useState(false);
  const now = useExportExpiryClock(result?.items);
  const [request] = useState(() => new LatestRequestController());
  const latestId = latestExport?.id;
  const latestStatus = latestExport?.status;
  const latestUpdatedAt = latestExport?.updatedAt;

  const load = useCallback(async (externalSignal?: AbortSignal, allowRetry = true) => {
    if (request.isInFlight()) return;
    setIsLoading(true);
    setRetryPending(false);
    const req = request.next(externalSignal);
    const timeout = AbortSignal.timeout(EXPORT_HISTORY_TIMEOUT_MS);
    const signal = AbortSignal.any([req.signal, timeout]);
    try {
      const data = await api.listReleaseExports(releaseId, page, PAGE_SIZE, { signal });
      signal.throwIfAborted();
      if (!request.isCurrent(req.id)) return;
      setResult(data);
      setError(null);
      setPollingPaused(false);
    } catch (err) {
      if (!request.isCurrent(req.id)) return;
      if (timeout.aborted) {
        setError("加载 ZIP 导出记录超时（15 秒），请重试。");
        setRetryPending(allowRetry);
      } else if (!isAbortError(err)) {
        setError(err instanceof ApiClientError ? err.message : "加载 ZIP 导出记录失败");
        const transient = !(err instanceof ApiClientError)
          || err.status === 408 || err.status === 429 || err.status >= 500;
        setRetryPending(allowRetry && transient);
        if (!transient) setPollingPaused(true);
      }
    } finally {
      request.finish(req.id);
      if (request.isCurrent(req.id)) setIsLoading(false);
    }
  }, [page, releaseId, request]);

  useLayoutEffect(() => {
    void load();
    return () => request.abort();
  }, [latestId, latestStatus, latestUpdatedAt, load, request]);

  const latestOnPage = result?.items.find(({ id }) => id === latestId);
  const observedLatestStatus = latestOnPage && latestUpdatedAt && latestOnPage.updatedAt > latestUpdatedAt
    ? latestOnPage.status
    : latestStatus;
  const hasRunningExport = observedLatestStatus === "queued" || observedLatestStatus === "running"
    || result?.items.some(({ id, status }) => id !== latestId && (status === "queued" || status === "running"));
  const shouldPoll = !pollingPaused && hasRunningExport;
  useLayoutEffect(() => {
    if (!shouldPoll) return;
    return startSafePolling(load, EXPORT_HISTORY_REFRESH_MS);
  }, [shouldPoll, load]);

  useLayoutEffect(() => {
    if (shouldPoll || !retryPending) return;
    const timer = setTimeout(() => void load(undefined, false), EXPORT_HISTORY_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [shouldPoll, latestId, latestStatus, latestUpdatedAt, load, retryPending]);

  function changePage(nextPage: number) {
    request.abort();
    setResult(null);
    setError(null);
    setPage(nextPage);
  }

  const pageCount = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : null;

  return (
    <div className="mt-2 border-t border-gray-100 pt-2">
      <div className="mb-1 font-sans font-medium text-gray-800">ZIP 导出记录</div>
      {error && (
        <div className="flex items-center gap-2" role="alert">
          <span className="text-rose-700">{error}</span>
          <button type="button" disabled={isLoading} className="text-blue-700 underline disabled:opacity-40" onClick={() => void load()}>
            {isLoading ? "请求中…" : "重试"}
          </button>
        </div>
      )}
      {!result && !error && <div role="status">正在加载 ZIP 导出记录…</div>}
      {result?.items.length === 0 && <div>{result.total === 0 ? "暂无 ZIP 导出记录" : "本页没有导出记录"}</div>}
      {result?.items.map((exp) => {
        const status = getEffectiveExportStatus(exp, now);
        return (
          <div key={exp.id} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 py-0.5">
            <span className="min-w-0 truncate" title={exp.fileName}>{exp.fileName}</span>
            <div className="flex flex-wrap items-center gap-x-2">
              <span>创建于 {formatDateTime(exp.createdAt)}</span>
              <span title={exp.lastError ?? undefined}>{STATUS_LABELS[status]}</span>
              {exp.expiresAt && <span>过期时间 {formatDateTime(exp.expiresAt)}</span>}
              {status === "ready" && (
                <a href={api.exportDownloadUrl(exp.id)} className="text-blue-700 underline">下载 ZIP</a>
              )}
            </div>
          </div>
        );
      })}
      {(page > 1 || (pageCount !== null && pageCount > 1)) && (
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-gray-100 pt-2">
          <button type="button" disabled={page <= 1} onClick={() => changePage(page - 1)} className="text-blue-700 disabled:opacity-40">上一页</button>
          <span>第 {page}{pageCount !== null && ` / ${pageCount}`} 页</span>
          <button type="button" disabled={pageCount === null || page >= pageCount} onClick={() => changePage(page + 1)} className="text-blue-700 disabled:opacity-40">下一页</button>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import type { ExportRecord, PaginatedResponse } from "../../shared/types";
import { api, ApiClientError, isAbortError } from "../api/client";
import { LatestRequestController, startSafePolling } from "../utils/asyncControl";
import { formatDateTime } from "../utils/format";

const PAGE_SIZE = 20;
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
  const [now, setNow] = useState(Date.now);
  const [request] = useState(() => new LatestRequestController());
  const latestId = latestExport?.id;
  const latestStatus = latestExport?.status;
  const latestUpdatedAt = latestExport?.updatedAt;

  const load = useCallback(async (signal?: AbortSignal) => {
    const req = request.next(signal);
    try {
      const data = await api.listReleaseExports(releaseId, page, PAGE_SIZE, { signal: req.signal });
      if (!request.isCurrent(req.id)) return;
      setNow(Date.now());
      setResult(data);
      setError(null);
    } catch (err) {
      if (!request.isCurrent(req.id) || isAbortError(err)) return;
      setError(err instanceof ApiClientError ? err.message : "加载 ZIP 导出记录失败");
    } finally {
      request.finish(req.id);
    }
  }, [page, releaseId, request]);

  useEffect(() => {
    void load();
    return () => request.abort();
  }, [latestId, latestStatus, latestUpdatedAt, load, request]);

  const hasRunningExport = result?.items.some(({ status }) => status === "queued" || status === "running");
  useEffect(() => {
    if (!hasRunningExport) return;
    return startSafePolling((signal) => {
      if (!request.isInFlight()) return load(signal);
    }, 1500);
  }, [hasRunningExport, load, request]);

  useEffect(() => {
    const nextExpiry = result?.items.reduce((earliest, item) => {
      if (item.status !== "ready" || !item.expiresAt) return earliest;
      const expiresAt = Date.parse(item.expiresAt);
      return expiresAt > now ? Math.min(earliest, expiresAt) : earliest;
    }, Infinity);
    if (nextExpiry === undefined || !Number.isFinite(nextExpiry)) return;

    // Browser timers clamp delays above the signed 32-bit limit.
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(nextExpiry - Date.now(), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [now, result]);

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
          <button type="button" className="text-blue-700 underline" onClick={() => {
            setError(null);
            void load();
          }}>重试</button>
        </div>
      )}
      {!result && !error && <div role="status">正在加载 ZIP 导出记录…</div>}
      {result?.items.length === 0 && <div>{result.total === 0 ? "暂无 ZIP 导出记录" : "本页没有导出记录"}</div>}
      {result?.items.map((exp) => {
        const status = exp.status === "ready" && exp.expiresAt && Date.parse(exp.expiresAt) <= now
          ? "expired"
          : exp.status;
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

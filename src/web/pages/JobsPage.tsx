import { useCallback, useLayoutEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AlertCircle, CheckCircle2, RefreshCw, RotateCw, XCircle } from "lucide-react";
import type { ActivityRecord, JobRecord, PaginatedResponse } from "../../shared/types";
import { api, ApiClientError, isAbortError } from "../api/client";
import { LatestRequestController, startSafePolling } from "../utils/asyncControl";
import { JobStatusBadge } from "../components/StatusBadge";
import { formatDateTime } from "../utils/format";
import { formatActivityAction, formatJobType, formatObjectType } from "../utils/labels";

const PAGE_SIZE = 50;
type Tab = "jobs" | "activities";
type ListResult =
  | { tab: "jobs"; data: PaginatedResponse<JobRecord> }
  | { tab: "activities"; data: PaginatedResponse<ActivityRecord> };

export function JobsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "activities" ? "activities" : "jobs";
  const [pages, setPages] = useState<Record<Tab, number>>({ jobs: 1, activities: 1 });
  const page = pages[tab];
  const [result, setResult] = useState<ListResult | null>(null);
  const currentResult = result?.tab === tab && result.data.page === page ? result : null;
  const jobs = currentResult?.tab === "jobs" ? currentResult.data.items : [];
  const activities = currentResult?.tab === "activities" ? currentResult.data.items : [];
  const total = currentResult?.data.total;
  const lastPage = currentResult
    ? Math.max(1, Math.ceil(currentResult.data.total / currentResult.data.pageSize))
    : null;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actingIds, setActingIds] = useState<string[]>([]);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [loadReq] = useState(() => new LatestRequestController());

  const load = useCallback(
    async (pollSignal?: AbortSignal) => {
      if (pollSignal && loadReq.isInFlight()) return;
      const req = loadReq.next(pollSignal);
      if (!pollSignal) {
        setLoading(true);
        setError(null);
      }
      try {
        const options = { signal: req.signal };
        const next: ListResult = tab === "jobs"
          ? { tab, data: await api.getJobs(page, PAGE_SIZE, options) }
          : { tab, data: await api.getActivities(page, PAGE_SIZE, options) };
        if (!loadReq.isCurrent(req.id)) return;

        const availablePage = Math.max(1, Math.ceil(next.data.total / next.data.pageSize));
        if (next.data.page > availablePage) {
          setPages((previous) => previous[tab] === page ? { ...previous, [tab]: availablePage } : previous);
          return;
        }
        setError(null);
        setResult(next);
      } catch (err) {
        if (!loadReq.isCurrent(req.id) || isAbortError(err)) return;
        setError(err instanceof ApiClientError ? err.message : "加载记录失败");
      } finally {
        loadReq.finish(req.id);
        if (loadReq.isCurrent(req.id)) setLoading(false);
      }
    },
    [loadReq, page, tab]
  );

  // Invalidate the previous context as soon as the new tab or page commits.
  useLayoutEffect(() => {
    void load();
    return () => loadReq.abort();
  }, [load, loadReq, refreshVersion]);

  const hasActiveJobs = jobs.some((job) => job.status === "queued" || job.status === "running");
  useLayoutEffect(() => {
    if (!hasActiveJobs) return;
    return startSafePolling(load, 2000);
  }, [hasActiveJobs, load]);

  const selectTab = (nextTab: Tab) => {
    if (nextTab === tab) return;
    const params = new URLSearchParams(searchParams);
    if (nextTab === "jobs") params.delete("tab");
    else params.set("tab", nextTab);
    setSearchParams(params, { replace: true });
  };

  const changePage = (nextPage: number) => {
    setPages((previous) => ({ ...previous, [tab]: nextPage }));
  };

  const handleAction = async (jobId: string, action: "retry" | "cancel") => {
    setActingIds((ids) => [...ids, jobId]);
    setActionError(null);
    setNotice(null);
    try {
      const updated = await (action === "retry" ? api.retryJob(jobId) : api.cancelJob(jobId));
      setResult((previous) => {
        if (previous?.tab !== "jobs") return previous;
        const existing = previous.data.items.find((job) => job.id === updated.id);
        if (!existing || existing.updatedAt > updated.updatedAt) return previous;
        const items = previous.data.items.map((job) => job.id === updated.id ? updated : job);
        return { tab: "jobs", data: { ...previous.data, items } };
      });
      setNotice(action === "retry"
        ? `任务 ${jobId.slice(0, 8)} 已重新入队等待执行`
        : `已向任务 ${jobId.slice(0, 8)} 发送取消指令`);
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : action === "retry" ? "重试任务失败" : "取消任务失败");
    } finally {
      setActingIds((ids) => ids.filter((id) => id !== jobId));
      // Drop any read started before the mutation finished and refresh the current view.
      loadReq.abort();
      setRefreshVersion((version) => version + 1);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-gray-900">任务与审计日志</h1>
          <p className="mt-0.5 text-xs text-gray-500">
            查看持久化后台任务执行记录与脱敏后的系统审计事件
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </button>
      </div>

      <div className="inline-flex rounded-lg border border-gray-200 bg-white p-1 text-xs font-medium">
        <button
          type="button"
          onClick={() => selectTab("jobs")}
          className={`rounded-md px-3 py-1.5 transition-colors ${
            tab === "jobs" ? "bg-blue-600 text-white" : "text-gray-600 hover:text-gray-900"
          }`}
        >
          后台任务
        </button>
        <button
          type="button"
          onClick={() => selectTab("activities")}
          className={`rounded-md px-3 py-1.5 transition-colors ${
            tab === "activities" ? "bg-blue-600 text-white" : "text-gray-600 hover:text-gray-900"
          }`}
        >
          审计活动
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
          <button type="button" onClick={() => void load()} className="ml-auto shrink-0 underline">
            重新加载
          </button>
        </div>
      )}

      {actionError && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {!currentResult ? (
        loading && <div role="status" className="py-12 text-center text-xs text-gray-500">加载中…</div>
      ) : tab === "jobs" ? (
        <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
          {jobs.length === 0 ? (
            <div className="py-12 text-center text-xs text-gray-400">暂无后台任务记录</div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50 text-gray-500">
                  <th className="px-4 py-3">任务类型 / ID</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">进度 / 结果</th>
                  <th className="px-4 py-3">重试次数</th>
                  <th className="px-4 py-3">创建时间</th>
                  <th className="px-4 py-3 text-right">控制</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {jobs.map((job) => {
                  const pct =
                    job.progressTotal && job.progressTotal > 0
                      ? Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100))
                      : null;
                  const canRetry = job.status === "failed" || job.status === "cancelled";
                  const canCancel =
                    (job.status === "queued" || job.status === "running") && !job.cancelRequested;
                  return (
                    <tr key={job.id} className="align-top hover:bg-gray-50/70">
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900">
                          {formatJobType(job.type)}
                        </div>
                        <div className="font-mono-tabular text-[11px] text-gray-500">
                          {job.type} · {job.id.slice(0, 8)}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <JobStatusBadge status={job.status} />
                        {job.cancelRequested && job.status === "running" && (
                          <div className="mt-1 text-[11px] text-amber-600">正在安全取消...</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-600">
                        <div>
                          <span>{job.progressStage || "-"}</span>
                          {job.progressTotal !== null
                            ? ` (${job.progressCurrent}/${job.progressTotal})`
                            : job.progressCurrent > 0
                              ? ` (${job.progressCurrent})`
                              : ""}
                        </div>
                        {pct !== null && (
                          <div className="mt-1.5 h-1.5 w-36 overflow-hidden rounded-full bg-gray-100">
                            <div
                              className={`h-full rounded-full transition-all ${
                                job.status === "failed"
                                  ? "bg-rose-500"
                                  : job.status === "succeeded"
                                    ? "bg-emerald-500"
                                    : "bg-blue-600"
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        )}
                        {job.lastError && (
                          <div className="mt-1 max-w-md text-[11px] text-rose-600">
                            {job.lastError}
                          </div>
                        )}
                        {job.result && job.status === "succeeded" && (
                          <div className="font-mono-tabular mt-1 max-w-md truncate text-[11px] text-gray-500">
                            {JSON.stringify(job.result)}
                          </div>
                        )}
                      </td>
                      <td className="font-mono-tabular px-4 py-3 text-gray-600">
                        {job.attempts} / {job.maxAttempts}
                      </td>
                      <td className="font-mono-tabular px-4 py-3 text-gray-500">
                        {formatDateTime(job.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {canRetry && (
                            <button
                              type="button"
                              disabled={actingIds.includes(job.id)}
                              onClick={() => void handleAction(job.id, "retry")}
                              className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                            >
                              <RotateCw className="h-3 w-3" />
                              <span>重试</span>
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              disabled={actingIds.includes(job.id)}
                              onClick={() => void handleAction(job.id, "cancel")}
                              className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                            >
                              <XCircle className="h-3 w-3" />
                              <span>取消</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
          {activities.length === 0 ? (
            <div className="py-12 text-center text-xs text-gray-400">暂无审计日志</div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50 text-gray-500">
                  <th className="px-4 py-3">事件动作</th>
                  <th className="px-4 py-3">对象</th>
                  <th className="px-4 py-3">详情（已脱敏）</th>
                  <th className="px-4 py-3">时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {activities.map((evt) => (
                  <tr key={evt.id} className="hover:bg-gray-50/70">
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900">
                        {formatActivityAction(evt.action)}
                      </div>
                      <div className="font-mono-tabular text-[10px] text-gray-400">
                        {evt.action}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-600">
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700">
                        {formatObjectType(evt.objectType)}
                      </span>
                      {evt.objectId && (
                        <span className="font-mono-tabular ml-1.5 text-[11px] text-gray-400">
                          #{evt.objectId.slice(0, 8)}
                        </span>
                      )}
                    </td>
                    <td className="font-mono-tabular max-w-md truncate px-4 py-3 text-gray-500">
                      {JSON.stringify(evt.details)}
                    </td>
                    <td className="font-mono-tabular px-4 py-3 text-gray-500">
                      {formatDateTime(evt.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>第 {page}{lastPage !== null && ` / ${lastPage}`} 页{total !== undefined && ` · 共 ${total} 条`}</span>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={loading || page <= 1}
            onClick={() => changePage(page - 1)}
            className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50"
          >
            上一页
          </button>
          <button
            type="button"
            disabled={loading || lastPage === null || page >= lastPage}
            onClick={() => changePage(page + 1)}
            className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50"
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}

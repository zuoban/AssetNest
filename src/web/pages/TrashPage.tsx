import { useEffect, useLayoutEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  CheckCircle2,
  Image as ImageIcon,
  Layers,
  Package,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2
} from "lucide-react";
import type { PaginatedResponse, TrashItemByType, TrashType } from "../../shared/types";
import { api, ApiClientError } from "../api/client";
import { startSafePolling } from "../utils/asyncControl";
import { formatBytes, formatDateTime } from "../utils/format";

const PAGE_SIZE = 50;
const trashLabels = { asset: "素材", product: "商品", listing: "上架链接" };

type TrashPageData = PaginatedResponse<TrashItemByType[TrashType]> & { type: TrashType };

export function TrashPage() {
  const [data, setData] = useState<TrashPageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [runningGc, setRunningGc] = useState(false);
  const [forceImmediateGc, setForceImmediateGc] = useState(false);
  const [tab, setTab] = useState<TrashType>("asset");
  const [pages, setPages] = useState({ asset: 1, product: 1, listing: 1 });
  const [totals, setTotals] = useState<Partial<Record<TrashType, number>>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [gcJobIds, setGcJobIds] = useState<string[]>([]);
  const page = pages[tab];
  const total = totals[tab];
  const pageCount = total === undefined ? null : Math.max(1, Math.ceil(total / PAGE_SIZE));

  const changePage = (nextTab: TrashType, nextPage: number) => {
    if (nextTab === tab && nextPage === page) return;
    setTab(nextTab);
    setPages((prev) => ({ ...prev, [nextTab]: nextPage }));
    setData(null);
    setSelectedIds(new Set());
  };

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setLoadError(null);

    async function loadTrash() {
      try {
        const res = await api.getTrashPage({ type: tab, page, pageSize: PAGE_SIZE }, { signal });
        if (signal.aborted) return;
        setTotals((prev) => ({ ...prev, [tab]: res.total }));
        const lastPage = Math.max(1, Math.ceil(res.total / PAGE_SIZE));
        if (page > lastPage) {
          setData(null);
          setSelectedIds(new Set());
          setPages((prev) => ({ ...prev, [tab]: lastPage }));
          return;
        }
        setData({ ...res, type: tab });
        const visibleIds = new Set(res.items.map(({ id }) => id));
        setSelectedIds((prev) => new Set([...prev].filter((id) => visibleIds.has(id))));
      } catch (err) {
        if (!signal.aborted) setLoadError(err instanceof Error ? err.message : "加载回收站失败");
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }

    void loadTrash();
    return () => controller.abort();
  }, [tab, page, refreshVersion]);

  useEffect(() => {
    if (gcJobIds.length === 0) return;
    return startSafePolling(async (signal) => {
      const results = await Promise.allSettled(gcJobIds.map((id) => api.getJob(id, { signal })));
      if (signal.aborted) return;
      const completed = new Set<string>();
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          const { id, status } = result.value;
          if (status !== "queued" && status !== "running") completed.add(id);
        } else if (result.reason instanceof ApiClientError && result.reason.status === 404) {
          const id = gcJobIds[index];
          if (id) completed.add(id);
        }
      });
      if (completed.size === 0) return;
      setGcJobIds((ids) => ids.filter((id) => !completed.has(id)));
      setTotals({});
      setRefreshVersion((prev) => prev + 1);
    }, 2000);
  }, [gcJobIds]);

  const handleRestore = async (type: TrashType, ids: string[]) => {
    if (ids.length === 0) return;
    setRestoring(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.restoreTrash(type, ids);
      setNotice(
        `已恢复 ${res.restoredCount} 项${trashLabels[type]}，并保留原有商品/标签关联关系与搜索索引`
      );
      setTotals((prev) => ({ ...prev, [type]: undefined }));
      setRefreshVersion((prev) => prev + 1);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "恢复失败");
    } finally {
      setRestoring(false);
    }
  };

  const handleRunGc = async () => {
    setRunningGc(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runTrashGc(forceImmediateGc);
      setNotice(
        `已入队受引用保护的垃圾回收任务 ${res.job.id.slice(0, 8)}（${
          forceImmediateGc ? "已选择忽略保留天数立即扫描" : "按通用设置保留天数扫描过期记录"
        }）。被历史版本或发布快照引用的文件将自动跳过保护。`
      );
      setForceImmediateGc(false);
      setGcJobIds((ids) => [...ids, res.job.id]);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "触发垃圾回收失败");
    } finally {
      setRunningGc(false);
    }
  };

  const currentData = data?.type === tab && data.page === page ? data : null;
  const items = currentData?.items ?? [];
  const assets = items.filter((item) => "assetType" in item);
  const products = items.filter((item) => "spu" in item);
  const listings = items.filter((item) => "storeId" in item);
  const restoreDisabled = restoring || loading || Boolean(loadError);

  const selectPage = (checked: boolean) => {
    setSelectedIds(new Set(checked ? items.map(({ id }) => id) : []));
  };

  const toggleSelection = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-gray-900">回收站</h1>
          <p className="mt-0.5 text-xs text-gray-500">
            软删除的素材与商品均受引用保护，恢复后自动还原全部商品关联、标签与全文搜索索引
          </p>
        </div>
        <button
          type="button"
          onClick={() => setRefreshVersion((prev) => prev + 1)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>{loadError ? "重试" : "刷新"}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 text-xs">
        <div className="flex items-start gap-2 text-gray-600">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <div className="font-medium text-gray-900">引用保护垃圾回收（GC）</div>
            <div className="mt-0.5">
              自动清理超过保留期的回收站项目与零引用孤立物理文件；若远程存储离线导致删除失败，失败项会保留在清理队列中供后续重试。
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-gray-700">
            <input
              type="checkbox"
              checked={forceImmediateGc}
              onChange={(e) => setForceImmediateGc(e.target.checked)}
              className="rounded border-gray-300"
            />
            <span>忽略保留天数立即清理</span>
          </label>
          <button
            type="button"
            onClick={() => void handleRunGc()}
            disabled={runningGc}
            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{runningGc ? "正在提交 GC..." : "执行安全 GC"}</span>
          </button>
          <Link to="/jobs" className="font-medium text-blue-600 hover:underline">
            任务日志 →
          </Link>
        </div>
      </div>

      {(loadError || error) && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{loadError || error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-700">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="flex items-center justify-between border-b border-gray-200">
        <div className="flex items-center gap-1">
          {(Object.keys(trashLabels) as TrashType[]).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => changePage(type, pages[type])}
              className={`border-b-2 px-4 py-2.5 text-xs font-medium ${
                tab === type
                  ? "border-blue-600 text-blue-600"
                  : "border-transparent text-gray-500 hover:text-gray-800"
              }`}
            >
              已删除{trashLabels[type]}{totals[type] !== undefined && ` (${totals[type]})`}
            </button>
          ))}
        </div>

        {currentData && selectedIds.size > 0 && (
          <button
            type="button"
            disabled={restoreDisabled}
            onClick={() => void handleRestore(tab, Array.from(selectedIds))}
            className="mb-1 inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>批量恢复 ({selectedIds.size})</span>
          </button>
        )}
      </div>

      {!currentData ? (loading && (
        <div className="rounded-xl border border-gray-200 bg-white py-14 text-center text-xs text-gray-400">
          正在加载回收站...
        </div>
      )) : tab === "asset" ? (
        assets.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-gray-300 bg-white py-14 text-center">
            <Trash2 className="h-8 w-8 text-gray-300" />
            <p className="mt-2 text-xs text-gray-500">回收站中暂无已删除素材</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-500">
                  <th className="w-10 px-3.5 py-2.5">
                    <input
                      type="checkbox"
                      checked={selectedIds.size === items.length}
                      onChange={(e) => selectPage(e.target.checked)}
                    />
                  </th>
                  <th className="px-3.5 py-2.5">素材名称</th>
                  <th className="px-3.5 py-2.5">体积</th>
                  <th className="px-3.5 py-2.5">保留关联</th>
                  <th className="px-3.5 py-2.5">删除时间</th>
                  <th className="px-3.5 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {assets.map((item) => (
                  <tr key={item.id} className="hover:bg-gray-50">
                    <td className="px-3.5 py-2.5">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(item.id)}
                        onChange={() => toggleSelection(item.id)}
                      />
                    </td>
                    <td className="px-3.5 py-2.5">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-gray-200 bg-gray-100 text-gray-400">
                          <ImageIcon className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-gray-900">{item.name}</div>
                          <div className="font-mono-tabular truncate text-[10px] text-gray-400">
                            {item.originalFilename}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="font-mono-tabular px-3.5 py-2.5 text-gray-600">
                      {formatBytes(item.sizeBytes)}
                    </td>
                    <td className="font-mono-tabular px-3.5 py-2.5 text-gray-500">
                      商品 {item.productCount} · 标签 {item.tagCount}
                    </td>
                    <td className="font-mono-tabular px-3.5 py-2.5 text-gray-400">
                      {formatDateTime(item.deletedAt)}
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={restoreDisabled}
                        onClick={() => void handleRestore("asset", [item.id])}
                        className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>恢复</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : tab === "product" ? (
        products.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-gray-300 bg-white py-14 text-center">
          <Package className="h-8 w-8 text-gray-300" />
          <p className="mt-2 text-xs text-gray-500">回收站中暂无已删除商品</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-500">
                <th className="w-10 px-3.5 py-2.5">
                  <input
                    type="checkbox"
                    checked={selectedIds.size === items.length}
                    onChange={(e) => selectPage(e.target.checked)}
                  />
                </th>
                <th className="px-3.5 py-2.5">SPU / 商品名称</th>
                <th className="px-3.5 py-2.5">保留数据</th>
                <th className="px-3.5 py-2.5">删除时间</th>
                <th className="px-3.5 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {products.map((prod) => (
                <tr key={prod.id} className="hover:bg-gray-50">
                  <td className="px-3.5 py-2.5">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(prod.id)}
                      onChange={() => toggleSelection(prod.id)}
                    />
                  </td>
                  <td className="px-3.5 py-2.5">
                    <div className="font-medium text-gray-900">{prod.nameZh}</div>
                    <div className="font-mono-tabular text-[11px] text-gray-400">
                      {prod.spu}
                      {prod.nameEn ? ` · ${prod.nameEn}` : ""}
                    </div>
                  </td>
                  <td className="font-mono-tabular px-3.5 py-2.5 text-gray-500">
                    SKU {prod.skuCount} · 素材 {prod.assetCount}
                  </td>
                  <td className="font-mono-tabular px-3.5 py-2.5 text-gray-400">
                    {formatDateTime(prod.deletedAt)}
                  </td>
                  <td className="px-3.5 py-2.5 text-right">
                    <button
                      type="button"
                      disabled={restoreDisabled}
                      onClick={() => void handleRestore("product", [prod.id])}
                      className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>恢复</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        )
      ) : listings.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-gray-300 bg-white py-14 text-center">
          <Layers className="h-8 w-8 text-gray-300" />
          <p className="mt-2 text-xs text-gray-500">回收站中暂无已删除上架链接</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-500">
                <th className="w-10 px-3.5 py-2.5">
                  <input
                    type="checkbox"
                    checked={selectedIds.size === items.length}
                    onChange={(e) => selectPage(e.target.checked)}
                  />
                </th>
                <th className="px-3.5 py-2.5">上架链接名称</th>
                <th className="px-3.5 py-2.5">所属商品 / 店铺渠道</th>
                <th className="px-3.5 py-2.5">删除时间</th>
                <th className="px-3.5 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {listings.map((item) => (
                <tr key={item.id} className="hover:bg-gray-50">
                  <td className="px-3.5 py-2.5">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(item.id)}
                      onChange={() => toggleSelection(item.id)}
                    />
                  </td>
                  <td className="px-3.5 py-2.5">
                    <div className="font-medium text-gray-900">{item.displayName}</div>
                    <div className="font-mono-tabular text-[11px] text-gray-400">
                      {item.platform} · {item.market} · {item.language.toUpperCase()}
                    </div>
                  </td>
                  <td className="px-3.5 py-2.5 text-gray-600">
                    <div>
                      <span className="font-mono-tabular text-gray-500">{item.productSpu}</span> ·{" "}
                      {item.productNameZh}
                    </div>
                    <div className="text-[11px] text-gray-400">店铺：{item.storeName}</div>
                  </td>
                  <td className="font-mono-tabular px-3.5 py-2.5 text-gray-400">
                    {formatDateTime(item.deletedAt)}
                  </td>
                  <td className="px-3.5 py-2.5 text-right">
                    <button
                      type="button"
                      disabled={restoreDisabled}
                      onClick={() => void handleRestore("listing", [item.id])}
                      className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>恢复</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(page > 1 || (pageCount !== null && pageCount > 1)) && (
        <nav aria-label="回收站分页" className="flex items-center justify-end gap-3 text-xs text-gray-600">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => changePage(tab, page - 1)}
            className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50"
          >
            上一页
          </button>
          <span>第 {page}{pageCount !== null && ` / ${pageCount}`} 页</span>
          <button
            type="button"
            disabled={pageCount === null || page >= pageCount}
            onClick={() => changePage(tab, page + 1)}
            className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50"
          >
            下一页
          </button>
        </nav>
      )}
    </div>
  );
}

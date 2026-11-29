import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CopyPlus,
  Download,
  FileJson,
  PackageCheck,
  RefreshCw,
  ShieldAlert,
  ShieldCheck
} from "lucide-react";
import type {
  AssetSetKind,
  ExportTemplateRecord,
  ListingDetail,
  ListingValidationResult,
  ReleaseDetail,
  ReleaseSummary,
  ValidationIssue
} from "../../shared/types";
import { api, ApiClientError, isAbortError } from "../api/client";
import { LatestRequestController, startSafePolling } from "../utils/asyncControl";
import { getEffectiveExportStatus, useExportExpiryClock } from "../utils/exportExpiry";
import { formatBytes, formatDateTime } from "../utils/format";
import { formatValidationCode, VALIDATION_TARGET_LABELS } from "../utils/labels";
import { ReleaseExportHistory } from "./ReleaseExportHistory";

interface AssetFixTarget {
  kind: AssetSetKind;
  assetVersionId?: string;
  listingSkuId?: string;
}

interface ListingReleasePanelProps {
  listing: ListingDetail;
  onFixAsset?: (target: AssetFixTarget) => void;
}

interface PreflightSelection {
  templateId: string;
  templates: Pick<ExportTemplateRecord, "id" | "name" | "version">[];
}

type PreflightScope = Pick<ListingDetail, "id" | "platform" | "market" | "storeId" | "language">;
type PreflightState = { scope: PreflightScope } & (
  | { status: "pending"; selection?: PreflightSelection }
  | { status: "error"; selection?: PreflightSelection; message: string }
  | { status: "complete"; selection: PreflightSelection; requestId: number; result: ListingValidationResult }
);

type ReleaseListState = { status: "loading" | "loaded" } | { status: "error"; message: string };
const RELEASE_LIST_TIMEOUT_MS = 15_000;

function getAssetFixTarget(issue: ValidationIssue): AssetFixTarget | null {
  const kind = issue.targetKind === "storage" ? issue.details?.assetGroup : issue.targetKind;
  if (kind !== "carousel" && kind !== "detail" && kind !== "sku" && kind !== "video") return null;

  if (issue.code === "SKU_IMAGE_MISSING") {
    return { kind, listingSkuId: issue.targetId ?? undefined };
  }
  const listingSkuId = issue.details?.listingSkuId;
  return {
    kind,
    assetVersionId: issue.targetId ?? undefined,
    listingSkuId: typeof listingSkuId === "string" ? listingSkuId : undefined
  };
}

function FixAssetButton({ issue, onFixAsset }: { issue: ValidationIssue; onFixAsset?: ListingReleasePanelProps["onFixAsset"] }) {
  const target = getAssetFixTarget(issue);
  if (!target || !onFixAsset) return null;

  return (
    <button
      type="button"
      onClick={() => onFixAsset(target)}
      className="ml-auto shrink-0 rounded px-1 font-medium text-blue-800 underline underline-offset-2 hover:bg-blue-50"
    >
      去修正
    </button>
  );
}

export function ListingReleasePanel(props: ListingReleasePanelProps) {
  return <ListingReleasePanelContent key={props.listing.id} {...props} />;
}

function ListingReleasePanelContent({ listing, onFixAsset }: ListingReleasePanelProps) {
  const navigate = useNavigate();

  const { id, platform, market, storeId, language } = listing;
  const preflightScope = useMemo(
    () => ({ id, platform, market, storeId, language }),
    [id, platform, market, storeId, language]
  );
  const [preflight, setPreflight] = useState<PreflightState | null>(null);
  const currentPreflight = preflight?.scope === preflightScope ? preflight : null;
  const selection = currentPreflight?.selection;
  const selectedTemplateId = selection?.templateId ?? "";
  const validating = !currentPreflight || currentPreflight.status === "pending";
  const completedPreflight = currentPreflight?.status === "complete" ? currentPreflight : null;
  const validation = completedPreflight?.result;
  const passedPreflight = validation?.canCreateFormalRelease ? completedPreflight : null;

  const [releases, setReleases] = useState<ReleaseSummary[]>([]);
  const [releaseListState, setReleaseListState] = useState<ReleaseListState>({ status: "loading" });
  const [expandedReleaseId, setExpandedReleaseId] = useState<string | null>(null);
  const [releaseDetailsMap, setReleaseDetailsMap] = useState<Record<string, ReleaseDetail>>({});

  const [releaseNote, setReleaseNote] = useState("");
  const [creatingMode, setCreatingMode] = useState<"formal" | "draft" | "zip" | null>(null);
  const [exportingReleaseIds, setExportingReleaseIds] = useState(() => new Set<string>());
  const [restoringReleaseId, setRestoringReleaseId] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [validationReq] = useState(() => new LatestRequestController());
  const [releasesReq] = useState(() => new LatestRequestController());
  const [detailReq] = useState(() => new LatestRequestController());
  const panelSignal = useRef<AbortSignal | null>(null);

  const runValidation = useCallback(async (requestedSelection?: PreflightSelection) => {
    const req = validationReq.next();
    const scope = preflightScope;
    let selection = requestedSelection;
    setPreflight({ scope, status: "pending", selection });
    try {
      if (!selection) {
        const { items } = await api.listExportTemplates(undefined, { signal: req.signal });
        if (!validationReq.isCurrent(req.id)) return;
        const matchingTemplates = items.filter((t) => t.platform === scope.platform && t.market === scope.market);
        const preferred = matchingTemplates.find((t) => t.isDefault) ?? matchingTemplates[0] ?? items[0];
        selection = { templateId: preferred?.id ?? "", templates: items };
        setPreflight({ scope, status: "pending", selection });
      }

      const { templateId, templates } = selection;
      const result = await api.validateListing(scope.id, templateId || undefined, { signal: req.signal });
      if (!validationReq.isCurrent(req.id)) return;
      if (result.listingId !== scope.id || !result.templateId || (templateId && result.templateId !== templateId)) {
        setPreflight({ scope, status: "error", selection, message: "预检结果与当前上架链接或模板不匹配，请重试。" });
        return;
      }

      const resolvedTemplates = templates.some((t) => t.id === result.templateId)
        ? templates
        : [...templates, { id: result.templateId, name: result.templateName, version: result.templateVersion }];
      setPreflight({
        scope,
        status: "complete",
        selection: { templateId: result.templateId, templates: resolvedTemplates },
        requestId: req.id,
        result
      });
    } catch (err) {
      if (!validationReq.isCurrent(req.id)) return;
      setPreflight({
        scope,
        status: "error",
        selection,
        message: err instanceof ApiClientError ? err.message : selection ? "预检执行失败" : "加载发布模板失败"
      });
    } finally {
      validationReq.finish(req.id);
    }
  }, [preflightScope, validationReq]);

  const loadReleases = useCallback(
    async (externalSignal?: AbortSignal) => {
      const req = releasesReq.next(externalSignal);
      const timeout = AbortSignal.timeout(RELEASE_LIST_TIMEOUT_MS);
      const signal = AbortSignal.any([req.signal, timeout]);
      try {
        const res = await api.listListingReleases(listing.id, { signal });
        signal.throwIfAborted();
        if (!releasesReq.isCurrent(req.id)) return;
        setReleases(res.items);
        setReleaseListState({ status: "loaded" });
      } catch (err) {
        if (!releasesReq.isCurrent(req.id)) return;
        const message = timeout.aborted
          ? "加载历史 Release 超时（15 秒），请重试。"
          : err instanceof ApiClientError
            ? `加载历史 Release 失败：${err.message}`
            : "加载历史 Release 失败，请重试。";
        setReleaseListState({ status: "error", message });
      } finally {
        releasesReq.finish(req.id);
      }
    },
    [listing.id, releasesReq]
  );

  useEffect(() => {
    const controller = new AbortController();
    panelSignal.current = controller.signal;
    void loadReleases(controller.signal);
    return () => {
      panelSignal.current = null;
      controller.abort();
      releasesReq.abort();
      detailReq.abort();
    };
  }, [detailReq, loadReleases, releasesReq]);

  // Invalidate the old channel's request in the same commit that updates the controls.
  useLayoutEffect(() => {
    void runValidation();
    return () => validationReq.abort();
  }, [runValidation, validationReq]);

  const exportNow = useExportExpiryClock(releases.map((rel) => rel.latestExport));
  const hasRunningExport = releases.some(
    (rel) => rel.latestExport?.status === "queued" || rel.latestExport?.status === "running"
  );
  useEffect(() => {
    if (!hasRunningExport) return;
    return startSafePolling(async (signal) => {
      if (!releasesReq.isInFlight()) await loadReleases(signal);
    }, 1500);
  }, [hasRunningExport, loadReleases, releasesReq]);

  const handleEnqueueExport = async (
    releaseId: string,
    releaseCode: string,
    creation?: { notice: string; signal: AbortSignal }
  ) => {
    const signal = creation?.signal ?? panelSignal.current;
    if (!signal || (signal.aborted && !creation)) return;
    if (!signal.aborted) {
      setExportingReleaseIds((prev) => new Set(prev).add(releaseId));
      setZipError(null);
      if (!creation) setNotice(null);
    }
    try {
      const { exportRecord, job } = await api.enqueueReleaseExport(releaseId);
      if (signal.aborted) return;
      releasesReq.abort();
      setReleases((prev) => prev.map((rel) => {
        if (rel.id !== releaseId) return rel;
        const latest = rel.latestExport;
        // Match the server's export ordering and keep any progress already observed for this job.
        if (latest && (
          latest.id === exportRecord.id ||
          latest.createdAt > exportRecord.createdAt ||
          (latest.createdAt === exportRecord.createdAt && latest.id > exportRecord.id)
        )) return rel;
        return { ...rel, latestExport: exportRecord };
      }));
      const receipt = creation
        ? `${creation.notice}，已入队生成 ZIP`
        : `已为 Release ${releaseCode} 入队生成 ZIP`;
      setNotice(`${receipt}（任务 ${job.id.slice(0, 8)}）`);
      void loadReleases(signal);
    } catch (err) {
      if (signal.aborted) return;
      const reason = err instanceof ApiClientError ? `：${err.message}` : "";
      setZipError(`Release ${releaseCode} 的 ZIP 入队失败${reason}。可在该记录中重试。`);
    } finally {
      if (!signal.aborted) {
        setExportingReleaseIds((prev) => {
          const next = new Set(prev);
          next.delete(releaseId);
          return next;
        });
      }
    }
  };

  const handleCreateRelease = async (isDraftPackage: boolean) => {
    const signal = panelSignal.current;
    if (!signal || signal.aborted || creatingMode !== null) return;
    // A new preflight invalidates the previous request before React commits its pending state.
    if (!isDraftPackage && (!passedPreflight || !validationReq.isCurrent(passedPreflight.requestId))) return;
    setCreatingMode(isDraftPackage ? "draft" : "formal");
    setError(null);
    setNotice(null);
    let created: ReleaseDetail;
    try {
      created = await api.createRelease(listing.id, {
        templateId: selectedTemplateId || undefined,
        isDraftPackage,
        note: releaseNote
      });
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof ApiClientError ? err.message : "创建 Release 失败");
        setCreatingMode(null);
      }
      return;
    }
    const receipt = `已创建不可变${isDraftPackage ? "草稿导出包" : "正式 Release"} ${created.releaseCode}`;
    if (!signal.aborted) {
      releasesReq.abort();
      setReleases((prev) => {
        if (prev.some((rel) => rel.id === created.id)) return prev;
        return [...prev, created].sort((a, b) => b.releaseNo - a.releaseNo);
      });
      setReleaseNote("");
      setReleaseDetailsMap((prev) => ({ ...prev, [created.id]: created }));
      setExpandedReleaseId(created.id);
      setCreatingMode("zip");
      setNotice(receipt);
    }
    // Finishing the requested export does not depend on the panel staying open.
    const enqueue = handleEnqueueExport(created.id, created.releaseCode, { notice: receipt, signal });
    if (!signal.aborted) void loadReleases(signal);
    await enqueue;
    if (!signal.aborted) setCreatingMode(null);
  };

  const handleToggleDetails = async (releaseId: string) => {
    if (expandedReleaseId === releaseId) {
      detailReq.abort();
      setExpandedReleaseId(null);
      return;
    }
    setExpandedReleaseId(releaseId);
    const req = detailReq.next();
    try {
      const detail = await api.getReleaseDetail(releaseId, { signal: req.signal });
      if (!detailReq.isCurrent(req.id)) return;
      setReleaseDetailsMap((prev) => ({ ...prev, [releaseId]: detail }));
    } catch (err) {
      if (!detailReq.isCurrent(req.id) || isAbortError(err)) return;
      setError(err instanceof ApiClientError ? err.message : "加载 Release 详情失败");
    } finally {
      detailReq.finish(req.id);
    }
  };

  const handleRestoreDraft = async (release: ReleaseSummary) => {
    const signal = panelSignal.current;
    if (!signal || signal.aborted) return;
    setRestoringReleaseId(release.id);
    setError(null);
    setNotice(null);
    try {
      const newListing = await api.restoreReleaseDraft(release.id);
      if (!signal.aborted) navigate(`/listings/${newListing.id}`);
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof ApiClientError ? err.message : "从历史 Release 恢复新草稿失败");
      }
    } finally {
      if (!signal.aborted) setRestoringReleaseId(null);
    }
  };

  return (
    <div className="space-y-5">
      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {zipError && (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{zipError}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <section className="rounded-xl border border-gray-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-900">
              <PackageCheck className="h-4 w-4 text-blue-600" />
              上架前规则预检与 Release 快照
            </h2>
            <p className="mt-0.5 text-xs text-gray-500">
              逐一校验当前固定素材版本、存储对象可读性、SKU 绑定与 PDP 必填字段
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedTemplateId}
              onChange={(e) => {
                if (selection) void runValidation({ ...selection, templateId: e.target.value });
              }}
              className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-800"
            >
              {selection?.templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name} (v{tpl.version})
                </option>
              ))}
            </select>
            <Link
              to="/templates"
              className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-600 hover:bg-gray-50"
            >
              编辑模板
            </Link>
            <button
              type="button"
              onClick={() => void runValidation(selection)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${validating ? "animate-spin" : ""}`} />
              重新预检
            </button>
          </div>
        </div>

        {validating && (
          <div role="status" className="rounded-lg bg-gray-50 px-3.5 py-2.5 text-xs text-gray-600">正在预检…</div>
        )}
        {currentPreflight?.status === "error" && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{currentPreflight.message}</span>
          </div>
        )}
        {validation && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 rounded-lg bg-gray-50 px-3.5 py-2.5 text-xs">
              {validation.canCreateFormalRelease ? (
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700">
                  <ShieldCheck className="h-4 w-4" />
                  通过正式上架门槛（0 阻断错误）
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 font-semibold text-rose-700">
                  <ShieldAlert className="h-4 w-4" />
                  存在 {validation.blockers.length} 项阻断错误，禁止创建正式 Release
                </span>
              )}
              <span className="text-gray-300">|</span>
              <span className="font-mono-tabular text-gray-600">
                轮播 {validation.stats.carouselCount} · SKU图 {validation.stats.skuBoundCount}/
                {validation.stats.skuTotalCount} · 详情 {validation.stats.detailCount} · 视频{" "}
                {validation.stats.videoCount} · 标题 {validation.stats.titleCodePoints} 字符
              </span>
            </div>

            {validation.blockers.length > 0 && (
              <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-3.5">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-rose-800">
                  <AlertCircle className="h-4 w-4" />
                  阻断错误（必须修复后才能创建正式 Release）
                </div>
                <ul className="space-y-1.5 text-xs text-rose-700">
                  {validation.blockers.map((issue, idx) => (
                    <li key={`${issue.code}-${idx}`} className="flex items-start gap-2">
                      <span
                        title={issue.code}
                        className="shrink-0 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-medium text-rose-800"
                      >
                        {formatValidationCode(issue.code)}
                      </span>
                      {issue.targetKind && (
                        <span className="shrink-0 rounded border border-rose-200 bg-white px-1.5 py-0.5 text-[10px] text-rose-700">
                          {VALIDATION_TARGET_LABELS[issue.targetKind]}
                        </span>
                      )}
                      <span>{issue.message}</span>
                      <FixAssetButton issue={issue} onFixAsset={onFixAsset} />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {validation.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3.5">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-amber-800">
                  <AlertTriangle className="h-4 w-4" />
                  提醒项（不阻断发布，建议发布前人工核对）
                </div>
                <ul className="space-y-1.5 text-xs text-amber-800">
                  {validation.warnings.map((issue, idx) => (
                    <li key={`${issue.code}-${idx}`} className="flex items-start gap-2">
                      <span
                        title={issue.code}
                        className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-900"
                      >
                        {formatValidationCode(issue.code)}
                      </span>
                      {issue.targetKind && (
                        <span className="shrink-0 rounded border border-amber-200 bg-white px-1.5 py-0.5 text-[10px] text-amber-800">
                          {VALIDATION_TARGET_LABELS[issue.targetKind]}
                        </span>
                      )}
                      <span>{issue.message}</span>
                      <FixAssetButton issue={issue} onFixAsset={onFixAsset} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-end justify-between gap-3 border-t border-gray-100 pt-4">
          <div className="min-w-[240px] flex-1">
            <label className="mb-1 block text-xs font-medium text-gray-700">
              本次发布说明（可选，将永久写入不可变快照）
            </label>
            <input
              type="text"
              value={releaseNote}
              onChange={(e) => setReleaseNote(e.target.value)}
              placeholder="例如：2026 双十一菲律宾主图与英文 PDP 首版"
              className="w-full rounded-lg border border-gray-200 px-3 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={creatingMode !== null || !passedPreflight}
              onClick={() => void handleCreateRelease(false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {creatingMode === "formal" ? "正在创建正式 Release..." : "创建正式 Release 并打包 ZIP"}
            </button>
            <button
              type="button"
              disabled={creatingMode !== null}
              onClick={() => void handleCreateRelease(true)}
              title="允许带阻断项导出，但包内与清单会明确标记为 DRAFT 草稿包"
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5" />
              {creatingMode === "draft" ? "正在生成草稿包..." : "导出草稿包（明确标记 DRAFT）"}
            </button>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">
              不可变历史 Release 列表
              {(releaseListState.status === "loaded" || releases.length > 0) && `（${releases.length}）`}
            </h3>
            <p className="mt-0.5 text-xs text-gray-500">
              Release 一经创建永久不可修改；即使后续改动当前草稿，仍可随时重新流式导出内容一致的历史 ZIP，或恢复为新的独立草稿
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadReleases()}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50"
          >
            <RefreshCw className="h-3 w-3" />
            {releaseListState.status === "error" ? "重试" : "刷新"}
          </button>
        </div>

        {releaseListState.status === "error" && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{releaseListState.message}</span>
          </div>
        )}
        {releaseListState.status === "loading" && (
          <div role="status" className="text-xs text-gray-500">正在加载历史 Release…</div>
        )}
        {releaseListState.status === "loaded" && releases.length === 0 && (
          <div className="rounded-lg border border-dashed border-gray-200 px-4 py-8 text-center text-xs text-gray-500">
            暂无发布记录。请通过上方预检后创建首个正式 Release 或草稿导出包。
          </div>
        )}
        {releases.length > 0 && (
          <div className="space-y-3">
            {releases.map((rel) => {
              const expanded = expandedReleaseId === rel.id;
              const detail = releaseDetailsMap[rel.id];
              const latestExp = rel.latestExport;
              const exportStatus = latestExp && getEffectiveExportStatus(latestExp, exportNow);
              const exporting = exportingReleaseIds.has(rel.id);

              return (
                <div
                  key={rel.id}
                  className="overflow-hidden rounded-xl border border-gray-200 bg-white"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono-tabular text-sm font-bold text-gray-900">
                          {rel.releaseCode}
                        </span>
                        {rel.isDraftPackage ? (
                          <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                            草稿包 (DRAFT)
                          </span>
                        ) : (
                          <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                            正式 Release
                          </span>
                        )}
                        <span className="text-xs text-gray-500">
                          模板：{rel.templateName} (v{rel.templateVersion})
                        </span>
                        <span className="font-mono-tabular text-xs text-gray-500">
                          · {rel.assetCount} 个素材
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-gray-500">
                        <span className="font-mono-tabular">
                          创建于 {formatDateTime(rel.createdAt)}
                        </span>
                        {rel.note && <span className="text-gray-700">备注：{rel.note}</span>}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {latestExp && exportStatus === "ready" && (
                        <a
                          href={api.exportDownloadUrl(latestExp.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                        >
                          <Download className="h-3.5 w-3.5" />
                          下载 ZIP
                          {latestExp.sizeBytes ? ` (${formatBytes(latestExp.sizeBytes)})` : ""}
                        </a>
                      )}
                      {(exportStatus === "queued" || exportStatus === "running") && (
                        <span className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-xs font-medium text-blue-700">
                          <RefreshCw className="h-3 w-3 animate-spin" />
                          ZIP 打包中...
                        </span>
                      )}
                      {exportStatus === "expired" && (
                        <span className="rounded border border-gray-200 bg-gray-100 px-2 py-1 text-[11px] text-gray-600">
                          上次 ZIP 已过期
                        </span>
                      )}
                      {latestExp && exportStatus === "failed" && (
                        <span
                          className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-700"
                          title={latestExp.lastError ?? ""}
                        >
                          打包失败：{latestExp.lastError?.slice(0, 32)}
                        </span>
                      )}

                      <button
                        type="button"
                        disabled={exporting}
                        onClick={() => void handleEnqueueExport(rel.id, rel.releaseCode)}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      >
                        <Archive className="h-3.5 w-3.5" />
                        {exporting ? "ZIP 入队中..." : latestExp ? "重新生成 ZIP" : "生成 ZIP"}
                      </button>

                      <button
                        type="button"
                        disabled={restoringReleaseId === rel.id}
                        onClick={() => void handleRestoreDraft(rel)}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      >
                        <CopyPlus className="h-3.5 w-3.5" />
                        {restoringReleaseId === rel.id ? "恢复中..." : "恢复为新草稿"}
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleToggleDetails(rel.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-100"
                      >
                        <FileJson className="h-3.5 w-3.5" />
                        清单详情
                        {expanded ? (
                          <ChevronUp className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {expanded && detail && (
                    <div className="border-t border-gray-100 bg-gray-50/70 px-4 py-3 text-xs space-y-3">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <div className="mb-1.5 font-semibold text-gray-800">
                            导出路径与哈希清单（{detail.assets.length} 个原文件）
                          </div>
                          <div className="max-h-52 overflow-y-auto rounded-lg border border-gray-200 bg-white">
                            <table className="w-full text-left text-[11px]">
                              <thead className="bg-gray-50 text-gray-500">
                                <tr>
                                  <th className="px-2.5 py-1.5">导出相对路径</th>
                                  <th className="px-2.5 py-1.5">版本</th>
                                  <th className="px-2.5 py-1.5">SHA-256</th>
                                  <th className="px-2.5 py-1.5 text-right">大小</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-gray-100 font-mono-tabular">
                                {detail.assets.map((a) => (
                                  <tr key={a.id}>
                                    <td className="px-2.5 py-1.5 text-gray-800">
                                      {a.exportRelativePath}
                                    </td>
                                    <td className="px-2.5 py-1.5 text-gray-600">
                                      V{a.versionNo ?? "?"}
                                    </td>
                                    <td className="px-2.5 py-1.5 text-gray-500" title={a.sha256}>
                                      {a.sha256.slice(0, 12)}…
                                    </td>
                                    <td className="px-2.5 py-1.5 text-right text-gray-600">
                                      {formatBytes(a.sizeBytes)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        <div>
                          <div className="mb-1.5 font-semibold text-gray-800">
                            导出记录与冻结摘要
                          </div>
                          <div className="space-y-1.5 rounded-lg border border-gray-200 bg-white p-3 font-mono-tabular text-[11px] text-gray-600">
                            <div>Release ID: {detail.id}</div>
                            <div>PDP Version ID: {detail.pdpVersionId ?? "—"}</div>
                            <div>
                              校验结果：{detail.blockerCount} 阻断 / {detail.warningCount} 提醒
                            </div>
                            <ReleaseExportHistory key={rel.id} releaseId={rel.id} latestExport={latestExp} />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

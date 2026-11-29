import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Copy, History, Plus, RotateCcw, Save, Trash2, X } from "lucide-react";
import type { DictionariesResponse, ListingPdpResponse, ListingSummary, PdpContent, PdpVersionRecord } from "../../shared/types";
import { api } from "../api/client";
import { countCodePoints, formatDateTime } from "../utils/format";
import type { ConfirmDialogState } from "./ConfirmDialog";
import {
  buildBulletsText,
  buildFullPdpText,
  countUtf8Bytes,
  createPdpDraftState,
  isPdpDraftDirty,
  type PdpRequestGuard,
  reconcilePdpDraft,
  shouldSaveDraftBeforeCopy,
  shouldSaveDraftBeforeFreeze
} from "./listingPdp";

interface ListingPdpPanelProps {
  active: boolean;
  pdp: ListingPdpResponse;
  otherSiblings: ListingSummary[];
  dictionaries: DictionariesResponse | null;
  onPdpChange: (pdp: ListingPdpResponse) => void;
  pdpRequests: PdpRequestGuard;
  setError: (error: string | null) => void;
  flashNotice: (notice: string) => void;
  setConfirmDialog: (dialog: ConfirmDialogState | null) => void;
  setConfirmBusy: (busy: boolean) => void;
  modalCovered: boolean;
}

export function ListingPdpPanel({
  active, pdp, otherSiblings, dictionaries, onPdpChange, pdpRequests, setError, flashNotice,
  setConfirmDialog, setConfirmBusy, modalCovered
}: ListingPdpPanelProps) {
  const [localDraft, setLocalDraft] = useState(() => createPdpDraftState(pdp));
  const draft = reconcilePdpDraft(localDraft, pdp);
  if (draft !== localDraft) setLocalDraft(draft);
  const { language: pdpLang, content: pdpContent } = draft;
  const dirty = isPdpDraftDirty(pdpLang, pdpContent, pdp.draft);
  const saveBeforeFreeze = shouldSaveDraftBeforeFreeze(dirty, pdp.draft.revision);
  const setPdpLang = (language: string) => setLocalDraft((current) => ({ ...current, language }));
  const setPdpContent = (content: PdpContent) => setLocalDraft((current) => ({ ...current, content }));

  const [operation, setOperation] = useState<"save" | "freeze" | "restore" | "copy" | null>(null);
  const [freezeNote, setFreezeNote] = useState("");
  const [previewVersion, setPreviewVersion] = useState<PdpVersionRecord | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const clipboardRequest = useRef(0);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [copyPdpOpen, setCopyPdpOpen] = useState(false);
  const [copyTargetListingId, setCopyTargetListingId] = useState("");
  const [copyVersionId, setCopyVersionId] = useState("");
  const [copyKeepTargetLang, setCopyKeepTargetLang] = useState(true);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyingPdp = operation === "copy";

  useEffect(() => {
    if (!active) {
      setPreviewVersion(null);
      setCopyPdpOpen(false);
      setCopiedKey(null);
    }
    return () => {
      clipboardRequest.current += 1;
      clearTimeout(clipboardTimer.current);
    };
  }, [active]);

  useEffect(() => {
    if (!active || modalCovered || (!previewVersion && !copyPdpOpen)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (copyPdpOpen) {
        if (!copyingPdp) setCopyPdpOpen(false);
      } else {
        setPreviewVersion(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, modalCovered, previewVersion, copyPdpOpen, copyingPdp]);

  const copyToClipboard = async (key: string, text: string) => {
    const request = ++clipboardRequest.current;
    try {
      await navigator.clipboard.writeText(text);
      if (request !== clipboardRequest.current) return;
      clearTimeout(clipboardTimer.current);
      setCopiedKey(key);
      clipboardTimer.current = setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      if (request === clipboardRequest.current) setError("浏览器未授予剪贴板权限，请手动全选复制");
    }
  };

  const acceptPdp = (response: ListingPdpResponse) => {
    setLocalDraft(createPdpDraftState(response));
    onPdpChange(response);
  };

  const saveDraft = async () => {
    const updated = await api.saveListingPdpDraft(pdp.listingId, { language: pdpLang, content: pdpContent });
    acceptPdp(updated);
    return updated;
  };

  const mutate = (kind: NonNullable<typeof operation>, fallback: string, action: () => Promise<void>) =>
    pdpRequests.runMutation(async () => {
      setOperation(kind);
      setError(null);
      if (kind === "restore") setConfirmBusy(true);
      if (kind === "copy") setCopyError(null);
      try {
        await action();
      } catch (err) {
        const message = err instanceof Error ? err.message : fallback;
        setError(message);
        if (kind === "copy") setCopyError(message);
      } finally {
        if (kind === "restore") setConfirmBusy(false);
        setOperation(null);
      }
    });

  const handleSavePdpDraft = () => mutate("save", "保存 PDP 草稿失败", async () => {
    const updated = await saveDraft();
    flashNotice(`已保存 PDP 文案草稿（修订 #${updated.draft.revision}）`);
  });

  const handleFreezePdpVersion = () => mutate("freeze", "固化 PDP 版本失败", async () => {
    if (saveBeforeFreeze) await saveDraft();
    const created = await api.createListingPdpVersion(pdp.listingId, { note: freezeNote.trim() || undefined });
    acceptPdp(created.pdp);
    setFreezeNote("");
    flashNotice(`已固化不可变 PDP 文案版本 V${created.version.versionNo}`);
  });

  const handleRestorePdpVersion = (ver: PdpVersionRecord) => {
    setConfirmDialog({
      title: `恢复历史版本 V${ver.versionNo}`,
      description: dirty
        ? `恢复 V${ver.versionNo} 会覆盖当前草稿，并丢弃未保存的修改。确认恢复吗？`
        : `确认将历史版本 V${ver.versionNo} 恢复为新的当前草稿吗？`,
      confirmLabel: "恢复为草稿",
      tone: "warning",
      onConfirm: () => mutate("restore", "恢复 PDP 版本失败", async () => {
        const restored = await api.restoreListingPdpVersion(pdp.listingId, ver.id);
        acceptPdp(restored);
        setPreviewVersion(null);
        setConfirmDialog(null);
        flashNotice(`已将 V${ver.versionNo} 恢复为当前草稿（修订 #${restored.draft.revision}）`);
      })
    });
  };

  const handleImportProductSpecs = () => {
    if (pdp.productSpecs.length === 0) return;
    const applySpecs = () => {
      setLocalDraft((current) => ({
        ...current,
        content: { ...current.content, specs: pdp.productSpecs.map((s) => ({ ...s })) }
      }));
      flashNotice("已从商品公共规格导入到草稿，请确认后点击「保存草稿」");
    };
    if (pdpContent.specs.length > 0) {
      setConfirmDialog({
        title: "导入商品公共规格",
        description: "确认用商品当前公共规格覆盖草稿中的规格表吗？（未保存草稿前仍可放弃修改）",
        confirmLabel: "覆盖规格表",
        tone: "warning",
        onConfirm: () => {
          applySpecs();
          setConfirmDialog(null);
        }
      });
      return;
    }
    applySpecs();
  };

  const handleCopyPdpToTarget = (e: React.FormEvent) => {
    e.preventDefault();
    if (!copyTargetListingId) return;
    return mutate("copy", "复制 PDP 文案失败", async () => {
      if (shouldSaveDraftBeforeCopy(dirty, copyVersionId)) await saveDraft();
      await api.copyListingPdpTo(pdp.listingId, {
        targetListingId: copyTargetListingId,
        versionId: copyVersionId || undefined,
        keepTargetLanguage: copyKeepTargetLang
      });
      setCopyPdpOpen(false);
      flashNotice("已将 PDP 文案复制到目标上架链接草稿");
    });
  };

  if (!active) return null;

  const titleCodePoints = countCodePoints(pdpContent.title);
  const titleUtf8Bytes = countUtf8Bytes(pdpContent.title);

  return (
    <>
      <fieldset disabled={operation !== null} className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-8">
          {pdp.specDiff.length > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  检测到商品公共规格与当前 PDP 规格存在 {pdp.specDiff.length} 处差异（系统不会自动覆盖文案）
                </div>
                <button
                  type="button"
                  onClick={handleImportProductSpecs}
                  className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                >
                  手动导入商品公共规格
                </button>
              </div>
              <ul className="mt-2 space-y-1 text-[11px]">
                {pdp.specDiff.slice(0, 5).map((diff) => (
                  <li key={diff.specKey}>
                    <span className="font-medium">{diff.specKey}</span>：
                    {diff.kind === "added_in_product" &&
                      `商品新增「${diff.productValue}${diff.productUnit ? ` ${diff.productUnit}` : ""}」`}
                    {diff.kind === "changed_in_product" &&
                      `商品为「${diff.productValue}${diff.productUnit ? ` ${diff.productUnit}` : ""}」，草稿为「${diff.pdpValue}${diff.pdpUnit ? ` ${diff.pdpUnit}` : ""}」`}
                    {diff.kind === "only_in_pdp" &&
                      `仅存在于草稿「${diff.pdpValue}${diff.pdpUnit ? ` ${diff.pdpUnit}` : ""}」`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-4 rounded-xl border border-gray-200 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <h2 className="text-sm font-semibold text-gray-900">结构化 PDP 文案草稿</h2>
                <span className="rounded bg-gray-100 px-2 py-0.5 font-mono-tabular text-[11px] text-gray-600">
                  修订 #{pdp.draft.revision}
                </span>
                <select
                  value={pdpLang}
                  onChange={(e) => setPdpLang(e.target.value)}
                  className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700"
                >
                  {dictionaries?.languages.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label}
                    </option>
                  ))}
                </select>
                {dirty && <span className="text-[11px] font-medium text-amber-800">未保存修改</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyToClipboard("full", buildFullPdpText(pdpContent))}
                  className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                >
                  {copiedKey === "full" ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedKey === "full" ? "已复制整套文案" : "复制整套文案"}
                </button>
                {otherSiblings.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCopyTargetListingId(otherSiblings[0]?.id ?? "");
                      setCopyVersionId("");
                      setCopyKeepTargetLang(true);
                      setCopyError(null);
                      setCopyPdpOpen(true);
                    }}
                    className="rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                  >
                    复制到其他链接
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleSavePdpDraft()}
                  className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {operation === "save" ? "保存中..." : "保存草稿"}
                </button>
              </div>
            </div>

            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                <label className="font-medium text-gray-700">商品标题 (Title)</label>
                <div className="flex items-center gap-2">
                  <span
                    className="font-mono-tabular text-[11px] text-gray-500"
                    title="按 Unicode 码点计数（含泰文音调组合字符与 emoji）"
                  >
                    {titleCodePoints} 字符（Unicode 码点）· {titleUtf8Bytes} B
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyToClipboard("title", pdpContent.title)}
                    className="text-[11px] text-blue-600 hover:underline"
                  >
                    {copiedKey === "title" ? "已复制" : "复制"}
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={pdpContent.title}
                onChange={(e) => setPdpContent({ ...pdpContent, title: e.target.value })}
                placeholder="支持英文 / 泰文 (เช่น แว่นกันแดดแคทอาย UV400) / 中文等多语言 UTF-8 标题"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <label className="font-medium text-gray-700">短描述 (Short Description)</label>
                <button
                  type="button"
                  onClick={() => void copyToClipboard("short", pdpContent.shortDescription)}
                  className="text-[11px] text-blue-600 hover:underline"
                >
                  {copiedKey === "short" ? "已复制" : "复制"}
                </button>
              </div>
              <textarea
                rows={2}
                value={pdpContent.shortDescription}
                onChange={(e) =>
                  setPdpContent({ ...pdpContent, shortDescription: e.target.value })
                }
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <label className="font-medium text-gray-700">核心卖点 (Bullet Points)</label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyToClipboard("bullets", buildBulletsText(pdpContent.bullets))}
                    className="text-[11px] text-blue-600 hover:underline"
                  >
                    {copiedKey === "bullets" ? "已复制" : "复制卖点"}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPdpContent({ ...pdpContent, bullets: [...pdpContent.bullets, ""] })
                    }
                    className="inline-flex items-center gap-0.5 rounded border border-gray-200 px-2 py-0.5 text-[11px] text-gray-700 hover:bg-gray-50"
                  >
                    <Plus className="h-3 w-3" />
                    添加卖点
                  </button>
                </div>
              </div>
              <div className="space-y-2">
                {pdpContent.bullets.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-gray-200 px-3 py-2 text-xs text-gray-400">
                    暂无卖点，点击右上角「添加卖点」
                  </div>
                ) : (
                  pdpContent.bullets.map((bullet, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <span className="w-5 text-center font-mono-tabular text-[11px] text-gray-400">
                        {idx + 1}
                      </span>
                      <input
                        type="text"
                        value={bullet}
                        onChange={(e) => {
                          const next = [...pdpContent.bullets];
                          next[idx] = e.target.value;
                          setPdpContent({ ...pdpContent, bullets: next });
                        }}
                        className="flex-1 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPdpContent({
                            ...pdpContent,
                            bullets: pdpContent.bullets.filter((_, i) => i !== idx)
                          })
                        }
                        className="rounded p-1 text-rose-500 hover:bg-rose-50"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <label className="font-medium text-gray-700">长描述 (Full Description)</label>
                <button
                  type="button"
                  onClick={() => void copyToClipboard("fullDesc", pdpContent.fullDescription)}
                  className="text-[11px] text-blue-600 hover:underline"
                >
                  {copiedKey === "fullDesc" ? "已复制" : "复制"}
                </button>
              </div>
              <textarea
                rows={5}
                value={pdpContent.fullDescription}
                onChange={(e) =>
                  setPdpContent({ ...pdpContent, fullDescription: e.target.value })
                }
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <label className="font-medium text-gray-700">规格参数表 (Specs)</label>
                <div className="flex items-center gap-2">
                  {pdp.productSpecs.length > 0 && (
                    <button
                      type="button"
                      onClick={handleImportProductSpecs}
                      className="rounded border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-100"
                    >
                      导入商品公共规格 ({pdp.productSpecs.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setPdpContent({
                        ...pdpContent,
                        specs: [...pdpContent.specs, { specKey: "", specValue: "", unit: "" }]
                      })
                    }
                    className="inline-flex items-center gap-0.5 rounded border border-gray-200 px-2 py-0.5 text-[11px] text-gray-700 hover:bg-gray-50"
                  >
                    <Plus className="h-3 w-3" />
                    添加规格行
                  </button>
                </div>
              </div>
              <div className="space-y-2">
                {pdpContent.specs.map((spec, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2">
                    <input
                      type="text"
                      placeholder="参数名"
                      value={spec.specKey}
                      onChange={(e) => {
                        const next = [...pdpContent.specs];
                        next[idx] = { ...spec, specKey: e.target.value };
                        setPdpContent({ ...pdpContent, specs: next });
                      }}
                      className="col-span-4 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs"
                    />
                    <input
                      type="text"
                      placeholder="参数值"
                      value={spec.specValue}
                      onChange={(e) => {
                        const next = [...pdpContent.specs];
                        next[idx] = { ...spec, specValue: e.target.value };
                        setPdpContent({ ...pdpContent, specs: next });
                      }}
                      className="col-span-5 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs"
                    />
                    <input
                      type="text"
                      placeholder="单位"
                      value={spec.unit}
                      onChange={(e) => {
                        const next = [...pdpContent.specs];
                        next[idx] = { ...spec, unit: e.target.value };
                        setPdpContent({ ...pdpContent, specs: next });
                      }}
                      className="col-span-2 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setPdpContent({
                          ...pdpContent,
                          specs: pdpContent.specs.filter((_, i) => i !== idx)
                        })
                      }
                      className="col-span-1 flex items-center justify-center rounded text-rose-500 hover:bg-rose-50"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <label className="font-medium text-gray-700">包装清单 (Package List)</label>
                  <button
                    type="button"
                    onClick={() => void copyToClipboard("pkg", pdpContent.packageList)}
                    className="text-[11px] text-blue-600 hover:underline"
                  >
                    {copiedKey === "pkg" ? "已复制" : "复制"}
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={pdpContent.packageList}
                  onChange={(e) =>
                    setPdpContent({ ...pdpContent, packageList: e.target.value })
                  }
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <label className="font-medium text-gray-700">使用说明 / 注意事项</label>
                  <button
                    type="button"
                    onClick={() => void copyToClipboard("usage", pdpContent.usageInstructions)}
                    className="text-[11px] text-blue-600 hover:underline"
                  >
                    {copiedKey === "usage" ? "已复制" : "复制"}
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={pdpContent.usageInstructions}
                  onChange={(e) =>
                    setPdpContent({ ...pdpContent, usageInstructions: e.target.value })
                  }
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <label className="font-medium text-gray-700">SEO 关键词</label>
                  <button
                    type="button"
                    onClick={() => void copyToClipboard("seo", pdpContent.seoKeywords)}
                    className="text-[11px] text-blue-600 hover:underline"
                  >
                    {copiedKey === "seo" ? "已复制" : "复制"}
                  </button>
                </div>
                <input
                  type="text"
                  value={pdpContent.seoKeywords}
                  onChange={(e) =>
                    setPdpContent({ ...pdpContent, seoKeywords: e.target.value })
                  }
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-gray-700">内部备注</label>
                <input
                  type="text"
                  value={pdpContent.notes}
                  onChange={(e) => setPdpContent({ ...pdpContent, notes: e.target.value })}
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-xs"
                />
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-4 lg:col-span-4">
          <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-4">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              固化不可变文案版本
            </h3>
            <p className="text-[11px] text-gray-500">
              固化后的版本为只读快照（数据库级禁止修改或删除），可用于发布归档与历史回滚。
            </p>
            <input
              type="text"
              value={freezeNote}
              onChange={(e) => setFreezeNote(e.target.value)}
              placeholder="版本说明（例如：双11泰文首发定稿）"
              className="w-full rounded-lg border border-gray-200 px-3 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={() => void handleFreezePdpVersion()}
              className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {operation === "freeze" ? "固化中..." : saveBeforeFreeze ? "保存草稿并固化新版本" : "固化新版本"}
            </button>
          </div>

          <div className="rounded-xl border border-gray-200 bg-white p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900">
                <History className="h-4 w-4 text-gray-600" />
                只读历史版本 ({pdp.versions.length})
              </h3>
            </div>
            {pdp.versions.length === 0 ? (
              <p className="text-xs text-gray-400">尚未固化任何历史版本。</p>
            ) : (
              <div className="space-y-2.5">
                {pdp.versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-blue-800">
                          V{ver.versionNo}
                        </span>
                        <span className="font-mono-tabular text-[10px] text-gray-500">
                          {ver.language.toUpperCase()} · {ver.titleCodePoints} 字
                        </span>
                      </div>
                      <span className="font-mono-tabular text-[10px] text-gray-400">
                        {formatDateTime(ver.createdAt)}
                      </span>
                    </div>
                    {ver.note && (
                      <div className="mt-1 text-[11px] font-medium text-gray-700">
                        {ver.note}
                      </div>
                    )}
                    <div className="mt-1 line-clamp-2 text-[11px] text-gray-600">
                      {ver.content.title || "（无标题）"}
                    </div>
                    <div className="mt-2 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPreviewVersion(ver)}
                        className="rounded border border-gray-200 bg-white px-2 py-0.5 text-[11px] text-gray-700 hover:bg-gray-100"
                      >
                        查看全文
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRestorePdpVersion(ver)}
                        className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        <RotateCcw className="h-3 w-3" />
                        恢复为新草稿
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </fieldset>

      {previewVersion && !copyPdpOpen && !modalCovered && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setPreviewVersion(null); }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="pdp-preview-title" className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-gray-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3.5">
              <div>
                <h2 id="pdp-preview-title" className="text-sm font-semibold text-gray-900">
                  只读历史版本 V{previewVersion.versionNo}（{previewVersion.language.toUpperCase()}）
                </h2>
                <p className="font-mono-tabular text-[11px] text-gray-500">
                  固化时间：{formatDateTime(previewVersion.createdAt)} · {previewVersion.note || "无说明"}
                </p>
              </div>
              <button
                type="button"
                autoFocus
                aria-label="关闭历史版本预览"
                onClick={() => setPreviewVersion(null)}
                className="rounded-md p-1 text-gray-400 hover:bg-gray-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 space-y-3 overflow-y-auto p-5 text-xs">
              <div>
                <div className="text-[11px] font-medium text-gray-500">标题</div>
                <div className="mt-0.5 rounded-lg bg-gray-50 p-2.5 text-sm font-medium text-gray-900">
                  {previewVersion.content.title || "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-gray-500">短描述</div>
                <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-gray-50 p-2.5 text-gray-800">
                  {previewVersion.content.shortDescription || "—"}
                </div>
              </div>
              {previewVersion.content.bullets.length > 0 && (
                <div>
                  <div className="text-[11px] font-medium text-gray-500">卖点</div>
                  <ul className="mt-0.5 list-disc space-y-1 rounded-lg bg-gray-50 py-2.5 pr-3 pl-7 text-gray-800">
                    {previewVersion.content.bullets.map((b, i) => (
                      <li key={i}>{b}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <div className="text-[11px] font-medium text-gray-500">长描述</div>
                <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-gray-50 p-2.5 text-gray-800">
                  {previewVersion.content.fullDescription || "—"}
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3">
              <button
                type="button"
                onClick={() => setPreviewVersion(null)}
                className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void handleRestorePdpVersion(previewVersion)}
                className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复为新草稿
              </button>
            </div>
          </div>
        </div>
      )}

      {copyPdpOpen && !modalCovered && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4"
          onClick={(e) => { if (!copyingPdp && e.target === e.currentTarget) setCopyPdpOpen(false); }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="pdp-copy-title" className="w-full max-w-md rounded-xl border border-gray-200 bg-white p-5 shadow-xl">
            <div className="mb-3 flex items-center justify-between">
              <h2 id="pdp-copy-title" className="text-sm font-semibold text-gray-900">复制 PDP 文案到其他上架链接</h2>
              <button
                type="button"
                aria-label="关闭复制 PDP 文案"
                disabled={copyingPdp}
                onClick={() => setCopyPdpOpen(false)}
                className="rounded-md p-1 text-gray-400 hover:bg-gray-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCopyPdpToTarget(e)} className="space-y-3 text-xs">
              <div>
                <label htmlFor="pdp-copy-target" className="mb-1 block font-medium text-gray-700">目标上架链接</label>
                <select
                  id="pdp-copy-target"
                  autoFocus
                  required
                  disabled={copyingPdp}
                  value={copyTargetListingId}
                  onChange={(e) => setCopyTargetListingId(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                >
                  {otherSiblings.map((sib) => (
                    <option key={sib.id} value={sib.id}>
                      {sib.displayName} ({sib.market} {sib.platform} · {sib.language})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="pdp-copy-source" className="mb-1 block font-medium text-gray-700">复制来源</label>
                <select
                  id="pdp-copy-source"
                  disabled={copyingPdp}
                  value={copyVersionId}
                  onChange={(e) => setCopyVersionId(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                >
                  <option value="">当前草稿（修订 #{pdp.draft.revision}）</option>
                  {pdp.versions.map((ver) => (
                    <option key={ver.id} value={ver.id}>
                      历史版本 V{ver.versionNo} {ver.note ? `· ${ver.note}` : ""}
                    </option>
                  ))}
                </select>
              </div>
              <label className="flex items-center gap-2 text-gray-700">
                <input
                  type="checkbox"
                  disabled={copyingPdp}
                  checked={copyKeepTargetLang}
                  onChange={(e) => setCopyKeepTargetLang(e.target.checked)}
                />
                保留目标上架链接原本的语言标记
              </label>
              {shouldSaveDraftBeforeCopy(dirty, copyVersionId) && (
                <p className="text-gray-600">复制前会先保存当前草稿的修改。</p>
              )}
              {copyError && <p role="alert" className="text-rose-700">{copyError}</p>}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={copyingPdp}
                  onClick={() => setCopyPdpOpen(false)}
                  className="rounded-lg border border-gray-200 px-3 py-1.5 font-medium text-gray-700"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={copyingPdp}
                  className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {copyingPdp ? "复制中..." : "确认复制"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

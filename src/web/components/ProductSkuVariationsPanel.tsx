import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X
} from "lucide-react";
import type { SkuRecord, SkuStatus } from "../../shared/types";
import { api, ApiClientError } from "../api/client";
import {
  createDraftId,
  generateSkuMatrix,
  inferVariationsFromSkus,
  MAX_SKU_COMBINATIONS,
  MAX_SKU_VARIATIONS,
  VARIATION_NAME_PRESETS,
  type SkuMatrixRowOverride,
  type VariationDraft
} from "../utils/skuVariations";

interface ProductSkuVariationsPanelProps {
  productId: string;
  productSpu: string;
  existingSkus: SkuRecord[];
  canCollapse: boolean;
  onCollapse?: () => void;
  onCreated: (createdCount: number) => Promise<void> | void;
}

export function ProductSkuVariationsPanel({
  productId,
  productSpu,
  existingSkus,
  canCollapse,
  onCollapse,
  onCreated
}: ProductSkuVariationsPanelProps) {
  const [variations, setVariations] = useState<VariationDraft[]>(() =>
    inferVariationsFromSkus(existingSkus)
  );
  const [codePrefix, setCodePrefix] = useState(productSpu);
  const [overrides, setOverrides] = useState<Record<string, SkuMatrixRowOverride>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingFocusOptionId, setPendingFocusOptionId] = useState<string | null>(null);

  const optionInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    setCodePrefix(productSpu);
  }, [productSpu]);

  useEffect(() => {
    if (!pendingFocusOptionId) return;
    const input = optionInputRefs.current[pendingFocusOptionId];
    if (input) {
      input.focus();
      setPendingFocusOptionId(null);
    }
  }, [pendingFocusOptionId, variations]);

  const { validation, rows } = useMemo(
    () =>
      generateSkuMatrix({
        spuPrefix: codePrefix,
        variations,
        existingSkus,
        overrides
      }),
    [codePrefix, variations, existingSkus, overrides]
  );

  const newRows = useMemo(() => rows.filter((row) => !row.existingSku), [rows]);
  const existingMatchCount = rows.length - newRows.length;
  const selectedNewRows = useMemo(() => newRows.filter((row) => row.selected), [newRows]);

  const duplicateBatchCodes = useMemo(() => {
    const counts = new Map<string, number>();
    const existingLower = new Set(existingSkus.map((sku) => sku.code.trim().toLowerCase()));
    for (const row of selectedNewRows) {
      const lower = row.code.trim().toLowerCase();
      if (!lower) continue;
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }
    const conflicts = new Set<string>();
    for (const [lower, count] of counts.entries()) {
      if (count > 1 || existingLower.has(lower)) {
        conflicts.add(lower);
      }
    }
    return conflicts;
  }, [selectedNewRows, existingSkus]);

  const allNewSelected = newRows.length > 0 && selectedNewRows.length === newRows.length;

  const usedVariationNamesLower = useMemo(
    () =>
      new Set(
        variations
          .map((v) => v.name.trim().toLowerCase())
          .filter(Boolean)
      ),
    [variations]
  );

  const handleAddVariation = () => {
    if (variations.length >= MAX_SKU_VARIATIONS) return;
    const nextPreset = VARIATION_NAME_PRESETS.find(
      (preset) => !usedVariationNamesLower.has(preset.toLowerCase())
    );
    const optId = createDraftId("opt");
    setVariations((prev) => [
      ...prev,
      {
        id: createDraftId("var"),
        name: nextPreset ?? "",
        options: [{ id: optId, value: "" }]
      }
    ]);
    setError(null);
  };

  const handleRemoveVariation = (variationId: string) => {
    setVariations((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((item) => item.id !== variationId);
    });
    setError(null);
  };

  const handleVariationNameChange = (variationId: string, name: string) => {
    setVariations((prev) =>
      prev.map((item) => (item.id === variationId ? { ...item, name } : item))
    );
    setError(null);
  };

  const handleAddOption = (variationId: string, focusNew = true) => {
    const optId = createDraftId("opt");
    setVariations((prev) =>
      prev.map((item) =>
        item.id === variationId
          ? { ...item, options: [...item.options, { id: optId, value: "" }] }
          : item
      )
    );
    if (focusNew) {
      setPendingFocusOptionId(optId);
    }
    setError(null);
  };

  const handleOptionChange = (variationId: string, optionId: string, value: string) => {
    setVariations((prev) =>
      prev.map((item) =>
        item.id === variationId
          ? {
              ...item,
              options: item.options.map((opt) =>
                opt.id === optionId ? { ...opt, value } : opt
              )
            }
          : item
      )
    );
    setError(null);
  };

  const handleRemoveOption = (variationId: string, optionId: string) => {
    setVariations((prev) =>
      prev.map((item) => {
        if (item.id !== variationId) return item;
        if (item.options.length <= 1) {
          return { ...item, options: [{ id: optionId, value: "" }] };
        }
        return { ...item, options: item.options.filter((opt) => opt.id !== optionId) };
      })
    );
    setError(null);
  };

  const handleOptionKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
    variation: VariationDraft,
    optionIndex: number
  ) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const isLast = optionIndex === variation.options.length - 1;
    if (isLast) {
      if (variation.options[optionIndex]?.value.trim()) {
        handleAddOption(variation.id, true);
      }
      return;
    }
    const nextOpt = variation.options[optionIndex + 1];
    if (nextOpt) {
      optionInputRefs.current[nextOpt.id]?.focus();
    }
  };

  const updateRowOverride = (key: string, patch: Partial<SkuMatrixRowOverride>) => {
    setOverrides((prev) => ({
      ...prev,
      [key]: {
        ...prev[key],
        ...patch
      }
    }));
    setError(null);
  };

  const handleToggleAllNew = (selected: boolean) => {
    setOverrides((prev) => {
      const next = { ...prev };
      for (const row of newRows) {
        next[row.key] = { ...next[row.key], selected };
      }
      return next;
    });
  };

  const handleBatchStatus = (status: SkuStatus) => {
    setOverrides((prev) => {
      const next = { ...prev };
      for (const row of newRows) {
        next[row.key] = { ...next[row.key], status };
      }
      return next;
    });
  };

  const handleRegenerateCodes = () => {
    setOverrides((prev) => {
      const next = { ...prev };
      for (const row of newRows) {
        const current = next[row.key];
        if (!current) continue;
        const { code: _removed, ...rest } = current;
        next[row.key] = rest;
      }
      return next;
    });
    setError(null);
  };

  const handleResetFromExisting = () => {
    setVariations(inferVariationsFromSkus(existingSkus));
    setOverrides({});
    setCodePrefix(productSpu);
    setError(null);
  };

  const handleBatchCreate = async () => {
    if (validation.duplicateVariationNames.length > 0) {
      setError(`变体名称重复：${validation.duplicateVariationNames.join("、")}`);
      return;
    }
    if (validation.exceedsLimit) {
      setError(`当前组合数超过单次上限（${MAX_SKU_COMBINATIONS} 个），请先精简选项`);
      return;
    }
    if (selectedNewRows.length === 0) {
      setError("请至少勾选 1 个新增 SKU 组合");
      return;
    }

    for (const row of selectedNewRows) {
      if (!row.code.trim()) {
        setError(`组合「${row.suggestedName}」的 SKU 编码不能为空`);
        return;
      }
      if (!row.name.trim()) {
        setError(`SKU「${row.code.trim()}」的变体名称不能为空`);
        return;
      }
      if (duplicateBatchCodes.has(row.code.trim().toLowerCase())) {
        setError(`SKU 编码「${row.code.trim()}」重复或与已有 SKU 冲突，请修改后再提交`);
        return;
      }
    }

    setSubmitting(true);
    setError(null);
    try {
      const payload = selectedNewRows.map((row) => ({
        code: row.code.trim(),
        name: row.name.trim(),
        status: row.status,
        attributes: row.attributes
      }));
      const res = await api.createSkusBatch(productId, payload);
      setOverrides({});
      await onCreated(res.items.length);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "批量创建 SKU 失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
            <Layers className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-gray-900">规格变体与选项配置</h3>
            <p className="text-[11px] text-gray-500">
              设置变体（如 颜色、尺码）与选项后，系统将自动笛卡尔积生成 SKU 明细表并批量创建
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {existingSkus.length > 0 && (
            <button
              type="button"
              onClick={handleResetFromExisting}
              className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              从已有 SKU 重载
            </button>
          )}
          {canCollapse && onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
            >
              <X className="h-3.5 w-3.5" />
              收起
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Step 1: Variation tiers & options */}
      <div className="space-y-3">
        {variations.map((variation, varIdx) => {
          const dupOptions = validation.duplicateOptionsByVariationId[variation.id] ?? [];
          const isDupVarName =
            Boolean(variation.name.trim()) &&
            validation.duplicateVariationNames.some(
              (n) => n.toLowerCase() === variation.name.trim().toLowerCase()
            );

          return (
            <div
              key={variation.id}
              className="rounded-xl border border-gray-200 bg-gray-50/60 p-3.5 text-xs"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded-md bg-blue-600 px-2 py-0.5 text-[11px] font-semibold text-white">
                    变体 {varIdx + 1}
                  </span>
                  <span className="text-[11px] text-gray-500">
                    填写变体名称并添加选项（输入选项后按回车可快速连续录入）
                  </span>
                </div>
                {variations.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleRemoveVariation(variation.id)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-gray-500 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    移除变体
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-[240px_1fr]">
                {/* Variation Name */}
                <div className="space-y-1.5">
                  <label className="block font-medium text-gray-700">变体名称</label>
                  <input
                    type="text"
                    value={variation.name}
                    onChange={(e) => handleVariationNameChange(variation.id, e.target.value)}
                    placeholder="如 颜色 / 尺码 / 容量"
                    className={`w-full rounded-lg border bg-white px-2.5 py-1.5 text-xs focus:outline-none ${
                      isDupVarName
                        ? "border-rose-400 focus:border-rose-500"
                        : "border-gray-200 focus:border-blue-500"
                    }`}
                  />
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {VARIATION_NAME_PRESETS.map((preset) => {
                      const active =
                        variation.name.trim().toLowerCase() === preset.toLowerCase();
                      const usedElsewhere =
                        !active && usedVariationNamesLower.has(preset.toLowerCase());
                      return (
                        <button
                          key={preset}
                          type="button"
                          disabled={usedElsewhere}
                          onClick={() => handleVariationNameChange(variation.id, preset)}
                          className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                            active
                              ? "border-blue-300 bg-blue-50 font-medium text-blue-700"
                              : usedElsewhere
                                ? "cursor-not-allowed border-gray-100 bg-gray-100 text-gray-300"
                                : "border-gray-200 bg-white text-gray-600 hover:border-blue-200 hover:text-blue-600"
                          }`}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  {isDupVarName && (
                    <p className="text-[11px] text-rose-600">变体名称与其他层级重复</p>
                  )}
                </div>

                {/* Options Grid */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="font-medium text-gray-700">
                      选项列表（{variation.options.filter((o) => o.value.trim()).length}）
                    </label>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {variation.options.map((opt, optIdx) => (
                      <div key={opt.id} className="flex items-center gap-1">
                        <input
                          ref={(el) => {
                            optionInputRefs.current[opt.id] = el;
                          }}
                          type="text"
                          value={opt.value}
                          onChange={(e) =>
                            handleOptionChange(variation.id, opt.id, e.target.value)
                          }
                          onKeyDown={(e) => handleOptionKeyDown(e, variation, optIdx)}
                          placeholder={
                            varIdx === 0
                              ? "如 象牙白（回车新增）"
                              : "如 500ml（回车新增）"
                          }
                          className="w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveOption(variation.id, opt.id)}
                          title="删除选项"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-white text-gray-400 hover:border-rose-200 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => handleAddOption(variation.id, true)}
                      className="inline-flex items-center justify-center gap-1 rounded-lg border border-dashed border-blue-300 bg-blue-50/40 px-2.5 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加选项
                    </button>
                  </div>
                  {dupOptions.length > 0 && (
                    <p className="text-[11px] text-amber-700">
                      检测到重复选项「{dupOptions.join("、")}」，已自动去重
                    </p>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {variations.length < MAX_SKU_VARIATIONS && (
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleAddVariation}
              className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-gray-300 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:border-blue-400 hover:text-blue-600"
            >
              <Plus className="h-3.5 w-3.5" />
              添加变体 {variations.length + 1}
            </button>
            <span className="text-[11px] text-gray-400">
              最多支持 {MAX_SKU_VARIATIONS} 级变体（例如：颜色 × 尺码 / 容量）
            </span>
          </div>
        )}
      </div>

      {/* Step 2: Generated SKU Matrix Table */}
      <div className="space-y-2.5 border-t border-gray-100 pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-gray-900">变体组合明细表</span>
            {rows.length > 0 && (
              <span className="rounded-md bg-gray-100 px-2 py-0.5 text-[11px] text-gray-600">
                共 {rows.length} 个组合 · 新增{" "}
                <span className="font-semibold text-blue-700">{newRows.length}</span> 个
                {existingMatchCount > 0 && ` · 已存在 ${existingMatchCount} 个`}
              </span>
            )}
          </div>

          {newRows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-gray-500">编码前缀</span>
                <input
                  type="text"
                  value={codePrefix}
                  onChange={(e) => setCodePrefix(e.target.value)}
                  placeholder="SPU 前缀"
                  className="font-mono-tabular w-32 rounded-lg border border-gray-200 px-2 py-1 text-xs focus:border-blue-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleRegenerateCodes}
                  title="根据编码前缀重新生成所有新增行 SKU 编码"
                  className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-50"
                >
                  <RefreshCw className="h-3 w-3" />
                  生成编码
                </button>
              </div>
              <div className="flex items-center overflow-hidden rounded-lg border border-gray-200">
                <button
                  type="button"
                  onClick={() => handleBatchStatus("active")}
                  className="bg-white px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-50"
                >
                  全部启用
                </button>
                <button
                  type="button"
                  onClick={() => handleBatchStatus("inactive")}
                  className="border-l border-gray-200 bg-white px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-50"
                >
                  全部停用
                </button>
              </div>
            </div>
          )}
        </div>

        {validation.exceedsLimit ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-3 text-xs text-amber-800">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              当前变体组合总数为 {validation.totalCombinations} 个，超过单次批量上限（
              {MAX_SKU_COMBINATIONS} 个），请先精简选项数量。
            </span>
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-gray-200 bg-gray-50/50 py-8 text-center text-xs text-gray-400">
            请在上方填写变体名称并至少输入 1 个选项，下方将自动生成对应的 SKU 组合明细
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-gray-200">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-600">
                  <th className="w-9 px-3 py-2 text-center">
                    <input
                      type="checkbox"
                      checked={allNewSelected}
                      disabled={newRows.length === 0}
                      onChange={(e) => handleToggleAllNew(e.target.checked)}
                      aria-label="全选新增组合"
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                  </th>
                  {validation.validVariations.map((v) => (
                    <th key={v.name} className="px-3 py-2">
                      {v.name}
                    </th>
                  ))}
                  <th className="min-w-[190px] px-3 py-2">
                    SKU 编码 <span className="text-rose-500">*</span>
                  </th>
                  <th className="min-w-[160px] px-3 py-2">
                    变体名称 <span className="text-rose-500">*</span>
                  </th>
                  <th className="w-24 px-3 py-2">状态</th>
                  <th className="w-24 px-3 py-2">类型</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((row, rowIdx) => {
                  const isExisting = Boolean(row.existingSku);
                  const hasCodeConflict =
                    !isExisting &&
                    row.selected &&
                    Boolean(row.code.trim()) &&
                    duplicateBatchCodes.has(row.code.trim().toLowerCase());
                  const prevFirstVal =
                    rowIdx > 0 ? rows[rowIdx - 1]?.optionValues[0]?.optionValue : null;
                  const currentFirstVal = row.optionValues[0]?.optionValue ?? null;
                  const isNewGroup =
                    validation.validVariations.length > 1 &&
                    rowIdx > 0 &&
                    prevFirstVal !== currentFirstVal;

                  return (
                    <tr
                      key={row.key}
                      className={`${isNewGroup ? "border-t-2 border-t-gray-200" : ""} ${
                        isExisting
                          ? "bg-gray-50/70 text-gray-500"
                          : row.selected
                            ? "bg-white hover:bg-blue-50/20"
                            : "bg-gray-50/40 text-gray-400"
                      }`}
                    >
                      <td className="px-3 py-2 text-center">
                        <input
                          type="checkbox"
                          checked={isExisting ? false : row.selected}
                          disabled={isExisting}
                          onChange={(e) =>
                            updateRowOverride(row.key, { selected: e.target.checked })
                          }
                          aria-label={`选择组合 ${row.suggestedName}`}
                          className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-40"
                        />
                      </td>
                      {row.optionValues.map((ov) => (
                        <td
                          key={`${row.key}:${ov.variationName}`}
                          className="px-3 py-2 font-medium text-gray-800"
                        >
                          {ov.optionValue}
                        </td>
                      ))}
                      <td className="px-3 py-2">
                        {isExisting ? (
                          <span className="font-mono-tabular text-gray-500">{row.code}</span>
                        ) : (
                          <input
                            type="text"
                            value={row.code}
                            disabled={!row.selected}
                            onChange={(e) =>
                              updateRowOverride(row.key, { code: e.target.value })
                            }
                            className={`font-mono-tabular w-full rounded-md border px-2 py-1 text-xs focus:outline-none disabled:bg-gray-100 disabled:text-gray-400 ${
                              hasCodeConflict || (row.selected && !row.code.trim())
                                ? "border-rose-400 bg-rose-50/40 focus:border-rose-500"
                                : "border-gray-200 bg-white focus:border-blue-500"
                            }`}
                          />
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {isExisting ? (
                          <span className="text-gray-500">{row.name}</span>
                        ) : (
                          <input
                            type="text"
                            value={row.name}
                            disabled={!row.selected}
                            onChange={(e) =>
                              updateRowOverride(row.key, { name: e.target.value })
                            }
                            className={`w-full rounded-md border px-2 py-1 text-xs focus:outline-none disabled:bg-gray-100 disabled:text-gray-400 ${
                              row.selected && !row.name.trim()
                                ? "border-rose-400 bg-rose-50/40 focus:border-rose-500"
                                : "border-gray-200 bg-white focus:border-blue-500"
                            }`}
                          />
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {isExisting ? (
                          <span className="text-[11px] text-gray-500">
                            {row.status === "active" ? "启用" : "停用"}
                          </span>
                        ) : (
                          <select
                            value={row.status}
                            disabled={!row.selected}
                            onChange={(e) =>
                              updateRowOverride(row.key, {
                                status: e.target.value as SkuStatus
                              })
                            }
                            className="w-full rounded-md border border-gray-200 bg-white px-2 py-1 text-xs focus:border-blue-500 focus:outline-none disabled:bg-gray-100 disabled:text-gray-400"
                          >
                            <option value="active">启用</option>
                            <option value="inactive">停用</option>
                          </select>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {isExisting ? (
                          <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3" />
                            已存在
                          </span>
                        ) : row.selected ? (
                          <span className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                            <Plus className="h-3 w-3" />
                            新增
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded border border-gray-200 bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500">
                            已跳过
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-[11px] text-gray-500">
            {selectedNewRows.length > 0 ? (
              <span>
                已勾选 <strong className="text-gray-800">{selectedNewRows.length}</strong>{" "}
                个新增 SKU 组合；确认后将一次性写入商品档案
              </span>
            ) : rows.length > 0 && newRows.length === 0 ? (
              <span>当前变体组合均已存在，可继续添加新选项或新变体以扩展 SKU</span>
            ) : (
              <span>勾选不需要的组合可跳过创建</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {canCollapse && onCollapse && (
              <button
                type="button"
                onClick={onCollapse}
                className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
              >
                取消
              </button>
            )}
            <button
              type="button"
              disabled={submitting || selectedNewRows.length === 0 || validation.exceedsLimit}
              onClick={() => void handleBatchCreate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {submitting
                  ? "创建中..."
                  : selectedNewRows.length > 0
                    ? `确认创建 ${selectedNewRows.length} 个 SKU`
                    : "确认创建 SKU"}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

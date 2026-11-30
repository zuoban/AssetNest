import type { SkuRecord, SkuStatus } from "../../shared/types";

export const MAX_SKU_VARIATIONS = 3;
export const MAX_SKU_COMBINATIONS = 200;

export const VARIATION_NAME_PRESETS = ["颜色", "尺码", "容量", "型号", "规格", "套装"] as const;

export interface VariationOptionDraft {
  id: string;
  value: string;
}

export interface VariationDraft {
  id: string;
  name: string;
  options: VariationOptionDraft[];
}

export interface SkuMatrixRowOverride {
  code?: string;
  name?: string;
  status?: SkuStatus;
  selected?: boolean;
}

export interface GeneratedSkuCombination {
  key: string;
  attributes: Record<string, string>;
  optionValues: Array<{ variationName: string; optionValue: string; optionIndex: number }>;
  existingSku: SkuRecord | null;
  suggestedCode: string;
  suggestedName: string;
  code: string;
  name: string;
  status: SkuStatus;
  selected: boolean;
}

export interface VariationValidationResult {
  validVariations: Array<{ name: string; options: string[] }>;
  duplicateVariationNames: string[];
  duplicateOptionsByVariationId: Record<string, string[]>;
  totalCombinations: number;
  exceedsLimit: boolean;
}

let draftCounter = 0;
export function createDraftId(prefix = "var"): string {
  draftCounter += 1;
  return `${prefix}_${draftCounter}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Computes a case-insensitive, order-independent canonical key for a SKU attribute map.
 * Matches backend canonical comparison semantics so existing SKUs are detected accurately.
 */
export function buildAttributeCombinationKey(attributes: Record<string, string>): string {
  const pairs: Array<[string, string]> = [];
  for (const [rawKey, rawVal] of Object.entries(attributes)) {
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim().toLowerCase();
    if (!key || !val) continue;
    pairs.push([key, val]);
  }
  pairs.sort(([aKey, aVal], [bKey, bVal]) => {
    const keyCmp = aKey.localeCompare(bKey, "en");
    if (keyCmp !== 0) return keyCmp;
    if (aKey !== bKey) return aKey < bKey ? -1 : 1;
    return aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
  });
  return JSON.stringify(pairs);
}

export function inferVariationsFromSkus(skus: SkuRecord[]): VariationDraft[] {
  const map = new Map<string, { displayName: string; options: Map<string, string> }>();

  for (const sku of skus) {
    for (const [rawKey, rawValue] of Object.entries(sku.attributes || {})) {
      const key = rawKey.trim();
      const value = rawValue.trim();
      if (!key || !value) continue;
      const lowerKey = key.toLowerCase();
      let bucket = map.get(lowerKey);
      if (!bucket) {
        if (map.size >= MAX_SKU_VARIATIONS) continue;
        bucket = { displayName: key, options: new Map<string, string>() };
        map.set(lowerKey, bucket);
      }
      const lowerVal = value.toLowerCase();
      if (!bucket.options.has(lowerVal)) {
        bucket.options.set(lowerVal, value);
      }
    }
  }

  if (map.size === 0) {
    return [
      {
        id: createDraftId("var"),
        name: "颜色",
        options: [{ id: createDraftId("opt"), value: "" }]
      }
    ];
  }

  return Array.from(map.values()).map((entry) => ({
    id: createDraftId("var"),
    name: entry.displayName,
    options: Array.from(entry.options.values()).map((val) => ({
      id: createDraftId("opt"),
      value: val
    }))
  }));
}

export function validateVariations(variations: VariationDraft[]): VariationValidationResult {
  const seenVariationNames = new Map<string, string>();
  const duplicateVariationNames = new Set<string>();
  const duplicateOptionsByVariationId: Record<string, string[]> = {};
  const validVariations: Array<{ name: string; options: string[] }> = [];

  for (const variation of variations) {
    const trimmedName = variation.name.trim();
    const lowerName = trimmedName.toLowerCase();
    if (trimmedName) {
      if (seenVariationNames.has(lowerName)) {
        duplicateVariationNames.add(trimmedName);
      } else {
        seenVariationNames.set(lowerName, trimmedName);
      }
    }

    const seenOpts = new Set<string>();
    const dupOpts = new Set<string>();
    const cleanOpts: string[] = [];
    for (const opt of variation.options) {
      const trimmedVal = opt.value.trim();
      if (!trimmedVal) continue;
      const lowerVal = trimmedVal.toLowerCase();
      if (seenOpts.has(lowerVal)) {
        dupOpts.add(trimmedVal);
        continue;
      }
      seenOpts.add(lowerVal);
      cleanOpts.push(trimmedVal);
    }

    if (dupOpts.size > 0) {
      duplicateOptionsByVariationId[variation.id] = Array.from(dupOpts);
    }

    if (trimmedName && cleanOpts.length > 0 && !duplicateVariationNames.has(trimmedName)) {
      validVariations.push({ name: trimmedName, options: cleanOpts });
    }
  }

  const totalCombinations =
    validVariations.length === 0
      ? 0
      : validVariations.reduce((acc, v) => acc * v.options.length, 1);

  return {
    validVariations,
    duplicateVariationNames: Array.from(duplicateVariationNames),
    duplicateOptionsByVariationId,
    totalCombinations,
    exceedsLimit: totalCombinations > MAX_SKU_COMBINATIONS
  };
}

function toSkuCodeSegment(optionValue: string, optionIndex: number): string {
  const trimmed = optionValue.trim();
  // Use readable uppercase ASCII token if the option is primarily ASCII alphanumeric
  if (/^[A-Za-z0-9][A-Za-z0-9\s._/-]*$/.test(trimmed)) {
    const cleaned = trimmed
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 16);
    if (cleaned) {
      return cleaned;
    }
  }
  return String(optionIndex + 1).padStart(2, "0");
}

function buildUniqueCode(
  basePrefix: string,
  segments: string[],
  usedCodesLower: Set<string>
): string {
  const prefix = basePrefix.trim().replace(/-+$/g, "");
  const suffix = segments.join("-");
  const rawBase = prefix ? `${prefix}-${suffix}` : suffix;
  const maxBaseLen = 74;
  const base = rawBase.slice(0, maxBaseLen);

  if (!usedCodesLower.has(base.toLowerCase())) {
    usedCodesLower.add(base.toLowerCase());
    return base;
  }

  let counter = 2;
  while (counter < 10000) {
    const candidate = `${base}-${counter}`.slice(0, 80);
    if (!usedCodesLower.has(candidate.toLowerCase())) {
      usedCodesLower.add(candidate.toLowerCase());
      return candidate;
    }
    counter += 1;
  }
  return `${base.slice(0, 70)}-${Date.now().toString(36)}`.slice(0, 80);
}

export function generateSkuMatrix(params: {
  spuPrefix: string;
  variations: VariationDraft[];
  existingSkus: SkuRecord[];
  overrides: Record<string, SkuMatrixRowOverride>;
}): {
  validation: VariationValidationResult;
  rows: GeneratedSkuCombination[];
} {
  const validation = validateVariations(params.variations);
  if (validation.validVariations.length === 0 || validation.exceedsLimit) {
    return { validation, rows: [] };
  }

  const existingByKey = new Map<string, SkuRecord>();
  const usedCodesLower = new Set<string>();
  for (const sku of params.existingSkus) {
    usedCodesLower.add(sku.code.trim().toLowerCase());
    const key = buildAttributeCombinationKey(sku.attributes || {});
    if (key !== "[]" && !existingByKey.has(key)) {
      existingByKey.set(key, sku);
    }
  }

  type ComboItem = { variationName: string; optionValue: string; optionIndex: number };
  let combos: ComboItem[][] = [[]];
  for (const variation of validation.validVariations) {
    const next: ComboItem[][] = [];
    for (const prefix of combos) {
      for (let i = 0; i < variation.options.length; i += 1) {
        next.push([
          ...prefix,
          { variationName: variation.name, optionValue: variation.options[i]!, optionIndex: i }
        ]);
      }
    }
    combos = next;
  }

  const rows: GeneratedSkuCombination[] = combos.map((combo) => {
    const attributes: Record<string, string> = {};
    for (const item of combo) {
      attributes[item.variationName] = item.optionValue;
    }
    const key = buildAttributeCombinationKey(attributes);
    const existingSku = existingByKey.get(key) ?? null;

    const suggestedName = combo.map((c) => c.optionValue).join(" / ");
    const suggestedCode = existingSku
      ? existingSku.code
      : buildUniqueCode(
          params.spuPrefix,
          combo.map((c) => toSkuCodeSegment(c.optionValue, c.optionIndex)),
          usedCodesLower
        );

    const override = params.overrides[key];
    return {
      key,
      attributes,
      optionValues: combo,
      existingSku,
      suggestedCode,
      suggestedName,
      code: existingSku ? existingSku.code : (override?.code ?? suggestedCode),
      name: existingSku ? existingSku.name : (override?.name ?? suggestedName),
      status: existingSku ? existingSku.status : (override?.status ?? "active"),
      selected: existingSku ? false : (override?.selected ?? true)
    };
  });

  return { validation, rows };
}

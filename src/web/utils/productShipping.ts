import type { ProductShippingAttributes } from "../../shared/types";

export const productShippingFields = {
  weightG: { label: "重量", unit: "g" },
  packageLengthCm: { label: "包裹长", unit: "cm" },
  packageWidthCm: { label: "包裹宽", unit: "cm" },
  packageHeightCm: { label: "包裹高", unit: "cm" }
} as const satisfies Record<keyof ProductShippingAttributes, { label: string; unit: string }>;

export const productShippingKeys = Object.keys(productShippingFields) as Array<keyof ProductShippingAttributes>;
export type ProductShippingDraft = Record<keyof ProductShippingAttributes, string>;

export function toProductShippingDraft(values: Partial<ProductShippingAttributes> = {}): ProductShippingDraft {
  return Object.fromEntries(
    productShippingKeys.map((key) => [key, values[key]?.toString() ?? ""])
  ) as ProductShippingDraft;
}

export function parseProductShippingDraft(draft: ProductShippingDraft) {
  const errors: Partial<Record<keyof ProductShippingAttributes, string>> = {};
  const entries = productShippingKeys.map((key) => {
    if (draft[key] === "") return [key, null];
    const value = Number(draft[key]);
    if (!Number.isFinite(value) || value <= 0) {
      errors[key] = `${productShippingFields[key].label}必须大于 0`;
      return [key, null];
    }
    return [key, value];
  });
  return { values: Object.fromEntries(entries) as ProductShippingAttributes, errors };
}

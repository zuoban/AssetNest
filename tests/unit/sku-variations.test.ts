import { describe, expect, it } from "vitest";
import type { SkuRecord } from "../../src/shared/types.js";
import {
  buildAttributeCombinationKey,
  generateSkuMatrix,
  inferVariationsFromSkus,
  validateVariations,
  type VariationDraft
} from "../../src/web/utils/skuVariations.js";

function makeSku(overrides: Partial<SkuRecord> & { id: string; code: string; name: string }): SkuRecord {
  return {
    productId: "prod-1",
    attributes: {},
    attributesCanonical: "[]",
    extraSpecs: [],
    primaryAssetVersionId: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("skuVariations (Shopee-style variation & option matrix)", () => {
  it("computes order- and case-insensitive attribute combination keys", () => {
    const a = buildAttributeCombinationKey({ Color: "Ivory White", Size: "500ml" });
    const b = buildAttributeCombinationKey({ size: "500ML", " color ": "ivory white" });
    expect(a).toBe(b);
  });

  it("infers existing variation dimensions and unique options from product SKUs", () => {
    const emptyInferred = inferVariationsFromSkus([]);
    expect(emptyInferred).toHaveLength(1);
    expect(emptyInferred[0]?.name).toBe("颜色");

    const skus = [
      makeSku({ id: "s1", code: "SPU-01", name: "象牙白 / 350ml", attributes: { 颜色: "象牙白", 容量: "350ml" } }),
      makeSku({ id: "s2", code: "SPU-02", name: "曜石黑 / 500ml", attributes: { 颜色: "曜石黑", 容量: "500ml" } }),
      makeSku({ id: "s3", code: "SPU-03", name: "象牙白 / 500ml", attributes: { 颜色: "象牙白", 容量: "500ML" } })
    ];
    const inferred = inferVariationsFromSkus(skus);
    expect(inferred.map((v) => v.name)).toEqual(["颜色", "容量"]);
    expect(inferred[0]?.options.map((o) => o.value)).toEqual(["象牙白", "曜石黑"]);
    expect(inferred[1]?.options.map((o) => o.value)).toEqual(["350ml", "500ml"]);
  });

  it("detects duplicate variation names, duplicate options, and enforces max combinations", () => {
    const dupVariations: VariationDraft[] = [
      { id: "v1", name: "Color", options: [{ id: "o1", value: "Red" }, { id: "o2", value: "red" }] },
      { id: "v2", name: "color", options: [{ id: "o3", value: "Blue" }] }
    ];
    const res = validateVariations(dupVariations);
    expect(res.duplicateVariationNames).toEqual(["color"]);
    expect(res.duplicateOptionsByVariationId.v1).toEqual(["red"]);
    expect(res.validVariations).toEqual([{ name: "Color", options: ["Red"] }]);

    const hugeVariations: VariationDraft[] = [
      {
        id: "v1",
        name: "颜色",
        options: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, value: `色${i}` }))
      },
      {
        id: "v2",
        name: "尺码",
        options: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, value: `码${i}` }))
      }
    ];
    const hugeRes = validateVariations(hugeVariations);
    expect(hugeRes.totalCombinations).toBe(220);
    expect(hugeRes.exceedsLimit).toBe(true);
  });

  it("generates Cartesian matrix, detects existing SKUs, avoids code collisions, and honors overrides", () => {
    const existingSkus = [
      makeSku({
        id: "sku-existing",
        code: "SPU-MUG-01-350ML",
        name: "象牙白 350ml",
        attributes: { 颜色: "象牙白", 容量: "350ml" }
      }),
      // Occupy the next suggested code to verify collision avoidance
      makeSku({
        id: "sku-other",
        code: "SPU-MUG-01-500ML",
        name: "Legacy Code Holder",
        attributes: { 颜色: "旧色", 容量: "500ml" }
      })
    ];

    const variations: VariationDraft[] = [
      {
        id: "v1",
        name: "颜色",
        options: [
          { id: "o1", value: "象牙白" },
          { id: "o2", value: "曜石黑" }
        ]
      },
      {
        id: "v2",
        name: "容量",
        options: [
          { id: "o3", value: "350ml" },
          { id: "o4", value: "500ml" }
        ]
      }
    ];

    const black500Key = buildAttributeCombinationKey({ 颜色: "曜石黑", 容量: "500ml" });
    const { rows } = generateSkuMatrix({
      spuPrefix: "SPU-MUG",
      variations,
      existingSkus,
      overrides: {
        [black500Key]: { code: "CUSTOM-BLK-500", status: "inactive", selected: false }
      }
    });

    expect(rows).toHaveLength(4);

    // Row 0: existing match
    expect(rows[0]?.existingSku?.id).toBe("sku-existing");
    expect(rows[0]?.selected).toBe(false);
    expect(rows[0]?.code).toBe("SPU-MUG-01-350ML");

    // Row 1: new combination whose base suggested code collided with sku-other -> suffixed -2
    expect(rows[1]?.existingSku).toBeNull();
    expect(rows[1]?.code).toBe("SPU-MUG-01-500ML-2");
    expect(rows[1]?.name).toBe("象牙白 / 500ml");
    expect(rows[1]?.selected).toBe(true);

    // Row 2: new combination
    expect(rows[2]?.code).toBe("SPU-MUG-02-350ML");
    expect(rows[2]?.selected).toBe(true);

    // Row 3: manual overrides preserved
    expect(rows[3]?.code).toBe("CUSTOM-BLK-500");
    expect(rows[3]?.status).toBe("inactive");
    expect(rows[3]?.selected).toBe(false);
  });
});

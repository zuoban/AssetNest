import { describe, expect, it } from "vitest";
import type { AssetSetItemRecord, ListingSkuRecord } from "../../src/shared/types";
import {
  assignSkuImageVersion,
  buildSiblingSwitcherItems,
  mergeUploadBatch,
  reuseSkuImages,
  selectReusableGroupItems,
  setItemInput
} from "../../src/web/components/listingWorkbenchAssetSets";

const image = (assetVersionId: string, listingSkuId: string | null = null) => ({ assetVersionId, listingSkuId });

function sku(id: string, skuId: string): ListingSkuRecord {
  return { id, skuId, channelCode: id, skuCode: skuId } as ListingSkuRecord;
}

function skuImage(version: string, listingSkuId: string, options: Partial<AssetSetItemRecord> = {}): AssetSetItemRecord {
  return { ...image(version, listingSkuId), assetDeleted: false, assetType: "image", ...options } as AssetSetItemRecord;
}

describe("mergeUploadBatch", () => {
  it("restores batch order after a partial failure and keeps the selected main image", () => {
    const first = mergeUploadBatch([image("old")], ["second", "main"], new Set(), "main");
    expect(first).toEqual([image("main"), image("old"), image("second")]);
    expect(mergeUploadBatch(first, ["first", "second", "main"], new Set(["second", "main"]), "main"))
      .toEqual([image("main"), image("first"), image("old"), image("second")]);
  });

  it("preserves pre-existing and duplicate references and skips a batch item removed elsewhere", () => {
    const current = [image("old"), image("old"), image("batch"), image("batch")];
    expect(mergeUploadBatch(current, ["old", "removed", "new", "batch", "new"], new Set(["removed", "batch"])))
      .toEqual([image("old"), image("old"), image("new"), image("batch"), image("batch")]);
  });
});

describe("reuseSkuImages", () => {
  const sourceSkus = [sku("source-a", "a"), sku("source-b", "b"), sku("source-d", "d")];
  const targetSkus = [sku("target-a", "a"), sku("target-b", "b"), sku("target-c", "c"), sku("target-d", "d")];
  const source = [
    skuImage("deleted", "source-a", { assetDeleted: true }),
    skuImage("first-a", "source-a"),
    skuImage("second-a", "source-a"),
    skuImage("fixed-b", "source-b"),
    skuImage("video-d", "source-d", { assetType: "video" })
  ];
  const current = [skuImage("current-a", "target-a"), skuImage("removed-b", "target-b", { assetDeleted: true }), skuImage("current-c", "target-c")];

  it("matches product SKU IDs, retaining usable and unmatched target references by default", () => {
    expect(reuseSkuImages(sourceSkus, source, targetSkus, current)).toEqual([
      setItemInput(current[0]!), setItemInput(current[2]!), image("fixed-b", "target-b")
    ]);
  });

  it("overwrites matched SKUs with the first usable fixed version when requested", () => {
    expect(reuseSkuImages(sourceSkus, source, targetSkus, current, true)).toEqual([
      image("current-c", "target-c"), image("first-a", "target-a"), image("fixed-b", "target-b")
    ]);
  });
});

describe("assignSkuImageVersion", () => {
  it("replaces existing bindings for targeted SKUs while preserving other SKUs and deduplicating targets", () => {
    const current = [image("old-a", "sku-a"), image("keep-c", "sku-c")];
    expect(assignSkuImageVersion(current, ["sku-a", "sku-b", "sku-a"], "uploaded-v1")).toEqual([
      image("keep-c", "sku-c"),
      image("uploaded-v1", "sku-a"),
      image("uploaded-v1", "sku-b")
    ]);
  });
});

describe("buildSiblingSwitcherItems", () => {
  const current = { id: "l-51", market: "SG", platform: "shopee", storeName: "SG Main" };
  const topSiblings = [
    { id: "l-1", market: "PH", platform: "shopee", storeName: "PH Main" },
    { id: "l-2", market: "TH", platform: "tiktok", storeName: "TH Main" }
  ];

  it("prepends the active listing when it falls outside the initial 50-item sibling page", () => {
    expect(buildSiblingSwitcherItems(topSiblings, current)).toEqual([current, ...topSiblings]);
  });

  it("keeps existing order without duplicating when the active listing is already included", () => {
    const withCurrent = [topSiblings[0]!, current, topSiblings[1]!];
    expect(buildSiblingSwitcherItems(withCurrent, current)).toBe(withCurrent);
  });
});

describe("selectReusableGroupItems", () => {
  it("skips soft-deleted source items while preserving active item order and skipped count", () => {
    const source = [
      { ...image("v1"), assetDeleted: false } as AssetSetItemRecord,
      { ...image("v2"), assetDeleted: true } as AssetSetItemRecord,
      { ...image("v3"), assetDeleted: false } as AssetSetItemRecord
    ];
    expect(selectReusableGroupItems(source)).toEqual({
      items: [image("v1"), image("v3")],
      skippedDeletedCount: 1
    });

    const allDeleted = [{ ...image("v2"), assetDeleted: true } as AssetSetItemRecord];
    expect(selectReusableGroupItems(allDeleted)).toEqual({
      items: [],
      skippedDeletedCount: 1
    });
  });
});

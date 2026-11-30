import { describe, expect, it } from "vitest";
import type {
  AssetSetItemRecord,
  ListingAssetSetsResponse,
  ListingPdpResponse,
  ListingSkuRecord
} from "../../src/shared/types.js";
import {
  buildDetailPreviewSlides,
  buildListingGallerySlides,
  buildSkuPreviewEntries,
  resolveActiveGallerySlide,
  resolvePreviewPdp,
  summarizeListingPreview
} from "../../src/web/components/listingPreview.js";

function makeAssetItem(overrides: Partial<AssetSetItemRecord> = {}): AssetSetItemRecord {
  return {
    id: overrides.id ?? "item-1",
    setId: overrides.setId ?? "set-1",
    kind: overrides.kind ?? "carousel",
    position: overrides.position ?? 0,
    assetVersionId: overrides.assetVersionId ?? "ver-1",
    assetId: overrides.assetId ?? "asset-1",
    assetName: overrides.assetName ?? "hero.jpg",
    assetType: overrides.assetType ?? "image",
    assetDeleted: overrides.assetDeleted ?? false,
    originalFilename: overrides.originalFilename ?? "hero.jpg",
    versionNo: overrides.versionNo ?? 1,
    latestVersionId: overrides.latestVersionId ?? "ver-1",
    latestVersionNo: overrides.latestVersionNo ?? 1,
    hasNewerVersion: overrides.hasNewerVersion ?? false,
    thumbStatus: overrides.thumbStatus ?? "ready",
    storageId: overrides.storageId ?? "local-default",
    storageStatus: overrides.storageStatus ?? "online",
    sha256: overrides.sha256 ?? "abc123",
    sizeBytes: overrides.sizeBytes ?? 102400,
    mimeType: overrides.mimeType ?? "image/jpeg",
    ext: overrides.ext ?? ".jpg",
    width: overrides.width ?? 1000,
    height: overrides.height ?? 1000,
    durationMs: overrides.durationMs ?? null,
    listingSkuId: overrides.listingSkuId ?? null,
    skuCode: overrides.skuCode ?? null,
    skuChannelCode: overrides.skuChannelCode ?? null,
    skuDisplayName: overrides.skuDisplayName ?? null,
    isDuplicateVersion: overrides.isDuplicateVersion ?? false,
    isDuplicateAsset: overrides.isDuplicateAsset ?? false,
    createdAt: overrides.createdAt ?? "2026-11-30T00:00:00Z"
  };
}

function makeSku(overrides: Partial<ListingSkuRecord> = {}): ListingSkuRecord {
  return {
    id: overrides.id ?? "lsku-1",
    listingId: overrides.listingId ?? "listing-1",
    skuId: overrides.skuId ?? "sku-1",
    skuCode: overrides.skuCode ?? "SKU-BLK",
    skuName: overrides.skuName ?? "曜石黑",
    skuAttributes: overrides.skuAttributes ?? { 颜色: "黑色" },
    skuStatus: overrides.skuStatus ?? "active",
    channelCode: overrides.channelCode ?? "",
    displayName: overrides.displayName ?? "",
    position: overrides.position ?? 0
  };
}

function makeAssetSets(partial: {
  carousel?: AssetSetItemRecord[];
  detail?: AssetSetItemRecord[];
  sku?: AssetSetItemRecord[];
  video?: AssetSetItemRecord[];
} = {}): ListingAssetSetsResponse {
  return {
    listingId: "listing-1",
    sets: {
      carousel: { id: "set-c", kind: "carousel", updatedAt: "2026-11-30T00:00:00Z", items: partial.carousel ?? [] },
      detail: { id: "set-d", kind: "detail", updatedAt: "2026-11-30T00:00:00Z", items: partial.detail ?? [] },
      sku: { id: "set-s", kind: "sku", updatedAt: "2026-11-30T00:00:00Z", items: partial.sku ?? [] },
      video: { id: "set-v", kind: "video", updatedAt: "2026-11-30T00:00:00Z", items: partial.video ?? [] }
    }
  };
}

function makePdp(): ListingPdpResponse {
  return {
    listingId: "listing-1",
    language: "th",
    draft: {
      listingId: "listing-1",
      language: "th",
      revision: 3,
      basedOnVersionId: null,
      titleCodePoints: 6,
      titleUtf8Bytes: 18,
      updatedAt: "2026-11-30T00:00:00Z",
      content: {
        title: "แว่นตา",
        shortDescription: "",
        bullets: [],
        fullDescription: "Saved long description",
        specs: [],
        packageList: "",
        usageInstructions: "",
        seoKeywords: "",
        notes: ""
      }
    },
    versions: [
      {
        id: "pdp-v1",
        listingId: "listing-1",
        language: "en",
        versionNo: 1,
        titleCodePoints: 10,
        note: "EN V1",
        createdAt: "2026-11-29T00:00:00Z",
        content: {
          title: "Sunglasses",
          shortDescription: "",
          bullets: [],
          fullDescription: "Frozen EN description",
          specs: [],
          packageList: "",
          usageInstructions: "",
          seoKeywords: "",
          notes: ""
        }
      }
    ],
    productSpecs: [],
    specDiff: []
  };
}

describe("listingPreview helpers", () => {
  it("builds gallery slides with main image first followed by remaining carousel images and videos", () => {
    const sets = makeAssetSets({
      carousel: [
        makeAssetItem({ id: "c1", assetName: "main.jpg" }),
        makeAssetItem({ id: "c2", assetName: "angle.jpg" })
      ],
      video: [
        makeAssetItem({ id: "v1", kind: "video", assetType: "video", mimeType: "video/mp4", assetName: "demo.mp4" })
      ],
      detail: [
        makeAssetItem({ id: "d1", kind: "detail", assetName: "detail-1.jpg" })
      ]
    });

    const gallery = buildListingGallerySlides(sets);
    expect(gallery.map((s) => [s.sourceKind, s.badge, s.label])).toEqual([
      ["carousel", "主图", "main.jpg"],
      ["carousel", "轮播 #2", "angle.jpg"],
      ["video", "视频", "demo.mp4"]
    ]);

    const details = buildDetailPreviewSlides(sets);
    expect(details.map((s) => [s.sourceKind, s.badge, s.label])).toEqual([
      ["detail", "详情 #1", "detail-1.jpg"]
    ]);
  });

  it("maps SKU entries with channel overrides, usability checks, and gallery SKU override", () => {
    const skus = [
      makeSku({ id: "lsku-1", skuCode: "SKU-BLK", skuName: "黑色", displayName: "Matte Black", channelCode: "SHP-BLK" }),
      makeSku({ id: "lsku-2", skuCode: "SKU-WHT", skuName: "白色" }),
      makeSku({ id: "lsku-3", skuCode: "SKU-RED", skuName: "红色" })
    ];
    const skuItems = [
      makeAssetItem({ id: "si-1", kind: "sku", listingSkuId: "lsku-1", assetName: "black.jpg" }),
      makeAssetItem({ id: "si-3", kind: "sku", listingSkuId: "lsku-3", assetName: "red.jpg", storageStatus: "offline" })
    ];

    const entries = buildSkuPreviewEntries(skus, skuItems);
    expect(entries.map((e) => ({ label: e.label, code: e.code, hasImage: Boolean(e.image), usable: e.imageUsable }))).toEqual([
      { label: "Matte Black", code: "SHP-BLK", hasImage: true, usable: true },
      { label: "白色", code: "SKU-WHT", hasImage: false, usable: false },
      { label: "红色", code: "SKU-RED", hasImage: true, usable: false }
    ]);

    const gallery = buildListingGallerySlides(
      makeAssetSets({
        carousel: [makeAssetItem({ id: "c1", assetName: "main.jpg" })]
      })
    );

    // Selecting a SKU with a bound image overrides the main stage
    const skuOverride = resolveActiveGallerySlide(gallery, 5, entries[0]);
    expect(skuOverride.isSkuOverride).toBe(true);
    expect(skuOverride.galleryIndex).toBe(0);
    expect(skuOverride.slide?.sourceKind).toBe("sku");
    expect(skuOverride.slide?.badge).toBe("SKU · Matte Black");

    // Selecting a SKU without an image falls back to the clamped gallery slide
    const fallback = resolveActiveGallerySlide(gallery, 0, entries[1]);
    expect(fallback.isSkuOverride).toBe(false);
    expect(fallback.slide?.id).toBe("carousel:c1");
  });

  it("resolves live dirty PDP draft, saved draft, and frozen version accurately", () => {
    const pdp = makePdp();

    // Saved draft by default
    const saved = resolvePreviewPdp(pdp, "");
    expect(saved.sourceKind).toBe("draft");
    expect(saved.title).toBe("แว่นตา");
    expect(saved.titleCodePoints).toBe(6);
    expect(saved.isDirtyDraft).toBe(false);

    // Matching live unsaved draft takes precedence over saved draft
    const live = resolvePreviewPdp(pdp, "", {
      listingId: "listing-1",
      language: "en",
      title: "Live A中ก😀",
      fullDescription: "Unsaved edit",
      dirty: true
    });
    expect(live.title).toBe("Live A中ก😀");
    expect(live.titleCodePoints).toBe(9);
    expect(live.fullDescription).toBe("Unsaved edit");
    expect(live.language).toBe("en");
    expect(live.isDirtyDraft).toBe(true);

    // Mismatched listingId live draft is ignored
    const mismatched = resolvePreviewPdp(pdp, "", {
      listingId: "other-listing",
      language: "zh",
      title: "Wrong",
      fullDescription: "Wrong",
      dirty: true
    });
    expect(mismatched.title).toBe("แว่นตา");
    expect(mismatched.isDirtyDraft).toBe(false);

    // Explicit frozen version ignores live draft
    const frozen = resolvePreviewPdp(pdp, "pdp-v1", {
      listingId: "listing-1",
      language: "en",
      title: "Live",
      fullDescription: "Live",
      dirty: true
    });
    expect(frozen.sourceKind).toBe("version");
    expect(frozen.sourceLabel).toBe("历史版本 V1");
    expect(frozen.title).toBe("Sunglasses");
    expect(frozen.fullDescription).toBe("Frozen EN description");
    expect(frozen.isDirtyDraft).toBe(false);
  });

  it("summarizes listing preview counts and unavailable assets", () => {
    const sets = makeAssetSets({
      carousel: [
        makeAssetItem({ id: "c1" }),
        makeAssetItem({ id: "c2", assetDeleted: true })
      ],
      video: [makeAssetItem({ id: "v1", kind: "video", assetType: "video", mimeType: "video/mp4" })],
      detail: [makeAssetItem({ id: "d1", kind: "detail", storageStatus: "offline" })],
      sku: [makeAssetItem({ id: "s1", kind: "sku", listingSkuId: "lsku-1" })]
    });
    const skus = [makeSku({ id: "lsku-1" }), makeSku({ id: "lsku-2" })];

    const summary = summarizeListingPreview(
      { skus },
      sets,
      { title: "Test Title", fullDescription: "   " }
    );
    expect(summary).toEqual({
      carouselCount: 2,
      videoCount: 1,
      detailCount: 1,
      skuTotalCount: 2,
      skuBoundCount: 1,
      missingSkuImageCount: 1,
      hasTitle: true,
      hasDescription: false,
      problemAssetCount: 2
    });
  });
});

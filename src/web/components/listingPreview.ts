import type {
  AssetSetItemRecord,
  ListingAssetSetsResponse,
  ListingDetail,
  ListingPdpResponse,
  ListingSkuRecord
} from "../../shared/types";
import { countCodePoints } from "../utils/format";

export interface PreviewMediaSlide {
  id: string;
  sourceKind: "carousel" | "video" | "sku" | "detail";
  badge: string;
  label: string;
  item: AssetSetItemRecord;
  skuId?: string;
}

export interface SkuPreviewEntry {
  sku: ListingSkuRecord;
  label: string;
  code: string;
  image: AssetSetItemRecord | null;
  imageUsable: boolean;
}

export interface LivePdpDraftPreview {
  listingId: string;
  language: string;
  title: string;
  fullDescription: string;
  dirty: boolean;
}

export interface ResolvedPreviewPdp {
  sourceKind: "draft" | "version";
  sourceLabel: string;
  language: string;
  title: string;
  fullDescription: string;
  titleCodePoints: number;
  isDirtyDraft: boolean;
}

export interface ActiveGalleryResolution {
  slide: PreviewMediaSlide | null;
  isSkuOverride: boolean;
  galleryIndex: number;
}

export interface ListingPreviewSummary {
  carouselCount: number;
  videoCount: number;
  detailCount: number;
  skuTotalCount: number;
  skuBoundCount: number;
  missingSkuImageCount: number;
  hasTitle: boolean;
  hasDescription: boolean;
  problemAssetCount: number;
}

export function isAssetItemUnavailable(item: Pick<AssetSetItemRecord, "assetDeleted" | "storageStatus">): boolean {
  return item.assetDeleted || item.storageStatus === "offline";
}

export function buildListingGallerySlides(assetSets: ListingAssetSetsResponse | null): PreviewMediaSlide[] {
  if (!assetSets) return [];
  const carouselSlides: PreviewMediaSlide[] = assetSets.sets.carousel.items.map((item, index) => ({
    id: `carousel:${item.id}`,
    sourceKind: "carousel",
    badge: index === 0 ? "主图" : `轮播 #${index + 1}`,
    label: item.assetName,
    item
  }));
  const videoItems = assetSets.sets.video.items;
  const videoSlides: PreviewMediaSlide[] = videoItems.map((item, index) => ({
    id: `video:${item.id}`,
    sourceKind: "video",
    badge: videoItems.length === 1 ? "视频" : `视频 #${index + 1}`,
    label: item.assetName,
    item
  }));
  return [...carouselSlides, ...videoSlides];
}

export function buildDetailPreviewSlides(assetSets: ListingAssetSetsResponse | null): PreviewMediaSlide[] {
  if (!assetSets) return [];
  return assetSets.sets.detail.items.map((item, index) => ({
    id: `detail:${item.id}`,
    sourceKind: "detail",
    badge: `详情 #${index + 1}`,
    label: item.assetName,
    item
  }));
}

export function buildSkuPreviewEntries(
  skus: ListingSkuRecord[],
  skuSetItems: AssetSetItemRecord[]
): SkuPreviewEntry[] {
  const itemBySkuId = new Map<string, AssetSetItemRecord>();
  for (const item of skuSetItems) {
    if (item.listingSkuId && !itemBySkuId.has(item.listingSkuId)) {
      itemBySkuId.set(item.listingSkuId, item);
    }
  }
  return skus.map((sku) => {
    const image = itemBySkuId.get(sku.id) ?? null;
    const label = sku.displayName.trim() || sku.skuName;
    const code = sku.channelCode.trim() || sku.skuCode;
    const imageUsable = Boolean(
      image && image.assetType === "image" && !isAssetItemUnavailable(image)
    );
    return { sku, label, code, image, imageUsable };
  });
}

export function resolveActiveGallerySlide(
  gallerySlides: PreviewMediaSlide[],
  requestedIndex: number,
  selectedSkuEntry: SkuPreviewEntry | null
): ActiveGalleryResolution {
  const clampedIndex =
    gallerySlides.length === 0
      ? 0
      : Math.min(Math.max(0, requestedIndex), gallerySlides.length - 1);

  if (selectedSkuEntry?.image) {
    return {
      slide: {
        id: `sku:${selectedSkuEntry.sku.id}:${selectedSkuEntry.image.id}`,
        sourceKind: "sku",
        badge: `SKU · ${selectedSkuEntry.label}`,
        label: selectedSkuEntry.image.assetName,
        item: selectedSkuEntry.image,
        skuId: selectedSkuEntry.sku.id
      },
      isSkuOverride: true,
      galleryIndex: clampedIndex
    };
  }

  return {
    slide: gallerySlides[clampedIndex] ?? null,
    isSkuOverride: false,
    galleryIndex: clampedIndex
  };
}

export function resolvePreviewPdp(
  pdp: ListingPdpResponse | null,
  selectedVersionId: string,
  liveDraft?: LivePdpDraftPreview | null
): ResolvedPreviewPdp {
  if (!pdp) {
    return {
      sourceKind: "draft",
      sourceLabel: "当前草稿",
      language: "",
      title: "",
      fullDescription: "",
      titleCodePoints: 0,
      isDirtyDraft: false
    };
  }

  if (selectedVersionId) {
    const version = pdp.versions.find((item) => item.id === selectedVersionId);
    if (version) {
      return {
        sourceKind: "version",
        sourceLabel: `历史版本 V${version.versionNo}`,
        language: version.language,
        title: version.content.title,
        fullDescription: version.content.fullDescription,
        titleCodePoints: countCodePoints(version.content.title),
        isDirtyDraft: false
      };
    }
  }

  const useLive = Boolean(liveDraft && liveDraft.listingId === pdp.listingId);
  const title = useLive ? liveDraft!.title : pdp.draft.content.title;
  const fullDescription = useLive ? liveDraft!.fullDescription : pdp.draft.content.fullDescription;
  const language = useLive ? liveDraft!.language : pdp.draft.language;
  const isDirtyDraft = useLive ? liveDraft!.dirty : false;

  return {
    sourceKind: "draft",
    sourceLabel: `当前草稿（修订 #${pdp.draft.revision}）`,
    language,
    title,
    fullDescription,
    titleCodePoints: countCodePoints(title),
    isDirtyDraft
  };
}

export function summarizeListingPreview(
  listing: Pick<ListingDetail, "skus">,
  assetSets: ListingAssetSetsResponse | null,
  resolvedPdp: Pick<ResolvedPreviewPdp, "title" | "fullDescription">
): ListingPreviewSummary {
  const carouselItems = assetSets?.sets.carousel.items ?? [];
  const videoItems = assetSets?.sets.video.items ?? [];
  const detailItems = assetSets?.sets.detail.items ?? [];
  const skuItems = assetSets?.sets.sku.items ?? [];

  const skuEntries = buildSkuPreviewEntries(listing.skus, skuItems);
  const skuBoundCount = skuEntries.filter((entry) => entry.image !== null).length;

  const allItems = [...carouselItems, ...videoItems, ...detailItems, ...skuItems];
  const problemAssetCount = allItems.filter(isAssetItemUnavailable).length;

  return {
    carouselCount: carouselItems.length,
    videoCount: videoItems.length,
    detailCount: detailItems.length,
    skuTotalCount: listing.skus.length,
    skuBoundCount,
    missingSkuImageCount: Math.max(0, listing.skus.length - skuBoundCount),
    hasTitle: resolvedPdp.title.trim().length > 0,
    hasDescription: resolvedPdp.fullDescription.trim().length > 0,
    problemAssetCount
  };
}

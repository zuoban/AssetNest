import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Film,
  Images,
  Layers,
  Maximize2,
  Monitor,
  PackageCheck,
  Smartphone,
  X
} from "lucide-react";
import type {
  AssetSetKind,
  DictionariesResponse,
  ListingAssetSetsResponse,
  ListingDetail,
  ListingPdpResponse
} from "../../shared/types";
import { api } from "../api/client";
import { formatAspectRatio, formatBytes, LISTING_STATUS_META } from "../utils/format";
import { productShippingFields, productShippingKeys } from "../utils/productShipping";
import { buildFullPdpText } from "./listingPdp";
import {
  buildDetailPreviewSlides,
  buildListingGallerySlides,
  buildSkuPreviewEntries,
  isAssetItemUnavailable,
  resolveActiveGallerySlide,
  resolvePreviewPdp,
  summarizeListingPreview,
  type LivePdpDraftPreview,
  type PreviewMediaSlide,
  type SkuPreviewEntry
} from "./listingPreview";

interface ListingPreviewPanelProps {
  listing: ListingDetail;
  assetSets: ListingAssetSetsResponse | null;
  pdp: ListingPdpResponse | null;
  livePdpDraft?: LivePdpDraftPreview | null;
  dictionaries: DictionariesResponse | null;
  modalCovered: boolean;
  onJumpToAssets: (kind: AssetSetKind) => void;
  onJumpToSkus: () => void;
  onJumpToPdp: () => void;
  onJumpToRelease: () => void;
  setError: (error: string | null) => void;
}

type PreviewViewport = "mobile" | "desktop";

interface LightboxState {
  slides: PreviewMediaSlide[];
  index: number;
}

export function ListingPreviewPanel({
  listing,
  assetSets,
  pdp,
  livePdpDraft,
  dictionaries,
  modalCovered,
  onJumpToAssets,
  onJumpToSkus,
  onJumpToPdp,
  onJumpToRelease,
  setError
}: ListingPreviewPanelProps) {
  const [viewport, setViewport] = useState<PreviewViewport>("mobile");
  const [selectedPdpVersionId, setSelectedPdpVersionId] = useState("");
  const [galleryIndex, setGalleryIndex] = useState(0);
  const [selectedSkuId, setSelectedSkuId] = useState<string | null>(null);
  const [showDetailMeta, setShowDetailMeta] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const clipboardRequest = useRef(0);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      clipboardRequest.current += 1;
      clearTimeout(clipboardTimer.current);
    };
  }, []);

  const gallerySlides = useMemo(() => buildListingGallerySlides(assetSets), [assetSets]);
  const detailSlides = useMemo(() => buildDetailPreviewSlides(assetSets), [assetSets]);
  const skuEntries = useMemo(
    () => buildSkuPreviewEntries(listing.skus, assetSets?.sets.sku.items ?? []),
    [listing.skus, assetSets]
  );

  const selectedSkuEntry: SkuPreviewEntry | null = useMemo(
    () => (selectedSkuId ? skuEntries.find((entry) => entry.sku.id === selectedSkuId) ?? null : null),
    [selectedSkuId, skuEntries]
  );

  const resolvedGallery = useMemo(
    () => resolveActiveGallerySlide(gallerySlides, galleryIndex, selectedSkuEntry),
    [gallerySlides, galleryIndex, selectedSkuEntry]
  );

  const resolvedPdp = useMemo(
    () => resolvePreviewPdp(pdp, selectedPdpVersionId, livePdpDraft),
    [pdp, selectedPdpVersionId, livePdpDraft]
  );

  const summary = useMemo(
    () => summarizeListingPreview(listing, assetSets, resolvedPdp),
    [listing, assetSets, resolvedPdp]
  );

  const labelOf = (category: "platform" | "market" | "language", code: string): string => {
    const list =
      category === "platform"
        ? dictionaries?.platforms
        : category === "market"
          ? dictionaries?.markets
          : dictionaries?.languages;
    return list?.find((item) => item.code === code)?.label ?? code;
  };

  useEffect(() => {
    if (!lightbox || modalCovered) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setLightbox(null);
      } else if (event.key === "ArrowLeft" && lightbox.index > 0) {
        event.preventDefault();
        setLightbox((prev) => (prev ? { ...prev, index: Math.max(0, prev.index - 1) } : null));
      } else if (event.key === "ArrowRight" && lightbox.index < lightbox.slides.length - 1) {
        event.preventDefault();
        setLightbox((prev) =>
          prev ? { ...prev, index: Math.min(prev.slides.length - 1, prev.index + 1) } : null
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox, modalCovered]);

  const copyToClipboard = async (key: string, text: string) => {
    if (!text) return;
    const request = ++clipboardRequest.current;
    try {
      await navigator.clipboard.writeText(text);
      if (request !== clipboardRequest.current) return;
      clearTimeout(clipboardTimer.current);
      setCopiedKey(key);
      clipboardTimer.current = setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      if (request === clipboardRequest.current) {
        setError("浏览器未授予剪贴板权限，请手动复制");
      }
    }
  };

  const selectGalleryIndex = (nextIndex: number) => {
    setSelectedSkuId(null);
    setGalleryIndex(nextIndex);
  };

  const stepGallery = (delta: number) => {
    if (gallerySlides.length === 0) return;
    setSelectedSkuId(null);
    const base = resolvedGallery.galleryIndex;
    const next = (base + delta + gallerySlides.length) % gallerySlides.length;
    setGalleryIndex(next);
  };

  const openStageLightbox = () => {
    if (!resolvedGallery.slide) return;
    if (resolvedGallery.isSkuOverride) {
      setLightbox({ slides: [resolvedGallery.slide], index: 0 });
      return;
    }
    setLightbox({ slides: gallerySlides, index: resolvedGallery.galleryIndex });
  };

  const shippingEntries = productShippingKeys
    .map((key) => ({
      key,
      label: productShippingFields[key].label,
      unit: productShippingFields[key].unit,
      value: listing.shippingAttributes?.[key] ?? null
    }))
    .filter((entry) => entry.value != null);

  const statusMeta = LISTING_STATUS_META[listing.status];
  const platformLabel = labelOf("platform", listing.platform);
  const marketLabel = labelOf("market", listing.market);
  const languageLabel = labelOf("language", resolvedPdp.language || listing.language);

  const renderGalleryStage = (compact: boolean) => {
    const activeSlide = resolvedGallery.slide;
    const activeItem = activeSlide?.item ?? null;
    const activeUnavailable = activeItem ? isAssetItemUnavailable(activeItem) : false;
    const activeIsVideo = activeItem
      ? activeItem.assetType === "video" || activeItem.mimeType.startsWith("video/")
      : false;

    return (
      <div className="space-y-2.5">
        <div className="relative aspect-square w-full overflow-hidden rounded-xl border border-gray-200 bg-gray-100">
          {!activeSlide || !activeItem ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-gray-500">
              <Images className="h-8 w-8 text-gray-300" />
              <p>尚未配置轮播图或视频</p>
              <button
                type="button"
                onClick={() => onJumpToAssets("carousel")}
                className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100"
              >
                去编排轮播图组
              </button>
            </div>
          ) : activeUnavailable ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 bg-rose-50/60 p-6 text-center text-xs text-rose-700">
              <AlertTriangle className="h-7 w-7 text-rose-500" />
              <div className="font-medium">{activeItem.assetName}</div>
              <p className="text-[11px] text-rose-600">
                {activeItem.assetDeleted ? "该素材已被移入回收站" : "所在存储空间当前离线，无法读取预览"}
              </p>
              <button
                type="button"
                onClick={() => onJumpToAssets(activeItem.kind)}
                className="rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50"
              >
                去处理素材
              </button>
            </div>
          ) : activeIsVideo ? (
            <video
              key={activeSlide.id}
              src={api.contentUrl(activeItem.assetId, activeItem.assetVersionId, true)}
              controls
              playsInline
              className="h-full w-full bg-black object-contain"
            />
          ) : (
            <img
              src={api.contentUrl(activeItem.assetId, activeItem.assetVersionId, true)}
              alt={activeItem.assetName}
              onClick={openStageLightbox}
              className="h-full w-full cursor-zoom-in object-contain"
            />
          )}

          {activeSlide && (
            <div className="pointer-events-none absolute top-2.5 right-2.5 left-2.5 flex items-center justify-between gap-2">
              <span className="rounded-md bg-gray-900/75 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur-xs">
                {activeSlide.badge}
              </span>
              <div className="pointer-events-auto flex items-center gap-1.5">
                {!resolvedGallery.isSkuOverride && gallerySlides.length > 0 && (
                  <span className="rounded-md bg-gray-900/75 px-2 py-0.5 font-mono-tabular text-[11px] text-white backdrop-blur-xs">
                    {resolvedGallery.galleryIndex + 1} / {gallerySlides.length}
                  </span>
                )}
                {!activeUnavailable && (
                  <button
                    type="button"
                    onClick={openStageLightbox}
                    title="查看大图 / 播放"
                    aria-label="放大预览当前媒体"
                    className="rounded-md bg-gray-900/75 p-1 text-white backdrop-blur-xs hover:bg-gray-900"
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}

          {resolvedGallery.isSkuOverride && gallerySlides.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedSkuId(null)}
              className="absolute bottom-2.5 left-2.5 rounded-md bg-gray-900/80 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-xs hover:bg-gray-900"
            >
              返回轮播图
            </button>
          )}

          {gallerySlides.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => stepGallery(-1)}
                aria-label="上一张"
                className="absolute top-1/2 left-2 -translate-y-1/2 rounded-full bg-gray-900/65 p-1.5 text-white hover:bg-gray-900/85"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => stepGallery(1)}
                aria-label="下一张"
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full bg-gray-900/65 p-1.5 text-white hover:bg-gray-900/85"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </>
          )}
        </div>

        {gallerySlides.length > 0 && (
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {gallerySlides.map((slide, idx) => {
              const isCurrent = !resolvedGallery.isSkuOverride && resolvedGallery.galleryIndex === idx;
              const isVideo =
                slide.item.assetType === "video" || slide.item.mimeType.startsWith("video/");
              const unavailable = isAssetItemUnavailable(slide.item);
              return (
                <button
                  key={slide.id}
                  type="button"
                  onClick={() => selectGalleryIndex(idx)}
                  title={`${slide.badge} · ${slide.item.assetName}`}
                  className={`relative shrink-0 overflow-hidden rounded-lg border bg-gray-100 transition ${
                    compact ? "h-12 w-12" : "h-16 w-16"
                  } ${
                    isCurrent
                      ? "border-blue-600 ring-2 ring-blue-500/30"
                      : "border-gray-200 hover:border-gray-400"
                  }`}
                >
                  {unavailable ? (
                    <div className="flex h-full w-full items-center justify-center bg-rose-50 text-rose-500">
                      <AlertTriangle className="h-4 w-4" />
                    </div>
                  ) : isVideo ? (
                    <div className="flex h-full w-full flex-col items-center justify-center bg-slate-900 text-white">
                      <Film className="h-4 w-4" />
                      <span className="mt-0.5 text-[9px]">视频</span>
                    </div>
                  ) : (
                    <img
                      src={api.thumbnailUrl(slide.item.assetId, slide.item.assetVersionId)}
                      alt={slide.item.assetName}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  )}
                  {idx === 0 && slide.sourceKind === "carousel" && (
                    <span className="absolute right-0 bottom-0 left-0 bg-blue-600/85 text-center text-[9px] font-medium text-white">
                      主图
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderTitleAndMeta = (isDesktop: boolean) => (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="rounded border border-blue-200 bg-blue-50 px-2 py-0.5 font-medium text-blue-700">
          {platformLabel} · {marketLabel}
        </span>
        <span className="rounded border border-gray-200 bg-gray-50 px-2 py-0.5 text-gray-700">
          {listing.storeName}
        </span>
        <span className="rounded border border-gray-200 bg-gray-50 px-2 py-0.5 font-mono-tabular text-gray-600">
          {languageLabel}
        </span>
        <span className={`rounded border px-2 py-0.5 font-medium ${statusMeta.className}`}>
          {statusMeta.label}
        </span>
        {resolvedPdp.isDirtyDraft && (
          <span className="rounded border border-amber-200 bg-amber-50 px-2 py-0.5 font-medium text-amber-800">
            实时预览（未保存草稿）
          </span>
        )}
      </div>

      {resolvedPdp.title.trim() ? (
        <div className="space-y-1.5">
          <h2
            className={`break-words font-semibold text-gray-900 ${
              isDesktop ? "text-lg leading-snug" : "text-[15px] leading-snug"
            }`}
          >
            {resolvedPdp.title}
          </h2>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
              <span>SPU: {listing.productSpu}</span>
              <span>·</span>
              <span>{resolvedPdp.titleCodePoints} 字符</span>
              <span>·</span>
              <span>{resolvedPdp.sourceLabel}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void copyToClipboard("title", resolvedPdp.title)}
                className="inline-flex items-center gap-1 text-blue-600 hover:underline"
              >
                {copiedKey === "title" ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                {copiedKey === "title" ? "已复制标题" : "复制标题"}
              </button>
              {isDesktop && (
                <button
                  type="button"
                  onClick={() =>
                    void copyToClipboard(
                      "full",
                      buildFullPdpText({
                        title: resolvedPdp.title,
                        fullDescription: resolvedPdp.fullDescription
                      })
                    )
                  }
                  className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                >
                  {copiedKey === "full" ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                  {copiedKey === "full" ? "已复制整套" : "复制标题+描述"}
                </button>
              )}
              {listing.externalUrl && (
                <a
                  href={listing.externalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 text-gray-600 hover:text-gray-900 hover:underline"
                >
                  外部链接
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-amber-300 bg-amber-50/50 px-3 py-2.5 text-xs text-amber-800">
          <span>尚未填写商品标题</span>
          <button
            type="button"
            onClick={onJumpToPdp}
            className="shrink-0 font-medium text-blue-700 hover:underline"
          >
            去填写文案
          </button>
        </div>
      )}
    </div>
  );

  const renderSkuSelector = () => (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-gray-900">
          规格 / SKU ({skuEntries.length})
        </span>
        {selectedSkuEntry ? (
          <span className="font-mono-tabular text-[11px] text-gray-500">
            已选：{selectedSkuEntry.label} ({selectedSkuEntry.code})
          </span>
        ) : (
          <span className="text-[11px] text-gray-400">点击规格可预览对应 SKU 图</span>
        )}
      </div>

      {skuEntries.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-gray-200 bg-gray-50 px-3 py-2.5 text-xs text-gray-500">
          <span>当前上架链接尚未绑定任何 SKU</span>
          <button
            type="button"
            onClick={onJumpToSkus}
            className="shrink-0 font-medium text-blue-600 hover:underline"
          >
            去绑定 SKU
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {skuEntries.map((entry) => {
              const isSelected = selectedSkuEntry?.sku.id === entry.sku.id;
              return (
                <button
                  key={entry.sku.id}
                  type="button"
                  onClick={() =>
                    setSelectedSkuId((current) => (current === entry.sku.id ? null : entry.sku.id))
                  }
                  className={`inline-flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs transition ${
                    isSelected
                      ? "border-blue-600 bg-blue-50 text-blue-800 ring-1 ring-blue-500/30"
                      : "border-gray-200 bg-white text-gray-800 hover:border-gray-300 hover:bg-gray-50"
                  }`}
                >
                  {entry.image && entry.imageUsable ? (
                    <img
                      src={api.thumbnailUrl(entry.image.assetId, entry.image.assetVersionId)}
                      alt={entry.label}
                      className="h-7 w-7 shrink-0 rounded border border-gray-200 object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-dashed border-gray-300 bg-gray-50 text-[10px] text-gray-400"
                      title={entry.image ? "SKU 图不可用" : "未绑定 SKU 图"}
                    >
                      {entry.image ? <AlertTriangle className="h-3.5 w-3.5 text-rose-500" /> : "无图"}
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{entry.label}</span>
                    <span className="block truncate font-mono-tabular text-[10px] text-gray-500">
                      {entry.code}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {selectedSkuEntry && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-[11px] text-gray-600">
              <div className="flex flex-wrap items-center gap-1.5">
                {Object.entries(selectedSkuEntry.sku.skuAttributes).length > 0 ? (
                  Object.entries(selectedSkuEntry.sku.skuAttributes).map(([k, v]) => (
                    <span key={k} className="rounded bg-white px-1.5 py-0.5 border border-gray-200 text-gray-700">
                      {k}: {v}
                    </span>
                  ))
                ) : (
                  <span>SKU 编码：{selectedSkuEntry.sku.skuCode}</span>
                )}
              </div>
              {!selectedSkuEntry.image && (
                <button
                  type="button"
                  onClick={() => onJumpToAssets("sku")}
                  className="font-medium text-amber-700 hover:underline"
                >
                  未绑定 SKU 图 · 去绑定
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );

  const renderShippingSummary = () => {
    if (shippingEntries.length === 0) return null;
    return (
      <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
        <div className="mb-1.5 text-[11px] font-semibold text-gray-700">商品包裹规格</div>
        <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          {shippingEntries.map((entry) => (
            <div key={entry.key}>
              <dt className="text-[11px] text-gray-500">{entry.label}</dt>
              <dd className="font-mono-tabular font-medium text-gray-900">
                {entry.value} {entry.unit}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    );
  };

  const renderDescriptionSection = () => (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-gray-900">商品描述</h3>
        {resolvedPdp.fullDescription.trim() && (
          <button
            type="button"
            onClick={() => void copyToClipboard("desc", resolvedPdp.fullDescription)}
            className="inline-flex items-center gap-1 text-[11px] text-blue-600 hover:underline"
          >
            {copiedKey === "desc" ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copiedKey === "desc" ? "已复制" : "复制长描述"}
          </button>
        )}
      </div>
      {resolvedPdp.fullDescription.trim() ? (
        <div className="whitespace-pre-wrap break-words rounded-lg bg-gray-50/80 p-3.5 text-[13px] leading-relaxed text-gray-800">
          {resolvedPdp.fullDescription}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-gray-200 bg-gray-50 px-3 py-3 text-xs text-gray-500">
          <span>尚未填写商品长描述</span>
          <button
            type="button"
            onClick={onJumpToPdp}
            className="shrink-0 font-medium text-blue-600 hover:underline"
          >
            去编辑长描述
          </button>
        </div>
      )}
    </div>
  );

  const renderDetailImagesSection = (centeredDesktop: boolean) => (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-gray-900">
          商品详情图 ({detailSlides.length} 张)
        </h3>
        {detailSlides.length > 0 && (
          <button
            type="button"
            onClick={() => onJumpToAssets("detail")}
            className="text-[11px] text-blue-600 hover:underline"
          >
            调整顺序
          </button>
        )}
      </div>

      {detailSlides.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-gray-200 bg-gray-50 px-3 py-4 text-xs text-gray-500">
          <span>尚未配置详情图组</span>
          <button
            type="button"
            onClick={() => onJumpToAssets("detail")}
            className="shrink-0 font-medium text-blue-600 hover:underline"
          >
            去添加详情图
          </button>
        </div>
      ) : (
        <div
          className={`overflow-hidden rounded-xl border border-gray-200 bg-white ${
            centeredDesktop ? "mx-auto max-w-2xl" : ""
          }`}
        >
          {detailSlides.map((slide, idx) => {
            const unavailable = isAssetItemUnavailable(slide.item);
            return (
              <div key={slide.id} className="relative">
                {showDetailMeta && (
                  <div className="flex items-center justify-between gap-2 border-b border-gray-100 bg-gray-50 px-2.5 py-1 font-mono-tabular text-[10px] text-gray-600">
                    <span className="truncate">
                      #{idx + 1} · {slide.item.assetName} (V{slide.item.versionNo})
                    </span>
                    <span className="shrink-0">
                      {slide.item.width && slide.item.height
                        ? `${slide.item.width}×${slide.item.height}`
                        : "—"}
                    </span>
                  </div>
                )}
                {unavailable ? (
                  <div className="flex items-center justify-between gap-2 border-b border-rose-100 bg-rose-50 px-3 py-4 text-xs text-rose-700">
                    <span className="flex items-center gap-1.5">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      #{idx + 1} {slide.item.assetName}（
                      {slide.item.assetDeleted ? "已移入回收站" : "存储离线"}）
                    </span>
                    <button
                      type="button"
                      onClick={() => onJumpToAssets("detail")}
                      className="shrink-0 font-medium underline"
                    >
                      去修正
                    </button>
                  </div>
                ) : (
                  <img
                    src={api.contentUrl(slide.item.assetId, slide.item.assetVersionId, true)}
                    alt={`${slide.badge} ${slide.item.assetName}`}
                    onClick={() => setLightbox({ slides: detailSlides, index: idx })}
                    className="block w-full cursor-zoom-in"
                    loading="lazy"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const activeLightboxSlide = lightbox ? lightbox.slides[lightbox.index] ?? null : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-0.5">
            <button
              type="button"
              onClick={() => setViewport("mobile")}
              aria-pressed={viewport === "mobile"}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                viewport === "mobile"
                  ? "bg-white text-blue-700 shadow-xs"
                  : "text-gray-600 hover:text-gray-900"
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
              手机端 (390px)
            </button>
            <button
              type="button"
              onClick={() => setViewport("desktop")}
              aria-pressed={viewport === "desktop"}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                viewport === "desktop"
                  ? "bg-white text-blue-700 shadow-xs"
                  : "text-gray-600 hover:text-gray-900"
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              桌面端
            </button>
          </div>

          {pdp && (
            <label className="inline-flex items-center gap-1.5 text-gray-600">
              <span className="shrink-0">文案来源：</span>
              <select
                value={selectedPdpVersionId}
                onChange={(e) => setSelectedPdpVersionId(e.target.value)}
                className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-800"
              >
                <option value="">
                  当前草稿（修订 #{pdp.draft.revision}
                  {livePdpDraft?.listingId === pdp.listingId && livePdpDraft.dirty ? " · 未保存" : ""}）
                </option>
                {pdp.versions.map((ver) => (
                  <option key={ver.id} value={ver.id}>
                    历史版本 V{ver.versionNo}
                    {ver.note ? ` · ${ver.note}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}

          {detailSlides.length > 0 && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-gray-600">
              <input
                type="checkbox"
                checked={showDetailMeta}
                onChange={(e) => setShowDetailMeta(e.target.checked)}
                className="rounded border-gray-300 text-blue-600"
              />
              显示详情图序号与尺寸
            </label>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onJumpToAssets("carousel")}
            className="rounded-md border border-gray-200 bg-gray-50 px-2 py-1 font-mono-tabular text-[11px] text-gray-700 hover:bg-gray-100"
          >
            轮播 {summary.carouselCount}
            {summary.videoCount > 0 ? ` · 视频 ${summary.videoCount}` : ""}
          </button>
          <button
            type="button"
            onClick={() => onJumpToAssets("sku")}
            className={`rounded-md border px-2 py-1 font-mono-tabular text-[11px] ${
              summary.missingSkuImageCount > 0
                ? "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
                : "border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100"
            }`}
          >
            SKU图 {summary.skuBoundCount}/{summary.skuTotalCount}
          </button>
          <button
            type="button"
            onClick={() => onJumpToAssets("detail")}
            className="rounded-md border border-gray-200 bg-gray-50 px-2 py-1 font-mono-tabular text-[11px] text-gray-700 hover:bg-gray-100"
          >
            详情 {summary.detailCount}
          </button>
          <button
            type="button"
            onClick={onJumpToPdp}
            className={`rounded-md border px-2 py-1 text-[11px] ${
              summary.hasTitle && summary.hasDescription
                ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                : "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
            }`}
          >
            文案 {summary.hasTitle && summary.hasDescription ? "已填写" : "待完善"}
          </button>
          {summary.problemAssetCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700">
              <AlertTriangle className="h-3 w-3" />
              {summary.problemAssetCount} 项异常素材
            </span>
          )}
          <button
            type="button"
            onClick={onJumpToRelease}
            className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700"
          >
            <PackageCheck className="h-3.5 w-3.5" />
            去检查发布
          </button>
        </div>
      </div>

      {viewport === "mobile" ? (
        <div className="flex justify-center rounded-2xl border border-gray-200 bg-gray-100/80 px-4 py-6">
          <div className="w-full max-w-[390px] overflow-hidden rounded-[28px] border-[6px] border-gray-900 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-gray-100 bg-gray-900 px-4 py-2 text-[11px] text-white">
              <span className="truncate font-medium">
                {platformLabel} · {marketLabel}
              </span>
              <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-[10px] text-gray-100">
                商品页模拟预览
              </span>
            </div>

            <div className="divide-y divide-gray-100">
              <div className="p-3">{renderGalleryStage(true)}</div>
              <div className="p-3.5">{renderTitleAndMeta(false)}</div>
              <div className="p-3.5">{renderSkuSelector()}</div>
              {shippingEntries.length > 0 && (
                <div className="p-3.5">{renderShippingSummary()}</div>
              )}
              <div className="p-3.5">{renderDescriptionSection()}</div>
              <div className="p-3.5">{renderDetailImagesSection(false)}</div>
            </div>
          </div>
        </div>
      ) : (
        <div className="mx-auto max-w-5xl overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-5 py-2.5 text-xs text-gray-600">
            <div className="flex items-center gap-2">
              <Layers className="h-3.5 w-3.5 text-blue-600" />
              <span className="font-medium text-gray-900">{listing.storeName}</span>
              <span className="text-gray-400">/</span>
              <span>{listing.displayName}</span>
            </div>
            <span className="rounded bg-gray-200/80 px-2 py-0.5 text-[11px] text-gray-700">
              商品页模拟预览（仅展示当前链接真实素材与文案）
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 p-6 lg:grid-cols-12">
            <div className="lg:col-span-5">{renderGalleryStage(false)}</div>
            <div className="space-y-5 lg:col-span-7">
              {renderTitleAndMeta(true)}
              <div className="border-t border-gray-100 pt-4">{renderSkuSelector()}</div>
              {renderShippingSummary()}
            </div>
          </div>

          <div className="space-y-6 border-t border-gray-200 p-6">
            {renderDescriptionSection()}
            <div className="border-t border-gray-100 pt-6">
              {renderDetailImagesSection(true)}
            </div>
          </div>
        </div>
      )}

      {lightbox && activeLightboxSlide && !modalCovered && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`预览 ${activeLightboxSlide.item.assetName}`}
          className="fixed inset-0 z-50 flex flex-col bg-slate-950/95 text-white"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightbox(null);
          }}
        >
          <header className="flex h-14 shrink-0 items-center justify-between border-b border-white/10 px-4">
            <div className="flex min-w-0 items-center gap-2.5 text-xs">
              <span className="rounded bg-white/15 px-2 py-0.5 font-medium">
                {activeLightboxSlide.badge}
              </span>
              <span className="truncate text-sm font-medium">
                {activeLightboxSlide.item.assetName}
              </span>
              <span className="shrink-0 font-mono-tabular text-slate-400">
                V{activeLightboxSlide.item.versionNo}
              </span>
              {lightbox.slides.length > 1 && (
                <span className="shrink-0 font-mono-tabular text-slate-400">
                  {lightbox.index + 1} / {lightbox.slides.length}
                </span>
              )}
              <span className="hidden shrink-0 font-mono-tabular text-slate-400 sm:inline">
                {activeLightboxSlide.item.width && activeLightboxSlide.item.height
                  ? `${activeLightboxSlide.item.width}×${activeLightboxSlide.item.height} (${formatAspectRatio(activeLightboxSlide.item.width, activeLightboxSlide.item.height)})`
                  : activeLightboxSlide.item.mimeType}{" "}
                · {formatBytes(activeLightboxSlide.item.sizeBytes)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <a
                href={api.contentUrl(
                  activeLightboxSlide.item.assetId,
                  activeLightboxSlide.item.assetVersionId,
                  false
                )}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                <Download className="h-3.5 w-3.5" />
                下载原文件
              </a>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                aria-label="关闭大图预览"
                className="rounded-md bg-white/10 p-1.5 hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          <div
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) setLightbox(null);
            }}
          >
            {lightbox.index > 0 && (
              <button
                type="button"
                onClick={() =>
                  setLightbox((prev) => (prev ? { ...prev, index: Math.max(0, prev.index - 1) } : null))
                }
                aria-label="上一张"
                className="fixed top-1/2 left-4 z-10 -translate-y-1/2 rounded-full bg-white/10 p-2.5 text-white hover:bg-white/25"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            )}

            {activeLightboxSlide.item.assetType === "video" ||
            activeLightboxSlide.item.mimeType.startsWith("video/") ? (
              <video
                key={activeLightboxSlide.id}
                src={api.contentUrl(
                  activeLightboxSlide.item.assetId,
                  activeLightboxSlide.item.assetVersionId,
                  true
                )}
                controls
                autoPlay
                className="max-h-full max-w-full rounded-lg bg-black shadow-2xl"
              />
            ) : (
              <img
                src={api.contentUrl(
                  activeLightboxSlide.item.assetId,
                  activeLightboxSlide.item.assetVersionId,
                  true
                )}
                alt={activeLightboxSlide.item.assetName}
                className="max-h-full max-w-full rounded object-contain"
              />
            )}

            {lightbox.index < lightbox.slides.length - 1 && (
              <button
                type="button"
                onClick={() =>
                  setLightbox((prev) =>
                    prev ? { ...prev, index: Math.min(prev.slides.length - 1, prev.index + 1) } : null
                  )
                }
                aria-label="下一张"
                className="fixed top-1/2 right-4 z-10 -translate-y-1/2 rounded-full bg-white/10 p-2.5 text-white hover:bg-white/25"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

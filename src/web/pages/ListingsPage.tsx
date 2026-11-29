import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  Copy,
  Images,
  Info,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X
} from "lucide-react";
import type {
  DictionariesResponse,
  ListingStatus,
  ListingSummary,
  ProductSummary,
  StoreRecord
} from "../../shared/types";
import { api } from "../api/client";
import { ConfirmDialog, type ConfirmDialogState } from "../components/ConfirmDialog";
import { LatestRequestController } from "../utils/asyncControl";
import { formatDateTime, LISTING_STATUS_META } from "../utils/format";

const PRODUCT_PAGE_SIZE = 100;
const PRODUCT_SEARCH_DEBOUNCE_MS = 300;
const EMPTY_PRODUCTS: ProductSummary[] = [];

type ProductSearchResult = { status: "loading" | "error" } | { status: "success"; items: ProductSummary[] };

function productOptionLabel(product: ProductSummary) {
  return `${product.spu} · ${product.nameZh}`;
}

function useProductSearch(enabled: boolean) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<ProductSearchResult>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [request] = useState(() => new LatestRequestController());
  const searchQuery = query.trim();

  const changeQuery = (value: string) => {
    setQuery(value);
    if (value.trim() === searchQuery) return;
    request.abort();
    setResult({ status: "loading" });
  };

  const reset = useCallback(() => {
    request.abort();
    setQuery("");
    setResult({ status: "loading" });
  }, [request]);

  const retry = () => {
    setResult({ status: "loading" });
    setAttempt((previous) => previous + 1);
  };

  useEffect(() => {
    if (!enabled || !searchQuery) return;
    const { id, signal } = request.next();
    const timer = window.setTimeout(() => {
      if (!request.isCurrent(id)) return;
      void api.listProducts({ q: searchQuery, page: 1, pageSize: PRODUCT_PAGE_SIZE }, { signal }).then(({ items }) => {
        if (request.isCurrent(id)) setResult({ status: "success", items });
      }).catch(() => {
        if (request.isCurrent(id)) setResult({ status: "error" });
      }).finally(() => request.finish(id));
    }, PRODUCT_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [attempt, enabled, request, searchQuery]);

  return {
    query,
    changeQuery,
    reset,
    retry,
    isSearching: Boolean(searchQuery),
    status: result.status,
    matches: result.status === "success" ? result.items : EMPTY_PRODUCTS
  };
}

function parseListingStatusParam(raw: string | null): "" | ListingStatus {
  if (raw === "draft" || raw === "ready" || raw === "published" || raw === "archived") {
    return raw;
  }
  return "";
}

export function ListingsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const pendingSearchParamUpdate = useRef<string | null>(null);

  const replaceSearchParams = useCallback((params: URLSearchParams) => {
    pendingSearchParamUpdate.current = params.toString();
    setSearchParams(params, { replace: true });
  }, [setSearchParams]);

  const [listLoadStatus, setListLoadStatus] = useState<"loading" | "refreshing" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [listings, setListings] = useState<ListingSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 24;

  const [stores, setStores] = useState<StoreRecord[]>([]);
  const [storesLoaded, setStoresLoaded] = useState(false);
  const [products, setProducts] = useState<ProductSummary[]>([]);
  const [dictionaries, setDictionaries] = useState<DictionariesResponse | null>(null);
  const [metaStatus, setMetaStatus] = useState<"loading" | "success" | "error">("loading");
  const [metaRequest] = useState(() => new LatestRequestController());
  const [listingsRequest] = useState(() => new LatestRequestController());
  const reloadListingsRef = useRef<(() => Promise<void>) | null>(null);

  // Filters
  const [q, setQ] = useState(searchParams.get("q") ?? "");
  const [productIdFilter, setProductIdFilter] = useState(searchParams.get("productId") ?? "");
  const [storeIdFilter, setStoreIdFilter] = useState(searchParams.get("storeId") ?? "");
  const [platformFilter, setPlatformFilter] = useState(searchParams.get("platform") ?? "");
  const [marketFilter, setMarketFilter] = useState(searchParams.get("market") ?? "");
  const [statusFilter, setStatusFilter] = useState<"" | ListingStatus>(() =>
    parseListingStatusParam(searchParams.get("status"))
  );

  const productFilterSearch = useProductSearch(true);
  const filterProductMatches = productFilterSearch.matches;
  const filterProductOptions = productFilterSearch.isSearching ? filterProductMatches : products;
  const [resolvedFilterProducts, setResolvedFilterProducts] = useState(() => new Map<string, ProductSummary>());
  const rememberFilterProduct = useCallback((product: ProductSummary) => {
    setResolvedFilterProducts((previous) => new Map(previous).set(product.id, product));
  }, []);
  const findKnownFilterProduct = useCallback((id: string) =>
    products.find((product) => product.id === id) ?? resolvedFilterProducts.get(id),
  [products, resolvedFilterProducts]);
  const filterProductMatch = filterProductMatches.find((product) => product.id === productIdFilter);
  const selectedFilterProduct = findKnownFilterProduct(productIdFilter) ?? filterProductMatch;
  const selectedFilterProductLabel = selectedFilterProduct
    ? productOptionLabel(selectedFilterProduct)
    : productIdFilter ? `商品 ID：${productIdFilter}` : undefined;
  const unresolvedFilterProductId = metaStatus !== "loading" && !selectedFilterProduct ? productIdFilter : "";

  const handleProductFilterChange = (id: string) => {
    const product = filterProductOptions.find((option) => option.id === id);
    if (product) rememberFilterProduct(product);
    setProductIdFilter(id);
    setPage(1);

    if (id === (searchParams.get("productId") ?? "")) return;
    const nextParams = new URLSearchParams(searchParams);
    if (id) nextParams.set("productId", id);
    else nextParams.delete("productId");
    if (nextParams.get("action") === "new") {
      if (storeIdFilter) nextParams.set("storeId", storeIdFilter);
      else nextParams.delete("storeId");
    }
    replaceSearchParams(nextParams);
  };

  // Create Listing Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newProduct, setNewProduct] = useState<ProductSummary | null>(null);
  const createProductSearch = useProductSearch(createOpen);
  const { reset: resetCreateProductSearch } = createProductSearch;
  const [createProductLookupStatus, setCreateProductLookupStatus] = useState<"idle" | "loading" | "error">("idle");
  const [createProductLookupRequest] = useState(() => new LatestRequestController());
  const [newStoreId, setNewStoreId] = useState("");
  const [customDisplayName, setCustomDisplayName] = useState<string | null>(null);
  const newStore = stores.find((store) => store.id === newStoreId);
  const newDisplayName = customDisplayName ?? (newProduct && newStore ? `${newProduct.nameZh} · ${newStore.name}` : "");
  const [newLanguage, setNewLanguage] = useState("");
  const [newExternalId, setNewExternalId] = useState("");
  const [newExternalUrl, setNewExternalUrl] = useState("");
  const [newStatus, setNewStatus] = useState<ListingStatus>("draft");
  const [newNotes, setNewNotes] = useState("");
  const [creating, setCreating] = useState(false);

  // Duplicate Modal
  const [dupTarget, setDupTarget] = useState<ListingSummary | null>(null);
  const [dupStoreId, setDupStoreId] = useState("");
  const [dupDisplayName, setDupDisplayName] = useState("");
  const [dupLanguage, setDupLanguage] = useState("");
  const [duplicating, setDuplicating] = useState(false);

  const loadMeta = useCallback(async () => {
    if (metaRequest.isInFlight()) return;
    const { id, signal } = metaRequest.next();
    setMetaStatus("loading");
    try {
      const results = await Promise.allSettled([
        api.listStores({}, { signal }).then(({ items }) => {
          if (!metaRequest.isCurrent(id)) return;
          setStores(items);
          setStoresLoaded(true);
          setDupStoreId((storeId) => items.some((store) => store.id === storeId) ? storeId : "");
        }),
        api.listProducts({ page: 1, pageSize: PRODUCT_PAGE_SIZE }, { signal }).then(({ items }) => {
          if (metaRequest.isCurrent(id)) setProducts(items);
        }),
        api.getDictionaries({}, { signal }).then((result) => {
          if (metaRequest.isCurrent(id)) setDictionaries(result);
        })
      ]);
      if (metaRequest.isCurrent(id)) {
        setMetaStatus(results.every(({ status }) => status === "fulfilled") ? "success" : "error");
      }
    } finally {
      metaRequest.finish(id);
    }
  }, [metaRequest]);

  const loadListings = useCallback(async (keepVisible = false) => {
    const { id, signal } = listingsRequest.next();
    setListLoadStatus(keepVisible ? "refreshing" : "loading");
    setError(null);
    try {
      const res = await api.listListings({
        q: q.trim() || undefined,
        productId: productIdFilter || undefined,
        storeId: storeIdFilter || undefined,
        platform: platformFilter || undefined,
        market: marketFilter || undefined,
        status: statusFilter || undefined,
        page,
        pageSize
      }, { signal });
      if (!listingsRequest.isCurrent(id)) return;
      setListings(res.items);
      setTotal(res.total);
    } catch (err) {
      if (!listingsRequest.isCurrent(id)) return;
      setError(err instanceof Error ? err.message : "加载上架链接失败");
    } finally {
      listingsRequest.finish(id);
      if (listingsRequest.isCurrent(id)) setListLoadStatus("idle");
    }
  }, [listingsRequest, q, productIdFilter, storeIdFilter, platformFilter, marketFilter, statusFilter, page]);

  useEffect(() => {
    void loadMeta();
    return () => metaRequest.abort();
  }, [loadMeta, metaRequest]);

  useEffect(() => {
    reloadListingsRef.current = loadListings;
    void loadListings();
    return () => {
      reloadListingsRef.current = null;
      listingsRequest.abort();
    };
  }, [loadListings, listingsRequest]);

  useEffect(() => {
    if (filterProductMatch) {
      rememberFilterProduct(filterProductMatch);
      return;
    }
    if (!unresolvedFilterProductId) return;
    const controller = new AbortController();
    void api.getProduct(encodeURIComponent(unresolvedFilterProductId), { signal: controller.signal }).then((product) => {
      if (!controller.signal.aborted && product.id === unresolvedFilterProductId) {
        rememberFilterProduct(product);
      }
    }).catch(() => {
      // Keep the selected ID visible if its label cannot be loaded.
    });
    return () => controller.abort();
  }, [filterProductMatch, rememberFilterProduct, unresolvedFilterProductId]);

  const handleRefresh = () => {
    if (listingsRequest.isInFlight() || metaRequest.isInFlight()) return;
    void loadListings(true);
    void loadMeta();
  };

  const labelOf = (category: "platform" | "market" | "language", code: string): string => {
    const list =
      category === "platform"
        ? dictionaries?.platforms
        : category === "market"
          ? dictionaries?.markets
          : dictionaries?.languages;
    return list?.find((d) => d.code === code)?.label ?? code;
  };

  const missingCreateOptions = [
    products.length === 0 ? "商品" : "",
    stores.length === 0 ? "店铺" : ""
  ].filter(Boolean).join("和");
  const createBlockedReason = metaStatus === "loading"
    ? "正在加载上架选项…"
    : metaStatus === "error"
      ? "上架选项加载失败，请重试"
      : missingCreateOptions
        ? `请先创建${missingCreateOptions}`
        : "";

  const closeCreateModal = useCallback(() => {
    resetCreateProductSearch();
    createProductLookupRequest.abort();
    setCreateOpen(false);
  }, [createProductLookupRequest, resetCreateProductSearch]);

  useLayoutEffect(() => () => {
    createProductLookupRequest.abort();
  }, [createProductLookupRequest]);

  const openCreateModal = useCallback((preferredProductId: string, preferredStoreId: string) => {
    resetCreateProductSearch();
    setCreateProductLookupStatus("idle");

    // Cached filter labels can outlive a product rename. Load current details before creating.
    const selectedProduct = preferredProductId
      ? products.find((product) => product.id === preferredProductId)
      : products[0];
    const selectedStore = preferredStoreId
      ? stores.find((s) => s.id === preferredStoreId)
      : stores.find((s) => s.status === "active") ?? stores[0];
    setNewProduct(selectedProduct ?? null);
    setNewStoreId(selectedStore?.id ?? "");
    setCustomDisplayName(null);
    setNewLanguage(selectedStore?.defaultLanguage ?? "en");
    setNewExternalId("");
    setNewExternalUrl("");
    setNewStatus("draft");
    setNewNotes("");
    setCreateOpen(true);

    if (!preferredProductId || selectedProduct) return;
    const { id, signal } = createProductLookupRequest.next();
    setCreateProductLookupStatus("loading");
    void api.getProduct(encodeURIComponent(preferredProductId), { signal }).then((product) => {
      if (!createProductLookupRequest.isCurrent(id)) return;
      setNewProduct(product);
      rememberFilterProduct(product);
      setCustomDisplayName((name) => name?.trim() ? name : null);
      setCreateProductLookupStatus("idle");
    }).catch(() => {
      if (createProductLookupRequest.isCurrent(id)) setCreateProductLookupStatus("error");
    }).finally(() => createProductLookupRequest.finish(id));
  }, [createProductLookupRequest, products, rememberFilterProduct, resetCreateProductSearch, stores]);

  const autoCreateRequested = searchParams.get("action") === "new";
  const hasFilterParams =
    searchParams.has("q") ||
    searchParams.has("productId") ||
    searchParams.has("storeId") ||
    searchParams.has("platform") ||
    searchParams.has("market") ||
    searchParams.has("status");

  useEffect(() => {
    const pendingUpdate = pendingSearchParamUpdate.current;
    pendingSearchParamUpdate.current = null;
    if (pendingUpdate === searchParams.toString()) return;
    if (autoCreateRequested && !hasFilterParams) return;

    setQ(searchParams.get("q") ?? "");
    setProductIdFilter(searchParams.get("productId") ?? "");
    setStoreIdFilter(searchParams.get("storeId") ?? "");
    setPlatformFilter(searchParams.get("platform") ?? "");
    setMarketFilter(searchParams.get("market") ?? "");
    setStatusFilter(parseListingStatusParam(searchParams.get("status")));
    setPage(1);
  }, [searchParams, location.key, autoCreateRequested, hasFilterParams]);

  useEffect(() => {
    if (!autoCreateRequested) return;
    if (!createOpen) {
      if (createBlockedReason || dupTarget || confirmDialog) return;
      openCreateModal(
        hasFilterParams ? searchParams.get("productId") ?? "" : productIdFilter,
        hasFilterParams ? searchParams.get("storeId") ?? "" : storeIdFilter
      );
    }
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("action");
    if (!hasFilterParams && productIdFilter) nextParams.set("productId", productIdFilter);
    replaceSearchParams(nextParams);
  }, [
    autoCreateRequested, createBlockedReason, createOpen, dupTarget, confirmDialog,
    hasFilterParams, openCreateModal, productIdFilter, replaceSearchParams, searchParams, storeIdFilter
  ]);

  useEffect(() => {
    if (!createOpen && !dupTarget) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (dupTarget && !duplicating) {
        setDupTarget(null);
      } else if (createOpen && !creating) {
        closeCreateModal();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeCreateModal, createOpen, creating, dupTarget, duplicating]);

  const createProductCandidates = createProductSearch.isSearching ? createProductSearch.matches : products;
  const createProductOptions = newProduct && !createProductCandidates.some((product) => product.id === newProduct.id)
    ? [newProduct, ...createProductCandidates]
    : createProductCandidates;
  const newProductId = newProduct?.id ?? "";

  const handleCreateProductChange = (productId: string) => {
    createProductLookupRequest.abort();
    setCreateProductLookupStatus("idle");
    setNewProduct(createProductOptions.find((product) => product.id === productId) ?? null);
    if (!customDisplayName?.trim()) setCustomDisplayName(null);
  };

  const handleStoreChangeInCreate = (storeId: string) => {
    setNewStoreId(storeId);
    const store = stores.find((item) => item.id === storeId);
    if (store) {
      setNewLanguage(store.defaultLanguage);
      if (!customDisplayName?.trim()) setCustomDisplayName(null);
    }
  };

  const handleCreateListing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProductId || !newStoreId || !newDisplayName.trim()) {
      setError("请选择商品、店铺并填写上架展示名称");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const created = await api.createListing({
        productId: newProductId,
        storeId: newStoreId,
        displayName: newDisplayName.trim(),
        language: newLanguage || undefined,
        externalId: newExternalId.trim() || null,
        externalUrl: newExternalUrl.trim() || null,
        status: newStatus,
        notes: newNotes.trim()
      });
      closeCreateModal();
      navigate(`/listings/${created.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建上架链接失败");
    } finally {
      setCreating(false);
    }
  };

  const openDuplicateModal = (item: ListingSummary) => {
    setDupTarget(item);
    setDupStoreId(!storesLoaded || stores.some((store) => store.id === item.storeId) ? item.storeId : "");
    setDupDisplayName(`${item.displayName} (副本)`);
    setDupLanguage(item.language);
  };

  const handleDuplicateListing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dupTarget || !dupStoreId) return;
    setDuplicating(true);
    setError(null);
    setNotice(null);
    try {
      const duplicated = await api.duplicateListing(dupTarget.id, {
        storeId: dupStoreId,
        displayName: dupDisplayName.trim() || undefined,
        language: dupLanguage || undefined
      });
      setDupTarget(null);
      setNotice(`已复制为独立草稿「${duplicated.displayName}」`);
      await reloadListingsRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "复制上架链接失败");
    } finally {
      setDuplicating(false);
    }
  };

  const handleDeleteListing = (item: ListingSummary) => {
    setConfirmDialog({
      title: "移入回收站",
      description: `确认将上架链接「${item.displayName}」移入回收站吗？移入后可在回收站恢复。`,
      confirmLabel: "移入回收站",
      tone: "danger",
      onConfirm: async () => {
        setConfirmBusy(true);
        setError(null);
        setNotice(null);
        try {
          await api.deleteListing(item.id);
          setConfirmDialog(null);
          setNotice(`已将「${item.displayName}」移入回收站`);
          await reloadListingsRef.current?.();
        } catch (err) {
          setError(err instanceof Error ? err.message : "删除上架链接失败");
        } finally {
          setConfirmBusy(false);
        }
      }
    });
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-gray-900">多渠道上架工作台</h1>
          <p className="mt-1 text-xs text-gray-500">
            管理同一商品在不同平台与店铺的独立上架链接、固定版本素材组（轮播图 / 详情图 / SKU 图 / 视频）及多语言 PDP 文案
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/stores"
            className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            管理店铺
          </Link>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={listLoadStatus !== "idle" || metaStatus === "loading"}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
          <button
            type="button"
            onClick={() => openCreateModal(productIdFilter, storeIdFilter)}
            disabled={Boolean(createBlockedReason)}
            title={createBlockedReason || "新建上架链接"}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            新建上架链接
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-800">
        <Info className="h-4 w-4 shrink-0" />
        <span>
          外部平台发布状态（草稿 / 已准备 / 已上架 / 已归档）由运营人员手动维护，系统不自动直连或同步外部电商平台 API。
        </span>
      </div>

      {metaStatus === "error" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
          <div role="alert" className="flex items-center gap-2">
            <Info className="h-4 w-4 shrink-0" />
            <span>部分上架选项加载失败，请重试。</span>
          </div>
          <button
            type="button"
            onClick={() => void loadMeta()}
            className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 font-medium hover:bg-amber-100"
          >
            重试加载选项
          </button>
        </div>
      ) : createBlockedReason && (
        <div role="status" className="flex items-center gap-2 text-xs text-gray-600">
          <Info className="h-4 w-4 shrink-0" />
          {createBlockedReason}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700">
          {notice}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-gray-200 bg-white p-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={q}
            onChange={(e) => {
              setPage(1);
              setQ(e.target.value);
            }}
            placeholder="搜索链接名、SPU、商品名、店铺名或 PDP 标题..."
            className="w-full rounded-lg border border-gray-200 py-1.5 pr-3 pl-8 text-xs focus:border-blue-500 focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="搜索商品筛选项"
            placeholder="搜索 SPU / 商品名"
            maxLength={200}
            value={productFilterSearch.query}
            onChange={(e) => productFilterSearch.changeQuery(e.target.value)}
            className="w-36 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700 focus:border-blue-500 focus:outline-none"
          />
          <select
            aria-label="商品筛选"
            value={productIdFilter}
            onChange={(e) => handleProductFilterChange(e.target.value)}
            title={selectedFilterProductLabel}
            className="max-w-[180px] rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700"
          >
            <option value="">全部商品</option>
            {productIdFilter && !filterProductOptions.some((product) => product.id === productIdFilter) && (
              <option value={productIdFilter}>{selectedFilterProductLabel}</option>
            )}
            {filterProductOptions.map((product) => (
              <option key={product.id} value={product.id}>{productOptionLabel(product)}</option>
            ))}
          </select>
          {productFilterSearch.isSearching && productFilterSearch.status === "loading" && (
            <span role="status" className="flex items-center gap-1 text-xs text-gray-600">
              <RefreshCw aria-hidden="true" className="h-3 w-3" />
              正在搜索商品…
            </span>
          )}
          {productFilterSearch.isSearching && productFilterSearch.status === "error" && (
            <div className="flex items-center gap-1.5 text-xs text-rose-700">
              <Info aria-hidden="true" className="h-3 w-3" />
              <span role="alert">商品搜索失败。</span>
              <button type="button" onClick={productFilterSearch.retry} className="font-medium underline">
                重试商品搜索
              </button>
            </div>
          )}
          {productFilterSearch.isSearching && productFilterSearch.status === "success" && filterProductMatches.length === 0 && (
            <span role="status" className="flex items-center gap-1 text-xs text-gray-600">
              <Search aria-hidden="true" className="h-3 w-3" />
              未找到匹配商品
            </span>
          )}
        </div>
        <select
          value={storeIdFilter}
          onChange={(e) => {
            setPage(1);
            setStoreIdFilter(e.target.value);
          }}
          className="max-w-[180px] rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700"
        >
          <option value="">全部店铺</option>
          {stores.map((st) => (
            <option key={st.id} value={st.id}>
              {st.name}
            </option>
          ))}
        </select>
        <select
          value={platformFilter}
          onChange={(e) => {
            setPage(1);
            setPlatformFilter(e.target.value);
          }}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700"
        >
          <option value="">全部平台</option>
          {dictionaries?.platforms.map((item) => (
            <option key={item.code} value={item.code}>
              {item.label}
            </option>
          ))}
        </select>
        <select
          value={marketFilter}
          onChange={(e) => {
            setPage(1);
            setMarketFilter(e.target.value);
          }}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700"
        >
          <option value="">全部市场</option>
          {dictionaries?.markets.map((item) => (
            <option key={item.code} value={item.code}>
              {item.label}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => {
            setPage(1);
            setStatusFilter(e.target.value as "" | ListingStatus);
          }}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700"
        >
          <option value="">全部状态</option>
          <option value="draft">草稿</option>
          <option value="ready">已准备</option>
          <option value="published">已上架（人工标记）</option>
          <option value="archived">已归档</option>
        </select>
      </div>

      {listLoadStatus === "loading" || (listLoadStatus === "refreshing" && listings.length === 0) ? (
        <div className="rounded-xl border border-gray-200 bg-white p-10 text-center text-xs text-gray-500">
          正在加载上架链接...
        </div>
      ) : listings.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-300 bg-white p-10 text-center">
          <Layers className="mx-auto h-8 w-8 text-gray-400" />
          <p className="mt-2 text-sm font-medium text-gray-800">暂无匹配的上架链接</p>
          {!createBlockedReason && (
            <p className="mt-1 text-xs text-gray-500">
              点击「新建上架链接」为商品在不同平台与店铺编排素材组与多语言文案
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {listings.map((item) => {
              const statusMeta = LISTING_STATUS_META[item.status];
              const missingSkuCount = Math.max(0, item.skuCount - item.skuImageCount);
              const assetGroupLinkClass =
                "rounded-md px-1 py-0.5 hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-500";
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between rounded-xl border border-gray-200 bg-white p-4 transition-shadow hover:shadow-sm"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">
                            {labelOf("platform", item.platform)}
                          </span>
                          <span className="rounded border border-gray-200 bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-700">
                            {labelOf("market", item.market)}
                          </span>
                          <span className="rounded border border-gray-200 bg-white px-1.5 py-0.5 font-mono-tabular text-[11px] text-gray-600">
                            {item.language.toUpperCase()}
                          </span>
                        </div>
                        <Link
                          to={`/listings/${item.id}`}
                          className="mt-2 block truncate text-sm font-semibold text-gray-900 hover:text-blue-600"
                        >
                          {item.displayName}
                        </Link>
                      </div>
                      <span
                        className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium ${statusMeta.className}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    <div className="mt-2.5 space-y-1 text-xs text-gray-600">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-gray-500">所属商品</span>
                        <Link
                          to={`/products/${item.productId}`}
                          className="truncate font-medium text-gray-800 hover:text-blue-600"
                        >
                          <span className="font-mono-tabular text-gray-500">{item.productSpu}</span> ·{" "}
                          {item.productNameZh}
                        </Link>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-gray-500">归属店铺</span>
                        <span className="truncate font-medium text-gray-800">{item.storeName}</span>
                      </div>
                      {item.pdpTitle && (
                        <div className="mt-2 rounded-lg bg-gray-50 px-2.5 py-1.5 text-[11px] text-gray-700">
                          <div className="text-[10px] text-gray-400">PDP 标题草稿</div>
                          <div className="mt-0.5 line-clamp-2">{item.pdpTitle}</div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="mt-auto pt-3">
                    <div className="grid grid-cols-4 gap-1.5 rounded-lg border border-gray-100 bg-gray-50/80 p-2 text-center font-mono-tabular text-[11px]">
                      <Link to={`/listings/${item.id}?assetGroup=carousel`} className={assetGroupLinkClass}>
                        <span className="block text-gray-600">轮播</span>
                        <span className="block font-semibold text-gray-900">{item.carouselCount} 张</span>
                      </Link>
                      <Link to={`/listings/${item.id}?assetGroup=detail`} className={assetGroupLinkClass}>
                        <span className="block text-gray-600">详情</span>
                        <span className="block font-semibold text-gray-900">{item.detailCount} 张</span>
                      </Link>
                      <Link
                        to={`/listings/${item.id}?assetGroup=sku${missingSkuCount > 0 ? "&missingSku=1" : ""}`}
                        className={assetGroupLinkClass}
                      >
                        <span className="block text-gray-600">SKU 图</span>
                        {missingSkuCount > 0 ? (
                          <span className="block font-semibold text-amber-800">缺 {missingSkuCount} 张</span>
                        ) : (
                          <span className="block font-semibold text-gray-900">
                            {item.skuImageCount}/{item.skuCount}
                          </span>
                        )}
                      </Link>
                      <div>
                        <div className="text-gray-400">PDP版本</div>
                        <div className="font-semibold text-gray-900">{item.pdpVersionCount}</div>
                      </div>
                    </div>

                    <div className="mt-3 flex items-center justify-between border-t border-gray-100 pt-3">
                    <span className="font-mono-tabular text-[11px] text-gray-400">
                      更新 {formatDateTime(item.updatedAt)}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openDuplicateModal(item)}
                        title="复制为独立草稿"
                        className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-100"
                      >
                        <Copy className="h-3 w-3" />
                        复制
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteListing(item)}
                        title="移入回收站"
                        aria-label="移入回收站"
                        className="rounded-md border border-rose-200 p-1 text-rose-600 hover:bg-rose-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                      <Link
                        to={`/listings/${item.id}`}
                        className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700"
                      >
                        <Images className="h-3 w-3" />
                        进入工作台
                      </Link>
                    </div>
                  </div>
                  </div>
                </div>
              );
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-xs text-gray-600">
              <span>
                共 {total} 条上架链接 · 第 {page} / {totalPages} 页
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="rounded-md border border-gray-200 px-2.5 py-1 hover:bg-gray-50 disabled:opacity-40"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="rounded-md border border-gray-200 px-2.5 py-1 hover:bg-gray-50 disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="新建上架链接"
            className="max-h-full w-full max-w-lg overflow-y-auto overscroll-contain rounded-xl border border-gray-200 bg-white p-5 shadow-xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900">新建上架链接</h2>
              <button
                type="button"
                onClick={closeCreateModal}
                className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateListing(e)} className="space-y-3.5 text-xs">
              <div>
                <label htmlFor="listing-create-product-search" className="mb-1 block font-medium text-gray-700">搜索商品</label>
                <input
                  id="listing-create-product-search"
                  type="search"
                  maxLength={200}
                  value={createProductSearch.query}
                  onChange={(e) => createProductSearch.changeQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) e.preventDefault();
                  }}
                  placeholder="输入 SPU 或商品名称"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                />
                <label htmlFor="listing-create-product" className="mt-2 mb-1 block font-medium text-gray-700">关联商品 (SPU) *</label>
                <select
                  id="listing-create-product"
                  required
                  value={newProductId}
                  onChange={(e) => handleCreateProductChange(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                >
                  <option value="">请选择商品</option>
                  {createProductOptions.map((prod) => (
                    <option key={prod.id} value={prod.id}>
                      {productOptionLabel(prod)}
                    </option>
                  ))}
                </select>
                {createProductLookupStatus === "loading" && (
                  <p role="status" className="mt-1 text-gray-600">正在加载链接指定的商品…</p>
                )}
                {createProductLookupStatus === "error" && (
                  <p role="alert" className="mt-1 text-rose-700">无法加载链接指定的商品，请搜索或手动选择商品。</p>
                )}
                {createProductSearch.isSearching && createProductSearch.status === "loading" && (
                  <p role="status" className="mt-1 text-gray-600">正在搜索商品…</p>
                )}
                {createProductSearch.isSearching && createProductSearch.status === "error" && (
                  <div className="mt-1 flex items-center gap-2 text-rose-700">
                    <span role="alert">商品搜索失败。</span>
                    <button
                      type="button"
                      className="font-medium underline"
                      onClick={createProductSearch.retry}
                    >
                      重试搜索
                    </button>
                  </div>
                )}
                {createProductSearch.isSearching && createProductSearch.status === "success" && createProductSearch.matches.length === 0 && (
                  <p role="status" className="mt-1 text-gray-600">没有匹配的商品</p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-gray-700">目标店铺 *</label>
                  <select
                    required
                    value={newStoreId}
                    onChange={(e) => handleStoreChangeInCreate(e.target.value)}
                    className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                  >
                    <option value="">请选择店铺</option>
                    {stores.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.name} ({st.platform}/{st.market})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-medium text-gray-700">文案语言</label>
                  <select
                    value={newLanguage}
                    onChange={(e) => setNewLanguage(e.target.value)}
                    className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                  >
                    {dictionaries?.languages.map((lang) => (
                      <option key={lang.code} value={lang.code}>
                        {lang.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-gray-700">上架展示名称 *</label>
                <input
                  type="text"
                  required
                  value={newDisplayName}
                  onChange={(e) => setCustomDisplayName(e.target.value)}
                  placeholder="例如：猫眼太阳镜 · PH Shopee 主链"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-gray-700">人工状态</label>
                  <select
                    value={newStatus}
                    onChange={(e) => setNewStatus(e.target.value as ListingStatus)}
                    className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                  >
                    <option value="draft">草稿</option>
                    <option value="ready">已准备</option>
                    <option value="published">已上架（人工标记）</option>
                    <option value="archived">已归档</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-medium text-gray-700">外部平台商品 ID（选填）</label>
                  <input
                    type="text"
                    value={newExternalId}
                    onChange={(e) => setNewExternalId(e.target.value)}
                    placeholder="例如：Shopee Item ID"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-gray-700">外部平台链接（选填）</label>
                <input
                  type="text"
                  value={newExternalUrl}
                  onChange={(e) => setNewExternalUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-gray-700">备注</label>
                <textarea
                  rows={2}
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeCreateModal}
                  className="rounded-lg border border-gray-200 px-3.5 py-2 font-medium text-gray-700 hover:bg-gray-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating || !newProductId || !newStoreId}
                  className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {creating ? "创建中..." : "创建并进入工作台"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {dupTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="复制上架链接为独立草稿"
            className="w-full max-w-md rounded-xl border border-gray-200 bg-white p-5 shadow-xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900">复制上架链接为独立草稿</h2>
              <button
                type="button"
                onClick={() => setDupTarget(null)}
                className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 rounded-lg bg-gray-50 p-2.5 text-[11px] text-gray-600">
              复制将保留当前所有固定素材版本（轮播图 / 详情图 / SKU 图 / 视频）、SKU 映射和 PDP 草稿，生成完全独立的新草稿，后续修改互不影响。
            </p>
            <form onSubmit={(e) => void handleDuplicateListing(e)} className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-gray-700">目标店铺</label>
                <select
                  required
                  value={dupStoreId}
                  onChange={(e) => {
                    setDupStoreId(e.target.value);
                    const st = stores.find((s) => s.id === e.target.value);
                    if (st) setDupLanguage(st.defaultLanguage);
                  }}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                >
                  <option value="" disabled>请选择目标店铺</option>
                  {!storesLoaded && (
                    <option value={dupTarget.storeId}>{dupTarget.storeName}（原店铺）</option>
                  )}
                  {stores.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.name} ({st.platform}/{st.market})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-medium text-gray-700">新链接名称</label>
                <input
                  type="text"
                  required
                  value={dupDisplayName}
                  onChange={(e) => setDupDisplayName(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-gray-700">目标文案语言</label>
                <select
                  value={dupLanguage}
                  onChange={(e) => setDupLanguage(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2"
                >
                  {dupLanguage && !dictionaries?.languages.some((lang) => lang.code === dupLanguage) && (
                    <option value={dupLanguage}>{dupLanguage}</option>
                  )}
                  {dictionaries?.languages.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDupTarget(null)}
                  className="rounded-lg border border-gray-200 px-3.5 py-2 font-medium text-gray-700 hover:bg-gray-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={duplicating || !dupStoreId}
                  className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {duplicating ? "复制中..." : "确认复制"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        dialog={confirmDialog}
        busy={confirmBusy}
        onClose={() => setConfirmDialog(null)}
      />
    </div>
  );
}

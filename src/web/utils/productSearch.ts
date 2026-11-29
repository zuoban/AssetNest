import { useEffect, useState } from "react";
import type { ProductSummary } from "../../shared/types";
import { api } from "../api/client";
import { LatestRequestController } from "./asyncControl";

export const PRODUCT_PAGE_SIZE = 100;
export const PRODUCT_SEARCH_DEBOUNCE_MS = 300;
const EMPTY_PRODUCTS: ProductSummary[] = [];

export type ProductSearchResult =
  | { status: "loading" | "error" }
  | { status: "success"; items: ProductSummary[] };

export interface ProductSearchSnapshot {
  query: string;
  isSearching: boolean;
  status: ProductSearchResult["status"];
  matches: ProductSummary[];
}

export type ProductSearchFetcher = (
  query: string,
  signal: AbortSignal
) => Promise<ProductSummary[]>;

/** Formats a product summary as an `<option>` label for product selectors. */
export function productOptionLabel(product: Pick<ProductSummary, "spu" | "nameZh">): string {
  return `${product.spu} · ${product.nameZh}`;
}

/** Keeps an already-selected product in the candidate list across filtered search results. */
export function mergeSelectedProduct<T extends Pick<ProductSummary, "id">>(
  candidates: T[],
  selected: T | null
): T[] {
  if (!selected || candidates.some((product) => product.id === selected.id)) {
    return candidates;
  }
  return [selected, ...candidates];
}

const defaultProductFetcher: ProductSearchFetcher = async (query, signal) => {
  const { items } = await api.listProducts(
    { q: query, page: 1, pageSize: PRODUCT_PAGE_SIZE },
    { signal }
  );
  return items;
};

/** Creates a debounced, abort-safe product catalog search controller usable inside or outside React. */
export function createProductSearchController(
  fetcher: ProductSearchFetcher = defaultProductFetcher,
  initialEnabled = true
) {
  const request = new LatestRequestController();
  const listeners = new Set<(snapshot: ProductSearchSnapshot) => void>();

  let enabled = initialEnabled;
  let active = true;
  let query = "";
  let trimmedQuery = "";
  let result: ProductSearchResult = { status: "loading" };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const getSnapshot = (): ProductSearchSnapshot => {
    const isSearching = Boolean(enabled && trimmedQuery);
    return {
      query,
      isSearching,
      status: isSearching ? result.status : "loading",
      matches: isSearching && result.status === "success" ? result.items : EMPTY_PRODUCTS
    };
  };

  const emit = () => {
    const snapshot = getSnapshot();
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cancelPending = () => {
    clearTimer();
    request.abort();
  };

  const scheduleSearch = () => {
    clearTimer();
    if (!active || !enabled || !trimmedQuery) {
      return;
    }
    const { id, signal } = request.next();
    const targetQuery = trimmedQuery;
    timer = setTimeout(() => {
      timer = null;
      if (!active || !request.isCurrent(id)) {
        request.finish(id);
        return;
      }
      void fetcher(targetQuery, signal)
        .then((items) => {
          if (active && request.isCurrent(id)) {
            result = { status: "success", items };
            emit();
          }
        })
        .catch(() => {
          if (active && request.isCurrent(id)) {
            result = { status: "error" };
            emit();
          }
        })
        .finally(() => {
          request.finish(id);
        });
    }, PRODUCT_SEARCH_DEBOUNCE_MS);
  };

  const changeQuery = (value: string) => {
    query = value;
    const nextTrimmed = value.trim();
    if (nextTrimmed === trimmedQuery) {
      emit();
      return;
    }
    trimmedQuery = nextTrimmed;
    cancelPending();
    result = { status: "loading" };
    emit();
    scheduleSearch();
  };

  const setEnabled = (nextEnabled: boolean) => {
    if (nextEnabled === enabled) {
      return;
    }
    enabled = nextEnabled;
    cancelPending();
    result = { status: "loading" };
    emit();
    scheduleSearch();
  };

  const reset = () => {
    query = "";
    trimmedQuery = "";
    cancelPending();
    result = { status: "loading" };
    emit();
  };

  const retry = () => {
    if (!enabled || !trimmedQuery) {
      return;
    }
    cancelPending();
    result = { status: "loading" };
    emit();
    scheduleSearch();
  };

  const dispose = () => {
    active = false;
    cancelPending();
  };

  const subscribe = (listener: (snapshot: ProductSearchSnapshot) => void) => {
    const wasInactive = !active;
    active = true;
    listeners.add(listener);
    if (wasInactive && enabled && trimmedQuery && result.status === "loading" && timer === null) {
      scheduleSearch();
    }
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    getSnapshot,
    changeQuery,
    setEnabled,
    reset,
    retry,
    dispose,
    subscribe
  };
}

/** Searches the full product catalog with debouncing and latest-request cancellation. */
export function useProductSearch(enabled: boolean) {
  const [controller] = useState(() => createProductSearchController(defaultProductFetcher, enabled));
  const [snapshot, setSnapshot] = useState(() => controller.getSnapshot());

  useEffect(() => {
    const unsubscribe = controller.subscribe(setSnapshot);
    setSnapshot(controller.getSnapshot());
    return () => {
      unsubscribe();
      controller.dispose();
    };
  }, [controller]);

  useEffect(() => {
    controller.setEnabled(enabled);
  }, [controller, enabled]);

  const isSearching = Boolean(enabled && snapshot.query.trim());
  const inEnabledTransition = enabled && !snapshot.isSearching;

  return {
    query: snapshot.query,
    isSearching,
    status: !isSearching || inEnabledTransition ? "loading" : snapshot.status,
    matches: !isSearching || inEnabledTransition ? EMPTY_PRODUCTS : snapshot.matches,
    changeQuery: controller.changeQuery,
    reset: controller.reset,
    retry: controller.retry
  };
}

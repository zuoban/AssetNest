import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductSummary } from "../../src/shared/types.js";
import { reconcileStorageSelection } from "../../src/web/pages/StoragePage.js";
import {
  createProductSearchController,
  mergeSelectedProduct,
  PRODUCT_SEARCH_DEBOUNCE_MS,
  productOptionLabel
} from "../../src/web/utils/productSearch.js";

function makeProduct(id: string, spu = `SPU-${id}`, nameZh = `商品 ${id}`): ProductSummary {
  return {
    id,
    spu,
    nameZh,
    nameEn: `Product ${id}`,
    category: "",
    brandModel: "",
    supplierName: "",
    supplierUrl: "",
    status: "active",
    notes: "",
    appearanceConstraints: [],
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    skuCount: 0,
    assetCount: 0,
    listingCount: 0
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("productSearch helpers", () => {
  it("formats product option labels consistently", () => {
    expect(productOptionLabel({ spu: "SPU-101", nameZh: "户外露营灯" })).toBe(
      "SPU-101 · 户外露营灯"
    );
  });

  it("preserves an already-selected product when filtered candidates omit it without duplicating", () => {
    const selected = makeProduct("p-105", "SPU-105", "商品 105");
    const candidates = [makeProduct("p-1", "SPU-001", "商品 1"), makeProduct("p-2", "SPU-002", "商品 2")];

    expect(mergeSelectedProduct(candidates, null)).toBe(candidates);
    expect(mergeSelectedProduct(candidates, selected)).toEqual([selected, ...candidates]);
    expect(mergeSelectedProduct([selected, ...candidates], selected)).toEqual([
      selected,
      ...candidates
    ]);
  });
});

describe("createProductSearchController", () => {
  it("debounces trimmed queries and ignores whitespace-only edits", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const prod = makeProduct("1", "SPU-001");
    const controller = createProductSearchController(async (q) => {
      calls.push(q);
      return [prod];
    });

    controller.changeQuery("  SPU-001");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS - 1);
    expect(calls).toEqual([]);

    controller.changeQuery("  SPU-001  ");
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["SPU-001"]);
    expect(controller.getSnapshot()).toEqual({
      query: "  SPU-001  ",
      isSearching: true,
      status: "success",
      matches: [prod]
    });

    controller.dispose();
  });

  it("re-schedules properly on rapid A -> B -> A transitions from idle or settled state", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const prodA = makeProduct("a", "SPU-A");
    const prodA2 = makeProduct("a2", "SPU-A2");
    const controller = createProductSearchController(async (q) => {
      calls.push(q);
      return calls.length === 1 ? [prodA] : [prodA2];
    });

    // From settled A -> B -> A
    controller.changeQuery("A");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(controller.getSnapshot().matches).toEqual([prodA]);

    controller.changeQuery("B");
    controller.changeQuery("A");
    expect(controller.getSnapshot().status).toBe("loading");

    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(calls).toEqual(["A", "A"]);
    expect(controller.getSnapshot()).toMatchObject({
      query: "A",
      isSearching: true,
      status: "success",
      matches: [prodA2]
    });

    controller.dispose();
  });

  it("hides stale results and cancels mid-flight requests when disabled, then refreshes when re-enabled", async () => {
    vi.useFakeTimers();
    const deferred1 = createDeferred<ProductSummary[]>();
    const deferred2 = createDeferred<ProductSummary[]>();
    const signals: AbortSignal[] = [];
    const controller = createProductSearchController((_q, signal) => {
      signals.push(signal);
      return signals.length === 1 ? deferred1.promise : deferred2.promise;
    });

    controller.changeQuery("SPU");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    // Disable mid-flight before request settles
    controller.setEnabled(false);
    expect(signals[0]!.aborted).toBe(true);
    expect(controller.getSnapshot()).toEqual({
      query: "SPU",
      isSearching: false,
      status: "loading",
      matches: []
    });

    // Stale resolution while disabled must remain hidden
    deferred1.resolve([makeProduct("old", "SPU-OLD")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().matches).toEqual([]);

    controller.setEnabled(true);
    expect(controller.getSnapshot()).toEqual({
      query: "SPU",
      isSearching: true,
      status: "loading",
      matches: []
    });

    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(signals).toHaveLength(2);
    const fresh = makeProduct("fresh", "SPU-FRESH");
    deferred2.resolve([fresh]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toEqual({
      query: "SPU",
      isSearching: true,
      status: "success",
      matches: [fresh]
    });

    controller.dispose();
  });

  it("recovers via retry() from an error state and aborts superseded/reset/disposed requests", async () => {
    vi.useFakeTimers();
    const deferreds: Array<{
      query: string;
      signal: AbortSignal;
      deferred: ReturnType<typeof createDeferred<ProductSummary[]>>;
    }> = [];
    const controller = createProductSearchController((query, signal) => {
      const deferred = createDeferred<ProductSummary[]>();
      deferreds.push({ query, signal, deferred });
      return deferred.promise;
    });

    // 1. retry() from actual error state -> recovers cleanly
    controller.changeQuery("SPU");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    deferreds[0]!.deferred.reject(new Error("network down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().status).toBe("error");

    controller.retry();
    expect(controller.getSnapshot().status).toBe("loading");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(deferreds).toHaveLength(2);
    const retryProduct = makeProduct("retry", "SPU-RETRY");
    deferreds[1]!.deferred.resolve([retryProduct]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({
      isSearching: true,
      status: "success",
      matches: [retryProduct]
    });

    // 2. retry() while another request is still in flight aborts the old one
    controller.retry();
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(deferreds).toHaveLength(3);
    controller.retry();
    expect(deferreds[2]!.signal.aborted).toBe(true);
    deferreds[2]!.deferred.reject(new Error("stale failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().status).toBe("loading");

    // 3. reset() aborts an in-flight request and ignores late resolution
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(deferreds).toHaveLength(4);
    controller.reset();
    expect(deferreds[3]!.signal.aborted).toBe(true);
    deferreds[3]!.deferred.resolve([makeProduct("stale", "SPU-STALE")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toEqual({
      query: "",
      isSearching: false,
      status: "loading",
      matches: []
    });

    // 4. dispose() aborts pending request and ignores late errors; resubscribe recovers
    controller.changeQuery("AGAIN");
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(deferreds).toHaveLength(5);
    controller.dispose();
    expect(deferreds[4]!.signal.aborted).toBe(true);
    deferreds[4]!.deferred.reject(new Error("late error"));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().status).toBe("loading");

    const unsubscribe = controller.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(PRODUCT_SEARCH_DEBOUNCE_MS);
    expect(deferreds).toHaveLength(6);
    const finalProduct = makeProduct("final", "SPU-FINAL");
    deferreds[5]!.deferred.resolve([finalProduct]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({
      isSearching: true,
      status: "success",
      matches: [finalProduct]
    });
    unsubscribe();
    controller.dispose();
  });
});

describe("reconcileStorageSelection", () => {
  const providers = [
    { id: "local", enabled: true },
    { id: "s3_main", enabled: true },
    { id: "disabled_nas", enabled: false }
  ];

  it("picks initial source and first distinct enabled target on first load", () => {
    expect(
      reconcileStorageSelection({
        providers,
        currentSourceId: "",
        currentTargetId: "",
        defaultsInitialized: false
      })
    ).toEqual({ sourceStorageId: "local", targetStorageId: "s3_main" });
  });

  it("keeps blank target on refresh without colliding with a non-first source", () => {
    expect(
      reconcileStorageSelection({
        providers,
        currentSourceId: "s3_main",
        currentTargetId: "",
        defaultsInitialized: true
      })
    ).toEqual({ sourceStorageId: "s3_main", targetStorageId: "" });
  });

  it("preserves valid target and clears disabled or colliding target on refresh", () => {
    expect(
      reconcileStorageSelection({
        providers,
        currentSourceId: "s3_main",
        currentTargetId: "local",
        defaultsInitialized: true
      })
    ).toEqual({ sourceStorageId: "s3_main", targetStorageId: "local" });

    expect(
      reconcileStorageSelection({
        providers,
        currentSourceId: "s3_main",
        currentTargetId: "s3_main",
        defaultsInitialized: true
      })
    ).toEqual({ sourceStorageId: "s3_main", targetStorageId: "" });

    expect(
      reconcileStorageSelection({
        providers,
        currentSourceId: "local",
        currentTargetId: "disabled_nas",
        defaultsInitialized: true
      })
    ).toEqual({ sourceStorageId: "local", targetStorageId: "" });

    // Removed source skips an existing valid target when picking a fallback source
    expect(
      reconcileStorageSelection({
        providers: [
          { id: "local", enabled: true },
          { id: "s3_main", enabled: true }
        ],
        currentSourceId: "removed_nas",
        currentTargetId: "local",
        defaultsInitialized: true
      })
    ).toEqual({ sourceStorageId: "s3_main", targetStorageId: "local" });
  });
});

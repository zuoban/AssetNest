import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { createListing, listListings } from "../../src/server/modules/listings/service.js";
import { createStore } from "../../src/server/modules/listings/stores.js";
import { createProduct } from "../../src/server/modules/products/service.js";
import {
  clampDetailPage,
  fetchClampedPage,
  getDetailTotalPages,
  mergeCompareImageOptions
} from "../../src/web/pages/ProductDetailPage.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ProductDetailPage pagination helpers", () => {
  it("computes total pages and clamps out-of-range or invalid page numbers", () => {
    expect(getDetailTotalPages(0, 60)).toBe(1);
    expect(getDetailTotalPages(60, 60)).toBe(1);
    expect(getDetailTotalPages(61, 60)).toBe(2);

    expect(clampDetailPage(0, 120, 60)).toBe(1);
    expect(clampDetailPage(-3, 120, 60)).toBe(1);
    expect(clampDetailPage(Number.NaN, 120, 60)).toBe(1);
    expect(clampDetailPage(2, 120, 60)).toBe(2);
    expect(clampDetailPage(5, 120, 60)).toBe(2);
    expect(clampDetailPage(3, 0, 60)).toBe(1);
  });

  it("keeps the currently compared image in dropdown options across asset page flips", () => {
    const page2Images = [
      { id: "a-61", name: "img-61.png", versionNo: 1 },
      { id: "a-62", name: "img-62.png", versionNo: 2 }
    ];
    const selectedFromPage1 = { id: "a-1", name: "img-1.png", versionNo: 3 };

    expect(mergeCompareImageOptions(page2Images, null)).toBe(page2Images);
    expect(mergeCompareImageOptions(page2Images, selectedFromPage1)).toEqual([
      selectedFromPage1,
      ...page2Images
    ]);
    expect(mergeCompareImageOptions(page2Images, page2Images[0]!)).toBe(page2Images);
  });

  it("re-clamps repeatedly when concurrent deletions shrink total pages across hops and honors cancellation", async () => {
    const visitedPages: number[] = [];
    let callCount = 0;

    const settled = await fetchClampedPage(
      3,
      2,
      async (page) => {
        callCount += 1;
        if (callCount === 1) {
          expect(page).toBe(3);
          return { items: [], total: 4 }; // shrinks max page to 2
        }
        if (callCount === 2) {
          expect(page).toBe(2);
          return { items: [], total: 2 }; // shrinks again to max page 1
        }
        expect(page).toBe(1);
        return { items: ["item-1", "item-2"], total: 2 };
      },
      {
        onPageSelected: (page) => visitedPages.push(page)
      }
    );

    expect(visitedPages).toEqual([3, 2, 1]);
    expect(settled).toEqual({
      page: 1,
      items: ["item-1", "item-2"],
      total: 2
    });

    let cancelled = false;
    const aborted = await fetchClampedPage(
      2,
      2,
      async () => {
        cancelled = true;
        return { items: ["stale"], total: 4 };
      },
      { isCancelled: () => cancelled }
    );
    expect(aborted).toBeNull();
  });
});

describe("listListings deterministic pagination", () => {
  it("paginates product listings by updated_at DESC, created_at DESC, id DESC without drift", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-listings-page-"));
    tempDirs.push(dir);
    const config = loadConfig({
      cwd: dir,
      env: { ASSETNEST_DATA_DIR: path.join(dir, "data") }
    });
    const runtime = await createApp({
      config,
      acquireInstanceLock: false,
      logger: false
    });
    await runtime.worker.stop();
    runtimes.push(runtime);

    const actor = runtime.db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const product = createProduct(runtime.db, actor.id, {
      spu: "SPU-LISTING-PAGE",
      nameZh: "分页测试商品"
    });
    const store = createStore(runtime.db, actor.id, {
      name: "US Main",
      platform: "amazon",
      market: "US",
      defaultLanguage: "en"
    });

    // Create listings until we have at least 3 rows whose insertion order differs from id DESC
    // (guarantees removing `l.id DESC` cannot pass by chance on rowid order).
    const allCreatedIds: string[] = [];
    for (let i = 1; i <= 9; i += 1) {
      const listing = createListing(runtime.db, actor.id, {
        productId: product.id,
        storeId: store.id,
        displayName: `Listing ${i}`
      });
      allCreatedIds.push(listing.id);
    }

    // Ensure the tied group of 4 rows is not already in id DESC order.
    const tiedIndices = [2, 3, 4, 5];
    const isAlreadyDesc = (ids: string[]) =>
      ids.every((id, idx) => idx === 0 || ids[idx - 1]!.localeCompare(id) > 0);
    while (isAlreadyDesc(tiedIndices.map((idx) => allCreatedIds[idx]!))) {
      const extra = createListing(runtime.db, actor.id, {
        productId: product.id,
        storeId: store.id,
        displayName: `Listing Extra ${allCreatedIds.length + 1}`
      });
      allCreatedIds.push(extra.id);
      tiedIndices[3] = allCreatedIds.length - 1;
    }

    const tiedSet = new Set(tiedIndices);
    const nonTiedIndices = allCreatedIds
      .map((_, idx) => idx)
      .filter((idx) => !tiedSet.has(idx));

    const records: Array<{ id: string; updatedAt: string; createdAt: string }> = [];

    // Group A (2 rows): highest updated_at, tied updated_at broken by created_at DESC (opposite insertion order)
    const [secA, secB, ...restNonTied] = nonTiedIndices;
    records.push({
      id: allCreatedIds[secA!]!,
      updatedAt: "2026-11-29T12:00:00.000Z",
      createdAt: "2026-11-29T08:00:00.000Z"
    });
    records.push({
      id: allCreatedIds[secB!]!,
      updatedAt: "2026-11-29T12:00:00.000Z",
      createdAt: "2026-11-29T09:00:00.000Z"
    });

    // Group B (4 rows): identical updated_at AND created_at -> must sort by id DESC across page boundary
    for (const idx of tiedIndices) {
      records.push({
        id: allCreatedIds[idx]!,
        updatedAt: "2026-11-29T10:00:00.000Z",
        createdAt: "2026-11-29T07:00:00.000Z"
      });
    }

    // Group C (remaining rows): distinct older updated_at out of insertion order
    restNonTied.forEach((idx, offset) => {
      const ts = new Date(Date.UTC(2026, 10, 29, 6, offset * 5, 0)).toISOString();
      records.push({
        id: allCreatedIds[idx]!,
        updatedAt: ts,
        createdAt: ts
      });
    });

    for (const rec of records) {
      runtime.db.raw
        .prepare("UPDATE listings SET created_at = ?, updated_at = ? WHERE id = ?")
        .run(rec.createdAt, rec.updatedAt, rec.id);
    }

    const expectedIds = [...records]
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) ||
          b.createdAt.localeCompare(a.createdAt) ||
          b.id.localeCompare(a.id)
      )
      .map((item) => item.id);

    const collected: string[] = [];
    const pageSize = 3;
    const totalPages = Math.ceil(records.length / pageSize);
    for (let page = 1; page <= totalPages; page += 1) {
      const res = listListings(runtime.db, { productId: product.id, page, pageSize });
      expect(res.total).toBe(records.length);
      collected.push(...res.items.map((item) => item.id));
    }

    expect(collected).toEqual(expectedIds);
    // Explicitly assert created_at DESC broke the Group A updated_at tie (secB before secA)
    expect(collected.slice(0, 2)).toEqual([allCreatedIds[secB!]!, allCreatedIds[secA!]!]);
  });
});

import { describe, expect, it } from "vitest";
import type { ExportTemplateRecord } from "../../src/shared/types.js";
import { upsertTemplateList } from "../../src/web/pages/TemplatesPage.js";

function makeTemplate(
  overrides: Partial<ExportTemplateRecord> & { id: string; name: string }
): ExportTemplateRecord {
  return {
    platform: "shopee",
    market: "PH",
    version: 1,
    isDefault: false,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    rules: {
      folders: {
        carousel: "01_Carousel",
        sku: "02_SKU",
        detail: "03_Detail",
        video: "04_Video",
        pdp: "05_PDP"
      },
      carousel: {
        minCount: 1,
        targetCount: 9,
        maxCount: 9,
        aspectRatio: "1:1",
        aspectTolerance: 0.05,
        minWidth: 800,
        minHeight: 800,
        maxFileSizeMB: 10,
        allowedExts: ["jpg"]
      },
      detail: {
        minCount: 0,
        maxCount: 20,
        aspectRatio: "9:16",
        aspectTolerance: 0.15,
        minWidth: 750,
        minHeight: 800,
        maxFileSizeMB: 10,
        allowedExts: ["jpg"]
      },
      sku: {
        required: true,
        minWidth: 600,
        minHeight: 600,
        maxFileSizeMB: 10,
        allowedExts: ["jpg"]
      },
      video: {
        maxCount: 2,
        maxFileSizeMB: 100,
        allowedExts: ["mp4"]
      },
      pdp: {
        maxTitleCodePoints: 120,
        requiredFields: ["title"]
      },
      naming: {
        carouselPrefix: "Carousel",
        mainImageName: "01_Main",
        detailPrefix: "Detail",
        videoPrefix: "Video"
      }
    },
    ...overrides
  };
}

describe("upsertTemplateList", () => {
  it("inserts new default template and clears default only for the same platform and market", () => {
    const existing = [
      makeTemplate({
        id: "t-ph-old",
        name: "Shopee PH Old",
        platform: "shopee",
        market: "PH",
        isDefault: true,
        updatedAt: "2026-11-29T01:00:00.000Z"
      }),
      makeTemplate({
        id: "t-ph-nondef",
        name: "Shopee PH Non-Default",
        platform: "shopee",
        market: "PH",
        isDefault: false,
        updatedAt: "2026-11-29T00:30:00.000Z"
      }),
      makeTemplate({
        id: "t-th-def",
        name: "Shopee TH Default",
        platform: "shopee",
        market: "TH",
        isDefault: true,
        updatedAt: "2026-11-29T01:00:00.000Z"
      }),
      makeTemplate({
        id: "t-amz-us",
        name: "Amazon US Default",
        platform: "amazon",
        market: "US",
        isDefault: true,
        updatedAt: "2026-11-29T01:00:00.000Z"
      })
    ];

    const created = makeTemplate({
      id: "t-ph-new",
      name: "Shopee PH New",
      platform: "shopee",
      market: "PH",
      isDefault: true,
      updatedAt: "2026-11-29T02:00:00.000Z"
    });

    const result = upsertTemplateList(existing, created);
    expect(
      result.map((t) => ({ id: t.id, isDefault: t.isDefault, updatedAt: t.updatedAt }))
    ).toEqual([
      { id: "t-amz-us", isDefault: true, updatedAt: "2026-11-29T01:00:00.000Z" },
      { id: "t-ph-new", isDefault: true, updatedAt: "2026-11-29T02:00:00.000Z" },
      { id: "t-ph-old", isDefault: false, updatedAt: "2026-11-29T02:00:00.000Z" },
      { id: "t-ph-nondef", isDefault: false, updatedAt: "2026-11-29T00:30:00.000Z" },
      { id: "t-th-def", isDefault: true, updatedAt: "2026-11-29T01:00:00.000Z" }
    ]);
  });

  it("updates an existing template in place without duplicating and orders deterministically", () => {
    const t1 = makeTemplate({
      id: "t-1",
      name: "Old Name",
      version: 1,
      updatedAt: "2026-11-29T01:00:00.000Z"
    });
    const t2 = makeTemplate({
      id: "t-2",
      name: "Other",
      version: 1,
      updatedAt: "2026-11-29T02:00:00.000Z"
    });

    const updated = { ...t1, name: "New Name", version: 2, updatedAt: "2026-11-29T03:00:00.000Z" };
    const result = upsertTemplateList([t2, t1], updated);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: "t-1", name: "New Name", version: 2 });
    expect(result[1]?.id).toBe("t-2");

    // Equal timestamps break ties by id DESC
    const tiedA = makeTemplate({ id: "t-a", name: "A", updatedAt: "2026-11-29T05:00:00.000Z" });
    const tiedB = makeTemplate({ id: "t-b", name: "B", updatedAt: "2026-11-29T05:00:00.000Z" });
    expect(upsertTemplateList([tiedA], tiedB).map((t) => t.id)).toEqual(["t-b", "t-a"]);
  });
});

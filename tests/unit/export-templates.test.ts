import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import {
  createExportTemplate,
  DEFAULT_TEMPLATE_RULES,
  exportTemplateRulesSchema,
  getExportTemplate,
  listExportTemplates,
  resolveTemplateForListing,
  updateExportTemplate
} from "../../src/server/modules/releases/templates.js";

const tempDirs: string[] = [];
const dbs: AppDatabase[] = [];

function createTestDb(): { db: AppDatabase; actorUserId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-templates-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  dbs.push(db);
  const now = new Date().toISOString();
  const actorUserId = "usr_test";
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, 'tester', 'Tester', 'hash', 'admin', ?, ?)`
    )
    .run(actorUserId, now, now);
  return { db, actorUserId };
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("exportTemplateRulesSchema", () => {
  it("rejects zero, non-positive, and overflow/underflow aspect ratios while accepting blank and positive W:H", () => {
    const huge = "1" + "0".repeat(308);
    const tiny = "0." + "0".repeat(300) + "1";
    for (const bad of [
      "0:1",
      "1:0",
      "0:0",
      "0.0:16",
      "abc",
      "1:2:3",
      `${huge}:0.00001`,
      `${tiny}:${huge}`
    ]) {
      const parsed = exportTemplateRulesSchema.safeParse({
        ...DEFAULT_TEMPLATE_RULES,
        carousel: { ...DEFAULT_TEMPLATE_RULES.carousel, aspectRatio: bad }
      });
      expect(parsed.success, `expected "${bad}" to fail`).toBe(false);
    }

    for (const good of ["", "1:1", "9:16", "1.5:1"]) {
      const parsed = exportTemplateRulesSchema.safeParse({
        ...DEFAULT_TEMPLATE_RULES,
        carousel: { ...DEFAULT_TEMPLATE_RULES.carousel, aspectRatio: good }
      });
      expect(parsed.success, `expected "${good}" to pass`).toBe(true);
    }
  });

  it("deduplicates allowedExts and pdp.requiredFields", () => {
    const parsed = exportTemplateRulesSchema.parse({
      ...DEFAULT_TEMPLATE_RULES,
      carousel: {
        ...DEFAULT_TEMPLATE_RULES.carousel,
        allowedExts: [".JPG", "jpg", " png ", "PNG"]
      },
      pdp: {
        ...DEFAULT_TEMPLATE_RULES.pdp,
        requiredFields: ["title", "description", "title"]
      }
    });

    expect(parsed.carousel.allowedExts).toEqual(["jpg", "png"]);
    expect(parsed.pdp.requiredFields).toEqual(["title", "description"]);
  });
});

describe("export template defaults and deterministic resolution", () => {
  it("trims platform/market before demoting defaults and does not bump updated_at on non-default siblings", () => {
    const { db, actorUserId } = createTestDb();
    const initialDefault = createExportTemplate(db, actorUserId, {
      name: "Shopee PH v1 Default",
      platform: "shopee",
      market: "PH",
      isDefault: true,
      rules: DEFAULT_TEMPLATE_RULES
    });
    const nonDefault = createExportTemplate(db, actorUserId, {
      name: "Shopee PH Draft",
      platform: "shopee",
      market: "PH",
      isDefault: false,
      rules: DEFAULT_TEMPLATE_RULES
    });
    const otherMarket = createExportTemplate(db, actorUserId, {
      name: "Shopee TH Default",
      platform: "shopee",
      market: "TH",
      isDefault: true,
      rules: DEFAULT_TEMPLATE_RULES
    });

    // Stamp older timestamps so any unintended updated_at mutation is observable
    const oldTs = "2026-11-01T00:00:00.000Z";
    db.raw
      .prepare("UPDATE export_templates SET updated_at = ? WHERE id IN (?, ?, ?)")
      .run(oldTs, initialDefault.id, nonDefault.id, otherMarket.id);

    // Create with surrounding whitespace around platform & market
    const newDefault = createExportTemplate(db, actorUserId, {
      name: "  Shopee PH New Default  ",
      platform: " shopee ",
      market: " PH ",
      isDefault: true,
      rules: DEFAULT_TEMPLATE_RULES
    });

    expect(newDefault.name).toBe("Shopee PH New Default");
    expect(newDefault.platform).toBe("shopee");
    expect(newDefault.market).toBe("PH");

    const phTemplates = listExportTemplates(db, { platform: "shopee", market: "PH" });
    const byId = new Map(phTemplates.map((t) => [t.id, t]));
    expect(byId.get(newDefault.id)?.isDefault).toBe(true);
    expect(byId.get(initialDefault.id)?.isDefault).toBe(false);
    expect(byId.get(initialDefault.id)?.updatedAt).toBe(newDefault.updatedAt);
    // Already non-default sibling must keep its original updated_at
    expect(byId.get(nonDefault.id)?.updatedAt).toBe(oldTs);
    // Other market default remains untouched
    const thTemplates = listExportTemplates(db, { platform: "shopee", market: "TH" });
    expect(thTemplates.find((t) => t.id === otherMarket.id)?.isDefault).toBe(true);
    expect(thTemplates.find((t) => t.id === otherMarket.id)?.updatedAt).toBe(oldTs);

    // Stamp a distinct fixed timestamp on the already non-default row before promoting nonDefault
    const distinctMidTs = "2026-11-15T00:00:00.000Z";
    db.raw
      .prepare("UPDATE export_templates SET updated_at = ? WHERE id = ?")
      .run(distinctMidTs, initialDefault.id);

    // Promoting nonDefault via updateExportTemplate also leaves already non-default rows untouched
    const promoted = updateExportTemplate(db, actorUserId, nonDefault.id, { isDefault: true });
    const afterPromote = new Map(
      listExportTemplates(db, { platform: "shopee", market: "PH" }).map((t) => [t.id, t])
    );
    expect(afterPromote.get(promoted.id)?.isDefault).toBe(true);
    expect(afterPromote.get(newDefault.id)?.isDefault).toBe(false);
    expect(afterPromote.get(newDefault.id)?.updatedAt).toBe(promoted.updatedAt);
    expect(afterPromote.get(initialDefault.id)?.updatedAt).toBe(distinctMidTs);
  });

  it("preserves unrelated custom rules on legacy rows with 0:1 aspect ratio across read and name-only update", () => {
    const { db, actorUserId } = createTestDb();
    const now = "2026-11-29T10:00:00.000Z";
    const legacyRules = {
      ...DEFAULT_TEMPLATE_RULES,
      carousel: { ...DEFAULT_TEMPLATE_RULES.carousel, aspectRatio: "0:1" },
      naming: { ...DEFAULT_TEMPLATE_RULES.naming, carouselPrefix: "CustomSlide" }
    };
    db.raw
      .prepare(
        `INSERT INTO export_templates (
           id, name, platform, market, version, is_default, rules_json, created_at, updated_at
         ) VALUES ('tpl_legacy_ratio', 'Legacy Ratio', 'shopee', 'PH', 1, 0, ?, ?, ?)`
      )
      .run(JSON.stringify(legacyRules), now, now);

    const loaded = getExportTemplate(db, "tpl_legacy_ratio");
    expect(loaded.rules.carousel.aspectRatio).toBe("");
    expect(loaded.rules.naming.carouselPrefix).toBe("CustomSlide");

    const renamed = updateExportTemplate(db, actorUserId, "tpl_legacy_ratio", {
      name: "Legacy Ratio Renamed"
    });
    expect(renamed.name).toBe("Legacy Ratio Renamed");
    expect(renamed.rules.carousel.aspectRatio).toBe("");
    expect(renamed.rules.naming.carouselPrefix).toBe("CustomSlide");
  });

  it("breaks timestamp ties deterministically across listExportTemplates and all resolveTemplateForListing tiers", () => {
    const { db } = createTestDb();
    db.raw.prepare("DELETE FROM export_templates").run();
    const rulesJson = JSON.stringify(DEFAULT_TEMPLATE_RULES);
    const sameTs = "2026-11-29T10:00:00.000Z";

    // Insert exact-match non-defaults in ascending ID order so rowid order opposes id DESC.
    const insert = db.raw.prepare(
      `INSERT INTO export_templates (
         id, name, platform, market, version, is_default, rules_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`
    );
    insert.run("tpl_a", "Exact A", "shopee", "PH", 0, rulesJson, sameTs, sameTs);
    insert.run("tpl_b", "Exact B", "shopee", "PH", 0, rulesJson, sameTs, sameTs);

    // Exact match tie -> id DESC picks tpl_b
    expect(resolveTemplateForListing(db, "shopee", "PH").id).toBe("tpl_b");
    expect(listExportTemplates(db, { platform: "shopee", market: "PH" }).map((t) => t.id)).toEqual([
      "tpl_b",
      "tpl_a"
    ]);

    // Platform fallback tie (unknown market SG) -> id DESC picks tpl_b
    expect(resolveTemplateForListing(db, "shopee", "SG").id).toBe("tpl_b");

    // Global fallback tie (unknown platform amazon): insert in descending ID order so rowid order opposes id ASC.
    db.raw.prepare("DELETE FROM export_templates").run();
    insert.run("tpl_z", "Global Z", "tiktok", "TH", 0, rulesJson, sameTs, sameTs);
    insert.run("tpl_a", "Global A", "tiktok", "TH", 0, rulesJson, sameTs, sameTs);
    expect(resolveTemplateForListing(db, "amazon", "US").id).toBe("tpl_a");
  });

  it("rejects blank trimmed name, platform, or market in create and update", () => {
    const { db, actorUserId } = createTestDb();
    expect(() =>
      createExportTemplate(db, actorUserId, {
        name: "   ",
        platform: "shopee",
        market: "PH",
        rules: DEFAULT_TEMPLATE_RULES
      })
    ).toThrow("模板名称、平台与市场不能为空");

    const created = createExportTemplate(db, actorUserId, {
      name: "Valid",
      platform: "shopee",
      market: "PH",
      rules: DEFAULT_TEMPLATE_RULES
    });

    expect(() =>
      updateExportTemplate(db, actorUserId, created.id, {
        platform: "   "
      })
    ).toThrow("模板名称、平台与市场不能为空");
  });
});

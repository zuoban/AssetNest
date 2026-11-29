import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import { AppError } from "../../src/server/http/errors.js";
import {
  copyListingPdpTo,
  createEmptyPdpContent,
  createListingPdpVersion,
  getListingPdp,
  restoreListingPdpVersion,
  saveListingPdpDraft
} from "../../src/server/modules/listings/pdp.js";
import { createListing, softDeleteListing } from "../../src/server/modules/listings/service.js";
import { createStore } from "../../src/server/modules/listings/stores.js";
import { createProduct } from "../../src/server/modules/products/service.js";
import {
  rebuildListingSearchDocument,
  searchEntityIds
} from "../../src/server/modules/search/service.js";

const tempDirs: string[] = [];
const dbs: AppDatabase[] = [];

function createTestEnv(): {
  db: AppDatabase;
  actorUserId: string;
  productId: string;
  storeId: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-pdp-service-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  dbs.push(db);

  const now = new Date().toISOString();
  const actorUserId = "usr_pdp_tester";
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, 'pdp_tester', 'PDP Tester', 'hash', 'admin', ?, ?)`
    )
    .run(actorUserId, now, now);

  const product = createProduct(db, actorUserId, {
    spu: "SPU-PDP-001",
    nameZh: "测试保温杯",
    nameEn: "Test Tumbler",
    specs: [{ specKey: "容量", specValue: "500", unit: "ml" }]
  });
  const store = createStore(db, actorUserId, {
    name: "Shopee PH Main",
    platform: "shopee",
    market: "PH",
    defaultLanguage: "en"
  });

  return { db, actorUserId, productId: product.id, storeId: store.id };
}

function expectAppError(fn: () => unknown, statusCode: number, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppError);
  expect((caught as AppError).statusCode).toBe(statusCode);
  expect((caught as AppError).code).toBe(code);
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("listing PDP service", () => {
  it("rejects explicit blank language and preserves existing draft language when omitted", () => {
    const { db, actorUserId, productId, storeId } = createTestEnv();
    const listing = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "PH Tumbler",
      language: "en"
    });

    expectAppError(
      () =>
        saveListingPdpDraft(db, actorUserId, listing.id, {
          language: "   ",
          content: createEmptyPdpContent()
        }),
      400,
      "VALIDATION_ERROR"
    );

    const withThai = saveListingPdpDraft(db, actorUserId, listing.id, {
      language: " th ",
      content: { ...createEmptyPdpContent(), title: "Thai Title" }
    });
    expect(withThai.language).toBe("th");
    expect(withThai.draft.language).toBe("th");

    const omittedLang = saveListingPdpDraft(db, actorUserId, listing.id, {
      content: { ...withThai.draft.content, notes: "internal note" }
    });
    expect(omittedLang.language).toBe("th");
    expect(omittedLang.draft.language).toBe("th");
    expect(omittedLang.draft.content.notes).toBe("internal note");
    expect(omittedLang.draft.revision).toBe(withThai.draft.revision + 1);
  });

  it("clears stale legacy search terms and repairs missing search rows on draft save", () => {
    const { db, actorUserId, productId, storeId } = createTestEnv();
    const listing = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "PH FTS Tumbler",
      language: "en"
    });

    // Inject malformed legacy draft content (numeric title & nested bullet) and rebuild FTS
    db.raw
      .prepare("UPDATE listing_pdp_drafts SET content_json = ? WHERE listing_id = ?")
      .run(
        JSON.stringify({
          title: 987654321,
          bullets: [["LegacyNestedBulletToken"]]
        }),
        listing.id
      );
    rebuildListingSearchDocument(db, listing.id);
    expect(searchEntityIds(db, "listing", "987654321")).toContain(listing.id);
    expect(searchEntityIds(db, "listing", "LegacyNestedBulletToken")).toContain(listing.id);

    // Saving a normalized draft clears the legacy terms from FTS
    saveListingPdpDraft(db, actorUserId, listing.id, {
      content: { ...createEmptyPdpContent(), notes: "normalized save" }
    });
    expect(searchEntityIds(db, "listing", "987654321")).not.toContain(listing.id);
    expect(searchEntityIds(db, "listing", "LegacyNestedBulletToken")).not.toContain(listing.id);

    // Deleting search_documents and search_fts rows is repaired on subsequent save
    db.raw
      .prepare("DELETE FROM search_documents WHERE entity_type = 'listing' AND entity_id = ?")
      .run(listing.id);
    db.raw
      .prepare("DELETE FROM search_fts WHERE entity_type = 'listing' AND entity_id = ?")
      .run(listing.id);
    expect(searchEntityIds(db, "listing", "PH FTS Tumbler")).not.toContain(listing.id);

    saveListingPdpDraft(db, actorUserId, listing.id, {
      content: { ...createEmptyPdpContent(), notes: "repair index" }
    });
    expect(searchEntityIds(db, "listing", "PH FTS Tumbler")).toContain(listing.id);
  });

  it("rolls back draft initialization on freeze failure and atomically creates versions on success", () => {
    const { db, actorUserId, productId, storeId } = createTestEnv();
    const listing = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Legacy Listing",
      language: "en"
    });

    // Simulate legacy listing without a draft row
    db.raw.prepare("DELETE FROM listing_pdp_drafts WHERE listing_id = ?").run(listing.id);

    // Force a failure late in the freeze transaction to prove draft init + version insert roll back together
    db.raw.exec(`
      CREATE TEMP TRIGGER fail_pdp_freeze_activity
      BEFORE INSERT ON activity_events
      WHEN NEW.action = 'listing.pdp.version_create'
      BEGIN
        SELECT RAISE(ABORT, 'forced_freeze_failure');
      END;
    `);
    expect(() => createListingPdpVersion(db, actorUserId, listing.id, { note: "rollback" })).toThrow(
      /forced_freeze_failure/
    );
    db.raw.exec("DROP TRIGGER temp.fail_pdp_freeze_activity;");

    const draftCountAfterRollback = db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM listing_pdp_drafts WHERE listing_id = ?")
      .get(listing.id) as { cnt: number };
    const versionCountAfterRollback = db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM pdp_versions WHERE listing_id = ?")
      .get(listing.id) as { cnt: number };
    expect(draftCountAfterRollback.cnt).toBe(0);
    expect(versionCountAfterRollback.cnt).toBe(0);

    // Normal freeze initializes draft, links basedOnVersionId, and creates v1 then v2
    const { version: v1, pdp: pdp1 } = createListingPdpVersion(db, actorUserId, listing.id, {
      note: "  initial freeze  "
    });
    expect(v1.versionNo).toBe(1);
    expect(v1.note).toBe("initial freeze");
    expect(v1.language).toBe("en");
    expect(pdp1.draft.basedOnVersionId).toBe(v1.id);

    const { version: v2, pdp: pdp2 } = createListingPdpVersion(db, actorUserId, listing.id, {
      note: "second freeze"
    });
    expect(v2.versionNo).toBe(2);
    expect(pdp2.draft.basedOnVersionId).toBe(v2.id);
    expect(pdp2.versions.map((v) => v.versionNo)).toEqual([2, 1]);
  });

  it("handles keepTargetLanguage, missing source draft, legacy blank language, and versionId validation on copy", () => {
    const { db, actorUserId, productId, storeId } = createTestEnv();
    const source = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Source Listing",
      language: "en"
    });
    const target = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Target Listing",
      language: "en"
    });
    const third = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Third Listing",
      language: "id"
    });

    // Give target a custom draft language and non-empty title
    saveListingPdpDraft(db, actorUserId, target.id, {
      language: "th-TH",
      content: { ...createEmptyPdpContent(), title: "Target Existing Title" }
    });

    // Copying from an uninitialized source clears target content without creating a source draft row
    db.raw.prepare("DELETE FROM listing_pdp_drafts WHERE listing_id = ?").run(source.id);
    const copiedEmpty = copyListingPdpTo(db, actorUserId, source.id, {
      targetListingId: target.id,
      keepTargetLanguage: true
    });
    expect(copiedEmpty.language).toBe("th-TH");
    expect(copiedEmpty.draft.language).toBe("th-TH");
    expect(copiedEmpty.draft.content.title).toBe("");
    const sourceDraftCount = db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM listing_pdp_drafts WHERE listing_id = ?")
      .get(source.id) as { cnt: number };
    expect(sourceDraftCount.cnt).toBe(0);

    // Blank legacy source draft language falls back to sourceListing.language when keepTargetLanguage is false
    saveListingPdpDraft(db, actorUserId, source.id, {
      language: "vi",
      content: { ...createEmptyPdpContent(), title: "UniqueCopiedSourceTitle" }
    });
    db.raw
      .prepare("UPDATE listing_pdp_drafts SET language = '   ' WHERE listing_id = ?")
      .run(source.id);
    const copiedBlankLegacyLang = copyListingPdpTo(db, actorUserId, source.id, {
      targetListingId: target.id,
      keepTargetLanguage: false
    });
    expect(copiedBlankLegacyLang.language).toBe("en");
    expect(copiedBlankLegacyLang.draft.content.title).toBe("UniqueCopiedSourceTitle");
    expect(searchEntityIds(db, "listing", "UniqueCopiedSourceTitle")).toContain(target.id);

    // Freeze a source version, then edit source draft and copy specifically from that version
    const { version: sourceV1 } = createListingPdpVersion(db, actorUserId, source.id, {
      note: "source v1"
    });
    expect(sourceV1.language).toBe("en");

    saveListingPdpDraft(db, actorUserId, source.id, {
      language: "vi",
      content: { ...createEmptyPdpContent(), title: "NewerUnfrozenDraft" }
    });
    saveListingPdpDraft(db, actorUserId, target.id, {
      language: "ms-MY",
      content: { ...createEmptyPdpContent(), title: "TempTargetTitle" }
    });

    const copiedFromVersion = copyListingPdpTo(db, actorUserId, source.id, {
      targetListingId: target.id,
      versionId: sourceV1.id,
      keepTargetLanguage: true
    });
    expect(copiedFromVersion.language).toBe("ms-MY");
    expect(copiedFromVersion.draft.content.title).toBe("UniqueCopiedSourceTitle");

    // Legacy historical version with whitespace-only language falls back to sourceListing.language on copy and restore
    const legacyBlankVerId = "ver-legacy-blank-lang";
    db.raw
      .prepare(
        `INSERT INTO pdp_versions (id, listing_id, language, version_no, content_json, note, created_at)
         VALUES (?, ?, '   ', 99, ?, 'legacy blank lang', ?)`
      )
      .run(
        legacyBlankVerId,
        source.id,
        JSON.stringify({ ...createEmptyPdpContent(), title: "LegacyBlankVerTitle" }),
        new Date().toISOString()
      );
    const copiedFromBlankLangVersion = copyListingPdpTo(db, actorUserId, source.id, {
      targetListingId: target.id,
      versionId: legacyBlankVerId,
      keepTargetLanguage: false
    });
    expect(copiedFromBlankLangVersion.language).toBe("en");
    expect(copiedFromBlankLangVersion.draft.content.title).toBe("LegacyBlankVerTitle");

    const restoredFromBlankLangVersion = restoreListingPdpVersion(
      db,
      actorUserId,
      source.id,
      legacyBlankVerId
    );
    expect(restoredFromBlankLangVersion.language).toBe("en");
    expect(restoredFromBlankLangVersion.draft.language).toBe("en");
    expect(restoredFromBlankLangVersion.draft.content.title).toBe("LegacyBlankVerTitle");

    // Foreign versionId (belonging to another listing) -> 404 NOT_FOUND
    const { version: thirdV1 } = createListingPdpVersion(db, actorUserId, third.id, {
      note: "third v1"
    });
    expectAppError(
      () =>
        copyListingPdpTo(db, actorUserId, source.id, {
          targetListingId: target.id,
          versionId: thirdV1.id
        }),
      404,
      "NOT_FOUND"
    );

    // Explicit empty/blank versionId -> 400 VALIDATION_ERROR
    expectAppError(
      () =>
        copyListingPdpTo(db, actorUserId, source.id, {
          targetListingId: target.id,
          versionId: "   "
        }),
      400,
      "VALIDATION_ERROR"
    );

    // Active self-copy -> 400 VALIDATION_ERROR
    expectAppError(
      () => copyListingPdpTo(db, actorUserId, source.id, { targetListingId: source.id }),
      400,
      "VALIDATION_ERROR"
    );
  });

  it("rejects PDP operations on soft-deleted listings with 404 and updates FTS on restore", () => {
    const { db, actorUserId, productId, storeId } = createTestEnv();
    const listing = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Restore Listing",
      language: "en"
    });
    const peer = createListing(db, actorUserId, {
      productId,
      storeId,
      displayName: "Peer Listing",
      language: "en"
    });

    saveListingPdpDraft(db, actorUserId, listing.id, {
      language: "en",
      content: { ...createEmptyPdpContent(), title: "RestorableVersionToken" }
    });
    const { version: v1 } = createListingPdpVersion(db, actorUserId, listing.id, { note: "v1" });

    saveListingPdpDraft(db, actorUserId, listing.id, {
      language: "th",
      content: { ...createEmptyPdpContent(), title: "OverwriteDraftToken" }
    });

    const restored = restoreListingPdpVersion(db, actorUserId, listing.id, v1.id);
    expect(restored.draft.content.title).toBe("RestorableVersionToken");
    expect(restored.draft.language).toBe("en");
    expect(restored.draft.basedOnVersionId).toBe(v1.id);
    expect(searchEntityIds(db, "listing", "RestorableVersionToken")).toContain(listing.id);

    softDeleteListing(db, actorUserId, listing.id);

    expectAppError(() => getListingPdp(db, listing.id), 404, "NOT_FOUND");
    expectAppError(
      () => saveListingPdpDraft(db, actorUserId, listing.id, { content: createEmptyPdpContent() }),
      404,
      "NOT_FOUND"
    );
    expectAppError(() => createListingPdpVersion(db, actorUserId, listing.id), 404, "NOT_FOUND");
    expectAppError(
      () => restoreListingPdpVersion(db, actorUserId, listing.id, v1.id),
      404,
      "NOT_FOUND"
    );
    // Soft-deleted self-copy returns 404 before active self-copy 400
    expectAppError(
      () => copyListingPdpTo(db, actorUserId, listing.id, { targetListingId: listing.id }),
      404,
      "NOT_FOUND"
    );
    expectAppError(
      () => copyListingPdpTo(db, actorUserId, listing.id, { targetListingId: peer.id }),
      404,
      "NOT_FOUND"
    );
    expectAppError(
      () => copyListingPdpTo(db, actorUserId, peer.id, { targetListingId: listing.id }),
      404,
      "NOT_FOUND"
    );
  });
});

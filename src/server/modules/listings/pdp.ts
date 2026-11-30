import crypto from "node:crypto";
import type {
  ListingPdpResponse,
  PdpContent,
  PdpDraftRecord,
  PdpSpecDiffItem,
  PdpSpecRow,
  PdpVersionRecord
} from "../../../shared/types.js";
import type { AppDatabase } from "../../db/database.js";
import { AppError } from "../../http/errors.js";
import { rebuildListingSearchDocument } from "../search/service.js";
import { recordActivity } from "../system/activity.js";

export function createEmptyPdpContent(): PdpContent {
  return {
    title: "",
    shortDescription: "",
    bullets: [],
    fullDescription: "",
    specs: [],
    packageList: "",
    usageInstructions: "",
    seoKeywords: "",
    notes: ""
  };
}

export function normalizePdpContent(raw: Partial<PdpContent> | null | undefined): PdpContent {
  const base = createEmptyPdpContent();
  if (!raw || typeof raw !== "object") {
    return base;
  }
  return {
    title: typeof raw.title === "string" ? raw.title : "",
    shortDescription: typeof raw.shortDescription === "string" ? raw.shortDescription : "",
    bullets: Array.isArray(raw.bullets)
      ? raw.bullets.filter((item): item is string => typeof item === "string")
      : [],
    fullDescription: typeof raw.fullDescription === "string" ? raw.fullDescription : "",
    specs: Array.isArray(raw.specs)
      ? raw.specs
          .filter((row): row is PdpSpecRow => Boolean(row && typeof row.specKey === "string"))
          .map((row) => ({
            specKey: String(row.specKey ?? "").trim(),
            specValue: String(row.specValue ?? "").trim(),
            unit: String(row.unit ?? "").trim()
          }))
          .filter((row) => row.specKey.length > 0 || row.specValue.length > 0)
      : [],
    packageList: typeof raw.packageList === "string" ? raw.packageList : "",
    usageInstructions: typeof raw.usageInstructions === "string" ? raw.usageInstructions : "",
    seoKeywords: typeof raw.seoKeywords === "string" ? raw.seoKeywords : "",
    notes: typeof raw.notes === "string" ? raw.notes : ""
  };
}

export function parsePdpContentJson(raw: string): PdpContent {
  try {
    return normalizePdpContent(JSON.parse(raw) as Partial<PdpContent>);
  } catch {
    return createEmptyPdpContent();
  }
}

export function countUnicodeCodePoints(text: string): number {
  return Array.from(text).length;
}

interface ActiveListingPdpRow {
  id: string;
  product_id: string;
  language: string;
  display_name: string;
}

interface PdpDraftDbRow {
  listing_id: string;
  language: string;
  content_json: string;
  revision: number;
  based_on_version_id: string | null;
  updated_at: string;
}

function ensureActiveListing(db: AppDatabase, listingId: string): ActiveListingPdpRow {
  const row = db.raw
    .prepare(
      "SELECT id, product_id, language, display_name FROM listings WHERE id = ? AND deleted_at IS NULL"
    )
    .get(listingId) as ActiveListingPdpRow | undefined;
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "上架链接不存在或已移入回收站");
  }
  return row;
}

function selectPdpDraftRow(db: AppDatabase, listingId: string): PdpDraftDbRow | undefined {
  return db.raw
    .prepare(
      `SELECT listing_id, language, content_json, revision, based_on_version_id, updated_at
       FROM listing_pdp_drafts
       WHERE listing_id = ?`
    )
    .get(listingId) as PdpDraftDbRow | undefined;
}

function ensurePdpDraftRowInTx(
  db: AppDatabase,
  listing: ActiveListingPdpRow,
  now: string
): PdpDraftDbRow {
  let draftRow = selectPdpDraftRow(db, listing.id);
  if (!draftRow) {
    const emptyJson = JSON.stringify(createEmptyPdpContent());
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO listing_pdp_drafts
           (listing_id, language, content_json, revision, based_on_version_id, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?)`
      )
      .run(listing.id, listing.language, emptyJson, now);
    draftRow = selectPdpDraftRow(db, listing.id);
  }
  return draftRow!;
}

function computeSpecDiff(productSpecs: PdpSpecRow[], pdpSpecs: PdpSpecRow[]): PdpSpecDiffItem[] {
  const pdpByKey = new Map<string, PdpSpecRow>();
  for (const row of pdpSpecs) {
    const key = row.specKey.trim().toLowerCase();
    if (key) {
      pdpByKey.set(key, row);
    }
  }
  const productKeys = new Set<string>();
  const diff: PdpSpecDiffItem[] = [];

  for (const prod of productSpecs) {
    const normKey = prod.specKey.trim().toLowerCase();
    if (!normKey) continue;
    productKeys.add(normKey);
    const existing = pdpByKey.get(normKey);
    if (!existing) {
      diff.push({
        specKey: prod.specKey,
        kind: "added_in_product",
        productValue: prod.specValue,
        productUnit: prod.unit
      });
    } else if (existing.specValue !== prod.specValue || existing.unit !== prod.unit) {
      diff.push({
        specKey: prod.specKey,
        kind: "changed_in_product",
        productValue: prod.specValue,
        productUnit: prod.unit,
        pdpValue: existing.specValue,
        pdpUnit: existing.unit
      });
    }
  }

  for (const row of pdpSpecs) {
    const normKey = row.specKey.trim().toLowerCase();
    if (normKey && !productKeys.has(normKey)) {
      diff.push({
        specKey: row.specKey,
        kind: "only_in_pdp",
        pdpValue: row.specValue,
        pdpUnit: row.unit
      });
    }
  }

  return diff;
}

function mapPdpDraft(draftRow: PdpDraftDbRow): PdpDraftRecord {
  const draftContent = parsePdpContentJson(draftRow.content_json);
  return {
    listingId: draftRow.listing_id,
    language: draftRow.language,
    content: draftContent,
    revision: draftRow.revision,
    basedOnVersionId: draftRow.based_on_version_id,
    titleCodePoints: countUnicodeCodePoints(draftContent.title),
    titleUtf8Bytes: Buffer.byteLength(draftContent.title, "utf8"),
    updatedAt: draftRow.updated_at
  };
}

function getProductSpecs(db: AppDatabase, productId: string): PdpSpecRow[] {
  const productSpecRows = db.raw
    .prepare(
      `SELECT spec_key, spec_value, unit
       FROM product_specs
       WHERE product_id = ?
       ORDER BY position ASC, id ASC`
    )
    .all(productId) as Array<{ spec_key: string; spec_value: string; unit: string }>;

  return productSpecRows.map((row) => ({
    specKey: row.spec_key,
    specValue: row.spec_value,
    unit: row.unit
  }));
}

function buildListingPdpResponse(
  db: AppDatabase,
  listing: ActiveListingPdpRow,
  draftRow: PdpDraftDbRow
): ListingPdpResponse {
  const draft = mapPdpDraft(draftRow);
  const versionRows = db.raw
    .prepare(
      `SELECT id, listing_id, language, version_no, content_json, note, created_at
       FROM pdp_versions
       WHERE listing_id = ?
       ORDER BY version_no DESC, id DESC`
    )
    .all(listing.id) as Array<{
    id: string;
    listing_id: string;
    language: string;
    version_no: number;
    content_json: string;
    note: string;
    created_at: string;
  }>;

  const versions: PdpVersionRecord[] = versionRows.map((row) => {
    const parsed = parsePdpContentJson(row.content_json);
    return {
      id: row.id,
      listingId: row.listing_id,
      language: row.language,
      versionNo: row.version_no,
      content: parsed,
      titleCodePoints: countUnicodeCodePoints(parsed.title),
      note: row.note,
      createdAt: row.created_at
    };
  });

  const productSpecs = getProductSpecs(db, listing.product_id);

  return {
    listingId: listing.id,
    language: draft.language,
    draft,
    versions,
    productSpecs,
    specDiff: computeSpecDiff(productSpecs, draft.content.specs)
  };
}

export function getListingPdp(db: AppDatabase, listingId: string): ListingPdpResponse {
  return db.transaction(() => {
    const listing = ensureActiveListing(db, listingId);
    const draftRow = ensurePdpDraftRowInTx(db, listing, new Date().toISOString());
    return buildListingPdpResponse(db, listing, draftRow);
  });
}

export function getListingPdpForRelease(
  db: AppDatabase,
  listingId: string
): Pick<ListingPdpResponse, "draft" | "specDiff"> {
  return db.transaction(() => {
    const listing = ensureActiveListing(db, listingId);
    const draftRow = ensurePdpDraftRowInTx(db, listing, new Date().toISOString());
    const draft = mapPdpDraft(draftRow);
    const productSpecs = getProductSpecs(db, listing.product_id);
    return { draft, specDiff: computeSpecDiff(productSpecs, draft.content.specs) };
  });
}

export function saveListingPdpDraft(
  db: AppDatabase,
  actorUserId: string,
  listingId: string,
  input: { language?: string; content: Partial<PdpContent> }
): ListingPdpResponse {
  let explicitLanguage: string | undefined;
  if (input.language !== undefined) {
    const trimmed = input.language.trim();
    if (!trimmed) {
      throw new AppError(400, "VALIDATION_ERROR", "文案语言不能为空");
    }
    explicitLanguage = trimmed;
  }

  const normalized = normalizePdpContent(input.content);
  const normalizedJson = JSON.stringify(normalized);
  const now = new Date().toISOString();

  return db.transaction(() => {
    const listing = ensureActiveListing(db, listingId);
    const existingDraft = selectPdpDraftRow(db, listingId);
    const nextLanguage = explicitLanguage ?? (existingDraft?.language.trim() || listing.language);

    db.raw
      .prepare(
        `INSERT INTO listing_pdp_drafts
           (listing_id, language, content_json, revision, based_on_version_id, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           language = excluded.language,
           content_json = excluded.content_json,
           revision = listing_pdp_drafts.revision + 1,
           updated_at = excluded.updated_at`
      )
      .run(listingId, nextLanguage, normalizedJson, now);

    db.raw
      .prepare("UPDATE listings SET updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(now, listingId);

    rebuildListingSearchDocument(db, listingId);
    recordActivity(db, {
      actorUserId,
      action: "listing.pdp.draft_save",
      objectType: "listing",
      objectId: listingId,
      details: {
        language: nextLanguage,
        titleCodePoints: countUnicodeCodePoints(normalized.title)
      }
    });

    const savedDraft = selectPdpDraftRow(db, listingId)!;
    return buildListingPdpResponse(db, listing, savedDraft);
  });
}

export function createListingPdpVersion(
  db: AppDatabase,
  actorUserId: string,
  listingId: string,
  input: { note?: string } = {}
): { version: PdpVersionRecord; pdp: ListingPdpResponse } {
  const versionId = crypto.randomUUID();
  const now = new Date().toISOString();
  const note = (input.note ?? "").trim();

  return db.transaction(() => {
    const listing = ensureActiveListing(db, listingId);
    const draftRow = ensurePdpDraftRowInTx(db, listing, now);
    const draftContent = parsePdpContentJson(draftRow.content_json);
    const snapshotLanguage = draftRow.language.trim() || listing.language;
    const maxRow = db.raw
      .prepare("SELECT COALESCE(MAX(version_no), 0) AS max_no FROM pdp_versions WHERE listing_id = ?")
      .get(listingId) as { max_no: number };
    const versionNo = Number(maxRow.max_no) + 1;

    db.raw
      .prepare(
        `INSERT INTO pdp_versions
           (id, listing_id, language, version_no, content_json, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        versionId,
        listingId,
        snapshotLanguage,
        versionNo,
        JSON.stringify(draftContent),
        note,
        now
      );

    db.raw
      .prepare(
        "UPDATE listing_pdp_drafts SET based_on_version_id = ?, updated_at = ? WHERE listing_id = ?"
      )
      .run(versionId, now, listingId);

    recordActivity(db, {
      actorUserId,
      action: "listing.pdp.version_create",
      objectType: "pdp_version",
      objectId: versionId,
      details: { listingId, versionNo, language: snapshotLanguage, note }
    });

    const updatedDraft = selectPdpDraftRow(db, listingId)!;
    const updatedPdp = buildListingPdpResponse(db, listing, updatedDraft);
    const createdVersion = updatedPdp.versions.find((ver) => ver.id === versionId)!;
    return { version: createdVersion, pdp: updatedPdp };
  });
}

export function restoreListingPdpVersion(
  db: AppDatabase,
  actorUserId: string,
  listingId: string,
  versionId: string
): ListingPdpResponse {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const listing = ensureActiveListing(db, listingId);
    const versionRow = db.raw
      .prepare(
        `SELECT id, listing_id, language, version_no, content_json
         FROM pdp_versions
         WHERE id = ? AND listing_id = ?`
      )
      .get(versionId, listingId) as
      | {
          id: string;
          listing_id: string;
          language: string;
          version_no: number;
          content_json: string;
        }
      | undefined;

    if (!versionRow) {
      throw new AppError(404, "NOT_FOUND", "历史 PDP 文案版本不存在");
    }

    const restoredLanguage = versionRow.language.trim() || listing.language;

    db.raw
      .prepare(
        `INSERT INTO listing_pdp_drafts
           (listing_id, language, content_json, revision, based_on_version_id, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           language = excluded.language,
           content_json = excluded.content_json,
           revision = listing_pdp_drafts.revision + 1,
           based_on_version_id = excluded.based_on_version_id,
           updated_at = excluded.updated_at`
      )
      .run(listingId, restoredLanguage, versionRow.content_json, versionRow.id, now);

    db.raw
      .prepare("UPDATE listings SET updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(now, listingId);

    rebuildListingSearchDocument(db, listingId);
    recordActivity(db, {
      actorUserId,
      action: "listing.pdp.restore_draft",
      objectType: "listing",
      objectId: listingId,
      details: { fromVersionId: versionId, fromVersionNo: versionRow.version_no }
    });

    const updatedDraft = selectPdpDraftRow(db, listingId)!;
    return buildListingPdpResponse(db, listing, updatedDraft);
  });
}

export function copyListingPdpTo(
  db: AppDatabase,
  actorUserId: string,
  sourceListingId: string,
  input: { targetListingId: string; versionId?: string; keepTargetLanguage?: boolean }
): ListingPdpResponse {
  let normalizedVersionId: string | undefined;
  if (input.versionId !== undefined) {
    const trimmed = input.versionId.trim();
    if (!trimmed) {
      throw new AppError(400, "VALIDATION_ERROR", "来源 PDP 历史版本 ID 不能为空");
    }
    normalizedVersionId = trimmed;
  }

  const now = new Date().toISOString();

  return db.transaction(() => {
    const sourceListing = ensureActiveListing(db, sourceListingId);
    if (sourceListingId === input.targetListingId) {
      throw new AppError(400, "VALIDATION_ERROR", "目标上架链接不能与来源相同");
    }
    const targetListing = ensureActiveListing(db, input.targetListingId);

    let sourceLanguage: string;
    let sourceContentJson: string;
    if (normalizedVersionId !== undefined) {
      const ver = db.raw
        .prepare("SELECT language, content_json FROM pdp_versions WHERE id = ? AND listing_id = ?")
        .get(normalizedVersionId, sourceListingId) as
        | { language: string; content_json: string }
        | undefined;
      if (!ver) {
        throw new AppError(404, "NOT_FOUND", "指定的来源 PDP 历史版本不存在");
      }
      sourceLanguage = ver.language.trim() || sourceListing.language;
      sourceContentJson = ver.content_json;
    } else {
      const sourceDraft = selectPdpDraftRow(db, sourceListingId);
      if (sourceDraft) {
        sourceLanguage = sourceDraft.language.trim() || sourceListing.language;
        sourceContentJson = JSON.stringify(parsePdpContentJson(sourceDraft.content_json));
      } else {
        sourceLanguage = sourceListing.language;
        sourceContentJson = JSON.stringify(createEmptyPdpContent());
      }
    }

    const existingTargetDraft = input.keepTargetLanguage
      ? selectPdpDraftRow(db, input.targetListingId)
      : undefined;
    const targetLanguage = input.keepTargetLanguage
      ? existingTargetDraft?.language.trim() || targetListing.language
      : sourceLanguage;

    db.raw
      .prepare(
        `INSERT INTO listing_pdp_drafts
           (listing_id, language, content_json, revision, based_on_version_id, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           language = excluded.language,
           content_json = excluded.content_json,
           revision = listing_pdp_drafts.revision + 1,
           based_on_version_id = NULL,
           updated_at = excluded.updated_at`
      )
      .run(input.targetListingId, targetLanguage, sourceContentJson, now);

    db.raw
      .prepare("UPDATE listings SET updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(now, input.targetListingId);

    rebuildListingSearchDocument(db, input.targetListingId);
    recordActivity(db, {
      actorUserId,
      action: "listing.pdp.copy_to",
      objectType: "listing",
      objectId: input.targetListingId,
      details: {
        sourceListingId,
        sourceVersionId: normalizedVersionId ?? null,
        targetLanguage
      }
    });

    const updatedTargetDraft = selectPdpDraftRow(db, input.targetListingId)!;
    return buildListingPdpResponse(db, targetListing, updatedTargetDraft);
  });
}

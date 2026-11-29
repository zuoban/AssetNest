import type { AppDatabase } from "../../db/database.js";

export type SearchEntityType = "asset" | "product" | "listing";

type SearchWriteOptions = {
  /** Only use when the entity has no existing FTS row, such as after clearing the index. */
  insertOnlyFts?: boolean;
};

export function upsertSearchDocument(
  db: AppDatabase,
  entityType: SearchEntityType,
  entityId: string,
  searchText: string,
  options?: SearchWriteOptions
): void {
  const normalized = searchText.replace(/\s+/g, " ").trim();
  const now = new Date().toISOString();

  db.raw
    .prepare(
      `INSERT INTO search_documents (entity_type, entity_id, search_text, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO UPDATE SET
         search_text = excluded.search_text,
         updated_at = excluded.updated_at`
    )
    .run(entityType, entityId, normalized, now);

  if (!options?.insertOnlyFts) {
    db.raw
      .prepare("DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?")
      .run(entityType, entityId);
  }

  if (normalized.length > 0) {
    db.raw
      .prepare("INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)")
      .run(entityType, entityId, normalized);
  }
}

export function removeSearchDocument(
  db: AppDatabase,
  entityType: SearchEntityType,
  entityId: string
): void {
  db.raw
    .prepare("DELETE FROM search_documents WHERE entity_type = ? AND entity_id = ?")
    .run(entityType, entityId);
  db.raw
    .prepare("DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?")
    .run(entityType, entityId);
}

export function rebuildProductSearchDocument(
  db: AppDatabase,
  productId: string,
  options?: SearchWriteOptions
): void {
  const product = db.raw
    .prepare(
      `SELECT id, spu, name_zh, name_en, category, brand_model, supplier_name, notes, deleted_at
       FROM products WHERE id = ?`
    )
    .get(productId) as
    | {
        id: string;
        spu: string;
        name_zh: string;
        name_en: string;
        category: string;
        brand_model: string;
        supplier_name: string;
        notes: string;
        deleted_at: string | null;
      }
    | undefined;

  if (!product || product.deleted_at !== null) {
    removeSearchDocument(db, "product", productId);
    return;
  }

  const specs = db.raw
    .prepare("SELECT spec_key, spec_value, unit FROM product_specs WHERE product_id = ?")
    .all(productId) as Array<{ spec_key: string; spec_value: string; unit: string }>;

  const skus = db.raw
    .prepare("SELECT code, name, attributes_json FROM skus WHERE product_id = ?")
    .all(productId) as Array<{ code: string; name: string; attributes_json: string }>;

  const parts: string[] = [
    product.spu,
    product.name_zh,
    product.name_en,
    product.category,
    product.brand_model,
    product.supplier_name,
    product.notes,
    ...specs.map((spec) => `${spec.spec_key} ${spec.spec_value} ${spec.unit}`),
    ...skus.map((sku) => `${sku.code} ${sku.name} ${sku.attributes_json}`)
  ];

  upsertSearchDocument(db, "product", productId, parts.filter(Boolean).join(" "), options);
}

export function rebuildAssetSearchDocument(
  db: AppDatabase,
  assetId: string,
  options?: SearchWriteOptions
): void {
  const asset = db.raw
    .prepare(
      `SELECT a.id, a.name, a.original_filename, a.purpose, a.source, a.notes, a.deleted_at,
              a.folder_id
       FROM assets a
       WHERE a.id = ?`
    )
    .get(assetId) as
    | {
        id: string;
        name: string;
        original_filename: string;
        purpose: string;
        source: string;
        notes: string;
        deleted_at: string | null;
        folder_id: string | null;
      }
    | undefined;

  if (!asset || asset.deleted_at !== null) {
    removeSearchDocument(db, "asset", assetId);
    return;
  }

  const folderNames: string[] = [];
  if (asset.folder_id) {
    const visited = new Set<string>();
    let cursor: string | null = asset.folder_id;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const folderRow = db.raw
        .prepare("SELECT name, parent_id FROM folders WHERE id = ?")
        .get(cursor) as { name: string; parent_id: string | null } | undefined;
      if (!folderRow) break;
      folderNames.push(folderRow.name);
      cursor = folderRow.parent_id;
    }
  }

  const versions = db.raw
    .prepare("SELECT original_filename, change_note, prompt_text FROM asset_versions WHERE asset_id = ?")
    .all(assetId) as Array<{
    original_filename: string;
    change_note: string;
    prompt_text: string;
  }>;

  const tags = db.raw
    .prepare(
      `SELECT t.name, t.dimension
       FROM asset_tags at
       JOIN tags t ON t.id = at.tag_id
       WHERE at.asset_id = ?`
    )
    .all(assetId) as Array<{ name: string; dimension: string }>;

  const products = db.raw
    .prepare(
      `SELECT p.spu, p.name_zh, p.name_en, p.category, p.brand_model
       FROM product_assets pa
       JOIN products p ON p.id = pa.product_id
       WHERE pa.asset_id = ? AND p.deleted_at IS NULL`
    )
    .all(assetId) as Array<{
    spu: string;
    name_zh: string;
    name_en: string;
    category: string;
    brand_model: string;
  }>;

  const parts: string[] = [
    asset.name,
    asset.original_filename,
    asset.purpose,
    asset.source,
    asset.notes,
    ...folderNames,
    ...versions.map((ver) => `${ver.original_filename} ${ver.change_note} ${ver.prompt_text}`),
    ...tags.map((tag) => `${tag.dimension} ${tag.name}`),
    ...products.map((prod) => `${prod.spu} ${prod.name_zh} ${prod.name_en} ${prod.category} ${prod.brand_model}`)
  ];

  upsertSearchDocument(db, "asset", assetId, parts.filter(Boolean).join(" "), options);
}

export function rebuildProductLinkedAssetSearchDocuments(db: AppDatabase, productId: string): void {
  const rows = db.raw
    .prepare(
      `SELECT pa.asset_id
       FROM product_assets pa
       JOIN assets a ON a.id = pa.asset_id
       WHERE pa.product_id = ? AND a.deleted_at IS NULL`
    )
    .all(productId) as Array<{ asset_id: string }>;
  for (const row of rows) {
    rebuildAssetSearchDocument(db, row.asset_id);
  }
}

export function rebuildProductLinkedListingSearchDocuments(
  db: AppDatabase,
  productId: string
): void {
  const exists = db.raw
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get() as { ok: number } | undefined;
  if (!exists) {
    return;
  }
  const rows = db.raw
    .prepare("SELECT id FROM listings WHERE product_id = ? AND deleted_at IS NULL")
    .all(productId) as Array<{ id: string }>;
  for (const row of rows) {
    rebuildListingSearchDocument(db, row.id);
  }
}

export function rebuildStoreLinkedListingSearchDocuments(db: AppDatabase, storeId: string): void {
  const exists = db.raw
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get() as { ok: number } | undefined;
  if (!exists) {
    return;
  }
  const rows = db.raw
    .prepare("SELECT id FROM listings WHERE store_id = ? AND deleted_at IS NULL")
    .all(storeId) as Array<{ id: string }>;
  for (const row of rows) {
    rebuildListingSearchDocument(db, row.id);
  }
}

export function rebuildListingSearchDocument(
  db: AppDatabase,
  listingId: string,
  options?: SearchWriteOptions
): void {
  const exists = db.raw
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get() as { ok: number } | undefined;
  if (!exists) {
    return;
  }

  const row = db.raw
    .prepare(
      `SELECT
         l.id, l.display_name, l.language, l.external_id, l.notes, l.deleted_at,
         p.spu, p.name_zh, p.name_en,
         s.name AS store_name, s.platform, s.market,
         d.content_json
       FROM listings l
       JOIN products p ON p.id = l.product_id
       JOIN stores s ON s.id = l.store_id
       LEFT JOIN listing_pdp_drafts d ON d.listing_id = l.id
       WHERE l.id = ?`
    )
    .get(listingId) as
    | {
        id: string;
        display_name: string;
        language: string;
        external_id: string | null;
        notes: string;
        deleted_at: string | null;
        spu: string;
        name_zh: string;
        name_en: string;
        store_name: string;
        platform: string;
        market: string;
        content_json: string | null;
      }
    | undefined;

  if (!row || row.deleted_at !== null) {
    removeSearchDocument(db, "listing", listingId);
    return;
  }

  let pdpParts: string[] = [];
  if (row.content_json) {
    try {
      const pdp = JSON.parse(row.content_json) as {
        title?: string;
        shortDescription?: string;
        bullets?: string[];
        fullDescription?: string;
        seoKeywords?: string;
      };
      pdpParts = [
        pdp.title ?? "",
        pdp.shortDescription ?? "",
        ...(Array.isArray(pdp.bullets) ? pdp.bullets : []),
        pdp.fullDescription ?? "",
        pdp.seoKeywords ?? ""
      ];
    } catch {
      // ignore malformed json
    }
  }

  const parts = [
    row.display_name,
    row.language,
    row.external_id ?? "",
    row.notes,
    row.spu,
    row.name_zh,
    row.name_en,
    row.store_name,
    row.platform,
    row.market,
    ...pdpParts
  ];

  upsertSearchDocument(db, "listing", listingId, parts.filter(Boolean).join(" "), options);
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export interface EntitySearchClause {
  clause: string;
  params: string[];
  empty?: boolean;
}

export function buildEntitySearchClause(
  db: AppDatabase,
  entityType: SearchEntityType,
  idExpr: string,
  rawQuery: string
): EntitySearchClause | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  const longTokens = tokens.filter((token) => Array.from(token).length >= 3);
  const shortTokens = tokens.filter((token) => Array.from(token).length < 3);

  if (longTokens.length > 0) {
    const matchQuery = longTokens.map(escapeFtsPhrase).join(" AND ");
    const hasFtsHit = db.raw
      .prepare(
        "SELECT 1 AS hit FROM search_fts WHERE entity_type = ? AND search_fts MATCH ? LIMIT 1"
      )
      .get(entityType, matchQuery) as { hit: number } | undefined;

    if (hasFtsHit) {
      if (shortTokens.length === 0) {
        return {
          clause: `${idExpr} IN (SELECT entity_id FROM search_fts WHERE entity_type = ? AND search_fts MATCH ?)`,
          params: [entityType, matchQuery]
        };
      }

      const shortClauses = shortTokens.map(() => "instr(lower(sd.search_text), lower(?)) > 0");
      return {
        clause: `${idExpr} IN (
          SELECT fts.entity_id
          FROM search_fts fts
          JOIN search_documents sd ON sd.entity_type = ? AND sd.entity_id = fts.entity_id
          WHERE fts.entity_type = ? AND fts.search_fts MATCH ? AND ${shortClauses.join(" AND ")}
        )`,
        params: [entityType, entityType, matchQuery, ...shortTokens]
      };
    }

    // Rare fallback when FTS5 trigram returns no match for 3+ char tokens
    const fallbackChecks = tokens.map(() => "instr(lower(sd.search_text), lower(?)) > 0");
    return {
      clause: `EXISTS (
        SELECT 1 FROM search_documents sd
        WHERE sd.entity_type = ? AND sd.entity_id = ${idExpr} AND ${fallbackChecks.join(" AND ")}
      )`,
      params: [entityType, ...tokens]
    };
  }

  // 1-2 char short token search via search_documents PK lookup / scan
  const shortChecks = shortTokens.map(() => "instr(lower(sd.search_text), lower(?)) > 0");
  return {
    clause: `EXISTS (
      SELECT 1 FROM search_documents sd
      WHERE sd.entity_type = ? AND sd.entity_id = ${idExpr} AND ${shortChecks.join(" AND ")}
    )`,
    params: [entityType, ...shortTokens]
  };
}

export function searchEntityIds(
  db: AppDatabase,
  entityType: SearchEntityType,
  rawQuery: string
): string[] {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return [];
  }

  const longTokens = tokens.filter((token) => Array.from(token).length >= 3);
  const shortTokens = tokens.filter((token) => Array.from(token).length < 3);

  const clauses: string[] = ["sd.entity_type = ?"];
  const params: Array<string> = [entityType];

  if (longTokens.length > 0) {
    const matchQuery = longTokens.map(escapeFtsPhrase).join(" AND ");
    clauses.push(
      `sd.entity_id IN (SELECT entity_id FROM search_fts WHERE entity_type = ? AND search_fts MATCH ?)`
    );
    params.push(entityType, matchQuery);
  }

  for (const token of shortTokens) {
    clauses.push("instr(lower(sd.search_text), lower(?)) > 0");
    params.push(token);
  }

  const ftsRows = db.raw
    .prepare(`SELECT sd.entity_id FROM search_documents sd WHERE ${clauses.join(" AND ")}`)
    .all(...params) as Array<{ entity_id: string }>;

  if (ftsRows.length > 0 || longTokens.length === 0) {
    return ftsRows.map((row) => row.entity_id);
  }

  const fallbackClauses = ["entity_type = ?"];
  const fallbackParams: Array<string> = [entityType];
  for (const token of tokens) {
    fallbackClauses.push("instr(lower(search_text), lower(?)) > 0");
    fallbackParams.push(token);
  }
  const fallbackRows = db.raw
    .prepare(`SELECT entity_id FROM search_documents WHERE ${fallbackClauses.join(" AND ")}`)
    .all(...fallbackParams) as Array<{ entity_id: string }>;
  return fallbackRows.map((row) => row.entity_id);
}

export function rebuildAllSearchDocuments(db: AppDatabase): {
  products: number;
  assets: number;
  listings: number;
} {
  return db.transaction(() => {
    db.raw.prepare("DELETE FROM search_documents").run();
    db.raw.prepare("DELETE FROM search_fts").run();
    const options = { insertOnlyFts: true };

    const productIds = db.raw
      .prepare("SELECT id FROM products WHERE deleted_at IS NULL")
      .all() as Array<{ id: string }>;
    for (const row of productIds) {
      rebuildProductSearchDocument(db, row.id, options);
    }

    const assetIds = db.raw
      .prepare("SELECT id FROM assets WHERE deleted_at IS NULL")
      .all() as Array<{ id: string }>;
    for (const row of assetIds) {
      rebuildAssetSearchDocument(db, row.id, options);
    }

    const listingsTableExists = db.raw
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
      .get() as { ok: number } | undefined;
    let listingCount = 0;
    if (listingsTableExists) {
      const listingIds = db.raw
        .prepare("SELECT id FROM listings WHERE deleted_at IS NULL")
        .all() as Array<{ id: string }>;
      for (const row of listingIds) {
        rebuildListingSearchDocument(db, row.id, options);
      }
      listingCount = listingIds.length;
    }

    return {
      products: productIds.length,
      assets: assetIds.length,
      listings: listingCount
    };
  });
}

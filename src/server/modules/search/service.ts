import type { AppDatabase } from "../../db/database.js";

export type SearchEntityType = "asset" | "product" | "listing";

type SearchWriteOptions = {
  /** Only use when the entity has no existing FTS row, such as after clearing the index. */
  insertOnlyFts?: boolean;
};

const UPSERT_SEARCH_DOCUMENT = `INSERT INTO search_documents (entity_type, entity_id, search_text, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(entity_type, entity_id) DO UPDATE SET
    search_text = excluded.search_text,
    updated_at = excluded.updated_at`;
const INSERT_SEARCH_FTS = "INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)";

function normalizeSearchText(searchText: string): string {
  return searchText.replace(/\s+/g, " ").trim();
}

interface ProductSearchSource {
  id: string;
  spu: string;
  name_zh: string;
  name_en: string;
  category: string;
  brand_model: string;
  supplier_name: string;
  notes: string;
}

interface ProductSpecSearchSource {
  spec_key: string;
  spec_value: string;
  unit: string;
}

interface ProductSkuSearchSource {
  code: string;
  name: string;
  attributes_json: string;
}

interface AssetSearchSource {
  id: string;
  name: string;
  original_filename: string;
  purpose: string;
  source: string;
  notes: string;
  folder_id: string | null;
}

interface AssetVersionSearchSource {
  original_filename: string;
  change_note: string;
  prompt_text: string;
}

interface AssetTagSearchSource {
  name: string;
  dimension: string;
}

interface AssetProductSearchSource {
  spu: string;
  name_zh: string;
  name_en: string;
  category: string;
  brand_model: string;
}

interface ListingSearchSource {
  id: string;
  display_name: string;
  language: string;
  external_id: string | null;
  notes: string;
  spu: string | null;
  name_zh: string | null;
  name_en: string | null;
  store_name: string | null;
  platform: string | null;
  market: string | null;
  content_json: string | null;
}

function listingSearchQuery(linkJoin: "JOIN" | "LEFT JOIN" = "JOIN"): string {
  return `SELECT
    l.id, l.display_name, l.language, l.external_id, l.notes, l.deleted_at,
    p.spu, p.name_zh, p.name_en,
    s.name AS store_name, s.platform, s.market,
    d.content_json, (p.id IS NOT NULL AND s.id IS NOT NULL) AS has_links
  FROM listings l
  ${linkJoin} products p ON p.id = l.product_id
  ${linkJoin} stores s ON s.id = l.store_id
  LEFT JOIN listing_pdp_drafts d ON d.listing_id = l.id`;
}

function hasListingsTable(db: AppDatabase): boolean {
  return db.raw
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get() !== undefined;
}

function formatProductSearchText(
  product: ProductSearchSource,
  specs: ProductSpecSearchSource[],
  skus: ProductSkuSearchSource[]
): string {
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
  return parts.filter(Boolean).join(" ");
}

function formatAssetSearchText(
  asset: AssetSearchSource,
  folderNames: string[],
  versions: AssetVersionSearchSource[],
  tags: AssetTagSearchSource[],
  products: AssetProductSearchSource[]
): string {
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
  return parts.filter(Boolean).join(" ");
}

function formatListingSearchText(row: ListingSearchSource): string {
  let pdpParts: unknown[] = [];
  if (row.content_json) {
    try {
      const pdp = JSON.parse(row.content_json) as {
        title?: unknown;
        shortDescription?: unknown;
        bullets?: unknown;
        fullDescription?: unknown;
        seoKeywords?: unknown;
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
  return parts.filter(Boolean).join(" ");
}

function createSortedGroupCursor<T>(
  iterator: IterableIterator<T>,
  getKey: (row: T) => bigint
): { take(targetKey: bigint): T[]; close(): void } {
  let nextResult = iterator.next();
  return {
    take(targetKey: bigint): T[] {
      while (!nextResult.done && getKey(nextResult.value) < targetKey) {
        nextResult = iterator.next();
      }
      const rows: T[] = [];
      while (!nextResult.done && getKey(nextResult.value) === targetKey) {
        rows.push(nextResult.value);
        nextResult = iterator.next();
      }
      return rows;
    },
    close() {
      iterator.return?.();
    }
  };
}

export function upsertSearchDocument(
  db: AppDatabase,
  entityType: SearchEntityType,
  entityId: string,
  searchText: string,
  options?: SearchWriteOptions
): void {
  const normalized = normalizeSearchText(searchText);
  const now = new Date().toISOString();

  db.raw
    .prepare(UPSERT_SEARCH_DOCUMENT)
    .run(entityType, entityId, normalized, now);

  if (!options?.insertOnlyFts) {
    db.raw
      .prepare("DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?")
      .run(entityType, entityId);
  }

  if (normalized.length > 0) {
    db.raw
      .prepare(INSERT_SEARCH_FTS)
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
    .prepare(
      "SELECT spec_key, spec_value, unit FROM product_specs WHERE product_id = ? ORDER BY position ASC, id ASC"
    )
    .all(productId) as unknown as ProductSpecSearchSource[];

  const skus = db.raw
    .prepare("SELECT code, name, attributes_json FROM skus WHERE product_id = ? ORDER BY created_at ASC, id ASC")
    .all(productId) as unknown as ProductSkuSearchSource[];

  upsertSearchDocument(
    db,
    "product",
    productId,
    formatProductSearchText(product, specs, skus),
    options
  );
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
    .prepare(
      "SELECT original_filename, change_note, prompt_text FROM asset_versions WHERE asset_id = ? ORDER BY version_no ASC, id ASC"
    )
    .all(assetId) as unknown as AssetVersionSearchSource[];

  const tags = db.raw
    .prepare(
      `SELECT t.name, t.dimension
       FROM asset_tags at
       JOIN tags t ON t.id = at.tag_id
       WHERE at.asset_id = ?
       ORDER BY t.dimension ASC, t.name ASC, t.id ASC`
    )
    .all(assetId) as unknown as AssetTagSearchSource[];

  const products = db.raw
    .prepare(
      `SELECT p.spu, p.name_zh, p.name_en, p.category, p.brand_model
       FROM product_assets pa
       JOIN products p ON p.id = pa.product_id
       WHERE pa.asset_id = ? AND p.deleted_at IS NULL
       ORDER BY p.id ASC`
    )
    .all(assetId) as unknown as AssetProductSearchSource[];

  upsertSearchDocument(
    db,
    "asset",
    assetId,
    formatAssetSearchText(asset, folderNames, versions, tags, products),
    options
  );
}

const SEARCH_IDS_FROM_JSON = "SELECT value FROM json_each(?)";

function deleteFtsRowsByIds(db: AppDatabase, entityType: SearchEntityType, idsJson: string): void {
  db.raw.prepare(
    `DELETE FROM search_fts
     WHERE entity_type = '${entityType}' AND entity_id IN (${SEARCH_IDS_FROM_JSON})`
  ).run(idsJson);
}

/** Rebuild a set of active products within the caller's transaction. */
export function rebuildActiveProductSearchDocuments(db: AppDatabase, productIds: readonly string[]): void {
  if (productIds.length === 0) return;

  deleteFtsRowsByIds(db, "product", JSON.stringify(productIds));
  for (const productId of productIds) {
    rebuildProductSearchDocument(db, productId, { insertOnlyFts: true });
  }
}

/** Rebuild a set of active assets within the caller's transaction. */
export function rebuildActiveAssetSearchDocuments(db: AppDatabase, assetIds: readonly string[]): void {
  if (assetIds.length === 0) return;

  deleteFtsRowsByIds(db, "asset", JSON.stringify(assetIds));
  for (const assetId of assetIds) {
    rebuildAssetSearchDocument(db, assetId, { insertOnlyFts: true });
  }
}

export function rebuildProductLinkedAssetSearchDocuments(
  db: AppDatabase,
  productIds: string | readonly string[]
): void {
  const batch = typeof productIds !== "string" && productIds.length > 1;
  const scopeValue = typeof productIds === "string" ? productIds : batch ? JSON.stringify(productIds) : productIds[0];
  if (scopeValue === undefined) return;
  // Drive the batch from the supplied IDs through both primary keys.
  const liveAssets = batch
    ? `FROM json_each(?) ids
       CROSS JOIN product_assets pa ON pa.product_id = ids.value
       CROSS JOIN assets a ON a.id = pa.asset_id
       WHERE a.deleted_at IS NULL`
    : `FROM product_assets pa
       JOIN assets a ON a.id = pa.asset_id
       WHERE pa.product_id = ? AND a.deleted_at IS NULL`;

  db.transaction(() => {
    // FTS IDs are unindexed, so skip the delete scan when no live assets are linked.
    if (!db.raw.prepare(`SELECT 1 ${liveAssets} LIMIT 1`).get(scopeValue)) return;
    db.raw.prepare(
      `DELETE FROM search_fts
       WHERE entity_type = 'asset' AND entity_id IN (SELECT pa.asset_id ${liveAssets})`
    ).run(scopeValue);

    const rows = db.raw.prepare(`SELECT ${batch ? "DISTINCT " : ""}pa.asset_id ${liveAssets}`);
    for (const row of rows.iterate(scopeValue) as IterableIterator<{ asset_id: string }>) {
      rebuildAssetSearchDocument(db, row.asset_id, { insertOnlyFts: true });
    }
  });
}

export function rebuildProductLinkedListingSearchDocuments(db: AppDatabase, productId: string): void {
  rebuildLinkedListingSearchDocuments(db, "product_id", productId);
}

export function rebuildStoreLinkedListingSearchDocuments(db: AppDatabase, storeId: string): void {
  rebuildLinkedListingSearchDocuments(db, "store_id", storeId);
}

function rebuildLinkedListingSearchDocuments(
  db: AppDatabase,
  linkColumn: "product_id" | "store_id",
  linkId: string
): void {
  if (!hasListingsTable(db)) return;

  db.transaction(() => {
    const scope = `l.${linkColumn} = ? AND l.deleted_at IS NULL`;
    const liveListings = `FROM listings l WHERE ${scope}`;
    // FTS IDs are unindexed. Skip the scan for an empty scope and build the ID set once otherwise.
    if (!db.raw.prepare(`SELECT 1 ${liveListings} LIMIT 1`).get(linkId)) return;
    db.raw.prepare(
      `DELETE FROM search_fts
       WHERE entity_type = 'listing' AND entity_id IN (SELECT l.id ${liveListings})`
    ).run(linkId);

    writeListingSearchDocuments(db, scope, linkId);
  });
}

/** Rebuild a set of active listings within the caller's transaction. */
export function rebuildActiveListingSearchDocuments(db: AppDatabase, listingIds: readonly string[]): void {
  if (listingIds.length === 0) return;

  const idsJson = JSON.stringify(listingIds);
  deleteFtsRowsByIds(db, "listing", idsJson);
  writeListingSearchDocuments(db, `l.id IN (${SEARCH_IDS_FROM_JSON}) AND l.deleted_at IS NULL`, idsJson);
}

function writeListingSearchDocuments(db: AppDatabase, scope: string, scopeValue: string): void {
  const upsertDoc = db.raw.prepare(UPSERT_SEARCH_DOCUMENT);
  const insertFts = db.raw.prepare(INSERT_SEARCH_FTS);
  const deleteDoc = db.raw.prepare("DELETE FROM search_documents WHERE entity_type = 'listing' AND entity_id = ?");
  const listings = db.raw.prepare(`${listingSearchQuery("LEFT JOIN")} WHERE ${scope}`);
  const now = new Date().toISOString();
  for (const row of listings.iterate(scopeValue) as IterableIterator<ListingSearchSource & { has_links: number }>) {
    // Older databases can contain live listings with dangling foreign keys.
    if (!row.has_links) {
      deleteDoc.run(row.id);
      continue;
    }
    const text = normalizeSearchText(formatListingSearchText(row));
    upsertDoc.run("listing", row.id, text, now);
    if (text.length > 0) insertFts.run("listing", row.id, text);
  }
}

export function rebuildListingSearchDocument(
  db: AppDatabase,
  listingId: string,
  options?: SearchWriteOptions
): void {
  if (!hasListingsTable(db)) return;

  const row = db.raw
    .prepare(`${listingSearchQuery()} WHERE l.id = ?`)
    .get(listingId) as (ListingSearchSource & { deleted_at: string | null }) | undefined;

  if (!row || row.deleted_at !== null) {
    removeSearchDocument(db, "listing", listingId);
    return;
  }

  upsertSearchDocument(db, "listing", listingId, formatListingSearchText(row), options);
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

    const now = new Date().toISOString();
    const insertDoc = db.raw.prepare(
      `INSERT INTO search_documents (entity_type, entity_id, search_text, updated_at)
       VALUES (?, ?, ?, ?)`
    );
    const insertFts = db.raw.prepare(
      "INSERT INTO search_fts (entity_type, entity_id, search_text) VALUES (?, ?, ?)"
    );
    const writeSearchDoc = (
      entityType: SearchEntityType,
      entityId: string,
      searchText: string
    ) => {
      const normalized = normalizeSearchText(searchText);
      insertDoc.run(entityType, entityId, normalized, now);
      if (normalized.length > 0) {
        insertFts.run(entityType, entityId, normalized);
      }
    };

    const prepareBigInt = (sql: string) => {
      const stmt = db.raw.prepare(sql);
      stmt.setReadBigInts(true);
      return stmt;
    };

    let productCount = 0;
    let specsCursor: ReturnType<typeof createSortedGroupCursor<ProductSpecSearchSource & { sort_key: bigint }>> | undefined;
    let skusCursor: ReturnType<typeof createSortedGroupCursor<ProductSkuSearchSource & { sort_key: bigint }>> | undefined;
    try {
      const productsStmt = prepareBigInt(
        `SELECT rowid AS sort_key, id, spu, name_zh, name_en, category, brand_model, supplier_name, notes
         FROM products
         WHERE deleted_at IS NULL
         ORDER BY rowid ASC`
      );
      specsCursor = createSortedGroupCursor(
        prepareBigInt(
          `SELECT p.rowid AS sort_key, ps.spec_key, ps.spec_value, ps.unit
           FROM product_specs ps
           JOIN products p ON p.id = ps.product_id
           WHERE p.deleted_at IS NULL
           ORDER BY p.rowid ASC, ps.position ASC, ps.id ASC`
        ).iterate() as IterableIterator<ProductSpecSearchSource & { sort_key: bigint }>,
        (row) => row.sort_key
      );
      skusCursor = createSortedGroupCursor(
        prepareBigInt(
          `SELECT p.rowid AS sort_key, s.code, s.name, s.attributes_json
           FROM skus s
           JOIN products p ON p.id = s.product_id
           WHERE p.deleted_at IS NULL
           ORDER BY p.rowid ASC, s.created_at ASC, s.id ASC`
        ).iterate() as IterableIterator<ProductSkuSearchSource & { sort_key: bigint }>,
        (row) => row.sort_key
      );
      for (const product of productsStmt.iterate() as IterableIterator<ProductSearchSource & { sort_key: bigint }>) {
        writeSearchDoc(
          "product",
          product.id,
          formatProductSearchText(
            product,
            specsCursor.take(product.sort_key),
            skusCursor.take(product.sort_key)
          )
        );
        productCount += 1;
      }
    } finally {
      specsCursor?.close();
      skusCursor?.close();
    }

    let assetCount = 0;
    const folderRows = db.raw
      .prepare("SELECT id, name, parent_id FROM folders")
      .all() as Array<{ id: string; name: string; parent_id: string | null }>;
    const folderMap = new Map(folderRows.map((row) => [row.id, row]));
    const resolveFolderNames = (folderId: string | null): string[] => {
      if (!folderId) return [];
      const names: string[] = [];
      const visited = new Set<string>();
      let cursor: string | null = folderId;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const folder = folderMap.get(cursor);
        if (!folder) break;
        names.push(folder.name);
        cursor = folder.parent_id;
      }
      return names;
    };

    let versionsCursor: ReturnType<typeof createSortedGroupCursor<AssetVersionSearchSource & { sort_key: bigint }>> | undefined;
    let tagsCursor: ReturnType<typeof createSortedGroupCursor<AssetTagSearchSource & { sort_key: bigint }>> | undefined;
    let productsByAssetCursor: ReturnType<typeof createSortedGroupCursor<AssetProductSearchSource & { sort_key: bigint }>> | undefined;
    try {
      const assetsStmt = prepareBigInt(
        `SELECT rowid AS sort_key, id, name, original_filename, purpose, source, notes, folder_id
         FROM assets
         WHERE deleted_at IS NULL
         ORDER BY rowid ASC`
      );
      versionsCursor = createSortedGroupCursor(
        prepareBigInt(
          `SELECT a.rowid AS sort_key, av.original_filename, av.change_note, av.prompt_text
           FROM asset_versions av
           JOIN assets a ON a.id = av.asset_id
           WHERE a.deleted_at IS NULL
           ORDER BY a.rowid ASC, av.version_no ASC, av.id ASC`
        ).iterate() as IterableIterator<AssetVersionSearchSource & { sort_key: bigint }>,
        (row) => row.sort_key
      );
      tagsCursor = createSortedGroupCursor(
        prepareBigInt(
          `SELECT a.rowid AS sort_key, t.name, t.dimension
           FROM asset_tags at
           JOIN tags t ON t.id = at.tag_id
           JOIN assets a ON a.id = at.asset_id
           WHERE a.deleted_at IS NULL
           ORDER BY a.rowid ASC, t.dimension ASC, t.name ASC, t.id ASC`
        ).iterate() as IterableIterator<AssetTagSearchSource & { sort_key: bigint }>,
        (row) => row.sort_key
      );
      productsByAssetCursor = createSortedGroupCursor(
        prepareBigInt(
          `SELECT a.rowid AS sort_key, p.spu, p.name_zh, p.name_en, p.category, p.brand_model
           FROM product_assets pa
           JOIN products p ON p.id = pa.product_id
           JOIN assets a ON a.id = pa.asset_id
           WHERE a.deleted_at IS NULL AND p.deleted_at IS NULL
           ORDER BY a.rowid ASC, p.id ASC`
        ).iterate() as IterableIterator<AssetProductSearchSource & { sort_key: bigint }>,
        (row) => row.sort_key
      );
      for (const asset of assetsStmt.iterate() as IterableIterator<AssetSearchSource & { sort_key: bigint }>) {
        writeSearchDoc(
          "asset",
          asset.id,
          formatAssetSearchText(
            asset,
            resolveFolderNames(asset.folder_id),
            versionsCursor.take(asset.sort_key),
            tagsCursor.take(asset.sort_key),
            productsByAssetCursor.take(asset.sort_key)
          )
        );
        assetCount += 1;
      }
    } finally {
      versionsCursor?.close();
      tagsCursor?.close();
      productsByAssetCursor?.close();
    }

    let listingCount = 0;
    if (hasListingsTable(db)) {
      const listingStmt = db.raw.prepare(`${listingSearchQuery()} WHERE l.deleted_at IS NULL`);

      for (const listing of listingStmt.iterate() as IterableIterator<ListingSearchSource>) {
        writeSearchDoc("listing", listing.id, formatListingSearchText(listing));
        listingCount += 1;
      }
    }

    return {
      products: productCount,
      assets: assetCount,
      listings: listingCount
    };
  });
}

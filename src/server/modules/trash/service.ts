import type {
  ListingStatus,
  PaginatedResponse,
  TrashAssetItem,
  TrashListingItem,
  TrashItemByType,
  TrashPageQuery,
  TrashProductItem,
  TrashResponse,
  TrashType
} from "../../../shared/types.js";
import type { AppDatabase } from "../../db/database.js";
import {
  rebuildActiveAssetSearchDocuments,
  rebuildActiveListingSearchDocuments,
  rebuildActiveProductSearchDocuments,
  rebuildProductLinkedAssetSearchDocuments
} from "../search/service.js";
import { recordActivity } from "../system/activity.js";

type TrashPagination = Pick<TrashPageQuery, "page" | "pageSize">;

function selectTrashRows<Row>(
  db: AppDatabase,
  columns: string,
  from: string,
  alias: string,
  pagination?: TrashPagination
): { rows: Row[]; total: number } {
  const scope = `${from} WHERE ${alias}.deleted_at IS NOT NULL`;
  const select = `SELECT ${columns} ${scope} ORDER BY ${alias}.deleted_at DESC`;
  if (!pagination) {
    const rows = db.raw.prepare(select).all() as Row[];
    return { rows, total: rows.length };
  }

  const { page, pageSize } = pagination;
  const { total } = db.raw.prepare(`SELECT COUNT(*) AS total ${scope}`).get() as { total: number };
  if (page > Math.ceil(total / pageSize)) return { rows: [], total };

  const rows = db.raw
    .prepare(`${select}, ${alias}.id DESC LIMIT ? OFFSET ?`)
    .all(pageSize, (page - 1) * pageSize) as Row[];
  return { rows, total };
}

function listTrashAssets(db: AppDatabase, pagination?: TrashPagination) {
  const { rows, total } = selectTrashRows<{
    id: string;
    name: string;
    original_filename: string;
    asset_type: TrashAssetItem["assetType"];
    current_version_id: string;
    thumb_status: TrashAssetItem["thumbStatus"];
    size_bytes: number;
    deleted_at: string;
    product_count: number;
    tag_count: number;
  }>(
    db,
    `a.id, a.name, a.original_filename, a.asset_type, a.current_version_id,
     av.thumb_status, f.size_bytes, a.deleted_at,
     (SELECT COUNT(*) FROM product_assets pa WHERE pa.asset_id = a.id) AS product_count,
     (SELECT COUNT(*) FROM asset_tags at WHERE at.asset_id = a.id) AS tag_count`,
    `FROM assets a
     JOIN asset_versions av ON av.id = a.current_version_id
     JOIN files f ON f.id = av.file_id`,
    "a",
    pagination
  );

  const items: TrashAssetItem[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    originalFilename: row.original_filename,
    assetType: row.asset_type,
    sizeBytes: Number(row.size_bytes),
    currentVersionId: row.current_version_id,
    thumbStatus: row.thumb_status,
    productCount: Number(row.product_count ?? 0),
    tagCount: Number(row.tag_count ?? 0),
    deletedAt: row.deleted_at
  }));
  return { items, total };
}

function listTrashProducts(db: AppDatabase, pagination?: TrashPagination) {
  const { rows, total } = selectTrashRows<{
    id: string;
    spu: string;
    name_zh: string;
    name_en: string;
    deleted_at: string;
    sku_count: number;
    asset_count: number;
  }>(
    db,
    `p.id, p.spu, p.name_zh, p.name_en, p.deleted_at,
     (SELECT COUNT(*) FROM skus s WHERE s.product_id = p.id) AS sku_count,
     (SELECT COUNT(*) FROM product_assets pa WHERE pa.product_id = p.id) AS asset_count`,
    "FROM products p",
    "p",
    pagination
  );

  const items: TrashProductItem[] = rows.map((row) => ({
    id: row.id,
    spu: row.spu,
    nameZh: row.name_zh,
    nameEn: row.name_en,
    skuCount: Number(row.sku_count ?? 0),
    assetCount: Number(row.asset_count ?? 0),
    deletedAt: row.deleted_at
  }));
  return { items, total };
}

function listTrashListings(db: AppDatabase, pagination?: TrashPagination) {
  const hasListingsTable = db.raw
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get();
  if (!hasListingsTable) return { items: [], total: 0 };

  const { rows, total } = selectTrashRows<{
    id: string;
    product_id: string;
    product_spu: string;
    product_name_zh: string;
    store_id: string;
    store_name: string;
    platform: string;
    market: string;
    display_name: string;
    language: string;
    status: ListingStatus;
    deleted_at: string;
  }>(
    db,
    `l.id, l.product_id, p.spu AS product_spu, p.name_zh AS product_name_zh,
     l.store_id, s.name AS store_name, s.platform, s.market,
     l.display_name, l.language, l.status, l.deleted_at`,
    `FROM listings l
     JOIN products p ON p.id = l.product_id
     JOIN stores s ON s.id = l.store_id`,
    "l",
    pagination
  );

  const items: TrashListingItem[] = rows.map((row) => ({
    id: row.id,
    productId: row.product_id,
    productSpu: row.product_spu,
    productNameZh: row.product_name_zh,
    storeId: row.store_id,
    storeName: row.store_name,
    platform: row.platform,
    market: row.market,
    displayName: row.display_name,
    language: row.language,
    status: row.status,
    deletedAt: row.deleted_at
  }));
  return { items, total };
}

export function listTrash(db: AppDatabase): TrashResponse {
  return {
    assets: listTrashAssets(db).items,
    products: listTrashProducts(db).items,
    listings: listTrashListings(db).items
  };
}

const trashPageQueries = {
  asset: listTrashAssets,
  product: listTrashProducts,
  listing: listTrashListings
};

export function listTrashPage(
  db: AppDatabase,
  { type, page, pageSize }: TrashPageQuery
): PaginatedResponse<TrashItemByType[TrashType]> {
  return { ...trashPageQueries[type](db, { page, pageSize }), page, pageSize };
}

export function restoreFromTrash(
  db: AppDatabase,
  actorUserId: string,
  input: { type: "asset" | "product" | "listing"; ids: string[] }
): { restoredCount: number } {
  const uniqueIds = Array.from(new Set(input.ids));
  if (uniqueIds.length === 0) {
    return { restoredCount: 0 };
  }

  const now = new Date().toISOString();
  let restoredCount = 0;

  db.transaction(() => {
    if (input.type === "asset") {
      const stmt = db.raw.prepare(
        "UPDATE assets SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL"
      );
      const restoredIds: string[] = [];
      for (const id of uniqueIds) {
        const res = stmt.run(now, id);
        if (res.changes > 0) {
          restoredIds.push(id);
        }
      }
      restoredCount = restoredIds.length;
      rebuildActiveAssetSearchDocuments(db, restoredIds);
    } else if (input.type === "product") {
      const stmt = db.raw.prepare(
        "UPDATE products SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL"
      );
      const restoredIds: string[] = [];
      for (const id of uniqueIds) {
        const res = stmt.run(now, id);
        if (res.changes > 0) {
          restoredIds.push(id);
        }
      }
      restoredCount = restoredIds.length;
      rebuildActiveProductSearchDocuments(db, restoredIds);
      rebuildProductLinkedAssetSearchDocuments(db, restoredIds);
    } else {
      const stmt = db.raw.prepare(
        "UPDATE listings SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL"
      );
      const restoredIds: string[] = [];
      for (const id of uniqueIds) {
        const res = stmt.run(now, id);
        if (res.changes > 0) {
          restoredIds.push(id);
        }
      }
      restoredCount = restoredIds.length;
      rebuildActiveListingSearchDocuments(db, restoredIds);
    }

    recordActivity(db, {
      actorUserId,
      action: `trash.restore.${input.type}`,
      objectType: input.type,
      objectId: uniqueIds.length === 1 ? uniqueIds[0]! : null,
      details: { count: restoredCount }
    });
  });

  return { restoredCount };
}

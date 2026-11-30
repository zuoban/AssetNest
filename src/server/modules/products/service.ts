import crypto from "node:crypto";
import type {
  AppearanceConstraints,
  PaginatedResponse,
  ProductCostInputs,
  ProductDetail,
  ProductShippingAttributes,
  ProductSpec,
  ProductStatus,
  ProductSummary,
  SkuRecord,
  SkuStatus
} from "../../../shared/types.js";
import type { AppDatabase } from "../../db/database.js";
import { AppError } from "../../http/errors.js";
import {
  buildEntitySearchClause,
  rebuildProductLinkedAssetSearchDocuments,
  rebuildProductLinkedListingSearchDocuments,
  rebuildProductSearchDocument
} from "../search/service.js";
import { recordActivity } from "../system/activity.js";

export interface ProductListQuery {
  q?: string;
  status?: ProductStatus;
  category?: string;
  page: number;
  pageSize: number;
}

export interface CreateProductInput extends Partial<ProductCostInputs & ProductShippingAttributes> {
  spu: string;
  nameZh: string;
  nameEn?: string;
  category?: string;
  brandModel?: string;
  supplierName?: string;
  supplierUrl?: string;
  status?: ProductStatus;
  notes?: string;
  appearanceConstraints?: AppearanceConstraints;
  specs?: Array<{ specKey: string; specValue: string; unit?: string; position?: number }>;
}

export interface UpdateProductInput extends Partial<ProductCostInputs & ProductShippingAttributes> {
  spu?: string;
  nameZh?: string;
  nameEn?: string;
  category?: string;
  brandModel?: string;
  supplierName?: string;
  supplierUrl?: string;
  coverVersionId?: string | null;
  status?: ProductStatus;
  notes?: string;
  appearanceConstraints?: AppearanceConstraints;
  specs?: Array<{ specKey: string; specValue: string; unit?: string; position?: number }>;
}

export interface CreateSkuInput {
  code: string;
  name: string;
  attributes?: Record<string, string>;
  extraSpecs?: Array<{ specKey: string; specValue: string; unit?: string }>;
  primaryAssetVersionId?: string | null;
  status?: SkuStatus;
}

export interface UpdateSkuInput {
  code?: string;
  name?: string;
  attributes?: Record<string, string>;
  extraSpecs?: Array<{ specKey: string; specValue: string; unit?: string }>;
  primaryAssetVersionId?: string | null;
  status?: SkuStatus;
}

const productNumericColumns = {
  purchasePrice: "purchase_price",
  cartonLengthCm: "carton_length_cm",
  cartonWidthCm: "carton_width_cm",
  cartonHeightCm: "carton_height_cm",
  unitsPerCarton: "units_per_carton",
  seaFreightRate: "sea_freight_rate",
  weightG: "weight_g",
  packageLengthCm: "package_length_cm",
  packageWidthCm: "package_width_cm",
  packageHeightCm: "package_height_cm"
} as const satisfies Record<keyof (ProductCostInputs & ProductShippingAttributes), string>;

const productNumericKeys = Object.keys(productNumericColumns) as Array<keyof typeof productNumericColumns>;

interface ProductRow {
  id: string;
  spu: string;
  name_zh: string;
  name_en: string;
  category: string;
  brand_model: string;
  supplier_name: string;
  supplier_url: string;
  cover_version_id: string | null;
  cover_asset_id: string | null;
  status: ProductStatus;
  notes: string;
  appearance_constraints_json: string;
  sku_count: number;
  asset_count: number;
  created_at: string;
  updated_at: string;
}

interface SkuRow {
  id: string;
  product_id: string;
  code: string;
  name: string;
  attributes_json: string;
  attributes_canonical: string;
  extra_specs_json: string;
  primary_asset_version_id: string | null;
  status: SkuStatus;
  created_at: string;
  updated_at: string;
}

export function canonicalizeSkuAttributes(attributes: Record<string, string>): {
  normalized: Record<string, string>;
  canonical: string;
} {
  const seenLowerKeys = new Set<string>();
  const entries: Array<readonly [string, string, string]> = [];
  for (const [rawKey, rawValue] of Object.entries(attributes)) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey === "__proto__") {
      throw new AppError(400, "VALIDATION_ERROR", '规格属性名不能为 "__proto__"');
    }
    if (seenLowerKeys.has(lowerKey)) {
      throw new AppError(400, "VALIDATION_ERROR", `规格属性 "${key}" 存在重复定义`);
    }
    seenLowerKeys.add(lowerKey);
    entries.push([key, value, lowerKey] as const);
  }

  entries.sort(([leftKey, , leftLower], [rightKey, , rightLower]) => {
    const cmp = leftKey.localeCompare(rightKey, "en");
    if (cmp !== 0) {
      return cmp;
    }
    return leftLower < rightLower ? -1 : leftLower > rightLower ? 1 : 0;
  });

  const normalized = Object.fromEntries(entries.map(([key, value]) => [key, value]));
  const canonical = JSON.stringify(
    entries.map(([, value, lowerKey]) => [lowerKey, value.toLowerCase()])
  );
  return { normalized, canonical };
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function storedAttributesCanonical(skuId: string, canonical: string): string {
  return canonical === "[]" ? `empty:${skuId}` : canonical;
}

function skuAttributePairSignature(canonical: string): string | undefined {
  const pairs = safeJsonParse<unknown>(canonical, null);
  if (!Array.isArray(pairs) || pairs.length === 0) {
    return undefined;
  }

  const serializedPairs: string[] = [];
  for (const pair of pairs) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string"
    ) {
      return undefined;
    }
    serializedPairs.push(JSON.stringify(pair));
  }
  return JSON.stringify(serializedPairs.sort());
}

function ensureUniqueSkuAttributePairs(
  db: AppDatabase,
  productId: string,
  skuId: string,
  signature: string | undefined
): void {
  if (signature === undefined) {
    return;
  }

  // Older canonical strings can store the same pairs in a different order.
  const rows = db.raw
    .prepare("SELECT attributes_canonical FROM skus WHERE product_id = ? AND id <> ?")
    .all(productId, skuId) as Array<{ attributes_canonical: string }>;
  if (rows.some((row) => skuAttributePairSignature(row.attributes_canonical) === signature)) {
    throw new AppError(409, "CONFLICT", "当前商品下已存在相同规格组合的 SKU");
  }
}

function mapProductSummary(row: ProductRow): ProductSummary {
  return {
    id: row.id,
    spu: row.spu,
    nameZh: row.name_zh,
    nameEn: row.name_en,
    category: row.category,
    brandModel: row.brand_model,
    supplierName: row.supplier_name,
    supplierUrl: row.supplier_url,
    coverVersionId: row.cover_version_id,
    coverAssetId: row.cover_asset_id,
    status: row.status,
    notes: row.notes,
    skuCount: Number(row.sku_count ?? 0),
    assetCount: Number(row.asset_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapSkuRow(row: SkuRow): SkuRecord {
  return {
    id: row.id,
    productId: row.product_id,
    code: row.code,
    name: row.name,
    attributes: safeJsonParse<Record<string, string>>(row.attributes_json, {}),
    attributesCanonical: row.attributes_canonical,
    extraSpecs: safeJsonParse<Array<{ specKey: string; specValue: string; unit?: string }>>(
      row.extra_specs_json,
      []
    ),
    primaryAssetVersionId: row.primary_asset_version_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof AppError || !(err instanceof Error)) {
    return false;
  }
  return /UNIQUE constraint failed/i.test(err.message);
}

export function listProducts(
  db: AppDatabase,
  query: ProductListQuery
): PaginatedResponse<ProductSummary> {
  const clauses: string[] = ["p.deleted_at IS NULL"];
  const params: Array<string | number> = [];

  if (query.status) {
    clauses.push("p.status = ?");
    params.push(query.status);
  }
  if (query.category) {
    clauses.push("p.category = ?");
    params.push(query.category);
  }

  if (query.q && query.q.trim().length > 0) {
    const searchPredicate = buildEntitySearchClause(db, "product", "p.id", query.q);
    if (searchPredicate) {
      if (searchPredicate.empty) {
        return { items: [], total: 0, page: query.page, pageSize: query.pageSize };
      }
      clauses.push(searchPredicate.clause);
      params.push(...searchPredicate.params);
    }
  }

  const whereSql = clauses.join(" AND ");
  const countRow = db.raw
    .prepare(`SELECT COUNT(*) AS count FROM products p WHERE ${whereSql}`)
    .get(...params) as { count: number };
  const total = Number(countRow.count ?? 0);
  if (query.page > Math.ceil(total / query.pageSize)) {
    return { items: [], total, page: query.page, pageSize: query.pageSize };
  }

  const offset = (query.page - 1) * query.pageSize;
  const rows = db.raw
    .prepare(
      `SELECT
         p.id, p.spu, p.name_zh, p.name_en, p.category, p.brand_model,
         p.supplier_name, p.supplier_url, p.cover_version_id,
         (SELECT av.asset_id FROM asset_versions av WHERE av.id = p.cover_version_id) AS cover_asset_id,
         p.status, p.notes, p.appearance_constraints_json, p.created_at, p.updated_at,
         (SELECT COUNT(*) FROM skus s WHERE s.product_id = p.id) AS sku_count,
         (SELECT COUNT(*) FROM product_assets pa JOIN assets a ON a.id = pa.asset_id WHERE pa.product_id = p.id AND a.deleted_at IS NULL) AS asset_count
       FROM products p
       WHERE ${whereSql}
       ORDER BY p.updated_at DESC, p.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, query.pageSize, offset) as unknown as ProductRow[];

  return {
    items: rows.map(mapProductSummary),
    total,
    page: query.page,
    pageSize: query.pageSize
  };
}

export function getProductDetail(db: AppDatabase, productId: string): ProductDetail {
  const row = db.raw
    .prepare(
      `SELECT
         p.id, p.spu, p.name_zh, p.name_en, p.category, p.brand_model,
         p.supplier_name, p.supplier_url, p.cover_version_id,
         (SELECT av.asset_id FROM asset_versions av WHERE av.id = p.cover_version_id) AS cover_asset_id,
         ${productNumericKeys.map((key) => `p.${productNumericColumns[key]} AS ${key}`).join(", ")},
         p.status, p.notes, p.appearance_constraints_json, p.created_at, p.updated_at,
         (SELECT COUNT(*) FROM skus s WHERE s.product_id = p.id) AS sku_count,
         (SELECT COUNT(*) FROM product_assets pa JOIN assets a ON a.id = pa.asset_id WHERE pa.product_id = p.id AND a.deleted_at IS NULL) AS asset_count
       FROM products p
       WHERE p.id = ? AND p.deleted_at IS NULL`
    )
    .get(productId) as unknown as (ProductRow & ProductCostInputs & ProductShippingAttributes) | undefined;

  if (!row) {
    throw new AppError(404, "NOT_FOUND", "商品不存在或已进入回收站");
  }

  const specRows = db.raw
    .prepare(
      `SELECT id, spec_key, spec_value, unit, position
       FROM product_specs
       WHERE product_id = ?
       ORDER BY position ASC, rowid ASC`
    )
    .all(productId) as Array<{
    id: string;
    spec_key: string;
    spec_value: string;
    unit: string;
    position: number;
  }>;

  const skuRows = db.raw
    .prepare(
      `SELECT id, product_id, code, name, attributes_json, attributes_canonical,
              extra_specs_json, primary_asset_version_id, status, created_at, updated_at
       FROM skus
       WHERE product_id = ?
       ORDER BY created_at ASC`
    )
    .all(productId) as unknown as SkuRow[];

  const specs: ProductSpec[] = specRows.map((spec) => ({
    id: spec.id,
    specKey: spec.spec_key,
    specValue: spec.spec_value,
    unit: spec.unit,
    position: spec.position
  }));

  return {
    ...mapProductSummary(row),
    purchasePrice: row.purchasePrice,
    cartonLengthCm: row.cartonLengthCm,
    cartonWidthCm: row.cartonWidthCm,
    cartonHeightCm: row.cartonHeightCm,
    unitsPerCarton: row.unitsPerCarton,
    seaFreightRate: row.seaFreightRate,
    weightG: row.weightG,
    packageLengthCm: row.packageLengthCm,
    packageWidthCm: row.packageWidthCm,
    packageHeightCm: row.packageHeightCm,
    appearanceConstraints: safeJsonParse<AppearanceConstraints>(row.appearance_constraints_json, {}),
    specs,
    skus: skuRows.map(mapSkuRow)
  };
}

export function createProduct(
  db: AppDatabase,
  actorUserId: string,
  input: CreateProductInput
): ProductDetail {
  const spu = input.spu.trim();
  const nameZh = input.nameZh.trim();
  if (!spu) {
    throw new AppError(400, "VALIDATION_ERROR", "SPU 不能为空");
  }
  if (!nameZh) {
    throw new AppError(400, "VALIDATION_ERROR", "商品中文名不能为空");
  }

  const productId = crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    return db.transaction(() => {
      db.raw
        .prepare(
          `INSERT INTO products (
             id, spu, name_zh, name_en, category, brand_model,
             supplier_name, supplier_url, status, notes,
             appearance_constraints_json, created_at, updated_at,
             ${productNumericKeys.map((key) => productNumericColumns[key]).join(", ")}
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${productNumericKeys.map(() => "?").join(", ")})`
        )
        .run(
          productId,
          spu,
          nameZh,
          (input.nameEn ?? "").trim(),
          (input.category ?? "").trim(),
          (input.brandModel ?? "").trim(),
          (input.supplierName ?? "").trim(),
          (input.supplierUrl ?? "").trim(),
          input.status ?? "active",
          input.notes ?? "",
          JSON.stringify(input.appearanceConstraints ?? {}),
          now,
          now,
          ...productNumericKeys.map((key) => input[key] ?? null)
        );

      if (input.specs && input.specs.length > 0) {
        const insertSpec = db.raw.prepare(
          `INSERT INTO product_specs (id, product_id, spec_key, spec_value, unit, position)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        input.specs.forEach((spec, index) => {
          if (!spec.specKey.trim() || !spec.specValue.trim()) {
            return;
          }
          insertSpec.run(
            crypto.randomUUID(),
            productId,
            spec.specKey.trim(),
            spec.specValue.trim(),
            (spec.unit ?? "").trim(),
            spec.position ?? index
          );
        });
      }

      rebuildProductSearchDocument(db, productId);
      recordActivity(db, {
        actorUserId,
        action: "product.create",
        objectType: "product",
        objectId: productId,
        details: { spu, nameZh }
      });

      return getProductDetail(db, productId);
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new AppError(409, "CONFLICT", `SPU "${spu}" 已存在`);
    }
    throw err;
  }
}

function ensureActiveAssetVersionExists(
  db: AppDatabase,
  versionId: string,
  statusCode: number,
  code: "VALIDATION_ERROR" | "NOT_FOUND",
  message: string
): void {
  const row = db.raw
    .prepare(
      `SELECT av.id
       FROM asset_versions av
       JOIN assets a ON a.id = av.asset_id
       WHERE av.id = ? AND a.deleted_at IS NULL`
    )
    .get(versionId);
  if (!row) {
    throw new AppError(statusCode, code, message);
  }
}

export function updateProduct(
  db: AppDatabase,
  actorUserId: string,
  productId: string,
  input: UpdateProductInput
): ProductDetail {
  const now = new Date().toISOString();
  try {
    return db.transaction(() => {
      const existing = db.raw
        .prepare(
          `SELECT spu, name_zh, name_en, category, brand_model, supplier_name, notes
           FROM products WHERE id = ? AND deleted_at IS NULL`
        )
        .get(productId) as Pick<
          ProductRow,
          "spu" | "name_zh" | "name_en" | "category" | "brand_model" | "supplier_name" | "notes"
        > | undefined;

      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "商品不存在或已进入回收站");
      }

      const nextSpu = input.spu !== undefined ? input.spu.trim() : undefined;
      if (nextSpu !== undefined && !nextSpu) {
        throw new AppError(400, "VALIDATION_ERROR", "SPU 不能为空");
      }
      const nextNameZh = input.nameZh !== undefined ? input.nameZh.trim() : undefined;
      if (nextNameZh !== undefined && !nextNameZh) {
        throw new AppError(400, "VALIDATION_ERROR", "商品中文名不能为空");
      }

      let nextCoverVersionId: string | null | undefined;
      if (input.coverVersionId !== undefined) {
        if (input.coverVersionId === null) {
          nextCoverVersionId = null;
        } else {
          const trimmedCoverId = input.coverVersionId.trim();
          if (!trimmedCoverId) {
            throw new AppError(400, "VALIDATION_ERROR", "封面素材版本 ID 不能为空");
          }
          ensureActiveAssetVersionExists(
            db,
            trimmedCoverId,
            400,
            "VALIDATION_ERROR",
            "指定的封面素材版本不存在或已移入回收站"
          );
          nextCoverVersionId = trimmedCoverId;
        }
      }

      const sets: string[] = ["updated_at = ?"];
      const params: Array<string | number | null> = [now];

      for (const key of productNumericKeys) {
        const value = input[key];
        if (value !== undefined) {
          sets.push(`${productNumericColumns[key]} = ?`);
          params.push(value);
        }
      }

      // Each group lists the fields shared with an additional search document type.
      const listingSearchFields = [
        ["spu", nextSpu],
        ["name_zh", nextNameZh],
        ["name_en", input.nameEn?.trim()]
      ] as const;
      const assetSearchFields = [
        ["category", input.category?.trim()],
        ["brand_model", input.brandModel?.trim()]
      ] as const;
      const productSearchFields = [
        ["supplier_name", input.supplierName?.trim()],
        ["notes", input.notes]
      ] as const;

      for (const [column, value] of [...listingSearchFields, ...assetSearchFields, ...productSearchFields]) {
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value);
        }
      }

      const fieldChanged = ([column, value]: readonly [keyof typeof existing, string | undefined]) =>
        value !== undefined && value !== existing[column];
      const listingSearchChanged = listingSearchFields.some(fieldChanged);
      const assetSearchChanged = listingSearchChanged || assetSearchFields.some(fieldChanged);
      const productSearchChanged =
        assetSearchChanged || productSearchFields.some(fieldChanged) || input.specs !== undefined;
      if (input.supplierUrl !== undefined) {
        sets.push("supplier_url = ?");
        params.push(input.supplierUrl.trim());
      }
      if (nextCoverVersionId !== undefined) {
        sets.push("cover_version_id = ?");
        params.push(nextCoverVersionId);
      }
      if (input.status !== undefined) {
        sets.push("status = ?");
        params.push(input.status);
      }
      if (input.appearanceConstraints !== undefined) {
        sets.push("appearance_constraints_json = ?");
        params.push(JSON.stringify(input.appearanceConstraints));
      }

      db.raw
        .prepare(`UPDATE products SET ${sets.join(", ")} WHERE id = ? AND deleted_at IS NULL`)
        .run(...params, productId);

      if (input.specs !== undefined) {
        db.raw.prepare("DELETE FROM product_specs WHERE product_id = ?").run(productId);
        const insertSpec = db.raw.prepare(
          `INSERT INTO product_specs (id, product_id, spec_key, spec_value, unit, position)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        input.specs.forEach((spec, index) => {
          if (!spec.specKey.trim() || !spec.specValue.trim()) {
            return;
          }
          insertSpec.run(
            crypto.randomUUID(),
            productId,
            spec.specKey.trim(),
            spec.specValue.trim(),
            (spec.unit ?? "").trim(),
            spec.position ?? index
          );
        });
      }

      if (productSearchChanged) {
        rebuildProductSearchDocument(db, productId);
      }
      if (assetSearchChanged) {
        rebuildProductLinkedAssetSearchDocuments(db, productId);
      }
      if (listingSearchChanged) {
        rebuildProductLinkedListingSearchDocuments(db, productId);
      }
      recordActivity(db, {
        actorUserId,
        action: "product.update",
        objectType: "product",
        objectId: productId,
        details: { updatedFields: Object.keys(input) }
      });

      return getProductDetail(db, productId);
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new AppError(409, "CONFLICT", `SPU "${input.spu?.trim()}" 已存在`);
    }
    throw err;
  }
}

export function softDeleteProduct(
  db: AppDatabase,
  actorUserId: string,
  productId: string
): {
  id: string;
  deletedAt: string;
  impact: {
    skuCount: number;
    linkedAssetCount: number;
    listingCount: number;
    masterImageCount: number;
    warning: string | null;
  };
} {
  const deletedAt = new Date().toISOString();

  return db.transaction(() => {
    const existing = db.raw
      .prepare("SELECT id, spu, name_zh FROM products WHERE id = ? AND deleted_at IS NULL")
      .get(productId) as { id: string; spu: string; name_zh: string } | undefined;

    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "商品不存在或已在回收站中");
    }

    const skuCount = (
      db.raw.prepare("SELECT COUNT(*) AS count FROM skus WHERE product_id = ?").get(productId) as {
        count: number;
      }
    ).count;
    const linkedAssetCount = (
      db.raw
        .prepare(
          `SELECT COUNT(*) AS count
           FROM product_assets pa
           JOIN assets a ON a.id = pa.asset_id
           WHERE pa.product_id = ? AND a.deleted_at IS NULL`
        )
        .get(productId) as { count: number }
    ).count;

    const hasListingsTable = Boolean(
      db.raw
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
        .get()
    );
    const listingCount = hasListingsTable
      ? (
          db.raw
            .prepare("SELECT COUNT(*) AS count FROM listings WHERE product_id = ? AND deleted_at IS NULL")
            .get(productId) as { count: number }
        ).count
      : 0;
    const hasMasterTable = Boolean(
      db.raw
        .prepare(
          "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'product_master_images'"
        )
        .get()
    );
    const masterImageCount = hasMasterTable
      ? (
          db.raw
            .prepare(
              "SELECT COUNT(*) AS count FROM product_master_images WHERE product_id = ? AND unlocked_at IS NULL"
            )
            .get(productId) as { count: number }
        ).count
      : 0;

    db.raw
      .prepare("UPDATE products SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(deletedAt, deletedAt, productId);
    rebuildProductSearchDocument(db, productId);
    rebuildProductLinkedAssetSearchDocuments(db, productId);
    recordActivity(db, {
      actorUserId,
      action: "product.soft_delete",
      objectType: "product",
      objectId: productId,
      details: { spu: existing.spu, skuCount, linkedAssetCount, listingCount, masterImageCount }
    });

    const warning =
      skuCount > 0 || linkedAssetCount > 0 || listingCount > 0 || masterImageCount > 0
        ? `该商品包含 ${skuCount} 个 SKU、${linkedAssetCount} 条素材、${masterImageCount} 张锁定母图与 ${listingCount} 条上架链接；已软删除至回收站，恢复后将保留全部关联。`
        : null;

    return {
      id: productId,
      deletedAt,
      impact: {
        skuCount,
        linkedAssetCount,
        listingCount,
        masterImageCount,
        warning
      }
    };
  });
}

function insertSkuInTx(
  db: AppDatabase,
  productId: string,
  input: CreateSkuInput,
  now: string
): SkuRecord {
  const skuId = crypto.randomUUID();
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code) {
    throw new AppError(400, "VALIDATION_ERROR", "SKU 编码不能为空");
  }
  if (!name) {
    throw new AppError(400, "VALIDATION_ERROR", "SKU 名称不能为空");
  }

  const { normalized, canonical } = canonicalizeSkuAttributes(input.attributes ?? {});
  const storedCanonical = storedAttributesCanonical(skuId, canonical);

  let primaryAssetVersionId: string | null = null;
  if (input.primaryAssetVersionId !== undefined && input.primaryAssetVersionId !== null) {
    const trimmedVersionId = input.primaryAssetVersionId.trim();
    if (!trimmedVersionId) {
      throw new AppError(400, "VALIDATION_ERROR", "SKU 主图素材版本 ID 不能为空");
    }
    ensureActiveAssetVersionExists(
      db,
      trimmedVersionId,
      404,
      "NOT_FOUND",
      "指定的 SKU 主图素材版本不存在或已移入回收站"
    );
    primaryAssetVersionId = trimmedVersionId;
  }

  try {
    db.raw
      .prepare(
        `INSERT INTO skus (
           id, product_id, code, name, attributes_json, attributes_canonical,
           extra_specs_json, primary_asset_version_id, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        skuId,
        productId,
        code,
        name,
        JSON.stringify(normalized),
        storedCanonical,
        JSON.stringify(input.extraSpecs ?? []),
        primaryAssetVersionId,
        input.status ?? "active",
        now,
        now
      );
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("skus.code")) {
        throw new AppError(409, "CONFLICT", `SKU 编码 "${code}" 全局已存在`);
      }
      throw new AppError(409, "CONFLICT", "当前商品下已存在相同规格组合的 SKU");
    }
    throw err;
  }

  ensureUniqueSkuAttributePairs(db, productId, skuId, skuAttributePairSignature(storedCanonical));

  const row = db.raw
    .prepare("SELECT * FROM skus WHERE id = ?")
    .get(skuId) as unknown as SkuRow;
  return mapSkuRow(row);
}

export function createSku(
  db: AppDatabase,
  actorUserId: string,
  productId: string,
  input: CreateSkuInput
): SkuRecord {
  const now = new Date().toISOString();

  return db.transaction(() => {
    const product = db.raw
      .prepare("SELECT id, spu FROM products WHERE id = ? AND deleted_at IS NULL")
      .get(productId) as { id: string; spu: string } | undefined;

    if (!product) {
      throw new AppError(404, "NOT_FOUND", "所属商品不存在或已删除");
    }

    const created = insertSkuInTx(db, productId, input, now);
    rebuildProductSearchDocument(db, productId);
    recordActivity(db, {
      actorUserId,
      action: "sku.create",
      objectType: "sku",
      objectId: created.id,
      details: { productId, code: created.code }
    });
    return created;
  });
}

export function createSkusBatch(
  db: AppDatabase,
  actorUserId: string,
  productId: string,
  items: CreateSkuInput[]
): SkuRecord[] {
  if (items.length === 0) {
    throw new AppError(400, "VALIDATION_ERROR", "请至少选择一个待创建的 SKU 组合");
  }
  if (items.length > 200) {
    throw new AppError(400, "VALIDATION_ERROR", "单次最多批量创建 200 个 SKU");
  }

  const now = new Date().toISOString();
  return db.transaction(() => {
    const product = db.raw
      .prepare("SELECT id, spu FROM products WHERE id = ? AND deleted_at IS NULL")
      .get(productId) as { id: string; spu: string } | undefined;

    if (!product) {
      throw new AppError(404, "NOT_FOUND", "所属商品不存在或已删除");
    }

    const created: SkuRecord[] = [];
    for (const item of items) {
      created.push(insertSkuInTx(db, productId, item, now));
    }

    rebuildProductSearchDocument(db, productId);
    recordActivity(db, {
      actorUserId,
      action: "sku.batch_create",
      objectType: "product",
      objectId: productId,
      details: { productId, count: created.length, codes: created.map((s) => s.code) }
    });
    return created;
  });
}

export function updateSku(
  db: AppDatabase,
  actorUserId: string,
  productId: string,
  skuId: string,
  input: UpdateSkuInput
): SkuRecord {
  const now = new Date().toISOString();
  try {
    return db.transaction(() => {
      const product = db.raw
        .prepare("SELECT id FROM products WHERE id = ? AND deleted_at IS NULL")
        .get(productId) as { id: string } | undefined;

      if (!product) {
        throw new AppError(404, "NOT_FOUND", "所属商品不存在或已删除");
      }

      const existing = db.raw
        .prepare("SELECT * FROM skus WHERE id = ? AND product_id = ?")
        .get(skuId, productId) as unknown as SkuRow | undefined;

      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "SKU 不存在");
      }

      const nextCode = input.code !== undefined ? input.code.trim() : undefined;
      if (nextCode !== undefined && !nextCode) {
        throw new AppError(400, "VALIDATION_ERROR", "SKU 编码不能为空");
      }
      const nextName = input.name !== undefined ? input.name.trim() : undefined;
      if (nextName !== undefined && !nextName) {
        throw new AppError(400, "VALIDATION_ERROR", "SKU 名称不能为空");
      }

      let nextPrimaryAssetVersionId: string | null | undefined;
      if (input.primaryAssetVersionId !== undefined) {
        if (input.primaryAssetVersionId === null) {
          nextPrimaryAssetVersionId = null;
        } else {
          const trimmedVersionId = input.primaryAssetVersionId.trim();
          if (!trimmedVersionId) {
            throw new AppError(400, "VALIDATION_ERROR", "SKU 主图素材版本 ID 不能为空");
          }
          ensureActiveAssetVersionExists(
            db,
            trimmedVersionId,
            404,
            "NOT_FOUND",
            "指定的 SKU 主图素材版本不存在或已移入回收站"
          );
          nextPrimaryAssetVersionId = trimmedVersionId;
        }
      }

      const sets: string[] = ["updated_at = ?"];
      const params: Array<string | null> = [now];
      let productSearchChanged = false;
      let changedAttributeSignature: string | undefined;

      if (nextCode !== undefined) {
        sets.push("code = ?");
        params.push(nextCode);
        if (nextCode !== existing.code) {
          productSearchChanged = true;
        }
      }
      if (nextName !== undefined) {
        sets.push("name = ?");
        params.push(nextName);
        if (nextName !== existing.name) {
          productSearchChanged = true;
        }
      }
      if (input.attributes !== undefined) {
        const { normalized, canonical } = canonicalizeSkuAttributes(input.attributes);
        const storedCanonical = storedAttributesCanonical(skuId, canonical);
        const nextAttributesJson = JSON.stringify(normalized);
        sets.push("attributes_json = ?");
        params.push(nextAttributesJson);
        const nextSignature = skuAttributePairSignature(canonical);
        if (nextSignature !== skuAttributePairSignature(existing.attributes_canonical)) {
          sets.push("attributes_canonical = ?");
          params.push(storedCanonical);
          changedAttributeSignature = nextSignature;
        }
        if (nextAttributesJson !== existing.attributes_json) {
          productSearchChanged = true;
        }
      }
      if (input.extraSpecs !== undefined) {
        sets.push("extra_specs_json = ?");
        params.push(JSON.stringify(input.extraSpecs));
      }
      if (nextPrimaryAssetVersionId !== undefined) {
        sets.push("primary_asset_version_id = ?");
        params.push(nextPrimaryAssetVersionId);
      }
      if (input.status !== undefined) {
        sets.push("status = ?");
        params.push(input.status);
      }

      db.raw
        .prepare(`UPDATE skus SET ${sets.join(", ")} WHERE id = ? AND product_id = ?`)
        .run(...params, skuId, productId);

      ensureUniqueSkuAttributePairs(db, productId, skuId, changedAttributeSignature);
      if (productSearchChanged) {
        rebuildProductSearchDocument(db, productId);
      }
      recordActivity(db, {
        actorUserId,
        action: "sku.update",
        objectType: "sku",
        objectId: skuId,
        details: { productId, updatedFields: Object.keys(input) }
      });

      const updated = db.raw
        .prepare("SELECT * FROM skus WHERE id = ?")
        .get(skuId) as unknown as SkuRow;
      return mapSkuRow(updated);
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("skus.code")) {
        throw new AppError(409, "CONFLICT", `SKU 编码 "${input.code?.trim()}" 全局已存在`);
      }
      throw new AppError(409, "CONFLICT", "当前商品下已存在相同规格组合的 SKU");
    }
    throw err;
  }
}

export function deleteSku(
  db: AppDatabase,
  actorUserId: string,
  productId: string,
  skuId: string
): { deleted: boolean; id: string } {
  db.transaction(() => {
    const product = db.raw
      .prepare("SELECT id FROM products WHERE id = ? AND deleted_at IS NULL")
      .get(productId) as { id: string } | undefined;

    if (!product) {
      throw new AppError(404, "NOT_FOUND", "所属商品不存在或已删除");
    }

    const existing = db.raw
      .prepare("SELECT id, code FROM skus WHERE id = ? AND product_id = ?")
      .get(skuId, productId) as { id: string; code: string } | undefined;

    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "SKU 不存在");
    }

    const hasListingSkus = Boolean(
      db.raw
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'listing_skus'")
        .get()
    );
    if (hasListingSkus) {
      const ref = db.raw
        .prepare("SELECT COUNT(*) AS count FROM listing_skus WHERE sku_id = ?")
        .get(skuId) as { count: number };
      if (Number(ref.count) > 0) {
        throw new AppError(
          409,
          "CONFLICT",
          `SKU "${existing.code}" 已被 ${ref.count} 条上架链接引用，无法直接删除；请先从对应 Listing 移除或改为停用`
        );
      }
    }

    db.raw.prepare("DELETE FROM skus WHERE id = ? AND product_id = ?").run(skuId, productId);
    rebuildProductSearchDocument(db, productId);
    recordActivity(db, {
      actorUserId,
      action: "sku.delete",
      objectType: "sku",
      objectId: skuId,
      details: { productId, code: existing.code }
    });
  });

  return { deleted: true, id: skuId };
}

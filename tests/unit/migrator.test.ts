import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../../src/server/db/database.js";
import { getCurrentSchemaVersion, getDefaultMigrationsDir, runMigrations } from "../../src/server/db/migrator.js";
import { getProductDetail } from "../../src/server/modules/products/service.js";
import { upsertSearchDocument } from "../../src/server/modules/search/service.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-db-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SQLite database & migrator", () => {
  it("removes legacy review notes from search while preserving the original records", () => {
    const dir = makeTempDir();
    const previousMigrationsDir = path.join(dir, "previous-migrations");
    fs.mkdirSync(previousMigrationsDir);
    const migrationsDir = getDefaultMigrationsDir();
    for (const file of fs.readdirSync(migrationsDir).filter((name) => /^000[1-6]_.*\.sql$/.test(name))) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(previousMigrationsDir, file));
    }
    const db = openDatabase({ dbPath: path.join(dir, "assetnest.db"), wal: true, acquireInstanceLock: true });

    try {
      runMigrations(db, previousMigrationsDir);
      db.raw.exec(`
        INSERT INTO storage_providers (id, name, type, config_ref, created_at, updated_at)
        VALUES ('local', 'Local', 'local', 'local', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO files (id, storage_id, object_key, sha256, size_bytes, mime_type, created_at, updated_at)
        VALUES ('file', 'local', 'file.png', 'hash', 1, 'image/png', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO assets (id, name, original_filename, asset_type, created_at, updated_at)
        VALUES ('asset', 'Blue bottle', 'file.png', 'image', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO asset_versions (
          id, asset_id, file_id, version_no, original_filename, review_status, review_note, created_at
        ) VALUES ('version', 'asset', 'file', 1, 'file.png', 'rejected', 'legacyreviewword', CURRENT_TIMESTAMP);
      `);
      upsertSearchDocument(db, "asset", "asset", "Blue bottle legacyreviewword");

      runMigrations(db);

      expect(db.raw.prepare("SELECT review_status, review_note FROM asset_versions WHERE id = 'version'").get())
        .toEqual({ review_status: "rejected", review_note: "legacyreviewword" });
      const document = db.raw.prepare("SELECT search_text FROM search_documents WHERE entity_id = 'asset'").get();
      expect(document?.search_text).toContain("Blue bottle");
      expect(document?.search_text).not.toContain("legacyreviewword");
      const match = db.raw.prepare("SELECT entity_id FROM search_fts WHERE search_fts MATCH ?");
      expect(match.all("legacyreviewword")).toEqual([]);
      expect(match.all("bottle")).toEqual([{ entity_id: "asset" }]);
    } finally {
      db.close();
    }
  });

  it("upgrades a v7 database with existing products and leaves new cost fields empty", () => {
    const dir = makeTempDir();
    const previousMigrationsDir = path.join(dir, "previous-migrations");
    fs.mkdirSync(previousMigrationsDir);
    const migrationsDir = getDefaultMigrationsDir();
    for (const file of fs.readdirSync(migrationsDir).filter((name) => /^000[1-7]_.*\.sql$/.test(name))) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(previousMigrationsDir, file));
    }
    const db = openDatabase({ dbPath: path.join(dir, "assetnest.db") });

    try {
      runMigrations(db, previousMigrationsDir);
      db.raw.exec(`
        INSERT INTO products (id, spu, name_zh, created_at, updated_at)
        VALUES ('old', 'OLD-SPU', '旧商品', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO product_specs (id, product_id, spec_key, spec_value)
        VALUES ('old-spec', 'old', '材质', '不锈钢');
      `);

      expect(runMigrations(db).map(({ name }) => name)).toContain("0008_product_costs.sql");
      expect(getProductDetail(db, "old")).toMatchObject({
        spu: "OLD-SPU", nameZh: "旧商品",
        specs: [expect.objectContaining({ specKey: "材质", specValue: "不锈钢" })],
        purchasePrice: null, cartonLengthCm: null, cartonWidthCm: null, cartonHeightCm: null,
        unitsPerCarton: null, seaFreightRate: null
      });
    } finally {
      db.close();
    }
  });

  it("adds optional shipping attributes to a v9 database with existing product data", () => {
    const dir = makeTempDir();
    const previousMigrationsDir = path.join(dir, "previous-migrations");
    fs.mkdirSync(previousMigrationsDir);
    const migrationsDir = getDefaultMigrationsDir();
    for (const file of fs.readdirSync(migrationsDir).filter((name) => /^000[1-9]_.*\.sql$/.test(name))) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(previousMigrationsDir, file));
    }
    const db = openDatabase({ dbPath: path.join(dir, "assetnest.db") });

    try {
      runMigrations(db, previousMigrationsDir);
      db.raw.exec(
        `INSERT INTO products (id, spu, name_zh, carton_length_cm, created_at, updated_at)
         VALUES ('old', 'OLD-SHIPPING', '旧商品', 46.25, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      );

      expect(runMigrations(db).map(({ version }) => version)).toEqual([10]);
      expect(getProductDetail(db, "old")).toMatchObject({
        spu: "OLD-SHIPPING", cartonLengthCm: 46.25,
        weightG: null, packageLengthCm: null, packageWidthCm: null, packageHeightCm: null
      });
      const update = db.raw.prepare("UPDATE products SET weight_g = ? WHERE id = 'old'");
      for (const value of [0, -1, Infinity]) {
        expect(() => update.run(value)).toThrow(/CHECK constraint/);
      }
      expect(runMigrations(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("backfills active listing search once when upgrading from v8", () => {
    const dir = makeTempDir();
    const previousMigrationsDir = path.join(dir, "previous-migrations");
    fs.mkdirSync(previousMigrationsDir);
    const migrationsDir = getDefaultMigrationsDir();
    for (const file of fs.readdirSync(migrationsDir).filter((name) => /^000[1-8]_.*\.sql$/.test(name))) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(previousMigrationsDir, file));
    }
    const db = openDatabase({ dbPath: path.join(dir, "assetnest.db") });

    try {
      runMigrations(db, previousMigrationsDir);
      expect(getCurrentSchemaVersion(db)).toBe(8);
      db.raw.exec(`
        INSERT INTO products (id, spu, name_zh, created_at, updated_at)
        VALUES ('stale', 'OLDSPU', '旧商品', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO stores (id, name, platform, market, default_language, created_at, updated_at)
        VALUES ('store', 'OldStore', 'shopee', 'PH', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO listings (id, product_id, store_id, display_name, language, created_at, updated_at, deleted_at)
        VALUES
          ('stale', 'stale', 'store', 'Existing listing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL),
          ('missing', 'stale', 'store', 'Missing listing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL),
          ('trashed', 'stale', 'store', 'Trashed listing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
      upsertSearchDocument(db, "listing", "stale", "Existing listing en OLDSPU 旧商品 OldStore shopee PH");
      db.raw.exec(`
        UPDATE products SET spu = 'CURRENTSPU', name_zh = '新商品' WHERE id = 'stale';
        UPDATE stores SET name = 'CurrentStore' WHERE id = 'store';
      `);
      upsertSearchDocument(db, "product", "stale", "CURRENTSPU 新商品");
      upsertSearchDocument(db, "asset", "reference", "Asset reference");

      const history = db.raw.prepare("SELECT * FROM schema_migrations WHERE version <= 8 ORDER BY version");
      const otherDocs = db.raw.prepare("SELECT * FROM search_documents WHERE entity_type <> 'listing' ORDER BY entity_type");
      const otherFts = db.raw.prepare("SELECT rowid, * FROM search_fts WHERE entity_type <> 'listing' ORDER BY entity_type");
      const previousHistory = history.all();
      const previousOtherDocs = otherDocs.all();
      const previousOtherFts = otherFts.all();
      const listingDocs = db.raw.prepare(
        "SELECT entity_id, search_text FROM search_documents WHERE entity_type = 'listing' ORDER BY entity_id"
      );
      const listingFts = db.raw.prepare(
        "SELECT entity_id, search_text FROM search_fts WHERE entity_type = 'listing' ORDER BY entity_id"
      );
      const matchListing = db.raw.prepare(
        "SELECT entity_id FROM search_fts WHERE entity_type = 'listing' AND search_fts MATCH ? ORDER BY entity_id"
      );
      expect(listingDocs.all()).toEqual([
        { entity_id: "stale", search_text: "Existing listing en OLDSPU 旧商品 OldStore shopee PH" }
      ]);
      expect(listingFts.all()).toEqual(listingDocs.all());
      expect(matchListing.all("OLDSPU")).toEqual([{ entity_id: "stale" }]);

      expect(runMigrations(db).map(({ version }) => version)).toEqual([9, 10]);
      expect(getCurrentSchemaVersion(db)).toBe(10);
      expect(history.all()).toEqual(previousHistory);
      const expectedListings = [
        { entity_id: "missing", search_text: "Missing listing en CURRENTSPU 新商品 CurrentStore shopee PH" },
        { entity_id: "stale", search_text: "Existing listing en CURRENTSPU 新商品 CurrentStore shopee PH" }
      ];
      expect(listingDocs.all()).toEqual(expectedListings);
      expect(listingFts.all()).toEqual(expectedListings);
      expect(matchListing.all("OLDSPU")).toEqual([]);
      expect(matchListing.all("OldStore")).toEqual([]);
      expect(matchListing.all("CURRENTSPU")).toEqual([{ entity_id: "missing" }, { entity_id: "stale" }]);
      expect(otherDocs.all()).toEqual(previousOtherDocs);
      expect(otherFts.all()).toEqual(previousOtherFts);

      const totalChanges = db.raw.prepare("SELECT total_changes() AS writes");
      const beforeRetry = totalChanges.get();
      expect(runMigrations(db)).toEqual([]);
      expect(totalChanges.get()).toEqual(beforeRetry);
      expect(() => runMigrations(db, previousMigrationsDir)).toThrow(/v10.*v8.*禁止降级启动/);
    } finally {
      db.close();
    }
  });

  it("accepts the applied legacy v9 only with the canonical migration file", () => {
    const dir = makeTempDir();
    const migrationsDir = path.join(dir, "migrations");
    fs.cpSync(getDefaultMigrationsDir(), migrationsDir, {
      recursive: true,
      filter: (source) => !/^(0009|0010)_.*\.sql$/.test(path.basename(source))
    });
    const db = openDatabase({ dbPath: path.join(dir, "assetnest.db") });
    const v9Name = "0009_backfill_listing_search.sql";
    const legacyChecksum = "2fa6da19c948b1bf4daab5b12971c99db3f40a868b60c24bfce07a6cf3c3be76";

    try {
      runMigrations(db, migrationsDir);
      expect(getCurrentSchemaVersion(db)).toBe(8);
      db.raw.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (9, ?, ?, ?)"
      ).run(v9Name, legacyChecksum, "2026-01-01T00:00:00.000Z");
      const readV9 = db.raw.prepare("SELECT * FROM schema_migrations WHERE version = 9");
      const legacyV9 = readV9.get();

      const canonicalSql = fs.readFileSync(path.join(getDefaultMigrationsDir(), v9Name), "utf8");
      const v10Name = "0010_product_shipping_attributes.sql";
      fs.copyFileSync(path.join(getDefaultMigrationsDir(), v10Name), path.join(migrationsDir, v10Name));

      for (const modifiedSql of [
        `${canonicalSql}\n-- Modified migration\n`,
        "-- The migrator rebuilds search documents for non-deleted listings in this migration's transaction.\n"
      ]) {
        fs.writeFileSync(path.join(migrationsDir, v9Name), modifiedSql);
        expect(() => runMigrations(db, migrationsDir)).toThrow(/迁移脚本校验和不匹配: v9/);
        expect(getCurrentSchemaVersion(db)).toBe(9);
        expect(readV9.get()).toEqual(legacyV9);
      }

      expect(runMigrations(db).map(({ version }) => version)).toEqual([10]);
      expect(getCurrentSchemaVersion(db)).toBe(10);
      expect(readV9.get()).toEqual(legacyV9);
      expect(runMigrations(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("enables WAL and foreign_keys, applies migrations idempotently, and blocks downgrades", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "assetnest.db");
    const db = openDatabase({ dbPath, wal: true, acquireInstanceLock: true });

    try {
      const journal = db.raw.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
      const fk = db.raw.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
      expect(journal.journal_mode.toLowerCase()).toBe("wal");
      expect(fk.foreign_keys).toBe(1);

      const first = runMigrations(db);
      expect(first.length).toBeGreaterThanOrEqual(2);
      expect(getCurrentSchemaVersion(db)).toBe(first.length);

      const second = runMigrations(db);
      expect(second.length).toBe(0);

      expect(() => {
        db.raw
          .prepare(
            `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at)
             VALUES ('s1', 'missing-user', 'hash', '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
          )
          .run();
      }).toThrow(/FOREIGN KEY/i);

      db.raw
        .prepare(
          "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (999, '999_future.sql', 'abc', '2026-01-01T00:00:00Z')"
        )
        .run();
      expect(() => runMigrations(db)).toThrow(/禁止降级启动/);
    } finally {
      db.close();
    }
  });
});

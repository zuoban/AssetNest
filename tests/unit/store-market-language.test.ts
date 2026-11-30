import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../../src/server/db/database.js";
import { runMigrations } from "../../src/server/db/migrator.js";
import { AppError } from "../../src/server/http/errors.js";
import { createStore } from "../../src/server/modules/listings/stores.js";
import {
  FALLBACK_DEFAULT_LANGUAGE,
  resolveDefaultLanguageForMarket
} from "../../src/shared/marketLanguage.js";

const tempDirs: string[] = [];
const dbs: AppDatabase[] = [];

function createTestDb(): { db: AppDatabase; actorUserId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-store-lang-"));
  tempDirs.push(dir);
  const db = openDatabase({ dbPath: path.join(dir, "test.db") });
  runMigrations(db);
  dbs.push(db);

  const now = new Date().toISOString();
  const actorUserId = "usr_store_tester";
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, 'store_tester', 'Store Tester', 'hash', 'admin', ?, ?)`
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

describe("market default language resolution", () => {
  it("maps seeded Southeast Asia markets and common global markets to default languages", () => {
    expect(resolveDefaultLanguageForMarket("PH")).toBe("en");
    expect(resolveDefaultLanguageForMarket("TH")).toBe("th");
    expect(resolveDefaultLanguageForMarket("MY")).toBe("ms");
    expect(resolveDefaultLanguageForMarket("VN")).toBe("vi");
    expect(resolveDefaultLanguageForMarket("SG")).toBe("en");
    expect(resolveDefaultLanguageForMarket("ID")).toBe("id");

    expect(resolveDefaultLanguageForMarket("us")).toBe("en");
    expect(resolveDefaultLanguageForMarket(" jp ")).toBe("ja");
    expect(resolveDefaultLanguageForMarket("CN")).toBe("zh");
    expect(resolveDefaultLanguageForMarket("KR")).toBe("ko");
    expect(resolveDefaultLanguageForMarket("DE")).toBe("de");
    expect(resolveDefaultLanguageForMarket("BR")).toBe("pt");
  });

  it("falls back to English for unknown or blank market codes", () => {
    expect(resolveDefaultLanguageForMarket("UNKNOWN_MKT")).toBe(FALLBACK_DEFAULT_LANGUAGE);
    expect(resolveDefaultLanguageForMarket("   ")).toBe(FALLBACK_DEFAULT_LANGUAGE);
  });

  it("auto-sets defaultLanguage from market in createStore when omitted", () => {
    const { db, actorUserId } = createTestDb();

    const thStore = createStore(db, actorUserId, {
      name: "Shopee 泰国旗舰店",
      platform: "shopee",
      market: "TH"
    });
    expect(thStore.defaultLanguage).toBe("th");

    const vnStore = createStore(db, actorUserId, {
      name: "Lazada 越南店",
      platform: "lazada",
      market: "VN"
    });
    expect(vnStore.defaultLanguage).toBe("vi");

    const myStore = createStore(db, actorUserId, {
      name: "TikTok 马来店",
      platform: "tiktok_shop",
      market: "MY"
    });
    expect(myStore.defaultLanguage).toBe("ms");

    const customStore = createStore(db, actorUserId, {
      name: "Custom Market Store",
      platform: "amazon",
      market: "ZZ"
    });
    expect(customStore.defaultLanguage).toBe("en");
  });

  it("rejects blank explicit defaultLanguage while allowing explicit overrides", () => {
    const { db, actorUserId } = createTestDb();

    const explicitStore = createStore(db, actorUserId, {
      name: "MY English Store",
      platform: "shopee",
      market: "MY",
      defaultLanguage: "en"
    });
    expect(explicitStore.defaultLanguage).toBe("en");

    expect(() =>
      createStore(db, actorUserId, {
        name: "Invalid Lang Store",
        platform: "shopee",
        market: "PH",
        defaultLanguage: "   "
      })
    ).toThrow(AppError);
  });
});

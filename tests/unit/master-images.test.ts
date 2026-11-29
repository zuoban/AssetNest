import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { AppError } from "../../src/server/http/errors.js";
import { getAssetDetail, ingestStagedFile, listAssets } from "../../src/server/modules/assets/service.js";
import {
  listProductMasterImages,
  lockProductMasterImage,
  unlockProductMasterImage
} from "../../src/server/modules/products/master-images.js";
import { createProduct } from "../../src/server/modules/products/service.js";

const tempDirs: string[] = [];
const runtimes: AppRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-master-images-"));
  tempDirs.push(dir);
  const config = loadConfig({
    cwd: dir,
    env: { ASSETNEST_DATA_DIR: path.join(dir, "data") }
  });
  const runtime = await createApp({
    config,
    acquireInstanceLock: false,
    logger: false
  });
  await runtime.worker.stop();
  runtimes.push(runtime);
  const actor = runtime.db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
  return { dir, config, runtime, actorUserId: actor.id };
}

async function uploadFixture(
  ctx: Awaited<ReturnType<typeof makeRuntime>>,
  filename: string,
  mime: string,
  data: Buffer,
  productIds: string[] = []
) {
  const tempPath = path.join(ctx.dir, `${crypto.randomUUID()}-${filename}`);
  await fsp.writeFile(tempPath, data);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const { asset } = await ingestStagedFile(
    ctx.runtime.db,
    ctx.config,
    ctx.runtime.storageRegistry,
    ctx.actorUserId,
    {
      tempPath,
      originalFilename: filename,
      declaredMime: mime,
      sha256,
      sizeBytes: data.length,
      header: data.subarray(0, 8192)
    },
    {
      productIds,
      folderId: null,
      storageId: "local",
      purpose: "other",
      tagIds: [],
      source: "",
      sourceUrl: null,
      notes: "",
      promptText: ""
    }
  );
  return asset;
}

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 16, height: 16, channels: 4, background: { r, g, b, alpha: 1 } }
  })
    .png()
    .toBuffer();
}

describe("product master image guards, search sync, and deterministic ordering", () => {
  it("rejects non-image locks/replacements and identical-version replacements while syncing FTS on new product links", async () => {
    const ctx = await makeRuntime();
    const product = createProduct(ctx.runtime.db, ctx.actorUserId, {
      spu: "SPU-MASTER-FTS-99",
      nameZh: "母图校验测试商品"
    });

    const pdfData = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    const pdfAsset = await uploadFixture(ctx, "manual.pdf", "application/pdf", pdfData);
    const img1 = await uploadFixture(ctx, "hero-1.png", "image/png", await makePng(200, 10, 10));
    const img2 = await uploadFixture(ctx, "hero-2.png", "image/png", await makePng(10, 200, 10));
    const img3 = await uploadFixture(ctx, "hero-3.png", "image/png", await makePng(10, 10, 200));

    // 1. Reject locking a non-image asset with 400 VALIDATION_ERROR
    try {
      lockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, {
        assetVersionId: pdfAsset.currentVersionId,
        angle: "front"
      });
      expect.unreachable("expected non-image lock to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "仅图片素材可锁定为商品母图"
      });
    }

    // 2. Lock an unlinked image -> links product_assets and syncs asset FTS for product SPU
    const locked1 = lockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, {
      assetVersionId: img1.currentVersionId,
      angle: "front"
    });
    const searchAfterLock = listAssets(ctx.runtime.db, {
      q: "SPU-MASTER-FTS-99",
      sort: "newest",
      page: 1,
      pageSize: 20
    });
    expect(searchAfterLock.items.map((a) => a.id)).toContain(img1.id);

    // Duplicate lock returns 409 CONFLICT
    try {
      lockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, {
        assetVersionId: img1.currentVersionId,
        angle: "side"
      });
      expect.unreachable("expected duplicate lock to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ statusCode: 409, code: "CONFLICT" });
    }

    // 3. Locking a second primary master when cover_version_id is already set keeps cover & updated_at
    const fixedProductTs = "2026-11-10T00:00:00.000Z";
    ctx.runtime.db.raw
      .prepare("UPDATE products SET updated_at = ? WHERE id = ?")
      .run(fixedProductTs, product.id);
    lockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, {
      assetVersionId: img2.currentVersionId,
      angle: "side",
      isPrimary: true
    });
    const prodRow = ctx.runtime.db.raw
      .prepare("SELECT cover_version_id, updated_at FROM products WHERE id = ?")
      .get(product.id) as { cover_version_id: string | null; updated_at: string };
    expect(prodRow.cover_version_id).toBe(img1.currentVersionId);
    expect(prodRow.updated_at).toBe(fixedProductTs);

    // 4. Reject replacing with the same asset_version_id, a non-image asset, or an already-locked version (rolling back unlock)
    try {
      unlockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, locked1.id, {
        unlockNote: "same version",
        replacementAssetVersionId: locked1.assetVersionId
      });
      expect.unreachable("expected identical-version replacement to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "替换的目标版本不能与当前母图版本相同"
      });
    }

    try {
      unlockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, locked1.id, {
        unlockNote: "pdf replacement",
        replacementAssetVersionId: pdfAsset.currentVersionId
      });
      expect.unreachable("expected non-image replacement to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "仅图片素材可作为替换母图"
      });
    }

    try {
      unlockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, locked1.id, {
        unlockNote: "duplicate replacement",
        replacementAssetVersionId: img2.currentVersionId
      });
      expect.unreachable("expected duplicate replacement to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ statusCode: 409, code: "CONFLICT" });
    }

    // Still locked after all rejected replacements (proves duplicate replacement rolled back unlock)
    expect(
      listProductMasterImages(ctx.runtime.db, product.id, false).some((m) => m.id === locked1.id)
    ).toBe(true);

    // 5. Replacing with an unlinked image syncs FTS for the replacement asset too
    const replaced = unlockProductMasterImage(
      ctx.runtime.db,
      ctx.actorUserId,
      product.id,
      locked1.id,
      {
        unlockNote: "upgrade to hero-3",
        replacementAssetVersionId: img3.currentVersionId
      }
    );
    expect(replaced.replacement?.assetVersionId).toBe(img3.currentVersionId);
    const searchAfterReplace = listAssets(ctx.runtime.db, {
      q: "SPU-MASTER-FTS-99",
      sort: "newest",
      page: 1,
      pageSize: 20
    });
    expect(searchAfterReplace.items.map((a) => a.id)).toContain(img3.id);
  });

  it("orders tied master images by id DESC and auto-promotes tied next primary by id ASC", async () => {
    const ctx = await makeRuntime();
    const product = createProduct(ctx.runtime.db, ctx.actorUserId, {
      spu: "SPU-MASTER-ORDER",
      nameZh: "母图排序测试商品"
    });
    const imgPrimary = await uploadFixture(ctx, "p.png", "image/png", await makePng(1, 2, 3), [
      product.id
    ]);
    const imgA = await uploadFixture(ctx, "a.png", "image/png", await makePng(4, 5, 6), [
      product.id
    ]);
    const imgB = await uploadFixture(ctx, "b.png", "image/png", await makePng(7, 8, 9), [
      product.id
    ]);

    const sameTs = "2026-11-29T10:00:00.000Z";
    const insert = ctx.runtime.db.raw.prepare(
      `INSERT INTO product_master_images (
         id, product_id, asset_version_id, angle, is_primary, lock_note, locked_at
       ) VALUES (?, ?, ?, ?, ?, '', ?)`
    );
    insert.run("pmi_primary", product.id, imgPrimary.currentVersionId, "front", 1, sameTs);
    // Insert non-primaries in descending ID order to test id ASC auto-promotion,
    // while listProductMasterImages orders tied non-primaries by id DESC.
    insert.run("pmi_z", product.id, imgA.currentVersionId, "left", 0, sameTs);
    insert.run("pmi_a", product.id, imgB.currentVersionId, "right", 0, sameTs);

    // First verify ascending insert order opposes id DESC in listProductMasterImages:
    ctx.runtime.db.raw.prepare("DELETE FROM product_master_images WHERE id IN ('pmi_z', 'pmi_a')").run();
    insert.run("pmi_a", product.id, imgB.currentVersionId, "right", 0, sameTs);
    insert.run("pmi_z", product.id, imgA.currentVersionId, "left", 0, sameTs);
    expect(listProductMasterImages(ctx.runtime.db, product.id, false).map((m) => m.id)).toEqual([
      "pmi_primary",
      "pmi_z",
      "pmi_a"
    ]);

    // Now re-insert in descending ID order so rowid order opposes id ASC for auto-promotion
    ctx.runtime.db.raw.prepare("DELETE FROM product_master_images WHERE id IN ('pmi_z', 'pmi_a')").run();
    insert.run("pmi_z", product.id, imgA.currentVersionId, "left", 0, sameTs);
    insert.run("pmi_a", product.id, imgB.currentVersionId, "right", 0, sameTs);

    unlockProductMasterImage(ctx.runtime.db, ctx.actorUserId, product.id, "pmi_primary", {
      unlockNote: "release primary"
    });

    const activeAfterUnlock = listProductMasterImages(ctx.runtime.db, product.id, false);
    expect(activeAfterUnlock[0]?.id).toBe("pmi_a");
    expect(activeAfterUnlock[0]?.isPrimary).toBe(true);

    // Asset-detail masterLocks also breaks equal locked_at ties deterministically by pmi.id ASC
    const product2 = createProduct(ctx.runtime.db, ctx.actorUserId, {
      spu: "SPU-MASTER-ORDER-2",
      nameZh: "母图排序测试商品2"
    });
    insert.run("pmi_lock_z", product2.id, imgB.currentVersionId, "top", 0, sameTs);
    insert.run("pmi_lock_a", product.id, imgB.currentVersionId, "bottom", 0, sameTs);
    const assetDetail = getAssetDetail(ctx.runtime.db, imgB.id);
    const nonPrimaryLocks = (assetDetail.versions[0]!.lockedMasterProducts ?? []).filter(
      (l) => !l.isPrimary
    );
    expect(nonPrimaryLocks.map((l) => l.masterImageId)).toEqual(["pmi_lock_a", "pmi_lock_z"]);
  });
});

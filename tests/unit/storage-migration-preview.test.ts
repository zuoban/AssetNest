import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config/loader.js";
import { createApp, type AppRuntime } from "../../src/server/http/app.js";
import { ingestStagedFile } from "../../src/server/modules/assets/service.js";
import { createProduct } from "../../src/server/modules/products/service.js";
import { previewStorageMigration } from "../../src/server/modules/storage-ops/service.js";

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

describe("previewStorageMigration", () => {
  it("keeps exact total counts while capping affected detail lists at 100 deterministically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assetnest-mig-preview-"));
    tempDirs.push(dir);
    const dataDir = path.join(dir, "data");
    const configPath = path.join(dir, "assetnest.config.yaml");

    fs.writeFileSync(
      configPath,
      `storage:
  default: local
  providers:
    local:
      type: local
      name: 本地存储
      root: ${path.join(dataDir, "storage")}
    local_archive:
      type: local
      name: 归档存储
      root: ${path.join(dataDir, "archive")}
`,
      "utf8"
    );

    const config = loadConfig({
      cwd: dir,
      configPath,
      env: { ASSETNEST_DATA_DIR: dataDir }
    });
    const runtime = await createApp({
      config,
      acquireInstanceLock: false,
      logger: false
    });
    await runtime.worker.stop();
    runtimes.push(runtime);

    const actor = runtime.db.raw.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const pdfData = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    const sha256 = crypto.createHash("sha256").update(pdfData).digest("hex");

    const createdAssets: Array<{ id: string; createdAt: string }> = [];
    for (let i = 1; i <= 105; i += 1) {
      // Insert SPUs in descending order so insertion order differs from SPU ASC order.
      const spuNumber = 106 - i;
      const spu = `SPU-${String(spuNumber).padStart(3, "0")}`;
      const product = createProduct(runtime.db, actor.id, {
        spu,
        nameZh: `测试商品 ${spuNumber}`
      });
      const tempPath = path.join(dir, `upload-${i}.pdf`);
      await fsp.writeFile(tempPath, pdfData);
      const { asset } = await ingestStagedFile(
        runtime.db,
        config,
        runtime.storageRegistry,
        actor.id,
        {
          tempPath,
          originalFilename: `doc-${i}.pdf`,
          declaredMime: "application/pdf",
          sha256,
          sizeBytes: pdfData.length,
          header: pdfData.subarray(0, 8192)
        },
        {
          productIds: [product.id],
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

      // Assign mixed timestamps (out of insertion/UUID order) with an intentional tie on i=1,2.
      const minuteOffset = i <= 2 ? 200 : 106 - i;
      const createdAt = new Date(Date.UTC(2026, 10, 29, 0, minuteOffset, 0)).toISOString();
      runtime.db.raw.prepare("UPDATE assets SET created_at = ? WHERE id = ?").run(createdAt, asset.id);
      createdAssets.push({ id: asset.id, createdAt });
    }

    const preview = previewStorageMigration(runtime.db, runtime.storageRegistry, {
      sourceStorageId: "local",
      targetStorageId: "local_archive",
      scope: { mode: "all" }
    });

    expect(preview.fileCount).toBe(1);
    expect(preview.sharedFileCount).toBe(1);
    expect(preview.affectedAssetCount).toBe(105);
    expect(preview.affectedProductCount).toBe(105);
    expect(preview.affectedAssets).toHaveLength(100);
    expect(preview.affectedProducts).toHaveLength(100);

    const expectedSpus = Array.from({ length: 100 }, (_, idx) => `SPU-${String(idx + 1).padStart(3, "0")}`);
    expect(preview.affectedProducts.map((p) => p.spu)).toEqual(expectedSpus);

    const expectedAssetIds = [...createdAssets]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, 100)
      .map((a) => a.id);
    expect(preview.affectedAssets.map((a) => a.id)).toEqual(expectedAssetIds);
  });
});

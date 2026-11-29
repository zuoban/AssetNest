import { describe, expect, it } from "vitest";
import type { ExportStatus } from "../../src/shared/types.js";
import { getEffectiveExportStatus } from "../../src/web/utils/exportExpiry.js";

const expiresAt = "2026-10-12T12:00:00.000Z";
const expiry = Date.parse(expiresAt);

describe("getEffectiveExportStatus", () => {
  it("changes a ready export at the exact deadline without changing the record", () => {
    const record = Object.freeze({ status: "ready", expiresAt } as const);
    expect(getEffectiveExportStatus(record, expiry - 1)).toBe("ready");
    expect(getEffectiveExportStatus(record, expiry)).toBe("expired");
    expect(getEffectiveExportStatus(record, expiry + 1)).toBe("expired");
    expect(record.status).toBe("ready");
  });

  it.each([null, "", "invalid"])("preserves ready with deadline %s", (deadline) => {
    expect(getEffectiveExportStatus({ status: "ready", expiresAt: deadline }, expiry)).toBe("ready");
  });

  const otherStatuses: ExportStatus[] = ["expired", "queued", "running", "failed"];
  it.each(otherStatuses)("preserves %s before and after its deadline", (status) => {
    expect(getEffectiveExportStatus({ status, expiresAt }, expiry - 1)).toBe(status);
    expect(getEffectiveExportStatus({ status, expiresAt }, expiry + 1)).toBe(status);
  });
});

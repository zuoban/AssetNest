import { describe, expect, it, vi } from "vitest";
import type { PdpDraftRecord } from "../../src/shared/types.js";
import {
  buildFullPdpText,
  countUtf8Bytes,
  createPdpDraftState,
  isPdpDraftDirty,
  PdpRequestGuard,
  reconcilePdpDraft,
  shouldSaveDraftBeforeCopy,
  shouldSaveDraftBeforeFreeze
} from "../../src/web/components/listingPdp.js";

function makeSource(listingId: string, revision: number, title: string) {
  const draft: PdpDraftRecord = {
    listingId,
    revision,
    updatedAt: "2026-11-27T00:00:00Z",
    language: "th",
    basedOnVersionId: null,
    titleCodePoints: [...title].length,
    titleUtf8Bytes: countUtf8Bytes(title),
    content: {
      title,
      shortDescription: "",
      bullets: ["防晒", " "],
      fullDescription: "",
      specs: [{ specKey: "宽度", specValue: "5", unit: "cm" }],
      packageList: "",
      usageInstructions: "",
      seoKeywords: "",
      notes: "仅供内部使用"
    }
  };
  return { listingId, draft };
}

describe("PDP draft", () => {
  it("preserves local edits across refreshes and loads another listing's own draft", () => {
    const initial = makeSource("listing-1", 1, "初稿");
    const local = createPdpDraftState(initial);
    local.content.title = "未保存标题";
    local.content.specs[0].specValue = "6";
    expect(initial.draft.content.specs[0].specValue).toBe("5");
    expect(reconcilePdpDraft(local, makeSource("listing-1", 1, "初稿"))).toBe(local);

    const incoming = makeSource("listing-1", 2, "其他会话的草稿");
    const refreshed = reconcilePdpDraft(local, incoming);
    expect(refreshed.content).toBe(local.content);
    expect(refreshed.source).toBe(incoming);
    expect(isPdpDraftDirty(refreshed.language, refreshed.content, incoming.draft)).toBe(true);

    const other = makeSource("listing-2", 2, "其他链接");
    expect(reconcilePdpDraft(refreshed, other).content.title).toBe("其他链接");
  });

  it("accepts a new revision for a clean editor and detects language and nested edits", () => {
    const initial = makeSource("listing-1", 1, "初稿");
    const incoming = makeSource("listing-1", 2, "新草稿");
    const local = reconcilePdpDraft(createPdpDraftState(initial), incoming);
    expect(local.content.title).toBe("新草稿");
    expect(isPdpDraftDirty(local.language, local.content, incoming.draft)).toBe(false);
    expect(isPdpDraftDirty("en", local.content, incoming.draft)).toBe(true);
    local.content.bullets[0] = "新卖点";
    expect(isPdpDraftDirty(local.language, local.content, incoming.draft)).toBe(true);
  });

  it("saves only when freeze or copy needs the current local changes", () => {
    expect(shouldSaveDraftBeforeFreeze(false, 1)).toBe(false);
    expect(shouldSaveDraftBeforeFreeze(false, 0)).toBe(true);
    expect(shouldSaveDraftBeforeFreeze(true, 1)).toBe(true);
    expect(shouldSaveDraftBeforeCopy(false, "")).toBe(false);
    expect(shouldSaveDraftBeforeCopy(true, "")).toBe(true);
    expect(shouldSaveDraftBeforeCopy(true, "version-1")).toBe(false);
  });

  it("formats multilingual clipboard text with title and full description and counts UTF-8 bytes", () => {
    const { draft } = makeSource("listing-1", 1, "A中ก😀");
    draft.content.shortDescription = "短描述不应出现在复制结果中";
    draft.content.fullDescription = "第一段长描述\n第二段长描述";
    expect(countUtf8Bytes(draft.content.title)).toBe(11);
    expect(buildFullPdpText(draft.content)).toBe(
      "【Title】\nA中ก😀\n\n【Description】\n第一段长描述\n第二段长描述"
    );
  });
});

describe("PDP request guard", () => {
  it("rejects stale reads and blocks overlapping work while a mutation is pending", async () => {
    const guard = new PdpRequestGuard();
    const initialRead = guard.beginRead()!;
    const duplicate = vi.fn();
    let finish!: () => void;
    const writing = guard.runMutation(() => new Promise<void>((resolve) => { finish = resolve; }));

    expect(guard.canApplyRead(initialRead)).toBe(false);
    expect(guard.beginRead()).toBeNull();
    await guard.runMutation(duplicate);
    expect(duplicate).not.toHaveBeenCalled();

    finish();
    await writing;
    expect(guard.canApplyRead(guard.beginRead()!)).toBe(true);
  });

  it("allows new reads after a failed mutation", async () => {
    const guard = new PdpRequestGuard();
    await expect(guard.runMutation(async () => { throw new Error("保存失败"); })).rejects.toThrow("保存失败");
    expect(guard.beginRead()).not.toBeNull();
  });
});

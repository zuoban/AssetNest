import type { ListingPdpResponse, PdpContent, PdpDraftRecord } from "../../shared/types";

const utf8Encoder = new TextEncoder();

function clonePdpContent(content: PdpContent): PdpContent {
  return {
    ...content,
    bullets: [...content.bullets],
    specs: content.specs.map((spec) => ({ ...spec }))
  };
}

export function countUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function buildBulletsText(bullets: string[]): string {
  return bullets
    .filter((b) => b.trim())
    .map((b) => `• ${b}`)
    .join("\n");
}

export function buildFullPdpText(content: PdpContent): string {
  const lines: string[] = [];
  if (content.title) lines.push(`【Title】\n${content.title}`);
  if (content.shortDescription) lines.push(`【Short Description】\n${content.shortDescription}`);
  const bulletsText = buildBulletsText(content.bullets);
  if (bulletsText) {
    lines.push(`【Highlights】\n${bulletsText}`);
  }
  if (content.fullDescription) lines.push(`【Description】\n${content.fullDescription}`);
  const nonEmptySpecs = content.specs.filter((s) => s.specKey.trim());
  if (nonEmptySpecs.length > 0) {
    lines.push(
      `【Specifications】\n${nonEmptySpecs
        .map((s) => `${s.specKey}: ${s.specValue}${s.unit ? ` ${s.unit}` : ""}`)
        .join("\n")}`
    );
  }
  if (content.packageList) lines.push(`【Package List】\n${content.packageList}`);
  if (content.usageInstructions) lines.push(`【Usage】\n${content.usageInstructions}`);
  if (content.seoKeywords) lines.push(`【SEO Keywords】\n${content.seoKeywords}`);
  return lines.join("\n\n");
}

export function isPdpDraftDirty(
  draftLang: string,
  draftContent: PdpContent,
  serverDraft: Pick<PdpDraftRecord, "language" | "content">
): boolean {
  if (draftLang !== serverDraft.language) return true;
  const saved = serverDraft.content;
  if (
    draftContent.title !== saved.title ||
    draftContent.shortDescription !== saved.shortDescription ||
    draftContent.fullDescription !== saved.fullDescription ||
    draftContent.packageList !== saved.packageList ||
    draftContent.usageInstructions !== saved.usageInstructions ||
    draftContent.seoKeywords !== saved.seoKeywords ||
    draftContent.notes !== saved.notes
  ) {
    return true;
  }
  if (draftContent.bullets.length !== saved.bullets.length) return true;
  for (let i = 0; i < draftContent.bullets.length; i += 1) {
    if (draftContent.bullets[i] !== saved.bullets[i]) return true;
  }
  if (draftContent.specs.length !== saved.specs.length) return true;
  for (let i = 0; i < draftContent.specs.length; i += 1) {
    const a = draftContent.specs[i];
    const b = saved.specs[i];
    if (!a || !b || a.specKey !== b.specKey || a.specValue !== b.specValue || a.unit !== b.unit) {
      return true;
    }
  }
  return false;
}

type PdpDraftSource = Pick<ListingPdpResponse, "listingId" | "draft">;

interface PdpDraftState {
  source: PdpDraftSource;
  language: string;
  content: PdpContent;
}

export function createPdpDraftState(source: PdpDraftSource): PdpDraftState {
  return {
    source,
    language: source.draft.language,
    content: clonePdpContent(source.draft.content)
  };
}

export function reconcilePdpDraft(local: PdpDraftState, source: PdpDraftSource): PdpDraftState {
  if (getPdpDraftSyncKey(local.source) === getPdpDraftSyncKey(source)) return local;
  if (local.source.listingId === source.listingId && isPdpDraftDirty(local.language, local.content, local.source.draft)) {
    return { ...local, source };
  }
  return createPdpDraftState(source);
}

export function shouldSaveDraftBeforeFreeze(isDirty: boolean, draftRevision: number): boolean {
  return isDirty || draftRevision <= 0;
}

export function shouldSaveDraftBeforeCopy(isDirty: boolean, copyVersionId: string): boolean {
  return isDirty && copyVersionId.trim().length === 0;
}

// A read must neither overlap a write nor overwrite one that started after it.
export class PdpRequestGuard {
  private generation = 0;
  private pending = false;

  beginRead(): number | null {
    return this.pending ? null : this.generation;
  }

  canApplyRead(generation: number): boolean {
    return generation === this.generation;
  }

  async runMutation(action: () => Promise<void>): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    this.generation += 1;
    try {
      await action();
    } finally {
      this.pending = false;
    }
  }
}

function getPdpDraftSyncKey(pdp: PdpDraftSource): string {
  return `${pdp.listingId}:${pdp.draft.revision}:${pdp.draft.updatedAt}`;
}

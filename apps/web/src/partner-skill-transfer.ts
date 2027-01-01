import type { PartnerSkillsApi, PersonalSkillDetail, PersonalSkillsOwner, PersonalSkillSummary } from "@joko/contracts";
import type { PartnerProfileView } from "./model.js";

type Profile = Pick<PartnerProfileView, "id" | "revision" | "homeTargetId" | "canonicalSessionId">;
export interface TransferSkills {
  readonly owner: PersonalSkillsOwner;
  readonly items: readonly { summary: PersonalSkillSummary; detail?: PersonalSkillDetail }[];
  readonly incomplete: boolean;
}

function assertOwner(profile: Profile, owner: PersonalSkillsOwner) {
  if (owner.readOnly || profile.id !== owner.partnerId || profile.homeTargetId !== owner.homeTargetId
    || profile.revision !== owner.revision || profile.canonicalSessionId !== owner.canonicalSessionId) {
    throw new Error("The selected skill owner changed.");
  }
}
function sameEntry(a: PersonalSkillSummary, b: PersonalSkillSummary) {
  return a.id === b.id && a.slug === b.slug && a.enabled === b.enabled && a.name === b.name
    && a.description === b.description && a.revision === b.revision && a.contentRevision === b.contentRevision;
}

export async function readTransferSkills(api: PartnerSkillsApi, profile: Profile, signal: AbortSignal): Promise<TransferSkills> {
  const entries: PersonalSkillSummary[] = [], ids = new Set<string>(), slugs = new Set<string>();
  let total: number | undefined, incomplete = false, owner: PersonalSkillsOwner;
  for (;;) {
    signal.throwIfAborted();
    const page = await api.list("", entries.length, signal);
    assertOwner(profile, page.owner);
    owner = page.owner;
    total ??= page.total;
    incomplete ||= !!page.incomplete;
    for (const entry of page.skills) {
      if (ids.has(entry.id) || slugs.has(entry.slug)) throw new Error("Duplicate skill entry.");
      ids.add(entry.id);
      slugs.add(entry.slug);
      entries.push(entry);
    }
    if (total !== page.total || entries.length !== (page.nextOffset ?? total)
      || page.nextOffset !== undefined && (!page.skills.length || page.nextOffset >= total)) {
      throw new Error("Skill catalog changed while reading.");
    }
    if (page.nextOffset === undefined) break;
  }
  const items: TransferSkills["items"][number][] = [];
  for (const summary of entries) {
    signal.throwIfAborted();
    const detail = await api.read(summary.id, signal);
    if (detail) {
      assertOwner(profile, detail.owner);
      if (!sameEntry(summary, detail.summary)) throw new Error("Skill changed while reading.");
    }
    const readable = detail && !detail.readOnly && BigInt(new TextEncoder().encode(detail.body).length) === detail.bodyBytes;
    items.push(readable ? { summary, detail } : { summary });
  }
  signal.throwIfAborted();
  return { owner, items, incomplete };
}

export function reviewTransferSkills(source: TransferSkills, target: TransferSkills) {
  const bySlug = new Map(target.items.map(item => [item.summary.slug, item]));
  const writes: { source: PersonalSkillDetail; existing?: PersonalSkillSummary }[] = [];
  const skipped: string[] = [];
  for (const { summary, detail } of source.items) {
    const current = bySlug.get(summary.slug);
    bySlug.delete(summary.slug);
    if (!detail || current && !current.detail) {
      skipped.push(summary.slug);
      continue;
    }
    if (!current) writes.push({ source: detail });
    else if (current.detail!.name !== detail.name || current.detail!.description !== detail.description
      || current.detail!.body !== detail.body || current.summary.enabled !== summary.enabled) {
      writes.push({ source: detail, existing: current.summary });
    }
  }
  const extra: PersonalSkillDetail[] = [];
  for (const { summary, detail } of bySlug.values()) {
    if (!detail) skipped.push(summary.slug);
    else extra.push(detail);
  }
  const incomplete = source.incomplete || target.incomplete || skipped.length > 0;
  return { source, target, writes, skipped, incomplete, removable: incomplete ? [] : extra };
}

export function assertReviewedSkills(previous: TransferSkills, current: TransferSkills) {
  const a = previous.owner, b = current.owner;
  if (a.partnerId !== b.partnerId || a.homeTargetId !== b.homeTargetId || a.canonicalSessionId !== b.canonicalSessionId
    || a.revision !== b.revision || a.readOnly || b.readOnly || previous.incomplete !== current.incomplete
    || previous.items.length !== current.items.length || previous.items.some(({ summary, detail }, index) => {
      const item = current.items[index]!;
      return !sameEntry(summary, item.summary) || detail?.body !== item.detail?.body;
    })) throw new Error("Review the current skills again.");
}

export async function applyTransferSkills(review: ReturnType<typeof reviewTransferSkills>, api: PartnerSkillsApi,
  readSource: () => Promise<TransferSkills>, readTarget: () => Promise<TransferSkills>, removeExtra: boolean,
  signal: AbortSignal, confirmed: (slug: string) => void, beforeWrite: () => void) {
  assertReviewedSkills(review.target, await readTarget());
  assertReviewedSkills(review.source, await readSource());
  for (const { source, existing } of review.writes) {
    signal.throwIfAborted();
    beforeWrite();
    await api.importSkill(review.target.owner, source, existing, signal);
    confirmed(source.summary.slug);
  }
  if (removeExtra && review.removable.length) {
    // A source that disappeared or became partial during a write cannot justify deleting local files.
    if (review.writes.length) assertReviewedSkills(review.source, await readSource());
    for (const detail of review.removable) {
      signal.throwIfAborted();
      beforeWrite();
      await api.remove(detail, signal);
      confirmed(detail.summary.slug);
    }
  }
}

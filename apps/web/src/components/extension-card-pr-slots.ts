import type { CodeHostPullRequestView } from "../model.js";
import type { Translator } from "./types.js";

const SESSION_LINK_RE = /^joko:\/\/session\/([A-Za-z0-9_-]{1,128})$/u;
const GITHUB_SHORT_PR_RE = /^([a-z0-9._-]{1,100})\/([a-z0-9._-]{1,100})#([1-9]\d{0,8})$/iu;

const PR_STATUS_SELECTOR = "div[data-joko-pr-status]";
const PR_OPEN_ONLY_SELECTOR = "[data-joko-pr-open-only]";
const PR_MERGE_READY_SELECTOR = "button[data-joko-pr-merge-ready]";
const TASK_ARCHIVE_SELECTOR = "button[data-joko-task-archive]";
const COPY_LINK_SELECTOR = "button[data-joko-copy-link]";
const SESSION_LINK_SELECTOR = "[data-joko-session-link], [data-joko-link]";

const slotFallbacks = new WeakMap<HTMLElement, Node[]>();
const initialDisplays = new WeakMap<HTMLElement, { value: string; priority: string }>();

export function extensionCardSessionLinkId(value: string): string | null {
  if (typeof value !== "string") return null;
  return SESSION_LINK_RE.exec(value.trim())?.[1] ?? null;
}

export function isExtensionCardCopyLinkAllowed(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || /[\u0000-\u0020\u007f]/u.test(value)) {
    return false;
  }
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function normalizeExtensionCardPrSlotKey(raw: string): {
  readonly canonicalUrl?: string;
  readonly repoNumberKey?: string;
} | null {
  const value = raw.trim();
  if (!value) return null;
  const short = GITHUB_SHORT_PR_RE.exec(value);
  if (short) {
    const owner = short[1]!.toLowerCase();
    const repo = short[2]!.toLowerCase();
    const number = short[3]!;
    return {
      canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
      repoNumberKey: `${owner}/${repo}#${number}`,
    };
  }
  if (value.includes("/-/merge_requests/")) {
    try {
      const parsed = new URL(value);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password && parsed.hostname) {
        return { canonicalUrl: parsed.toString().toLowerCase() };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function matchExtensionCardPullRequest(
  slotRaw: string,
  pullRequests: readonly CodeHostPullRequestView[],
): CodeHostPullRequestView | undefined {
  const normalized = normalizeExtensionCardPrSlotKey(slotRaw);
  if (!normalized || pullRequests.length === 0) return undefined;
  return pullRequests.find(pr => {
    if (normalized.canonicalUrl && pr.webUrl.toLowerCase() === normalized.canonicalUrl) return true;
    if (normalized.repoNumberKey) {
      const candidateRepoNumber = `${pr.repositoryOwner}/${pr.repositoryName}#${pr.number}`.toLowerCase();
      if (candidateRepoNumber === normalized.repoNumberKey) return true;
      const lowerKey = pr.key.toLowerCase();
      if (lowerKey === normalized.repoNumberKey || lowerKey.endsWith(`/${normalized.repoNumberKey}`)) return true;
    }
    return false;
  });
}

function captureInitialDisplay(el: HTMLElement): { value: string; priority: string } {
  let saved = initialDisplays.get(el);
  if (!saved) {
    saved = { value: el.style.getPropertyValue("display"), priority: el.style.getPropertyPriority("display") };
    initialDisplays.set(el, saved);
  }
  return saved;
}

function restoreInitialDisplay(el: HTMLElement): void {
  const saved = initialDisplays.get(el);
  if (!saved) return;
  if (saved.value) el.style.setProperty("display", saved.value, saved.priority);
  else el.style.removeProperty("display");
}

function isPullRequestMergeReady(pr: CodeHostPullRequestView): boolean {
  const projection = pr.projection;
  if (!projection || projection.state !== "open" || projection.draft) return false;
  if (projection.hasConflicts === true) return false;
  if ((projection.unresolvedReviewThreadCount ?? 0) > 0) return false;
  if (projection.checks && (projection.checks.failed > 0 || projection.checks.pending > 0)) return false;
  return true;
}

interface StatusBadgeItem {
  readonly key: string;
  readonly text: string;
  readonly color?: string;
}

function buildPullRequestStatusItems(pr: CodeHostPullRequestView, t: Translator): StatusBadgeItem[] {
  const projection = pr.projection;
  if (!projection) return [];
  const items: StatusBadgeItem[] = [];
  const checks = projection.checks;
  if (checks && checks.total > 0) {
    if (checks.failed > 0) items.push({ key: "checksFailed", text: t("extensionCards.prChecksFailed", { count: checks.failed }), color: "var(--red)" });
    if (checks.pending > 0) items.push({ key: "checksPending", text: t("extensionCards.prChecksPending", { count: checks.pending }), color: "var(--accent)" });
    if (checks.passed > 0) items.push({ key: "checksPassed", text: t("extensionCards.prChecksPassed", { count: checks.passed }), color: "var(--green)" });
    if (checks.skipped > 0) items.push({ key: "checksSkipped", text: t("extensionCards.prChecksSkipped", { count: checks.skipped }), color: "var(--text-soft)" });
  }
  if (projection.unresolvedReviewThreadCount !== undefined) {
    items.push(projection.unresolvedReviewThreadCount > 0
      ? { key: "threadsOpen", text: t("codeHost.unresolvedReviewThreads", { count: projection.unresolvedReviewThreadCount }), color: "var(--accent)" }
      : { key: "threadsResolved", text: t("extensionCards.prThreadsResolved"), color: "var(--green)" });
  }
  if (projection.hasConflicts === true) {
    items.push({ key: "conflicts", text: t("codeHost.mergeConflicts"), color: "var(--red)" });
  }
  if (projection.state === "merged") {
    items.push({ key: "merged", text: t("codeHost.statusMerged"), color: "var(--green)" });
  } else if (projection.state === "closed") {
    items.push({ key: "closed", text: t("codeHost.statusClosed"), color: "var(--text-soft)" });
  } else if (projection.draft) {
    items.push({ key: "draft", text: t("codeHost.statusDraft"), color: "var(--text-soft)" });
  } else if (isPullRequestMergeReady(pr)) {
    items.push({ key: "mergeReady", text: t("extensionCards.prMergeReady"), color: "var(--green)" });
  }
  return items;
}

const archiveSlots = new WeakMap<import("@joko/contracts").ExtensionCard, string | null>();

/** Inspect the inert, sanitized original even when the timeline virtualizes its poster. */
export function automaticArchiveSlot(card: import("@joko/contracts").ExtensionCard): string | null {
  if (!card.html.includes(" data-joko-task-archive-auto=")) return null;
  if (archiveSlots.has(card)) return archiveSlots.get(card)!;
  const template = document.createElement("template");
  template.innerHTML = card.html;
  const first = template.content.querySelector(TASK_ARCHIVE_SELECTOR);
  const slot = first?.hasAttribute("data-joko-task-archive-auto") && first.getAttribute("data-joko-task-archive-state") !== "closed"
    ? first.getAttribute("data-joko-task-archive") : null;
  archiveSlots.set(card, slot);
  return slot;
}

export function hydrateExtensionCardSlots(
  doc: Document,
  pullRequests: readonly CodeHostPullRequestView[],
  options: { readonly taskArchiveEligible: boolean; readonly t: Translator },
): void {
  const { taskArchiveEligible, t } = options;

  for (const el of doc.querySelectorAll<HTMLElement>(COPY_LINK_SELECTOR)) {
    const url = el.getAttribute("data-joko-copy-link") ?? "";
    if (!isExtensionCardCopyLinkAllowed(url)) continue;
    el.setAttribute("aria-label", t("extensionCards.copyLink"));
    el.title = t("extensionCards.copyLink");
    el.style.cursor = "pointer";
    el.style.setProperty("display", "inline-flex", "important");
  }

  for (const el of doc.querySelectorAll<HTMLElement>(SESSION_LINK_SELECTOR)) {
    const sessionTarget = extensionCardSessionLinkId(el.getAttribute("data-joko-session-link") ?? "")
      ?? (!el.hasAttribute("data-joko-action") ? extensionCardSessionLinkId(el.getAttribute("data-joko-link") ?? "") : null);
    if (!sessionTarget) continue;
    el.style.cursor = "pointer";
    el.setAttribute("role", "link");
    if (el.tagName !== "BUTTON" && !el.hasAttribute("tabindex")) el.tabIndex = 0;
  }

  const hiddenByOpenOnly = new Set<HTMLElement>();
  for (const el of doc.querySelectorAll<HTMLElement>(PR_OPEN_ONLY_SELECTOR)) {
    captureInitialDisplay(el);
    const pr = matchExtensionCardPullRequest(el.getAttribute("data-joko-pr-open-only") ?? "", pullRequests);
    const ended = pr?.projection?.state === "merged" || pr?.projection?.state === "closed";
    if (ended) {
      el.style.setProperty("display", "none", "important");
      hiddenByOpenOnly.add(el);
    } else {
      restoreInitialDisplay(el);
    }
  }

  for (const el of doc.querySelectorAll<HTMLElement>(PR_MERGE_READY_SELECTOR)) {
    captureInitialDisplay(el);
    if (hiddenByOpenOnly.has(el)) continue;
    const pr = matchExtensionCardPullRequest(el.getAttribute("data-joko-pr-merge-ready") ?? "", pullRequests);
    if (pr?.projection) {
      if (isPullRequestMergeReady(pr)) el.style.setProperty("display", "inline-flex", "important");
      else el.style.setProperty("display", "none", "important");
    } else {
      restoreInitialDisplay(el);
    }
  }

  for (const el of doc.querySelectorAll<HTMLElement>(TASK_ARCHIVE_SELECTOR)) {
    const pr = matchExtensionCardPullRequest(el.getAttribute("data-joko-task-archive") ?? "", pullRequests);
    const live = pr?.projection?.state;
    const requiredState = el.getAttribute("data-joko-task-archive-state");
    const stateMatches = requiredState === "closed" ? live === "closed" : live === "merged";
    const visible = taskArchiveEligible && stateMatches;
    el.setAttribute("aria-label", t("extensionCards.archiveTask"));
    el.style.cursor = "pointer";
    if (visible) el.style.setProperty("display", "inline-flex", "important");
    else el.style.setProperty("display", "none", "important");
  }

  for (const slot of doc.querySelectorAll<HTMLElement>(PR_STATUS_SELECTOR)) {
    const pr = matchExtensionCardPullRequest(slot.getAttribute("data-joko-pr-status") ?? "", pullRequests);
    const items = pr ? buildPullRequestStatusItems(pr, t) : [];
    if (items.length === 0) {
      const original = slotFallbacks.get(slot);
      if (original) {
        slot.replaceChildren(...original);
        slotFallbacks.delete(slot);
      }
      slot.removeAttribute("data-host-pr-hydrated");
      continue;
    }
    if (!slotFallbacks.has(slot)) {
      slotFallbacks.set(slot, Array.from(slot.childNodes));
    }
    const row = doc.createElement("div");
    row.setAttribute("data-host-pr-status-row", "");
    row.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:var(--text-12,12px);color:var(--text-soft)";
    for (const item of items) {
      const badge = doc.createElement("span");
      badge.setAttribute("data-host-pr-item", item.key);
      badge.style.cssText = "display:inline-flex;align-items:center;padding:2px 6px;border:1px solid var(--line);" +
        "border-radius:var(--radius-sm,2px);background:var(--surface-raised,var(--surface));white-space:nowrap;" +
        "font-variant-numeric:tabular-nums" + (item.color ? `;color:${item.color}` : "");
      badge.textContent = item.text;
      row.append(badge);
    }
    slot.setAttribute("data-host-pr-hydrated", "true");
    slot.replaceChildren(row);
  }

}

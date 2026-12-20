import type { ProviderAccountUsageSnapshot, ProviderDescriptor, ProviderSharingInsights, ProviderSharingQuotaAccount, ProviderSharingReceived, UsageHistory } from "@joko/contracts";
import { mobileAccountUsageStale, mobileProviderUsageSupported, mobileUsageTimestamp } from "./mobile-account-usage";

export interface MobileComputerUsageSource {
  readonly key: string;
  readonly providers: readonly ProviderDescriptor[];
}

/** The caller supplies the current authorized roster, never the keys of a snapshot cache.
 * A paired but offline computer has no live source. A removed pairing has no row at all. */
export interface MobileUsageComputer {
  readonly profileId: string;
  readonly source?: MobileComputerUsageSource;
  readonly receivedShares?: readonly ProviderSharingReceived[];
}

export interface MobileComputerUsageSnapshot {
  /** Captured before the reads. Includes the original owner, connection epoch and provider catalog. */
  readonly sourceKey: string;
  readonly receivedAt: number;
  readonly history?: UsageHistory;
  readonly providers?: readonly { backendId: string; providerId: string; usage: ProviderAccountUsageSnapshot }[];
  /** A projected GetReceivedProviderShareInsights result paired with the grant used to read its joinId. */
  readonly shared?: readonly { grant: ProviderSharingReceived; insights: ProviderSharingInsights }[];
}

interface TokenCard {
  profileId: string;
  day: string;
  generatedAt: number;
  receivedAt: number;
  totalTokens: bigint;
  modelBreakdown?: readonly TokenModelBucket[];
}

interface TokenModelBucket {
  /** Omitted only for the combined tail of a verified ledger. */
  readonly model?: { backendId: string; providerId: string; modelId: string };
  readonly totalTokens: bigint;
}

// GetUsageHistory(days: 1) already includes daily rows from this exact ledger.
// Neither the undated model summaries nor a second computer can fill a gap.
function dailyModelBreakdown(history: UsageHistory | undefined, day: string, total: bigint): TokenModelBucket[] | undefined {
  if (!history || history.days.length !== 1 || total <= 0n || !history.modelDaily?.length || history.modelDaily.length > 4_096) return;
  const seen = new Set<string>();
  const rows: TokenModelBucket[] = [];
  let sum = 0n;
  for (const row of history.modelDaily) {
    const tokens = row.usage?.totalTokens;
    if (row.day !== day || !row.model || typeof tokens !== "bigint" || tokens < 0n) return;
    const { backendId, model: { providerId, modelId } } = row;
    const route = [backendId, providerId, modelId];
    if (route.some(id => typeof id !== "string" || !id || id.length > 512 || id.trim() !== id || /[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/u.test(id))) return;
    const key = JSON.stringify(route);
    if (seen.has(key)) return;
    seen.add(key);
    sum += tokens;
    if (tokens > 0n) rows.push({ model: { backendId, providerId, modelId }, totalTokens: tokens });
  }
  if (sum !== total) return;
  rows.sort((a, b) => a.totalTokens === b.totalTokens ? 0 : a.totalTokens > b.totalTokens ? -1 : 1);
  if (rows.length <= 4) return rows;
  const top = rows.slice(0, 3);
  return [...top, { totalTokens: total - top.reduce((count, row) => count + row.totalTokens, 0n) }];
}

/** Selection follows the same UTC ledger rule for raw snapshots and verified per-computer receipts.
 * Keep roster order on exact ties, not the order in which the network happened to finish. */
export function mobileUsageTokenCard(cards: readonly (TokenCard | undefined)[], now: number): TokenCard | undefined {
  const today = new Date(now).toISOString().slice(0, 10);
  const midnight = new Date(now).setUTCHours(0, 0, 0, 0);
  let selected: TokenCard | undefined;
  for (const card of cards) {
    if (!card?.profileId || card.day !== today || card.totalTokens < 0n || !Number.isSafeInteger(card.receivedAt)
      || card.receivedAt <= 0 || card.receivedAt > now || !Number.isSafeInteger(card.generatedAt) || card.generatedAt < 0
      || card.generatedAt > card.receivedAt + 60_000 || card.generatedAt < midnight || card.generatedAt >= midnight + 86_400_000) continue;
    if (!selected || card.generatedAt > selected.generatedAt || card.generatedAt === selected.generatedAt && card.receivedAt > selected.receivedAt) {
      selected = card;
    }
  }
  return selected;
}

interface QuotaCard {
  profileId: string;
  backendId: string;
  providerId: string;
  providerName?: string;
  shared: boolean;
  partial: boolean;
  stale: boolean;
  receivedAt: number;
  observedAt?: number;
  accounts: readonly Pick<ProviderSharingQuotaAccount, "state" | "usage">[];
}

/** A single live widget read can lack generatedAt. Comparison across computers additionally needs a dated snapshot. */
export function mobileTodayUsage(history: UsageHistory | undefined, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  const rows = history?.days.filter(row => row.day === day);
  const row = rows?.length === 1 ? rows[0] : undefined;
  return { day, daily: row?.usage && row.usage.totalTokens >= 0n ? row : undefined };
}

function currentSnapshot(source: MobileComputerUsageSource, snapshot: MobileComputerUsageSnapshot | undefined, now: number) {
  return snapshot !== undefined && snapshot.sourceKey === source.key && Number.isSafeInteger(snapshot.receivedAt) && snapshot.receivedAt > 0
    && snapshot.receivedAt <= now ? snapshot : undefined;
}

function shareKey(grant: ProviderSharingReceived): string | undefined {
  const identity = [grant.hostOrigin, grant.hostServerId, grant.shareId, grant.nativeBackendId, grant.providerId];
  return identity.every(value => value.trim()) ? JSON.stringify(identity) : undefined;
}

export function mobileUsageGrantIdentity(grant: ProviderSharingReceived): string {
  return JSON.stringify([shareKey(grant), grant.joinId, grant.memberId, grant.backendId, grant.state,
    grant.generation.toString(), grant.accessRevision.toString(), grant.visibility?.quota]);
}

export type MobileQuotaAccess = ReadonlyMap<string, { readonly revision: bigint; readonly visible: boolean }>;

// accessRevision is the host share's revision, unlike generation which belongs to one member.
// A newer visibility decision on another computer also fences old cached grants in single-computer mode.
export function mobileQuotaAccess(computers: readonly MobileUsageComputer[], snapshots: ReadonlyMap<string, MobileComputerUsageSnapshot>,
  now: number, known?: MobileQuotaAccess): MobileQuotaAccess {
  const access = new Map(known);
  for (const computer of computers) {
    if (!computer.source?.key) continue;
    const snapshot = currentSnapshot(computer.source, snapshots.get(computer.profileId), now);
    for (const grant of computer.receivedShares ?? []) {
      const key = shareKey(grant);
      if (!key || grant.accessRevision <= 0n) continue;
      const previous = access.get(key);
      // A host can already have disabled quota even if this home has not refreshed its join yet.
      const visible = grant.visibility?.quota === true && !snapshot?.shared?.some(read =>
        sameGrant(grant, read.grant) && read.insights.visibility?.quota === false);
      if (!previous || grant.accessRevision > previous.revision || grant.accessRevision === previous.revision && !visible) {
        access.set(key, { revision: grant.accessRevision, visible });
      }
    }
  }
  return access;
}

function sameGrant(current: ProviderSharingReceived, captured: ProviderSharingReceived): boolean {
  return current.state === "active" && captured.state === "active" && current.visibility?.quota === true && captured.visibility?.quota === true
    && !!current.joinId && current.joinId === captured.joinId && !!current.memberId && current.memberId === captured.memberId
    && !!current.backendId && current.backendId === captured.backendId && current.generation > 0n && current.generation === captured.generation
    && current.accessRevision === captured.accessRevision && shareKey(current) === shareKey(captured);
}

function preferQuota(next: QuotaCard, previous: QuotaCard): boolean {
  if (next.stale !== previous.stale) return !next.stale;
  const a = next.observedAt ?? next.receivedAt, b = previous.observedAt ?? previous.receivedAt;
  if (a !== b) return a > b;
  if (next.partial !== previous.partial) return !next.partial;
  return next.receivedAt > previous.receivedAt;
}

export function mobileComputerUsage(computers: readonly MobileUsageComputer[], snapshots: ReadonlyMap<string, MobileComputerUsageSnapshot>,
  now: number, selectedProfileId?: string, known?: MobileQuotaAccess) {
  const history: { profileId: string; state: "offline" | "waiting" | "different-day" | "ready"; day?: string }[] = [];
  const cards: TokenCard[] = [];
  const quotas: QuotaCard[] = [], shared = new Map<string, QuotaCard>(), access = mobileQuotaAccess(computers, snapshots, now, known);
  for (const { profileId, source, receivedShares } of computers) {
    if (!profileId || selectedProfileId !== undefined && profileId !== selectedProfileId) continue;
    if (!source?.key) { history.push({ profileId, state: "offline" }); continue; }
    const snapshot = currentSnapshot(source, snapshots.get(profileId), now);
    if (!snapshot) { history.push({ profileId, state: "waiting" }); continue; }
    const { receivedAt } = snapshot;
    const generatedAt = mobileUsageTimestamp(snapshot.history?.generatedAt);
    const day = generatedAt !== undefined && generatedAt <= receivedAt + 60_000 ? new Date(generatedAt).toISOString().slice(0, 10) : undefined;
    const { day: today, daily } = mobileTodayUsage(snapshot.history, now);
    const totalTokens = daily?.usage?.totalTokens;
    // The undated "today" summary is not a fallback. Never add ledgers across computers.
    if (day === today && generatedAt !== undefined && totalTokens !== undefined) {
      history.push({ profileId, state: "ready", day });
      const modelBreakdown = dailyModelBreakdown(snapshot.history, day, totalTokens);
      cards.push({ profileId, day, generatedAt, receivedAt, totalTokens, ...(modelBreakdown ? { modelBreakdown } : {}) });
    } else history.push({ profileId, state: day && day !== today ? "different-day" : "waiting", day });

    // A normal provider ID, name or matching allowance is never proof of a shared account.
    for (const { backendId, providerId, usage } of snapshot.providers ?? []) {
      const matches = source.providers.filter(provider => provider.backendId === backendId && provider.providerId === providerId);
      if (matches.length !== 1 || !mobileProviderUsageSupported(matches[0]!) || usage.providerId !== providerId) continue;
      quotas.push({ profileId, backendId, providerId, receivedAt, observedAt: mobileUsageTimestamp(usage.observedAt),
        shared: false, partial: false, stale: mobileAccountUsageStale(usage, now), accounts: [{ state: "ready", usage }] });
    }
    for (const { grant, insights } of snapshot.shared ?? []) {
      const key = shareKey(grant);
      if (!key || !insights.visibility?.quota || insights.quotaStatus !== "ready" || !insights.accounts.length || insights.accounts.length > 512) continue;
      const latest = access.get(key), matches = receivedShares?.filter(row => row.joinId === grant.joinId);
      if (!latest?.visible || latest.revision !== grant.accessRevision || matches?.length !== 1 || !sameGrant(matches[0]!, grant)) continue;
      // Account IDs are redacted. Keep one whole quota response, not a row-by-row union or the member's usage days.
      const accounts = insights.accounts.map(({ state, usage }) => ({ state, usage }));
      const observations = accounts.flatMap(account => account.usage ? [account.usage] : []);
      if (!observations.length && !accounts.some(account => account.state === "unlimited")) continue;
      const times = observations.map(usage => mobileUsageTimestamp(usage.observedAt) ?? NaN);
      if (times.some(time => !Number.isFinite(time) || time > receivedAt + 60_000)) continue;
      const card: QuotaCard = { profileId, backendId: grant.backendId, providerId: grant.providerId, receivedAt, shared: true,
        providerName: grant.providerName || grant.providerId, accounts, partial: insights.quotaPartial,
        stale: observations.some(usage => mobileAccountUsageStale(usage, now)),
        observedAt: times.length ? Math.min(...times) : undefined };
      const previous = shared.get(key);
      if (!previous || preferQuota(card, previous)) shared.set(key, card);
    }
  }
  return { history, tokenCard: mobileUsageTokenCard(cards, now), quotas: [...quotas, ...shared.values()] };
}

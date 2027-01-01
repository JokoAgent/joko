import type { MobileConversationNavigation } from "./mobile-task-link-navigation";
import type { MobileState } from "./mobile-client";
import type { MobileHomeSearchMatch } from "./home-navigation";
import { timelineRows } from "./timeline";
import { parseNetworkMessageLink, parseTaskLinkTarget, taskLinkSourceProfileId, type ExtensionCardSessionTarget, type NetworkMessagePosition, type Session } from "@joko/contracts";

export const mobileNativeIntentMaximumCharacters = 4_096;
export const mobileNativeIntentIdentityMaximumCharacters = 256;
export const mobileNativeIntentFocusSourceMaximumCharacters = 128;
export const mobileNativeIntentDuplicateWindowMilliseconds = 1_500;
export const mobileNativeIntentHistoryPageMaximum = 256;

export type MobileNativeIntent =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly profileId?: string;
      readonly serverId?: string;
      readonly messageId?: string;
      readonly messageEventId?: string;
    }
  | { readonly kind: "group"; readonly groupId: string; readonly profileId?: string; readonly serverId?: string; readonly position?: NetworkMessagePosition }
  | { readonly kind: "settings" }
  | { readonly kind: "focus"; readonly source?: string };

export interface MobileNativeIntentClaim {
  readonly sequence: number;
  readonly fingerprint: string;
  readonly intent: MobileNativeIntent;
  readonly taskLink?: MobileConversationNavigation;
  readonly notification?: true;
}

export type MobileNativeIntentRecovery =
  | "connection-required"
  | "profile-unavailable"
  | "profile-connect-failed"
  | "session-unavailable"
  | "group-unavailable"
  | "message-unavailable";

export interface MobileNativeIntentMessageFocus {
  readonly requestId: number;
  readonly sessionId: string;
  readonly messageId: string;
  readonly messageEventId?: string;
}

export interface MobileNativeIntentSnapshot {
  readonly status: MobileState["status"];
  readonly activeProfileId?: string;
  readonly savedProfileIds: readonly string[];
  readonly savedSources?: readonly { readonly profileId: string; readonly serverId: string }[];
  readonly sessionIds: readonly string[];
  readonly selectedSessionId?: string;
  readonly selectedOwnerReady?: boolean;
  readonly messages: readonly {
    readonly messageId: string;
    readonly eventId: string;
    readonly startedEventId?: string;
  }[];
  readonly historyEnd: boolean;
  readonly historyKey: string;
}

export interface MobileNativeIntentRuntime {
  snapshot(): MobileNativeIntentSnapshot;
  connectProfile(profileId: string): Promise<void>;
  selectSession(sessionId: string): Promise<void>;
  loadGroup?(groupId: string, position?: NetworkMessagePosition): Promise<void>;
  showGroup?(groupId: string): void;
  loadAround(eventId: string): Promise<void>;
  loadOlder(): Promise<void>;
  returnLatest(): void;
  showPage(page: "connection" | "home" | "settings" | "task"): void;
  showSavedConnections(): void;
  showRecovery(recovery: MobileNativeIntentRecovery): void;
  clearRecovery(): void;
  focusMessage(focus: MobileNativeIntentMessageFocus): void;
  clearMessageFocus(): void;
  focusApplication(): void;
}

export interface MobileNativeIntentLinkingSource {
  addEventListener(event: "url", listener: (event: { readonly url: string }) => void): { remove(): void };
  getInitialURL(): Promise<string | null>;
}

export type MobileNativeIntentExecution =
  | "retired"
  | "focused"
  | "settings"
  | "session"
  | "group"
  | "message"
  | MobileNativeIntentRecovery;

export function isMobileIncomingShareUrl(value: unknown): value is string {
  return typeof value === "string" && /^joko:\/\/expo-sharing(?:[/?#]|$)/iu.test(value);
}

export function mobileConnectionStageRequired(activeProfileId: string | undefined, page: string): boolean {
  return page === "connection" || (activeProfileId === undefined && page !== "settings");
}

export function installMobileNativeIntentLinking(
  source: MobileNativeIntentLinkingSource,
  onUrl: (url: string) => boolean | void
): () => void {
  let active = true;
  let initialSettled = false;
  let acceptedWarmUrlBeforeInitial = false;
  const subscription = source.addEventListener("url", ({ url }) => {
    if (!active) return;
    const accepted = onUrl(url) !== false;
    if (!initialSettled && accepted) acceptedWarmUrlBeforeInitial = true;
  });
  void source.getInitialURL().then((url) => {
    // The initial URL predates any warm event. Once a valid warm event has been accepted,
    // never let the late initial promise overwrite that newer external intent.
    if (active && url !== null && !acceptedWarmUrlBeforeInitial) onUrl(url);
  }).catch(() => undefined).finally(() => {
    initialSettled = true;
  });
  return () => {
    active = false;
    subscription.remove();
  };
}

/** Parse only the public OS handoff surface. The privileged `joko://app` origin is rejected. */
export function parseMobileNativeIntent(value: unknown): MobileNativeIntent | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > mobileNativeIntentMaximumCharacters
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  let url: URL;
  try { url = new URL(value); }
  catch { return undefined; }
  if (url.protocol !== "joko:" || url.username !== "" || url.password !== "" || url.port !== "" || url.hash !== "") {
    return undefined;
  }
  if (url.hostname === "task") return parseTaskLinkTarget(url);
  if (url.hostname === "partner-group") {
    const groupId = oneEncodedPathComponent(url.pathname), profileId = optionalIdentityQuery(url, "profile");
    if (groupId?.startsWith("network:")) {
      const link = parseNetworkMessageLink(value);
      return link && Object.freeze({ kind: "group" as const, ...link });
    }
    if (!exactQuery(url, ["profile", "server"])) return undefined;
    const serverId = optionalIdentityQuery(url, "server");
    if (!boundedIdentity(groupId) || profileId === false || serverId === false) return undefined;
    return Object.freeze({ kind: "group", groupId, ...(profileId === undefined ? {} : { profileId }),
      ...(serverId === undefined ? {} : { serverId }) });
  }
  if (url.hostname === "settings" && (url.pathname === "" || url.pathname === "/") && exactQuery(url, [])) {
    return Object.freeze({ kind: "settings" });
  }
  if (url.hostname === "focus") return parseFocusIntent(url);
  return undefined;
}

/** Build the public task handoff using only its public node identity when known. */
export function mobileCardTaskLink(
  target: ExtensionCardSessionTarget & { readonly messageId?: string; readonly messageEventId?: string },
  activeProfileId: string | undefined,
  saved: readonly { readonly profileId: string; readonly serverId: string }[]
): string | undefined {
  if (!activeProfileId) return;
  const profileId = taskLinkSourceProfileId(saved, activeProfileId, undefined, target.serverId);
  const serverId = saved.find(source => source.profileId === profileId)?.serverId;
  if (!profileId || !serverId || !boundedIdentity(profileId) || !boundedIdentity(serverId)) return;
  const url = buildMobileSessionDeepLink({ ...target, serverId }) + "&profile=" + encodeURIComponent(profileId);
  const intent = parseMobileNativeIntent(url);
  return intent?.kind === "session" && intent.profileId === profileId && intent.serverId === serverId
    && intent.sessionId === target.sessionId && intent.messageId === target.messageId
    && intent.messageEventId === target.messageEventId ? url : undefined;
}

export function buildMobileTaskDeepLink(sessionId: string, serverId?: string): string {
  return buildMobileSessionDeepLink({ sessionId, ...(serverId === undefined ? {} : { serverId }) });
}

/** Build a public task handoff anchored to one exact durable message and, when known, its Event. */
export function buildMobileMessageDeepLink(
  sessionId: string,
  messageId: string,
  messageEventId?: string,
  serverId?: string
): string {
  return buildMobileSessionDeepLink({ sessionId, messageId, messageEventId, ...(serverId === undefined ? {} : { serverId }) });
}

/**
 * Buffers only the latest valid navigation before the product is ready. A focus-only handoff never
 * supersedes navigation already being materialized. A later navigation invalidates an active claim.
 */
export class MobileNativeIntentDelivery {
  #active: MobileNativeIntentClaim | undefined;
  #lastCompleted: { readonly fingerprint: string; readonly at: number } | undefined;
  #latestSequence = 0;
  #pending: MobileNativeIntentClaim | undefined;
  #sequence = 0;

  offer(value: unknown, now = Date.now(), source?: MobileConversationNavigation | "notification"): boolean {
    let intent = parseMobileNativeIntent(value);
    if (intent === undefined) return false;
    const taskLink = source === "notification" ? undefined : source;
    if (taskLink) {
      const { destination } = taskLink;
      if (taskLink.url !== value) return false;
      if ("groupId" in destination) {
        if (intent.kind !== "group" || !intent.position || intent.groupId !== destination.groupId || intent.serverId !== destination.serverId) return false;
        // The local profile is captured at the tap, never supplied by a public group address.
        intent = { ...intent, profileId: destination.profileId };
      } else if (intent.kind !== "session" || intent.profileId !== destination.profileId
        || intent.sessionId !== destination.sessionId || intent.serverId !== destination.serverId) return false;
    }
    const fingerprint = mobileNativeIntentFingerprint(intent);
    if (intent.kind === "focus" && (this.#active !== undefined || this.#pending !== undefined)) return false;
    const latest = this.#pending ?? this.#active;
    if (latest?.fingerprint === fingerprint) return false;
    if (!taskLink && latest === undefined && this.#lastCompleted?.fingerprint === fingerprint
      && now - this.#lastCompleted.at >= 0
      && now - this.#lastCompleted.at <= mobileNativeIntentDuplicateWindowMilliseconds) return false;
    const claim = Object.freeze({ sequence: ++this.#sequence, fingerprint, intent, ...(taskLink ? { taskLink } : {}),
      ...(source === "notification" ? { notification: true as const } : {}) });
    this.#latestSequence = claim.sequence;
    this.#pending = claim;
    return true;
  }

  take(ready = true): MobileNativeIntentClaim | undefined {
    if (!ready || this.#active !== undefined || this.#pending === undefined) return undefined;
    const claim = this.#pending;
    this.#pending = undefined;
    this.#active = claim;
    return claim;
  }

  isCurrent(claim: MobileNativeIntentClaim): boolean {
    return this.#active === claim && this.#pending === undefined && claim.sequence === this.#latestSequence;
  }

  complete(claim: MobileNativeIntentClaim, now = Date.now()): boolean {
    if (this.#active !== claim) return false;
    this.#active = undefined;
    this.#lastCompleted = Object.freeze({ fingerprint: claim.fingerprint, at: now });
    return true;
  }

  invalidate(): void {
    this.#latestSequence = ++this.#sequence;
    this.#active = undefined;
    this.#pending = undefined;
  }
}

/** Coordinates the existing durable share inbox with URL navigation without coupling their payloads. */
export class MobileExternalIntentFence {
  #latestNavigation: "native" | "share" | undefined;

  offerShare(): void { this.#latestNavigation = "share"; }

  offerNative(intent: MobileNativeIntent): void {
    if (intent.kind !== "focus") this.#latestNavigation = "native";
  }

  shareMayNavigate(): boolean { return this.#latestNavigation !== "native"; }
}

/** A start anchor can name a completed row only within the same task and execution attempt. */
export function mobileLinkedMessages(events: MobileState["older"], sessionId: string | undefined) {
  if (!sessionId) return [];
  const current = events.filter(event => event.identity?.sessionId === sessionId);
  const starts = new Map<string, typeof events[number]>();
  const startedByCompletion = new Map<string, string>();
  for (const event of current) {
    const identity = event.identity, kind = event.payload?.kind;
    if (!identity) continue;
    if (kind?.case === "messageStarted") {
      starts.set(kind.value.messageId, event);
    } else if (kind?.case === "messageCompleted") {
      const start = starts.get(kind.value.messageId);
      starts.delete(kind.value.messageId);
      const source = start?.identity, payload = start?.payload?.kind;
      if (start && source && payload?.case === "messageStarted" && payload.value.role === kind.value.role
        && source.backendId === identity.backendId && source.targetId === identity.targetId
        && source.generation === identity.generation && source.runId === identity.runId && source.attemptId === identity.attemptId
        && start.cursor?.generation === event.cursor?.generation) startedByCompletion.set(event.eventId, start.eventId);
    }
  }
  return timelineRows(current).flatMap(row => {
    if (row.internalInput || (row.kind !== "user" && row.kind !== "assistant")) return [];
    const startedEventId = startedByCompletion.get(row.eventId);
    return [{ row, startedEventId }];
  });
}

export function mobileLinkedMessage(rows: ReturnType<typeof mobileLinkedMessages>, messageId: string, eventId?: string) {
  const matches = rows.filter(({ row, startedEventId }) => row.id === messageId
    && (!eventId || row.eventId === eventId || startedEventId === eventId));
  return matches.length === 1 ? matches[0]!.row : undefined;
}

/** A stored caption belongs to one visible revision of one native task. */
export function mobileLinkedSessionKey(sessions: readonly Session[], sessionId: string): string | undefined {
  const matches = sessions.filter(row => row.sessionId === sessionId);
  const session = matches.length === 1 ? matches[0] : undefined;
  if (!session || session.hidden || session.derivationOrigin?.sideChat || session.automationOrigin) return;
  return JSON.stringify([sessionId, session.backendId, session.targetId, session.activeNativeEntryId,
    session.nativeBinding?.opaqueReference, String(session.nativeBinding?.runtimeGeneration),
    String(session.version?.generation), String(session.version?.revision?.value), session.version?.revision?.etag]);
}

export function projectMobileNativeIntentSnapshot(state: MobileState): MobileNativeIntentSnapshot {
  const events = state.window ?? [...state.older, ...(state.detail?.timeline ?? []), ...state.live];
  const messages = mobileLinkedMessages(events, state.selectedId).map(({ row, startedEventId }) =>
    ({ messageId: row.id, eventId: row.eventId, ...(startedEventId ? { startedEventId } : {}) }));
  const first = events[0];
  const last = events.at(-1);
  return Object.freeze({
    status: state.status,
    ...(state.activeProfileId === undefined ? {} : { activeProfileId: state.activeProfileId }),
    savedProfileIds: Object.freeze(state.saved.map((profile) => profile.profileId)),
    savedSources: Object.freeze(state.saved.map(({ profileId, serverId }) => Object.freeze({ profileId, serverId }))),
    sessionIds: Object.freeze((state.owner?.sessions ?? []).map((session) => session.sessionId)),
    ...(state.selectedId === undefined ? {} : { selectedSessionId: state.selectedId }),
    ...(state.status === "connected" && state.taskSource?.kind !== "joined" && state.selectedId
      && state.detail?.sessions.some(row => row.sessionId === state.selectedId) ? { selectedOwnerReady: true } : {}),
    messages: Object.freeze(messages),
    historyEnd: state.historyEnd,
    historyKey: [
      state.window === undefined ? "latest" : "window",
      state.before?.opaqueToken ?? "",
      state.before?.sequence?.toString() ?? "",
      state.historyEnd ? "end" : "more",
      events.length.toString(),
      first?.eventId ?? "",
      last?.eventId ?? ""
    ].join("\u001f")
  });
}

export function projectMobileHomeSearchMessageFocus(state: MobileState, match: MobileHomeSearchMatch, requestId: number): MobileNativeIntentMessageFocus | undefined {
  if (!match.eventId || state.status !== "connected" || state.taskSource?.kind === "joined" || state.selectedId !== match.sessionId) return undefined;
  const message = projectMobileNativeIntentSnapshot(state).messages.find(row => row.eventId === match.eventId);
  if (message !== undefined) return { requestId, sessionId: match.sessionId, messageId: message.messageId, messageEventId: message.eventId };
  return undefined;
}

export async function executeMobileNativeIntent(
  claim: MobileNativeIntentClaim,
  delivery: Pick<MobileNativeIntentDelivery, "isCurrent">,
  runtime: MobileNativeIntentRuntime
): Promise<MobileNativeIntentExecution> {
  const current = (): boolean => delivery.isCurrent(claim);
  const intent = claim.intent;
  if (!current()) return "retired";
  if (intent.kind === "focus") {
    runtime.focusApplication();
    return "focused";
  }
  runtime.clearRecovery();
  runtime.clearMessageFocus();
  if (intent.kind === "settings") {
    runtime.showPage("settings");
    return "settings";
  }

  let snapshot = runtime.snapshot();
  const { serverId } = intent;
  const profileId = resolveProfileId(snapshot, intent.profileId, serverId);
  if (profileId === undefined) {
    return recoverConnection(runtime, intent.profileId === undefined && serverId === undefined ? "connection-required" : "profile-unavailable");
  }
  const profileMatches = (value: MobileNativeIntentSnapshot): boolean => value.activeProfileId === profileId
    && (serverId === undefined || resolveProfileId(value, profileId, serverId) === profileId);
  const alreadyOpen = intent.kind === "session" && profileMatches(snapshot) && snapshot.selectedOwnerReady
    && snapshot.selectedSessionId === intent.sessionId;
  if (!profileMatches(snapshot) || (snapshot.status !== "connected" && snapshot.status !== "offline")) {
    runtime.showSavedConnections();
    try { await runtime.connectProfile(profileId); }
    catch {
      if (!current()) return "retired";
      return recoverConnection(runtime, "profile-connect-failed");
    }
  }
  if (!current()) return "retired";
  snapshot = runtime.snapshot();
  if (!profileMatches(snapshot) || (snapshot.status !== "connected" && snapshot.status !== "offline")) {
    return recoverConnection(runtime, "profile-connect-failed");
  }
  if (intent.kind === "group") {
    const unavailable = () => { runtime.showPage("home"); runtime.showRecovery("group-unavailable"); return "group-unavailable" as const; };
    if (snapshot.status !== "connected" || !runtime.loadGroup || !runtime.showGroup) return unavailable();
    try {
      if (intent.position) await runtime.loadGroup(intent.groupId, intent.position);
      else await runtime.loadGroup(intent.groupId);
    } catch { return current() ? unavailable() : "retired"; }
    if (!current()) return "retired";
    const latest = runtime.snapshot(); if (!profileMatches(latest) || latest.status !== "connected") return unavailable();
    runtime.showGroup(intent.groupId); return "group";
  }
  if (snapshot.sessionIds.filter((sessionId) => sessionId === intent.sessionId).length !== 1) {
    return recoverSession(runtime, "session-unavailable");
  }
  try { if (!alreadyOpen) await runtime.selectSession(intent.sessionId); }
  catch {
    if (!current()) return "retired";
    return recoverSession(runtime, "session-unavailable");
  }
  if (!current()) return "retired";
  snapshot = runtime.snapshot();
  if (!profileMatches(snapshot) || snapshot.selectedSessionId !== intent.sessionId
    || snapshot.sessionIds.filter((sessionId) => sessionId === intent.sessionId).length !== 1) {
    return recoverSession(runtime, "session-unavailable");
  }
  runtime.showPage("task");
  if (intent.messageId === undefined) return "session";

  let message = exactMessage(snapshot, intent.messageId, intent.messageEventId);
  if (message === undefined && intent.messageEventId !== undefined) {
    if (snapshot.status !== "connected") return recoverMessage(runtime);
    try { await runtime.loadAround(intent.messageEventId); }
    catch {
      if (!current()) return "retired";
      runtime.returnLatest();
      return recoverMessage(runtime);
    }
    if (!current()) return "retired";
    snapshot = runtime.snapshot();
    if (!profileMatches(snapshot) || snapshot.selectedSessionId !== intent.sessionId) return "retired";
    // Being in the same history window is not proof of a shared message lifecycle.
    message = exactMessage(snapshot, intent.messageId, intent.messageEventId);
  } else if (message === undefined && snapshot.status === "connected") {
    for (let page = 0; page < mobileNativeIntentHistoryPageMaximum && !snapshot.historyEnd; page += 1) {
      const previousHistoryKey = snapshot.historyKey;
      try { await runtime.loadOlder(); }
      catch {
        if (!current()) return "retired";
        runtime.returnLatest();
        return recoverMessage(runtime);
      }
      if (!current()) return "retired";
      snapshot = runtime.snapshot();
      if (!profileMatches(snapshot) || snapshot.selectedSessionId !== intent.sessionId) return "retired";
      message = exactMessage(snapshot, intent.messageId, undefined);
      if (message !== undefined || snapshot.historyEnd || snapshot.historyKey === previousHistoryKey) break;
    }
  }
  if (!current()) return "retired";
  snapshot = runtime.snapshot();
  if (!profileMatches(snapshot) || snapshot.selectedSessionId !== intent.sessionId) return "retired";
  if (message === undefined) {
    runtime.returnLatest();
    return recoverMessage(runtime);
  }
  runtime.focusMessage(Object.freeze({
    requestId: claim.sequence,
    sessionId: intent.sessionId,
    messageId: message.messageId,
    ...(intent.messageEventId === undefined ? {} : { messageEventId: message.eventId })
  }));
  return "message";
}

export function mobileNativeIntentMessageMatches(
  focus: MobileNativeIntentMessageFocus,
  row: { readonly id: string; readonly eventId: string }
): boolean {
  return row.id === focus.messageId
    && (focus.messageEventId === undefined || row.eventId === focus.messageEventId);
}

function buildMobileSessionDeepLink(input: {
  readonly sessionId: string;
  readonly serverId?: string;
  readonly messageId?: string;
  readonly messageEventId?: string;
}): string {
  if (!boundedIdentity(input.sessionId)
    || (input.serverId !== undefined && !boundedIdentity(input.serverId))
    || (input.messageId !== undefined && !boundedIdentity(input.messageId))
    || (input.messageEventId !== undefined && !boundedIdentity(input.messageEventId))
    || (input.messageEventId !== undefined && input.messageId === undefined)) {
    throw new Error("A public Joko task link requires bounded task and message identities.");
  }
  const query = input.messageId === undefined
    ? ""
    : `?message=${encodeURIComponent(input.messageId)}${input.messageEventId === undefined
      ? "" : `&event=${encodeURIComponent(input.messageEventId)}`}`;
  const source = input.serverId === undefined ? "" : `${query === "" ? "?" : "&"}server=${encodeURIComponent(input.serverId)}`;
  const value = `joko://task/${encodeURIComponent(input.sessionId)}${query}${source}`;
  const parsed = parseMobileNativeIntent(value);
  if (parsed?.kind !== "session"
    || parsed.sessionId !== input.sessionId
    || parsed.profileId !== undefined
    || parsed.serverId !== input.serverId
    || parsed.messageId !== input.messageId
    || parsed.messageEventId !== input.messageEventId) {
    throw new Error("The public Joko task link exceeds its canonical handoff boundary.");
  }
  return value;
}

function parseFocusIntent(url: URL): Extract<MobileNativeIntent, { readonly kind: "focus" }> | undefined {
  if (!exactQuery(url, [])) return undefined;
  if (url.pathname === "" || url.pathname === "/") return Object.freeze({ kind: "focus" });
  const source = oneEncodedPathComponent(url.pathname);
  return boundedText(source, mobileNativeIntentFocusSourceMaximumCharacters)
    ? Object.freeze({ kind: "focus", source })
    : undefined;
}

function exactQuery(url: URL, allowedKeys: readonly string[]): boolean {
  const allowed = new Set(allowedKeys);
  const seen = new Set<string>();
  for (const [key] of url.searchParams) {
    if (!allowed.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function optionalIdentityQuery(url: URL, key: string): string | undefined | false {
  if (!url.searchParams.has(key)) return undefined;
  const value = url.searchParams.get(key);
  return boundedIdentity(value) ? value : false;
}

function oneEncodedPathComponent(pathname: string): string | undefined {
  if (!/^\/[^/]+$/u.test(pathname)) return undefined;
  try { return decodeURIComponent(pathname.slice(1)); }
  catch { return undefined; }
}

function boundedIdentity(value: unknown): value is string {
  return boundedText(value, mobileNativeIntentIdentityMaximumCharacters);
}

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= maximum && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function mobileNativeIntentFingerprint(intent: MobileNativeIntent): string {
  if (intent.kind === "settings") return "settings";
  if (intent.kind === "focus") return `focus\u001f${intent.source ?? ""}`;
  if (intent.kind === "group") return ["group", intent.groupId, intent.profileId ?? "", intent.serverId ?? "",
    intent.position?.messageId ?? "", intent.position?.threadRootId ?? "", intent.position?.sequence.toString() ?? ""].join("\u001f");
  return ["session", intent.sessionId, intent.profileId ?? "", intent.messageId ?? "", intent.messageEventId ?? "", intent.serverId ?? ""]
    .join("\u001f");
}

function resolveProfileId(snapshot: MobileNativeIntentSnapshot, explicitProfileId: string | undefined, serverId?: string): string | undefined {
  const profiles = snapshot.savedProfileIds.map(profileId => {
    const sources = snapshot.savedSources?.filter(source => source.profileId === profileId);
    return { profileId, serverId: sources?.length === 1 ? sources[0]!.serverId : "" };
  });
  return taskLinkSourceProfileId(profiles, snapshot.activeProfileId, explicitProfileId, serverId);
}

function exactMessage(
  snapshot: MobileNativeIntentSnapshot,
  messageId: string,
  messageEventId: string | undefined
): { readonly messageId: string; readonly eventId: string } | undefined {
  const matches = snapshot.messages.filter((message) => message.messageId === messageId
    && (messageEventId === undefined || message.eventId === messageEventId || message.startedEventId === messageEventId));
  return matches.length === 1 ? matches[0] : undefined;
}

function recoverConnection(
  runtime: MobileNativeIntentRuntime,
  recovery: Extract<MobileNativeIntentRecovery, "connection-required" | "profile-unavailable" | "profile-connect-failed">
): MobileNativeIntentRecovery {
  runtime.clearMessageFocus();
  runtime.showSavedConnections();
  runtime.showPage("connection");
  runtime.showRecovery(recovery);
  return recovery;
}

function recoverSession(
  runtime: MobileNativeIntentRuntime,
  recovery: Extract<MobileNativeIntentRecovery, "session-unavailable">
): MobileNativeIntentRecovery {
  runtime.clearMessageFocus();
  runtime.showPage("home");
  runtime.showRecovery(recovery);
  return recovery;
}

function recoverMessage(runtime: MobileNativeIntentRuntime): MobileNativeIntentRecovery {
  runtime.clearMessageFocus();
  runtime.showPage("task");
  runtime.showRecovery("message-unavailable");
  return "message-unavailable";
}

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { ComposerDraftPatchSchema, ComposerDraftService, LocalOnlyDraft, composerDraftFileDigest, pairedDraftBytes, pairedDraftHasIndexedMentions,
  pairedDraftHasLiteralFileQuotePaths,
  pairedDraftHasLiteralWorkspaceMentionPaths,
  pairedDraftHasPartnerQuotes,
  pairedDraftHasImageMarks,
  pairedDraftHasRouteReferences,
  type ComposerDraftPatch, type ComposerDraftState, type ComposerDraftSummary, type PairedComposerDraft } from "@joko/contracts";

export interface DraftCheckpoint {
  revision: string;
  digest: string;
  pending?: string;
}
export interface PairedDraftPort {
  read(includeDraft: boolean): Promise<ComposerDraftState>;
  write(expectedRevision: bigint, draft?: PairedComposerDraft): Promise<ComposerDraftState>;
  writePatch?(expectedRevision: bigint, patch: ComposerDraftPatch): Promise<ComposerDraftState>;
}
export interface PairedDraftBinding extends PairedDraftPort {
  checkpoint(next?: DraftCheckpoint): Promise<DraftCheckpoint | undefined>;
}

export interface NewComposerClearReceipt {
  readonly base: DraftCheckpoint;
  readonly submitted: string;
}

/** An acknowledgement can arrive after the next edit began at that same revision. */
export function shouldRecordDraftCheckpoint(prior: DraftCheckpoint | undefined, next: DraftCheckpoint): boolean {
  if (!prior) return true;
  const previous = BigInt(prior.revision), incoming = BigInt(next.revision);
  return incoming > previous || (incoming === previous && prior.pending === undefined && next.pending !== undefined);
}

const DRAFT_UPGRADE_DELAY = 15 * 60_000;
class DraftCapabilityPending extends LocalOnlyDraft {}
class DraftMethodPending extends ConnectError {
  constructor(readonly remaining: number) { super("Paired draft method unavailable", Code.Unimplemented); }
}
// A Transport or the connection's lifetime signal, never a saved credential or a task ID.
const missingMethods = new WeakMap<object, Partial<Record<"read" | "write", number>>>();

function draftUpgradeDelay(error: unknown): number | undefined {
  // ConnectError implements structural instanceof for all subclasses.
  if (error instanceof DraftMethodPending && typeof error.remaining === "number") return error.remaining;
  if (error instanceof DraftCapabilityPending || ConnectError.from(error).code === Code.Unimplemented) return DRAFT_UPGRADE_DELAY;
  return undefined;
}

export function pairedDraftReplayFailure(error: unknown, afterUpgrade?: (ms: number) => void): "retry" | "upgrade" | "stop" {
  const delay = draftUpgradeDelay(error);
  if (delay !== undefined) { afterUpgrade?.(delay); return "upgrade"; }
  return error instanceof LocalOnlyDraft || [Code.PermissionDenied, Code.Unauthenticated, Code.NotFound,
    Code.FailedPrecondition, Code.InvalidArgument].includes(ConnectError.from(error).code) ? "stop" : "retry";
}

export function pairedDraftPort(transport: Transport, sessionId: string, generation: bigint, signal: AbortSignal, connection: object = transport): PairedDraftPort {
  return composerDraftRpcPort(transport, { sessionId, generation }, signal, connection);
}

export function newComposerDraftPort(transport: Transport, serverId: string, signal: AbortSignal, connection: object = transport): PairedDraftPort {
  return composerDraftRpcPort(transport, { newComposer: { serverId } }, signal, connection);
}

function composerDraftRpcPort(transport: Transport, scope: { sessionId: string; generation: bigint } | { newComposer: { serverId: string } },
  signal: AbortSignal, connection: object): PairedDraftPort {
  const client = createClient(ComposerDraftService, transport);
  const editor = { ...scope, supportsArtifactMentions: true, supportsWorkspaceMentions: true, supportsResourceMentions: true,
    supportsIndexedMentions: true, supportsLiteralFileQuotePaths: true, supportsLiteralWorkspaceMentionPaths: true,
    supportsPartnerQuotes: true, supportsRouteReferences: true, supportsImageMarks: true };
  async function call(method: "read" | "write", rpc: () => Promise<{ state?: ComposerDraftState }>) {
    signal.throwIfAborted();
    const recorded = missingMethods.get(connection)?.[method];
    if (recorded !== undefined) {
      const age = Date.now() - recorded;
      if (age >= 0 && age < DRAFT_UPGRADE_DELAY) throw new DraftMethodPending(DRAFT_UPGRADE_DELAY - age);
    }
    let state: ComposerDraftState | undefined;
    try {
      ({ state } = await rpc());
    } catch (error) {
      if (!signal.aborted && ConnectError.from(error).code === Code.Unimplemented)
        missingMethods.set(connection, { ...missingMethods.get(connection), [method]: Date.now() });
      throw error;
    }
    signal.throwIfAborted();
    const cached = missingMethods.get(connection);
    if (cached) delete cached[method];
    if (!state || state.digest !== "" && !/^[a-f0-9]{64}$/u.test(state.digest)) throw new Error("Invalid draft receipt.");
    return state;
  }
  return {
    read: includeDraft => call("read", () => client.getComposerDraft({ ...editor, includeDraft, includeFileDigests: !includeDraft }, { signal })),
    writePatch: (expectedRevision, patch) => call("write", () => client.writeComposerDraft({ ...editor, expectedRevision,
      change: { case: "patch", value: patch } }, { signal })),
    write: (expectedRevision, draft) => call("write", () => client.writeComposerDraft({ ...editor, expectedRevision,
      change: draft ? { case: "save", value: draft } : { case: "clear", value: true } }, { signal }))
  };
}

export function pairedDraftDirection(base: DraftCheckpoint | undefined, head: Pick<ComposerDraftState, "revision" | "digest">, local: string) {
  if (local === head.digest) {
    // Reassert the reverted edit with a CAS. An older in-flight write cannot
    // then supersede it even if its original request has not reached the host.
    return base?.pending !== undefined && base.pending !== local && BigInt(base.revision) === head.revision ? "push" : "equal";
  }
  if (!base) return local === "" ? "pull" : head.revision === 0n ? "push" : "conflict";
  if (head.revision === BigInt(base.revision) && head.digest === base.digest) return "push";
  // A prior CAS was committed but its receipt did not reach this editor.
  if (base.pending === head.digest && head.revision === BigInt(base.revision) + 1n) return "push";
  return local === base.digest ? "pull" : "conflict";
}

/** Publish a saved edit when its editor is closed. Pulls and conflicts still belong to an open editor. */
export async function publishPairedDraftEdit(
  sessionId: string | undefined, draft: PairedComposerDraft | undefined, binding: PairedDraftBinding,
  current: () => boolean | Promise<boolean>, hash: (bytes: Uint8Array) => string
): Promise<boolean> {
  const digest = draft ? hash(pairedDraftBytes(sessionId, draft)) : "";
  if (!await current()) return false;
  const head = await binding.read(false);
  const base = await binding.checkpoint();
  if (!await current()) return false;
  const direction = pairedDraftDirection(base, head, digest);
  if (direction === "pull" || direction === "conflict") return false;
  let receipt = head;
  if (direction === "push") {
    assertNodeSupportsPairedDraftReferences(head, draft);
    await binding.checkpoint({ revision: head.revision.toString(), digest: head.digest, pending: digest });
    if (!await current()) return false;
    const patch = binding.writePatch && draft && pairedDraftPatch(draft, digest, head.fileDigests, hash);
    receipt = patch && binding.writePatch ? await binding.writePatch(head.revision, patch) : await binding.write(head.revision, draft);
    if (receipt.revision !== head.revision + 1n || receipt.digest !== digest) throw new Error("Draft acknowledgement changed.");
  }
  if (!await current()) return false;
  await binding.checkpoint({ revision: receipt.revision.toString(), digest });
  return true;
}

export type DraftNotice = { kind: "local" | "waiting" }
  | { kind: "conflict"; revision: string; resolve: (choice: "push" | "pull") => void };

export function pairedDraftPatch(draft: PairedComposerDraft, expectedDigest: string, previous: readonly string[], digest: (bytes: Uint8Array) => string) {
  if (!previous.length || !draft.files.length) return undefined;
  const indices = draft.files.map(file => previous.indexOf(composerDraftFileDigest(file, digest)));
  if (indices.every(index => index < 0)) return undefined;
  return create(ComposerDraftPatchSchema, {
    spans: draft.spans,
    sessionMentions: draft.sessionMentions,
    artifactMentions: draft.artifactMentions,
    workspaceMentions: draft.workspaceMentions,
    resourceMentions: draft.resourceMentions,
    ...(draft.replyQuote ? { replyQuote: draft.replyQuote } : {}),
    ...(draft.todoQuote ? { todoQuote: draft.todoQuote } : {}),
    ...(draft.voiceDictation === true ? { voiceDictation: true } : {}),
    expectedDigest,
    files: draft.files.map((file, i) => ({
      source: indices[i]! < 0 ? { case: "upload" as const, value: file } : { case: "previousIndex" as const, value: indices[i]! }
    }))
  });
}

export function draftLabels(locale: string) {
  return locale === "zh-CN"
    ? { local: "此设备无法完整同步这份草稿", waiting: "草稿等待同步", conflict: "两个设备都修改了草稿", push: "保留本机版本", pull: "采用配对设备版本" }
    : { local: "This device cannot sync the entire draft", waiting: "Draft sync pending", conflict: "Both devices edited this draft",
      push: "Keep this version", pull: "Use paired version" };
}

/** Capture the editor's base before submission. Only an accepted input may consume it. */
export function prepareNewComposerClear(
  open: (signal: AbortSignal) => Promise<PairedDraftBinding | undefined>,
  encode: (signal: AbortSignal) => Promise<PairedComposerDraft | undefined>,
  digest: (bytes: Uint8Array) => string
): () => Promise<void> {
  const signal = new AbortController().signal;
  const source = (async () => {
    const binding = await open(signal);
    if (!binding) return;
    const base = await binding.checkpoint();
    if (!base) return;
    const draft = await encode(signal);
    if (!draft) return;
    return { binding, receipt: { base, submitted: digest(pairedDraftBytes(undefined, draft)) } };
  })().catch(() => undefined);

  return async () => {
    const saved = await source;
    if (!saved) return;
    await consumeNewComposerDraft(saved.binding, saved.receipt);
  };
}

/** Use the original write base, including a matching save whose response was lost. */
export async function consumeNewComposerDraft(binding: PairedDraftBinding, { base, submitted }: NewComposerClearReceipt,
  current: () => boolean | Promise<boolean> = () => true): Promise<void> {
  const head = await binding.read(false), revision = BigInt(base.revision);
  if (head.digest !== submitted || !(head.revision === revision && head.digest === base.digest)
    && !(head.revision === revision + 1n && head.digest === base.pending) || !await current()) return;
  const ack = await binding.write(head.revision);
  if (ack.revision === head.revision + 1n && ack.digest === "" && await current()) {
    await binding.checkpoint({ revision: ack.revision.toString(), digest: "" });
  }
}

export interface PairedDraftPresenceState {
  readonly sessionIds: ReadonlySet<string>;
  readonly hasNewComposerDraft: boolean;
}

export async function listPairedDraftSummaries(
  transport: Transport,
  includeNewComposer: boolean,
  signal: AbortSignal
): Promise<{ readonly drafts: readonly ComposerDraftSummary[]; readonly newComposer?: ComposerDraftSummary }> {
  const client = createClient(ComposerDraftService, transport);
  const response = await client.listComposerDrafts({ includeNewComposer }, { signal });
  signal.throwIfAborted();
  return {
    drafts: response.drafts,
    ...(response.newComposer !== undefined ? { newComposer: response.newComposer } : {})
  };
}

export function watchPairedDraftPresence(
  transport: Transport,
  options: {
    readonly includeNewComposer?: boolean;
    /** Use unary polling on HTTP/1.1 browser/mobile transports so tabs never exhaust the per-origin socket pool. */
    readonly mode?: "stream" | "poll";
    readonly pollIntervalMs?: number;
    readonly onChange: (state: PairedDraftPresenceState) => void;
    readonly signal?: AbortSignal;
  }
): () => void {
  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
  const client = createClient(ComposerDraftService, transport);
  const includeNewComposer = options.includeNewComposer === true;
  const mode = options.mode ?? "stream";
  const pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 5_000);
  let sessionIds = new Set<string>();
  let hasNewComposerDraft = false;
  let emitted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const publish = (nextSessions: Set<string>, nextNew: boolean) => {
    const unchanged = emitted
      && nextNew === hasNewComposerDraft
      && nextSessions.size === sessionIds.size
      && [...nextSessions].every(id => sessionIds.has(id));
    if (unchanged) return;
    sessionIds = nextSessions;
    hasNewComposerDraft = nextNew;
    emitted = true;
    options.onChange({ sessionIds: new Set(sessionIds), hasNewComposerDraft });
  };

  const sleep = (ms: number | undefined, wakeOnActivity: boolean): Promise<void> => new Promise<void>((resolve) => {
    const win = wakeOnActivity && typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : undefined;
    const doc = wakeOnActivity && typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : undefined;
    const done = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      signal.removeEventListener("abort", done);
      if (typeof win?.removeEventListener === "function") {
        win.removeEventListener("focus", done);
        win.removeEventListener("online", done);
      }
      if (typeof doc?.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibility);
      }
      resolve();
    };
    const onVisibility = () => {
      if (doc?.visibilityState !== "hidden") done();
    };
    signal.addEventListener("abort", done, { once: true });
    win?.addEventListener("focus", done, { once: true });
    win?.addEventListener("online", done, { once: true });
    doc?.addEventListener("visibilitychange", onVisibility);
    if (ms !== undefined) timer = setTimeout(done, ms);
  });

  void (async () => {
    let errorDelay = 1_000;
    if (mode === "poll") {
      while (!signal.aborted) {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          await sleep(undefined, true);
          continue;
        }
        let nextDelay = pollIntervalMs;
        try {
          const response = await client.listComposerDrafts({ includeNewComposer }, { signal });
          if (signal.aborted) return;
          errorDelay = 1_000;
          const next = new Set<string>();
          for (const item of response.drafts) {
            if (item.hasDraft && item.sessionId) next.add(item.sessionId);
          }
          publish(next, response.newComposer?.hasDraft === true);
        } catch (error) {
          if (signal.aborted) return;
          const code = ConnectError.from(error).code;
          if (code === Code.Unimplemented || code === Code.PermissionDenied || code === Code.Unauthenticated) {
            publish(new Set<string>(), false);
            if (code !== Code.Unimplemented || signal.aborted) return;
            await sleep(DRAFT_UPGRADE_DELAY, false);
            continue;
          }
          nextDelay = errorDelay;
          errorDelay = Math.min(errorDelay * 2, 15_000);
        }
        if (signal.aborted) return;
        await sleep(nextDelay, true);
      }
      return;
    }

    while (!signal.aborted) {
      try {
        for await (const message of client.subscribeComposerDrafts({ includeNewComposer }, { signal })) {
          if (signal.aborted) return;
          errorDelay = 1_000;
          const event = message.event;
          if (event.case === "snapshot") {
            const next = new Set<string>();
            for (const item of event.value.drafts) {
              if (item.hasDraft && item.sessionId) next.add(item.sessionId);
            }
            publish(next, event.value.newComposer?.hasDraft === true);
          } else if (event.case === "updated") {
            const item = event.value;
            if (!item.sessionId) continue;
            const next = new Set(sessionIds);
            if (item.hasDraft) next.add(item.sessionId);
            else next.delete(item.sessionId);
            publish(next, hasNewComposerDraft);
          } else if (event.case === "newComposerUpdated") {
            publish(new Set(sessionIds), event.value.hasDraft === true);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        const code = ConnectError.from(error).code;
        if (code === Code.Unimplemented || code === Code.PermissionDenied || code === Code.Unauthenticated) {
          publish(new Set<string>(), false);
          if (code !== Code.Unimplemented || signal.aborted) return;
          await sleep(DRAFT_UPGRADE_DELAY, false);
          continue;
        }
      }
      if (signal.aborted) return;
      await sleep(errorDelay, false);
      errorDelay = Math.min(errorDelay * 2, 15_000);
    }
  })();

  return () => {
    lifetime.abort();
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };
}

/** One lifetime per hydrated editor value. The existing local store is the offline outbox. */
export function followPairedDraft(options: {
  sessionId?: string;
  open(signal: AbortSignal): Promise<PairedDraftBinding | undefined>;
  current(): boolean;
  encode(signal: AbortSignal): Promise<PairedComposerDraft | undefined>;
  /** Editors that release files asynchronously can acknowledge a durable install before cleanup. */
  install(draft: PairedComposerDraft | undefined, signal: AbortSignal, acknowledge: () => Promise<void>): Promise<boolean>;
  digest(bytes: Uint8Array): string;
  notify(notice?: DraftNotice): void;
}): () => void {
  const lifetime = new AbortController(), { signal } = lifetime;
  const current = () => !signal.aborted && options.current();
  let timer: ReturnType<typeof setTimeout>, busy = false, stopped = false;
  let binding: PairedDraftBinding | undefined;
  let local: { draft?: PairedComposerDraft; digest: string } | undefined;
  let choice: { revision: bigint; direction: "push" | "pull" } | undefined;
  const digest = (body?: PairedComposerDraft) => body ? options.digest(pairedDraftBytes(options.sessionId, body)) : "";
  const schedule = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => { void tick(); }, ms); };
  async function tick() {
    if (busy || stopped || signal.aborted) return;
    if (!current()) { schedule(1000); return; }
    busy = true;
    let upgrade: number | undefined;
    try {
      binding ??= await options.open(signal);
      if (!binding) { stopped = true; return; }
      if (!current()) return;
      const head = await binding.read(false);
      if (!current()) return;
      if (!local) {
        const draft = await options.encode(signal);
        local = { draft, digest: digest(draft) };
      }
      const base = await binding.checkpoint();
      if (!current()) return;
      const receipt = { revision: head.revision.toString(), digest: head.digest };
      let direction = pairedDraftDirection(base, head, local.digest);
      const selected = choice;
      choice = undefined;
      if (direction === "conflict" && selected?.revision === head.revision) direction = selected.direction;
      if (direction === "conflict") {
        options.notify({ kind: "conflict", revision: receipt.revision, resolve(direction) {
          if (!current()) return;
          choice = { direction, revision: head.revision };
          if (!busy) schedule(0);
        } });
        return;
      }
      if (direction === "push") {
        assertNodeSupportsPairedDraftReferences(head, local.draft);
        await binding.checkpoint({ ...receipt, pending: local.digest });
        if (!current()) return;
        const patch = binding.writePatch && local.draft && pairedDraftPatch(local.draft, local.digest, head.fileDigests, options.digest);
        const ack = patch && binding.writePatch ? await binding.writePatch(head.revision, patch) : await binding.write(head.revision, local.draft);
        if (ack.revision !== head.revision + 1n || ack.digest !== local.digest) throw new Error("Draft acknowledgement changed.");
        await binding.checkpoint({ revision: ack.revision.toString(), digest: ack.digest });
      } else if (direction === "pull") {
        const full = await binding.read(true);
        if (!current() || full.revision !== head.revision || full.digest !== head.digest) return;
        if (digest(full.draft) !== full.digest) throw new Error("Incomplete draft.");
        const owner = binding;
        let recorded: Promise<void> | undefined;
        const acknowledge = () => recorded ??= owner.checkpoint(receipt).then(() => undefined);
        if (!await options.install(full.draft, signal, acknowledge)) return;
        await acknowledge();
        stopped = true;
      } else if (base?.revision !== receipt.revision || base.digest !== receipt.digest || base.pending !== undefined) {
        await binding.checkpoint(receipt);
      }
      if (current()) options.notify();
    } catch (error) {
      if (!current()) return;
      const code = ConnectError.from(error).code;
      upgrade = draftUpgradeDelay(error);
      if (upgrade !== undefined) {
        options.notify(error instanceof LocalOnlyDraft ? { kind: "local" } : undefined);
      } else if (code === Code.PermissionDenied || code === Code.Unauthenticated) {
        stopped = true;
        options.notify();
      } else if (error instanceof LocalOnlyDraft) {
        stopped = true;
        options.notify({ kind: "local" });
      } else options.notify({ kind: "waiting" });
    } finally {
      busy = false;
      if (!signal.aborted && !stopped) schedule(upgrade ?? (choice ? 0 : 3000));
    }
  }
  schedule(550);
  return () => { lifetime.abort(); clearTimeout(timer); };
}

export function assertNodeSupportsPairedDraftReferences(node: ComposerDraftState, draft?: PairedComposerDraft): void {
  if (draft && !node.supportsImageMarks && pairedDraftHasImageMarks(draft)) {
    throw new DraftCapabilityPending("This node cannot keep image marks in paired drafts.");
  }
  if (draft && (draft.sessionMentions.length && !node.supportsSessionMentions
    || draft.artifactMentions.length && !node.supportsArtifactMentions
    || draft.workspaceMentions.length && !node.supportsWorkspaceMentions
    || draft.resourceMentions.length && !node.supportsResourceMentions
    || !node.supportsIndexedMentions && pairedDraftHasIndexedMentions(draft)
    || !node.supportsLiteralFileQuotePaths && pairedDraftHasLiteralFileQuotePaths(draft)
    || !node.supportsLiteralWorkspaceMentionPaths && pairedDraftHasLiteralWorkspaceMentionPaths(draft)
    || !node.supportsPartnerQuotes && pairedDraftHasPartnerQuotes(draft)
    || !node.supportsRouteReferences && pairedDraftHasRouteReferences(draft))) {
    throw new DraftCapabilityPending("This node cannot keep structured references in paired drafts.");
  }
}

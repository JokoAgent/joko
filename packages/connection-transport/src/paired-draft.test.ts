import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import {
  ComposerDraftFileSchema,
  ComposerDraftPartnerReplyQuoteSchema,
  ComposerDraftPartnerTodoQuoteSchema,
  ComposerDraftRouteReferenceSchema,
  ComposerDraftService,
  ComposerDraftStateSchema,
  ComposerDraftSummarySchema,
  ListComposerDraftsResponseSchema,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  SubscribeComposerDraftsResponseSchema,
  composerDraftFileDigest,
  pairedDraftBytes
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  assertNodeSupportsPairedDraftReferences,
  followPairedDraft,
  listPairedDraftSummaries,
  pairedDraftDirection,
  pairedDraftPort,
  pairedDraftPatch,
  prepareNewComposerClear,
  shouldRecordDraftCheckpoint,
  watchPairedDraftPresence,
  type PairedDraftPresenceState
} from "./paired-draft.js";

describe("paired composer reconciliation", () => {
  const base = { revision: "4", digest: "old" };
  it("clears only the submitted new-task draft at its acknowledged or pending revision", async () => {
    const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "submitted" } }] });
    const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const digest = hash(pairedDraftBytes(undefined, draft));
    const head = create(ComposerDraftStateSchema, { revision: 4n, digest: "old" });
    const checkpoint = vi.fn().mockResolvedValue({ ...base, pending: digest });
    const write = vi.fn().mockResolvedValue(create(ComposerDraftStateSchema, { revision: 6n }));
    const open = async () => ({ read: async () => head, write, checkpoint });
    const clear = prepareNewComposerClear(open, async () => draft, hash);
    await clear();
    expect(write).not.toHaveBeenCalled();
    head.revision = 5n; head.digest = digest;
    await clear();
    expect(write).toHaveBeenCalledWith(5n);
    expect(checkpoint).toHaveBeenCalledWith({ revision: "6", digest: "" });
    head.revision = 7n;
    await clear();
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("replays an offline edit or clear only against its original base", () => {
    const original = { revision: 4n, digest: "old" }, cleared = { revision: 5n, digest: "" };
    expect(pairedDraftDirection(base, original, "offline")).toBe("push");
    expect(pairedDraftDirection(base, original, "")).toBe("push");
    expect(pairedDraftDirection(base, cleared, "old")).toBe("pull");
    expect(pairedDraftDirection(base, cleared, "offline")).toBe("conflict");
    expect(pairedDraftDirection(undefined, cleared, "legacy")).toBe("conflict");
  });
  it("recovers a lost acknowledgement with a newer local edit", () => {
    const pending = { ...base, pending: "sent" };
    expect(pairedDraftDirection(pending, { revision: 4n, digest: "old" }, "old")).toBe("push");
    expect(pairedDraftDirection(pending, { revision: 5n, digest: "sent" }, "old")).toBe("push");
    expect(shouldRecordDraftCheckpoint(pending, base)).toBe(false);
    expect(shouldRecordDraftCheckpoint(pending, { revision: "5", digest: "old" })).toBe(true);
    expect(pairedDraftDirection(pending, { revision: 5n, digest: "sent" }, "next")).toBe("push");
    expect(pairedDraftDirection(pending, { revision: 6n, digest: "sent" }, "next")).toBe("conflict");
    expect(pairedDraftDirection(undefined, { revision: 9n, digest: "remote" }, "")).toBe("pull");
    expect(pairedDraftDirection(undefined, { revision: 0n, digest: "" }, "legacy")).toBe("push");
  });
});

it("leaves a legacy node's local draft alone and rechecks the missing method after fifteen minutes", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockRejectedValue(new ConnectError("old service", Code.Unimplemented));
  const encode = vi.fn(), install = vi.fn(), write = vi.fn(), checkpoint = vi.fn();
  const stop = followPairedDraft({ sessionId: "s", current: () => true, open: async () => ({ read, write, checkpoint }),
    digest: () => "", encode, install, notify: () => undefined });
  try {
    await vi.advanceTimersByTimeAsync(10000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(encode).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    read.mockResolvedValue(create(ComposerDraftStateSchema));
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 10_000 + 549);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(encode).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  } finally { stop(); vi.useRealTimers(); }
});

it("shares missing draft methods across editors only until expiry or a new connection", async () => {
  vi.useFakeTimers();
  let probes = 0;
  const transport = createRouterTransport(router => router.service(ComposerDraftService, {
    getComposerDraft: () => {
      if (++probes === 1) throw new ConnectError("legacy", Code.Unimplemented);
      return { state: create(ComposerDraftStateSchema, { revision: 4n }) };
    }
  }));
  const read = (id: string, peer = transport) => pairedDraftPort(peer, id, 1n, new AbortController().signal).read(false);
  try {
    await expect(read("one")).rejects.toMatchObject({ code: Code.Unimplemented });
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    await expect(read("two")).rejects.toMatchObject({ code: Code.Unimplemented });
    expect(probes).toBe(1);
    await expect(read("two", { ...transport })).resolves.toMatchObject({ revision: 4n });
    await vi.advanceTimersByTimeAsync(1);
    await expect(read("one")).resolves.toMatchObject({ revision: 4n });
    expect(probes).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("recovers unopened draft badges after a node upgrade but never polls after revocation", async () => {
  vi.useFakeTimers();
  let probes = 0;
  const transport = createRouterTransport(router => router.service(ComposerDraftService, {
    listComposerDrafts: () => {
      if (++probes === 1) throw new ConnectError("legacy", Code.Unimplemented);
      if (probes === 2) return { drafts: [{ sessionId: "unopened", hasDraft: true }] };
      throw new ConnectError("revoked", Code.PermissionDenied);
    }
  }));
  const seen: string[][] = [];
  const stop = watchPairedDraftPresence(transport, { mode: "poll", onChange: state => seen.push([...state.sessionIds]) });
  try {
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(probes).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([[], ["unopened"]]);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(seen).toEqual([[], ["unopened"], []]);
    expect(probes).toBe(3);
  } finally { stop(); vi.useRealTimers(); }
});

it.each(["session", "artifact", "workspace", "resource", "indexed", "literalQuote", "literalWorkspace"] as const)("retains local %s references until the node advertises lossless support", async kind => {
  vi.useFakeTimers();
  const position = { label: "Earlier task", start: 0, end: 13 };
  const mentions = {
    session: { sessionMentions: [{ sessionId: "source", ...position }] },
    artifact: { artifactMentions: [{ sourceSessionId: "source", artifactId: "artifact", ...position }] },
    workspace: { workspaceMentions: [{ workspaceId: "workspace", relativePath: "Earlier task", ...position }] },
    resource: { resourceMentions: [{ resourceId: "resource", discoveredRevision: "revision", resourceVersion: 1n, runtimeGeneration: 1n, ...position }] },
    indexed: { sessionMentions: [{ sessionId: "source", textSpanIndex: 1, ...position }] },
    literalQuote: {},
    literalWorkspace: { workspaceMentions: [{ workspaceId: "workspace", relativePath: "docs\\guide.md", ...position }] }
  };
  const draft = create(PairedComposerDraftSchema, { spans: [
    ...(kind === "indexed" ? [{ value: { case: "pastedText" as const, value: "kept separately" } }] : []),
    ...(kind === "literalQuote" ? [{ value: { case: "fileQuote" as const,
      value: { sourceSessionId: "source", sourcePath: "notes\\draft.md", excerpt: "Quoted bytes" } } }] : []),
    { value: { case: "text", value: "@Earlier task" } }],
    ...mentions[kind] });
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const read = vi.fn(async () => create(ComposerDraftStateSchema, { supportsSessionMentions: kind === "indexed",
    supportsWorkspaceMentions: kind === "literalWorkspace", supportsLiteralFileQuotePaths: kind === "literalWorkspace" }));
  const write = vi.fn(), install = vi.fn(), checkpoint = vi.fn(), notify = vi.fn();
  const stop = followPairedDraft({ sessionId: "s", current: () => true, open: async () => ({ read, write, checkpoint }),
    digest: hash, encode: async () => draft, install, notify });
  try {
    await vi.advanceTimersByTimeAsync(10000);
    expect(read).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith({ kind: "local" });
    expect(checkpoint.mock.calls).toEqual([[]]);
    expect(write).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  } finally { stop(); vi.useRealTimers(); }
});

it.each([true, false])("reconciles an attachment edit with an editor reporting file digests: %s", async supportsPatch => {
  vi.useFakeTimers();
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "latest" } }],
    files: [{ name: "notes.txt", mediaType: "text/plain", data: Uint8Array.of(65) }] });
  const old = "a".repeat(64), next = hash(pairedDraftBytes("s", draft));
  const head = create(ComposerDraftStateSchema, { revision: 3n, digest: old,
    fileDigests: supportsPatch ? [composerDraftFileDigest(draft.files[0]!, hash)] : [] });
  const ack = create(ComposerDraftStateSchema, { revision: 4n, digest: next });
  const write = vi.fn(async () => ack), writePatch = vi.fn(async () => ack);
  const stop = followPairedDraft({ sessionId: "s", current: () => true, digest: hash, encode: async () => draft, install: vi.fn(), notify: vi.fn(),
    open: async () => ({ read: async () => head, write, writePatch, checkpoint: async () => ({ revision: "3", digest: old }) }) });
  try {
    await vi.advanceTimersByTimeAsync(550);
    if (supportsPatch) {
      expect(writePatch).toHaveBeenCalledWith(3n, expect.objectContaining({ expectedDigest: next,
        files: [expect.objectContaining({ source: { case: "previousIndex", value: 0 } })] }));
      expect(write).not.toHaveBeenCalled();
    } else {
      expect(write).toHaveBeenCalledWith(3n, draft);
      expect(writePatch).not.toHaveBeenCalled();
    }
  } finally { stop(); vi.useRealTimers(); }
});

it("discards a reply after switching editors", async () => {
  vi.useFakeTimers();
  let resolve!: (head: ReturnType<typeof headState>) => void;
  function headState() { return create(ComposerDraftStateSchema, { revision: 1n, digest: "a".repeat(64) }); }
  const install = vi.fn(), encode = vi.fn();
  const stop = followPairedDraft({ sessionId: "s", current: () => true, digest: () => "", install, encode, notify: () => undefined,
    open: async () => ({ read: () => new Promise(done => { resolve = done; }), write: vi.fn(), checkpoint: vi.fn() }) });
  try {
    await vi.advanceTimersByTimeAsync(550);
    stop();
    resolve(headState());
    await vi.advanceTimersByTimeAsync(10000);
    expect(install).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  } finally { stop(); vi.useRealTimers(); }
});

it("lists and watches paired draft presence across snapshot, live updates, clears, and revocation", async () => {
  let push!: (event: ReturnType<typeof create<typeof SubscribeComposerDraftsResponseSchema>> | Error) => void;
  const transport = createRouterTransport(router => router.service(ComposerDraftService, {
    getComposerDraft: () => ({ state: create(ComposerDraftStateSchema) }),
    writeComposerDraft: () => ({ state: create(ComposerDraftStateSchema) }),
    listComposerDrafts: () => create(ListComposerDraftsResponseSchema, {
      drafts: [create(ComposerDraftSummarySchema, { sessionId: "s-1", revision: 2n, hasDraft: true, digest: "a".repeat(64) })],
      newComposer: create(ComposerDraftSummarySchema, { revision: 1n, hasDraft: true, digest: "b".repeat(64) })
    }),
    async *subscribeComposerDrafts() {
      yield create(SubscribeComposerDraftsResponseSchema, {
        event: {
          case: "snapshot",
          value: create(ListComposerDraftsResponseSchema, {
            drafts: [create(ComposerDraftSummarySchema, { sessionId: "s-1", revision: 2n, hasDraft: true })]
          })
        }
      });
      while (true) {
        const next = await new Promise<ReturnType<typeof create<typeof SubscribeComposerDraftsResponseSchema>> | Error>(resolve => { push = resolve; });
        if (next instanceof Error) throw next;
        yield next;
      }
    }
  }));

  const listed = await listPairedDraftSummaries(transport, true, new AbortController().signal);
  expect(listed.drafts.map(d => d.sessionId)).toEqual(["s-1"]);
  expect(listed.newComposer?.hasDraft).toBe(true);

  const states: Array<{ sessions: string[]; hasNew: boolean }> = [];
  const stop = watchPairedDraftPresence(transport, {
    includeNewComposer: true,
    onChange: (state: PairedDraftPresenceState) => states.push({ sessions: [...state.sessionIds].sort(), hasNew: state.hasNewComposerDraft })
  });
  try {
    await vi.waitFor(() => expect(states).toEqual([{ sessions: ["s-1"], hasNew: false }]));
    push(create(SubscribeComposerDraftsResponseSchema, {
      event: { case: "updated", value: create(ComposerDraftSummarySchema, { sessionId: "s-2", revision: 1n, hasDraft: true }) }
    }));
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ sessions: ["s-1", "s-2"], hasNew: false }));
    push(create(SubscribeComposerDraftsResponseSchema, {
      event: { case: "updated", value: create(ComposerDraftSummarySchema, { sessionId: "s-1", revision: 3n, hasDraft: false }) }
    }));
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ sessions: ["s-2"], hasNew: false }));
    push(create(SubscribeComposerDraftsResponseSchema, {
      event: { case: "newComposerUpdated", value: create(ComposerDraftSummarySchema, { revision: 2n, hasDraft: true }) }
    }));
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ sessions: ["s-2"], hasNew: true }));
    push(new ConnectError("revoked", Code.PermissionDenied));
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ sessions: [], hasNew: false }));
  } finally { stop(); }
});

it("polls paired draft presence without opening a streaming RPC and stops on revocation", async () => {
  vi.useFakeTimers();
  let calls = 0;
  let subscribeCalls = 0;
  const transport = createRouterTransport(router => router.service(ComposerDraftService, {
    getComposerDraft: () => ({ state: create(ComposerDraftStateSchema) }),
    writeComposerDraft: () => ({ state: create(ComposerDraftStateSchema) }),
    listComposerDrafts: () => {
      calls += 1;
      if (calls === 1) {
        return create(ListComposerDraftsResponseSchema, {
          drafts: [create(ComposerDraftSummarySchema, { sessionId: "s-1", revision: 1n, hasDraft: true })]
        });
      }
      if (calls === 2) {
        return create(ListComposerDraftsResponseSchema, {
          drafts: [create(ComposerDraftSummarySchema, { sessionId: "s-2", revision: 2n, hasDraft: true })],
          newComposer: create(ComposerDraftSummarySchema, { revision: 1n, hasDraft: true })
        });
      }
      throw new ConnectError("revoked", Code.PermissionDenied);
    },
    async *subscribeComposerDrafts() {
      subscribeCalls += 1;
      yield create(SubscribeComposerDraftsResponseSchema);
    }
  }));

  const states: Array<{ sessions: string[]; hasNew: boolean }> = [];
  const stop = watchPairedDraftPresence(transport, {
    includeNewComposer: true,
    mode: "poll",
    pollIntervalMs: 1_000,
    onChange: (state: PairedDraftPresenceState) => states.push({ sessions: [...state.sessionIds].sort(), hasNew: state.hasNewComposerDraft })
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([{ sessions: ["s-1"], hasNew: false }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(states.at(-1)).toEqual({ sessions: ["s-2"], hasNew: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(states.at(-1)).toEqual({ sessions: [], hasNew: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
    expect(subscribeCalls).toBe(0);
  } finally { stop(); vi.useRealTimers(); }
});

it("watchPairedDraftPresence polls cleanly when window lacks DOM event listeners (React Native)", async () => {
  vi.useFakeTimers();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: {} });
  let calls = 0;
  const transport = createRouterTransport(router => router.service(ComposerDraftService, {
    listComposerDrafts: () => {
      calls += 1;
      return create(ListComposerDraftsResponseSchema, {
        drafts: [create(ComposerDraftSummarySchema, { sessionId: `rn-${calls}`, revision: BigInt(calls), hasDraft: true })]
      });
    }
  }));
  const states: string[][] = [];
  const stop = watchPairedDraftPresence(transport, {
    mode: "poll",
    pollIntervalMs: 1_000,
    onChange: (state: PairedDraftPresenceState) => states.push([...state.sessionIds])
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([["rn-1"]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(states).toEqual([["rn-1"], ["rn-2"]]);
  } finally {
    stop();
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    vi.useRealTimers();
  }
});

it("keeps a cropped image pending without uploading its source to a node that cannot preserve marks", () => {
  const draft = create(PairedComposerDraftSchema, { files: [{ name: "out.png", mediaType: "image/png", data: Uint8Array.of(1),
    annotation: { sourceName: "in.png", sourceMediaType: "image/png", sourceData: Uint8Array.of(2),
      strokes: [{ kind: "crop", points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }] }] } }] });
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema), draft)).toThrow(LocalOnlyDraft);
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema, { supportsImageMarks: true }), draft)).not.toThrow();
  draft.files[0]!.annotation!.strokes[0]!.kind = undefined;
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema), draft)).not.toThrow();
});

it("gates Partner quotes and route references by node capability and preserves quotes in attachment patches", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const file = create(ComposerDraftFileSchema, { name: "note.txt", mediaType: "text/plain", data: Uint8Array.of(65) });
  const partnerDraft = create(PairedComposerDraftSchema, {
    files: [file],
    replyQuote: create(ComposerDraftPartnerReplyQuoteSchema, {
      generation: 1n, eventId: "ev-1", messageId: "ev-1", role: "assistant", excerpt: "hi"
    }),
    todoQuote: create(ComposerDraftPartnerTodoQuoteSchema, {
      partnerId: "partner-1", todoId: "todo-1", revision: 2n, title: "Follow up"
    })
  });
  const routeDraft = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
      kind: "project", targetId: "proj-1", href: "#/projects/proj-1", display: "Core", serialized: "#/projects/proj-1"
    }) } }]
  });
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema, { supportsPartnerQuotes: false }), partnerDraft))
    .toThrow(LocalOnlyDraft);
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema, { supportsPartnerQuotes: true }), partnerDraft))
    .not.toThrow();
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema, { supportsRouteReferences: false }), routeDraft))
    .toThrow(LocalOnlyDraft);
  expect(() => assertNodeSupportsPairedDraftReferences(create(ComposerDraftStateSchema, { supportsRouteReferences: true }), routeDraft))
    .not.toThrow();

  const patch = pairedDraftPatch(partnerDraft, hash(pairedDraftBytes("partner-1", partnerDraft)), [composerDraftFileDigest(file, hash)], hash);
  expect(patch?.replyQuote).toEqual(partnerDraft.replyQuote);
  expect(patch?.todoQuote).toEqual(partnerDraft.todoQuote);
  expect(patch?.files).toEqual([{ $typeName: "joko.v1.ComposerDraftFileChange", source: { case: "previousIndex", value: 0 } }]);
});

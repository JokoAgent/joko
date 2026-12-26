import { randomUUID } from "node:crypto";
import { redactSecrets, type EventPayload, type SubagentRunDetail, type SubagentTranscriptEntry } from "@joko/core";

type Update = Readonly<Record<string, unknown>>;
type Output = Extract<EventPayload, { type: "subagent_run" | "subagent_transcript" | "tool_start" | "tool_update" | "tool_result" }>;
type Entry = Omit<SubagentTranscriptEntry, "id" | "sequence" | "occurredAt">;
const MAX_REPLY = 8_192;
interface Message {
  role: Entry["role"];
  content: string;
}
interface Source {
  readonly signal?: AbortSignal;
  readonly attempt?: string;
}
interface Child {
  readonly parent: string;
  readonly source: Source;
  run: SubagentRunDetail;
  sequence: number;
  allowed: boolean;
  pending?: Message & { key: string };
  segment?: string;
  readonly replies: Map<string, Message>;
  flush?: ReturnType<typeof setTimeout>;
  readonly tools: Map<string, { id: string; name: string; output: string; closed?: boolean }>;
}

function fields(value: unknown): Update | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Update : undefined;
}

function text(value: unknown): string {
  const blocks = Array.isArray(value) ? value : [value];
  const result: string[] = [];
  let length = 0;
  for (const block of blocks) {
    const item = fields(block);
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    result.push(item.text.slice(0, 131_072 - length));
    length += item.text.length;
    if (length >= 131_072) break;
  }
  return result.join("");
}

/** A child is an observation in the original task, never another dispatch target. */
export class AcpChildRuns {
  private readonly children = new Map<string, Child>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly io: {
    root: string;
    sessionId: string;
    cwd: string;
    canonical: (path: string) => string;
    identifier: (value: unknown) => string | undefined;
    value: (value: unknown) => string;
    content: (value: readonly unknown[] | null) => string;
    plan: (update: Update) => string | undefined;
    emit: (payload: Output, source: Source) => Promise<void>;
  }) {}

  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.tail.then(action);
    this.tail = next.catch(() => undefined);
    return next;
  }

  get hasRunningChild(): boolean {
    return [...this.children.values()].some(child => child.run.state === "running");
  }

  interactionOwner(id: unknown, signal: AbortSignal): object | undefined {
    if (this.closed || signal.aborted || typeof id !== "string") return undefined;
    let current = id;
    let parentRunId: string | undefined;
    while (current !== this.io.root) {
      const child = this.children.get(current);
      if (!child || !child.allowed || child.run.state !== "running" || child.source.signal !== signal
        || (parentRunId && child.run.id !== parentRunId)) return undefined;
      parentRunId = child.run.parentSubagentRunId;
      current = child.parent;
    }
    return this.children.get(id);
  }

  update(owner: string, update: Update, source: Source, beforeStart: () => Promise<boolean>): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      const child = this.children.get(owner);
      if (update.sessionUpdate === "subagent_update") {
        if (owner !== this.io.root && child?.run.state !== "running") return;
        await this.announce(owner, update, child?.source ?? source, beforeStart);
        return;
      }
      if (!child || child.run.state !== "running") return;
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk" || kind === "user_message_chunk"
        || kind === "session_message" || kind === "session_message_chunk") {
        const directed = kind === "session_message" || kind === "session_message_chunk";
        const id = this.io.identifier(update.messageId);
        if (directed && !id) return;
        const key = id ? JSON.stringify([directed ? "session_message" : kind, id])
          : child.segment?.startsWith(kind + ":") ? child.segment : kind + ":" + randomUUID();
        child.segment = key;
        if (child.pending && child.pending.key !== key) await this.flush(child);
        const prior = child.replies.get(key);
        const role = !directed ? kind === "user_message_chunk" ? "parent" : "subagent"
          : !("senderSessionId" in update) ? prior?.role ?? "peer"
          : update.senderSessionId === owner ? "subagent" : update.senderSessionId === child.parent ? "parent" : "peer";
        const snapshot = kind === "session_message" && "content" in update;
        const delta = text(update.content);
        const content = ((snapshot ? "" : child.pending?.content ?? "") + delta).slice(0, 131_072);
        child.pending = { key, role, content };
        // A transcript flush is not a message boundary. Keep the bounded prefix
        // across flushes, and honor a later authoritative snapshot or sender.
        if (!prior && child.replies.size >= 32) child.replies.delete(child.replies.keys().next().value!);
        const reply = (snapshot ? "" : prior?.content ?? "") + delta;
        child.replies.set(key, { role, content: reply.slice(0, MAX_REPLY + 1_024) });
        if (!child.flush) {
          child.flush = setTimeout(() => { void this.enqueue(() => this.flush(child)).catch(() => undefined); }, 350);
          child.flush.unref?.();
        }
      } else if (kind === "plan" || kind === "plan_update") {
        const input = this.io.plan(update);
        if (input === undefined) return;
        child.segment = undefined;
        await this.flush(child);
        await this.tool(child, "plan", { title: "update_plan", rawInput: input });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const id = this.io.identifier(update.toolCallId);
        if (!id) return;
        child.segment = undefined;
        await this.flush(child);
        await this.tool(child, "tool:" + id, update);
      }
    });
  }

  private async announce(parent: string, update: Update, source: Source, beforeStart?: () => Promise<boolean>): Promise<void> {
    const id = this.io.identifier(update.sessionId);
    if (!id || id === this.io.root || id === parent) return;
    let child = this.children.get(id);
    const state = fields(update.state);
    if (child && child.parent !== parent) return;
    if (child && child.run.state !== "running") {
      if (state?.state !== "running" && state?.state !== "requires_action") return;
      child = undefined;
    }
    const first = !child;
    if (!child) {
      if (!this.children.has(id) && this.children.size >= 1024) return;
      if (beforeStart && !await beforeStart()) return;
      const runId = "acp-child-" + randomUUID();
      const now = Date.now();
      child = { parent, source, allowed: true, sequence: 0, tools: new Map(), replies: new Map(), run: {
        id: runId, parentToolCallId: runId, logicalAgentId: runId, sessionId: this.io.sessionId,
        parentSubagentRunId: this.children.get(parent)?.run.id,
        state: "running", startedAt: now, updatedAt: now, providerRunIds: [], identityAliases: [],
        capabilities: { viewActivity: true, viewFullTranscript: true, viewReturnedResult: false,
          stop: false, steer: false, resume: false, followUp: false, parentContext: "unknown" },
        activity: [{ sequence: 1, occurredAt: now, kind: "started", state: "running" }]
      } };
      this.children.set(id, child);
    }
    if (update.cwd !== undefined && (typeof update.cwd !== "string" || this.io.canonical(update.cwd) !== this.io.cwd)) child.allowed = false;
    if (update.additionalDirectories !== undefined && (!Array.isArray(update.additionalDirectories) || update.additionalDirectories.length)) child.allowed = false;
    if (update.state !== undefined && state?.state !== "running" && state?.state !== "requires_action") child.allowed = false;
    const finish = state?.state === "idle";
    if (finish) await this.finishMessages(child, state.stopReason === "error" || state.stopReason === "cancelled");
    const now = Math.max(Date.now(), child.run.updatedAt);
    const status = !finish ? "running" : state.stopReason === "error" ? "failed"
      : state.stopReason === "cancelled" ? "stopped" : "completed";
    const previous = child.run;
    const title = this.io.identifier(update.title);
    child.run = { ...child.run, state: status, updatedAt: now,
      ...("title" in update ? { title: title ? redactSecrets(title) : undefined } : {}),
      ...("description" in update ? { description: typeof update.description === "string"
        ? redactSecrets(update.description.trim()).slice(0, 16_384) || undefined : undefined } : {}),
      ...(status === "running" ? {} : { endedAt: now, summary: previous.summary ?? this.lastReply(child), activity: [...child.run.activity,
        { sequence: 2, occurredAt: now, kind: status, state: status }] })
    };
    if (finish) child.replies.clear();
    const callId = child.run.id;
    const name = "acp:subagent";
    if (first || previous.title !== child.run.title || previous.description !== child.run.description) {
      const card = { callId, name, nativeHistory: {},
        input: JSON.stringify({ name: child.run.title ?? "Subagent", description: child.run.description }) };
      await this.io.emit(first ? { type: "tool_start", ...card }
        : { type: "tool_update", ...card, output: "", outputMode: "replace" }, child.source);
    }
    await this.io.emit({ type: "subagent_run", run: child.run }, child.source);
    if (finish) await this.io.emit({ type: "tool_result", callId, name, output: child.run.summary ?? "", nativeHistory: {},
      isError: status === "failed", ...(status === "stopped" ? { aborted: true } : {}) }, child.source);
  }

  private lastReply(child: Child): string | undefined {
    for (const message of [...child.replies.values()].reverse()) {
      if (message.role !== "subagent" || !message.content.trim()) continue;
      const value = redactSecrets(message.content.trim());
      if (value.length <= MAX_REPLY) return value;
      return value.slice(0, MAX_REPLY - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
    }
    return undefined;
  }

  private entry(child: Child, entry: Entry): Promise<void> {
    return this.io.emit({ type: "subagent_transcript", subagentRunId: child.run.id,
      entry: { ...entry, id: randomUUID(), sequence: ++child.sequence, occurredAt: Date.now() } }, child.source);
  }

  private async flush(child: Child): Promise<void> {
    clearTimeout(child.flush);
    child.flush = undefined;
    const message = child.pending;
    child.pending = undefined;
    if (message?.content) await this.entry(child, { role: message.role, content: redactSecrets(message.content).slice(0, 65_536) });
  }

  private async tool(child: Child, id: string, update: Update): Promise<void> {
    let tool = child.tools.get(id);
    if (tool?.closed) return;
    if (!tool) {
      if (child.tools.size >= 4096) return;
      const name = redactSecrets(this.io.identifier(update.title) ?? this.io.identifier(update.name) ?? "Tool").slice(0, 128);
      tool = { id: randomUUID(), name, output: "" };
      child.tools.set(id, tool);
      await this.entry(child, { role: "tool", toolName: name, toolCallId: tool.id, content: name,
        toolPhase: "start", toolInputJson: this.io.value(update.rawInput) || undefined });
    } else if (update.rawInput !== undefined) {
      await this.entry(child, { role: "tool", toolName: tool.name, toolCallId: tool.id, content: "",
        toolPhase: "update", toolInputJson: this.io.value(update.rawInput) });
    }
    if (Array.isArray(update.content)) tool.output = this.io.content(update.content);
    if ((!Array.isArray(update.content) || !tool.output) && update.rawOutput !== undefined) tool.output = this.io.value(update.rawOutput);
    if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
      tool.closed = true;
      await this.entry(child, { role: "tool", toolName: tool.name, toolCallId: tool.id, content: tool.output,
        toolPhase: "end", isError: update.status !== "completed" });
      tool.output = "";
    }
  }

  private async finishMessages(child: Child, failed: boolean): Promise<void> {
    await this.flush(child);
    for (const [id, tool] of child.tools) if (!tool.closed) {
      await this.tool(child, id, { status: failed || id !== "plan" ? "cancelled" : "completed" });
    }
  }

  flushMessages(): Promise<void> {
    return this.enqueue(async () => {
      for (const child of this.children.values()) if (child.pending) await this.flush(child);
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return this.enqueue(async () => {
      try {
        // The adapter tears down its process. Mark the local observer as interrupted,
        // never infer that the external work succeeded or failed.
        for (const [id, child] of this.children) {
          if (child.run.state !== "running") continue;
          child.run = { ...child.run, summary: "The engine connection closed before a result was received." };
          await this.announce(child.parent, { sessionId: id, state: { state: "idle", stopReason: "cancelled" } }, child.source);
        }
      } finally {
        for (const child of this.children.values()) clearTimeout(child.flush);
        this.children.clear();
      }
    });
  }
}

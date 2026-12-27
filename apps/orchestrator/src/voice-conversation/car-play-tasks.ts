import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { CarPlayTaskSchema, type CarPlayTask, type ReadCarPlayConclusionRequest } from "@joko/contracts";
import { TaskShareStore, type OperationalStore, type StoredSession } from "@joko/store";
import type { OrchestratorApplication } from "../application.js";

export type CarPlayHost = Pick<OrchestratorApplication, "store"> & {
  hostedAgentSources?: Pick<NonNullable<OrchestratorApplication["hostedAgentSources"]>, "sourceKind">;
  sessionHost?: Pick<OrchestratorApplication["sessionHost"], "canSyncOrdinaryComposerDraft" | "canSyncPartnerComposerDraft">;
};

// Filter the complete source before eliding links, fenced examples or the tail.
// The car receives neither credentials nor snippets containing file locations.
const privateText = /https?:\/\/|www\.|[\\/][\p{L}\d_.-]+[\\/]|-----BEGIN|api[_ -]?key|password|secret|token|bearer\s|验证码|密码|密钥|\d{6,}|@[^\s@]+\.\w+/iu;

export function carPlayText(raw: string, limit: 26 | 50): string {
  if (!raw || raw.length > 256_000 || privateText.test(raw.normalize("NFKC").replace(/\p{Cf}/gu, ""))) return "";
  const content: string[] = [], headings: string[] = [];
  let fence = "";
  for (const row of raw.split(/\r?\n/u)) {
    const trimmed = row.trim();
    const marker = /^(~{3,}|\x60{3,})/u.exec(trimmed)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence || !trimmed || trimmed.length > 8192 || /^(?: {4}|\t)/u.test(row) || /[|\t]/u.test(trimmed)
      || /^(?:[\x60{[\]]|(?:class|let|const|var|function|func|def|import)\s)/u.test(trimmed) || /^(?:[-*_=]\s*){3,}$/u.test(trimmed)) continue;
    const line = trimmed.replace(/!\[[^\]]*\]\([^)]*\)/gu, "").replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/<[^>\n]*>/gu, "").replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d{1,2}[.)]\s+)+/u, "")
      .replace(/\*\*|__|\x60|~~|\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
    if (line) (/^#{1,6}\s/u.test(trimmed) ? headings : content).push(line);
  }
  const lines = [...content, ...headings];
  const first = lines.find(line => !/[:：]$/u.test(line)) ?? lines[0] ?? "";
  const stop = /[。！？?!]|\.(?=\s|$)/u.exec(first);
  const chars = Array.from(stop ? first.slice(0, stop.index + 1) : first);
  if (chars.length <= limit) return chars.join("");
  const head = chars.slice(0, limit - 1);
  const cut = head.findLastIndex(char => " ，,、；;".includes(char));
  return (cut >= limit / 2 ? head.slice(0, cut) : head).join("").trim() + "…";
}

export function needsPhone(store: OperationalStore, sessionId: string): boolean {
  return store.listInteractions({ sessionId, status: "open", limit: 1 }).length > 0
    || store.listRuns({ sessionId, states: ["waiting"], limit: 1 }).length > 0;
}

export function taskVoiceMode(host: CarPlayHost, session: StoredSession, shared: ReadonlySet<string> = sharedTasks(host)): "voice" | "listen" | undefined {
  const { id, archived, deletedAt, hidden, backendId, targetId, remoteWorkspace } = session.descriptor;
  if (!host.sessionHost || archived || deletedAt !== undefined || hidden || host.store.findPendingSessionLifecycleCleanup(id)) return;
  if (!host.sessionHost.canSyncOrdinaryComposerDraft(session)) {
    return host.sessionHost.canSyncPartnerComposerDraft(session) ? "listen" : undefined;
  }
  const backend = host.store.getBackend(backendId).descriptor;
  const remote = backend.adapterKind === "hosted" || backend.capabilities.get("model.remote_execution")?.supported;
  if (shared.has(id) || remoteWorkspace || host.store.getTarget(targetId).descriptor.remoteWorkspace
    || remote && host.hostedAgentSources?.sourceKind(backendId) !== "share") return "listen";
  return "voice";
}

function sharedTasks(host: CarPlayHost): Set<string> {
  return new Set(new TaskShareStore(host.store).list().filter(row => row.status === "active").map(row => row.sessionId));
}

export function carPlayTasks(host: CarPlayHost): CarPlayTask[] {
  const result: CarPlayTask[] = [], shared = sharedTasks(host);
  for (const sessionId of host.store.recentVisibleSessionIds()) {
    const session = host.store.getSession(sessionId);
    const title = carPlayText(session.descriptor.title, 26);
    if (!title) continue;
    const mode = taskVoiceMode(host, session, shared);
    if (!mode) continue;
    result.push(create(CarPlayTaskSchema, {
      sessionId, title, revision: session.revision, sessionGeneration: BigInt(session.descriptor.binding.generation),
      dialogue: !session.descriptor.projectId, listenOnly: mode === "listen", phoneOnly: needsPhone(host.store, sessionId),
      running: host.store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length > 0,
    }));
    if (result.length === 8) break;
  }
  return result;
}

const changed = () => new ConnectError("Check this task on the phone.", Code.FailedPrecondition);

export function assertCarPlayTask(host: CarPlayHost, sessionId: string, generation: bigint, opening: boolean): void {
  if (opening) {
    const task = carPlayTasks(host).find(row => row.sessionId === sessionId && row.sessionGeneration === generation);
    if (!task || task.phoneOnly || task.listenOnly) throw changed();
    return;
  }
  // An unrelated task becoming more recent must not redirect or retire a live call.
  const current = host.store.findSession(sessionId);
  if (!current || generation !== BigInt(current.descriptor.binding.generation) || !carPlayText(current.descriptor.title, 26)
    || needsPhone(host.store, sessionId) || taskVoiceMode(host, current) !== "voice") throw changed();
}

export function carPlayConclusion(host: CarPlayHost, request: ReadCarPlayConclusionRequest): string {
  const { sessionId } = request;
  const task = carPlayTasks(host).find(row => row.sessionId === sessionId && row.sessionGeneration === request.sessionGeneration);
  if (!task || task.phoneOnly || task.running || task.revision !== request.revision) throw changed();
  const last = host.store.listVisibleSessionConversation(sessionId, { order: "desc", limit: 1 })[0];
  const run = host.store.listRuns({ sessionId, limit: 1 })[0]?.descriptor;
  if (!last || last.payload.type !== "message_complete" || last.payload.role !== "assistant"
    || run && (run.state !== "completed" || run.id !== last.runId)
    || last.payload.stopReason && /error|abort|failed|cancel/iu.test(last.payload.stopReason)) return "";
  return carPlayText(last.payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n"), 50);
}

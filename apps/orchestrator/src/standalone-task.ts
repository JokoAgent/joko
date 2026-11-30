import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { toJson, type JsonValue, type MessageInitShape } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, type CallOptions } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { readTaskInput, requireStandalonePlatform } from "./standalone-files.js";
import { readStandaloneProfile, standaloneApiKey, standaloneDefaultTimeoutMs, verifyStandaloneRuntime } from "./standalone-profile.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneInputParts, standaloneProjectContext } from "./standalone-input.js";
import { createOrchestratorApplication, type OrchestratorApplication } from "./application.js";
import { loadConfig } from "./config.js";
import { registerConnectServices } from "./connect-services.js";
import { createInternalServer } from "./server.js";

const usage = "joko-orchestrator run-task --profile <profile.json> [--backend <id>] --model <id> --working-dir <directory> --turns-file <turns.json> --output-dir <new-directory> [--timeout-owner headless|external] [--timeout-ms N] [--trust-workspace]";
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const stoppedRunStates = new Set([contract.RunState.SUCCEEDED, contract.RunState.FAILED, contract.RunState.ABORTED, contract.RunState.CANCELLED]);
const maxTraceEvents = 2_048;

interface StandaloneTurn {
  runId: string;
  state: string;
  usage?: JsonValue;
  errorCode?: string;
}

export function standaloneTimeout(owner = "headless", milliseconds?: string) {
  if (owner !== "headless" && owner !== "external") throw new Error("Choose headless or external for --timeout-owner.");
  if (owner === "external") {
    if (milliseconds !== undefined) throw new Error("--timeout-ms cannot be used with an external timeout owner.");
    return { timeoutOwner: owner, timeoutMs: null } as const;
  }
  const timeoutMs = Number(milliseconds ?? standaloneDefaultTimeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 86_400_000) throw new Error("The per-turn timeout must be between 1000 and 86400000 ms.");
  return { timeoutOwner: owner, timeoutMs } as const;
}

export async function runStandaloneTask(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, backend: { type: "string" }, model: { type: "string" }, "working-dir": { type: "string" },
    "turns-file": { type: "string" }, "output-dir": { type: "string" }, "timeout-owner": { type: "string" }, "timeout-ms": { type: "string" }, "trust-workspace": { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write(`${usage}\nLinux x64. Configure a Pi, Codex or Claude Code runtime and supply its API key by environment. Turns accept text strings or {text, attachments: [{type: "file" | "image", path}]} with workspace-relative paths. Generate a profile with --features attachments,projectContext to enable either feature. Project context reads .joko/project-knowledge/TOC.md in a trusted workspace. Each turn has a 30-minute default deadline.\n`);
    return 0;
  }
  requireStandalonePlatform();
  const { profile: profileFile, model, "working-dir": workdir, "turns-file": turnsFile, "output-dir": output } = values;
  if (!profileFile || !model || !workdir || !turnsFile || !output) throw new Error(usage);
  const timeout = standaloneTimeout(values["timeout-owner"], values["timeout-ms"]);
  const workspace = await realpath(workdir);
  if (!(await stat(workspace)).isDirectory()) throw new Error("Choose an existing working directory.");
  const { profile, backendId, profileDigest, features } = await readStandaloneProfile(profileFile, model, `cred_${randomUUID()}`, values.backend);
  const turns = readStandaloneTurns(await readTaskInput(turnsFile), features.inputPolicy);
  if (features.projectContext && !values["trust-workspace"]) throw new Error("Project context requires --trust-workspace.");
  const key = standaloneApiKey(profile);
  const nativeExecutable = backendId === "pi" ? undefined : (await verifyStandaloneRuntime(backendId)).executable;
  const redact = (value: string) => redactSecrets(value.replaceAll(key, "[REDACTED]"));
  const encode = (value: unknown, indentation?: number) => redactSecrets(JSON.stringify(value,
    (_name, item: unknown) => typeof item === "string" ? item.replaceAll(key, "[REDACTED]") : item, indentation));

  let outputDirectory: FileHandle | undefined;
  const stop = new AbortController();
  const sigint = () => stop.abort("SIGINT"), sigterm = () => stop.abort("SIGTERM");
  process.once("SIGINT", sigint);
  process.once("SIGTERM", sigterm);
  let dataDirectory: string | undefined;
  let dataIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  let application: OrchestratorApplication | undefined;
  let internal: Awaited<ReturnType<typeof createInternalServer>> | undefined;
  try {
    dataDirectory = await mkdtemp(join(await realpath(tmpdir()), "joko-task-run-"));
    dataIdentity = await lstat(dataDirectory);
    const runtimeHome = join(dataDirectory, "native-home");
    await mkdir(join(runtimeHome, ".codex"), { recursive: true, mode: 0o700 });
    const internalPort = await privatePort();
    const config = loadConfig({ JOKO_HOST: "127.0.0.1", JOKO_PORT: "1", JOKO_INTERNAL_PORT: String(internalPort),
      JOKO_ALLOW_INSECURE_LOOPBACK: "1", JOKO_DATA_DIR: dataDirectory, JOKO_WORKSPACE_ROOT: workspace, JOKO_WORKSPACE_ID: "standalone-task-workspace",
      ...(backendId === "codex" ? { JOKO_CODEX_EXECUTABLE: nativeExecutable } : {}),
      ...(backendId === "claude-code" ? { JOKO_CLAUDE_CODE_EXECUTABLE: nativeExecutable } : {}),
      JOKO_WORKSPACE_TRUSTED: values["trust-workspace"] ? "1" : "0", JOKO_LAN_DISCOVERY: "0", JOKO_VOICE_DICTIONARY_LAN_DISCOVERY: "0", JOKO_BROWSER_ENABLED: "0" });
    application = await createOrchestratorApplication(config, { standaloneRuntimeHome: runtimeHome, agentImportSources: { home: runtimeHome, environment: {} } });
    stop.signal.throwIfAborted();
    const supportsImages = profile.runtimes[0]!.models.find(candidate => candidate.modelId === model)!.inputModalities.includes(contract.ModelInputModality.IMAGE);
    const maximumBytes = Math.min(application.artifacts.maximumBlobBytes, features.inputPolicy.maxFileBytes);
    const observed = await inspectStandaloneTurns(application.workspaces, config.workspace.id, turns, maximumBytes, supportsImages, stop.signal);
    const { prompt, ...projectContext } = await standaloneProjectContext(application.workspaces, config.workspace, features.projectContext, stop.signal);
    outputDirectory = await createOutputDirectory(output);
    internal = await createInternalServer(application);
    internal.log.level = "silent";
    await internal.listen({ host: "127.0.0.1", port: config.internalPort });
    const targetId = backendId === "pi" ? config.workspace.id : config.workspace.id + ":" + backendId;
    const outcome = await executeTask(application, targetId, profile, model, key, { turns: observed, maximumBytes, prompt }, timeout.timeoutMs, stop.signal, encode);
    const directory = `/proc/self/fd/${outputDirectory.fd}`;
    await writeFile(join(directory, "trace.jsonl"), outcome.trace, { flag: "wx", mode: 0o600 });
    const result = encode({ ...outcome.result, profileDigest, projectContext, inputPolicy: features.inputPolicy, ...timeout,
      ...(stop.signal.aborted ? { terminationSignal: stop.signal.reason } : {}) }, 2) + "\n";
    await writeFile(join(directory, "result.json"), result, { flag: "wx", mode: 0o600 });
    process.stdout.write(result);
    return outcome.result.status === "completed" ? 0 : 1;
  } catch (error) {
    throw new Error(stop.signal.aborted ? "The standalone task was interrupted." : redact(error instanceof Error ? error.message : String(error)));
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
    try { await application?.close(); }
    finally {
      try { await internal?.close(); }
      finally {
        await outputDirectory?.close();
        if (dataDirectory !== undefined && dataIdentity !== undefined) {
          const current = await lstat(dataDirectory);
          if (current.isDirectory() && current.dev === dataIdentity.dev && current.ino === dataIdentity.ino) await rm(dataDirectory, { recursive: true });
        }
      }
    }
  }
}

async function executeTask(application: OrchestratorApplication, targetId: string, profile: contract.ProviderConfiguration, modelId: string, key: string,
  input: { turns: Awaited<ReturnType<typeof inspectStandaloneTurns>>; maximumBytes: number; prompt: string | undefined },
  timeout: number | null, signal: AbortSignal, encode: (value: unknown) => string) {
  const challenge = application.connections.issuePairing("Standalone task");
  const paired = application.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Standalone task" });
  const transport = createRouterTransport(router => registerConnectServices(router, application));
  const operations = createClient(contract.OperationService, transport), sessions = createClient(contract.SessionService, transport);
  const runs = createClient(contract.RunService, transport), credentials = createClient(contract.CredentialService, transport);
  const workspace = createClient(contract.WorkspaceService, transport);
  const options: CallOptions = { headers: { authorization: `Bearer ${paired.authKey}` }, timeoutMs: 120_000 };
  const submit = async (mutation: MessageInitShape<typeof contract.OperationMutationSchema>, callSignal: AbortSignal | undefined = signal) => {
    const { operation } = await operations.submitOperation({ operationId: randomUUID(), connectionId: paired.connection.id, mutation },
      { ...options, signal: callSignal });
    if (operation?.state !== contract.OperationState.SUCCEEDED) throw new Error(operation?.error?.message || "The task operation could not be confirmed.");
    return operation.result?.payload;
  };
  const ticket = (await credentials.beginCredentialUpload({ kind: contract.CredentialKind.API_KEY, providerId: profile.providerId }, { ...options, signal })).ticket;
  if (!ticket || !application.credentials) throw new Error("The standalone credential channel is unavailable.");
  application.credentials.upload(ticket.ticketId, key, paired.connection.id);
  const reference = profile.runtimes[0]!.credentialReferenceId;
  await submit({ payload: { case: "commitCredential", value: { credentialUploadTicketId: ticket.ticketId,
    credentialReferenceId: reference, providerId: profile.providerId, displayName: "Standalone task API key", kind: contract.CredentialKind.API_KEY } } });
  await submit({ payload: { case: "upsertProvider", value: { provider: profile } } });
  const backendId = profile.runtimes[0]!.backendId;
  const created = await submit({ payload: { case: "createSession", value: { backendId, targetId, displayName: "Standalone task",
    ...(input.prompt ? { appendSystemPrompt: input.prompt } : {}), permissionMode: contract.PermissionMode.ASK,
    model: { model: { providerId: profile.providerId, modelId }, ...(backendId === "pi" ? { effortId: "off" } : {}) } } } });
  if (created?.case !== "session" || created.value.nativeBinding === undefined) throw new Error("The standalone task session could not be confirmed.");
  const { sessionId } = created.value, generation = created.value.nativeBinding.runtimeGeneration;
  const outcomes: StandaloneTurn[] = [];
  let status = "completed";
  for (const turn of input.turns) {
    if (signal.aborted) { status = "interrupted"; break; }
    const parts = await standaloneInputParts(workspace, application.config.workspace.id, turn, input.maximumBytes, { ...options, signal });
    const receipt = await submit({ preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: generation }],
      payload: { case: "sendInput", value: { sessionId, deliveryMode: contract.QueueDeliveryMode.PROMPT,
        input: { parts } } } });
    if (receipt?.case !== "queueItem") throw new Error("The standalone input receipt could not be confirmed.");
    const { runId } = receipt.value;
    const wait = timeout === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let terminal: contract.Run | undefined;
    try {
      for (;;) {
        terminal = (await runs.getRun({ runId }, { ...options, signal: wait })).run;
        if (!terminal || terminal.sessionId !== sessionId) throw new Error("The standalone run changed ownership.");
        if (stoppedRunStates.has(terminal.state) || terminal.state === contract.RunState.DISPATCH_UNKNOWN || terminal.state === contract.RunState.WAITING) break;
        await delay(100, undefined, { signal: wait });
      }
      status = terminal.state === contract.RunState.SUCCEEDED ? "completed" : terminal.state === contract.RunState.WAITING ? "action-required"
        : terminal.state === contract.RunState.DISPATCH_UNKNOWN ? "unconfirmed" : terminal.state === contract.RunState.ABORTED ? "aborted" : "failed";
    } catch (error) {
      if (!wait.aborted) throw error;
      status = signal.aborted ? "interrupted" : "timed-out";
    } finally {
      if (terminal === undefined || !stoppedRunStates.has(terminal.state)) {
        await submit({ payload: { case: "abortRun", value: { runId } } }, AbortSignal.timeout(5_000)).catch(() => undefined);
      }
    }
    outcomes.push({ runId, state: status, ...(terminal?.usage ? { usage: toJson(contract.RunUsageSummarySchema, terminal.usage) } : {}),
      ...(terminal?.error?.code ? { errorCode: terminal.error.code } : {}) });
    if (status !== "completed") break;
  }
  const { turns: results, traceTruncated, trace } = await exportStandaloneTimeline(outcomes,
    beforeCursor => sessions.listSessionTimeline({ sessionId, limit: 64, beforeCursor }, options), encode);
  return { result: { version: 1, status, sessionId, backendId, providerId: profile.providerId, modelId, traceTruncated, turns: results }, trace };
}

export async function exportStandaloneTimeline(outcomes: readonly StandaloneTurn[],
  readPage: (before: contract.EventCursor | undefined) => Promise<contract.ListSessionTimelineResponse>, encode: (value: unknown) => string) {
  const traceEvents: contract.Event[] = [];
  const missingReplies = new Set(outcomes.filter(turn => turn.state === "completed").map(turn => turn.runId));
  const textByRun = new Map<string, string>();
  let truncated = false;
  let beforeCursor: contract.EventCursor | undefined;
  do {
    const page = await readPage(beforeCursor);
    const skip = Math.max(0, traceEvents.length + page.events.length - maxTraceEvents);
    traceEvents.unshift(...page.events.slice(skip));
    if (skip > 0) truncated = true;
    // Pages arrive newest first, with chronological events inside each page.
    for (let i = page.events.length - 1; i >= 0; i--) {
      const event = page.events[i]!, payload = event.payload?.kind, runId = event.identity?.runId;
      if (!runId || textByRun.has(runId) || payload?.case !== "messageCompleted" || payload.value.role !== contract.MessageRole.ASSISTANT) continue;
      textByRun.set(runId, payload.value.blocks.flatMap(block => block.content.case === "text" ? [block.content.value] : []).join("\n"));
      missingReplies.delete(runId);
    }
    beforeCursor = page.nextBeforeCursor;
  } while (beforeCursor !== undefined && (traceEvents.length < maxTraceEvents || missingReplies.size > 0));
  if (beforeCursor !== undefined) truncated = true;
  const trace: string[] = [];
  let traceBytes = 0;
  for (const event of traceEvents) {
    const payload = event.payload?.kind;
    if (payload?.case === "textDelta" || payload?.case === "thinkingDelta") continue;
    const line = encode(toJson(contract.EventSchema, event));
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > 32_768 || traceBytes + bytes > 8 * 1024 * 1024) { truncated = true; continue; }
    traceBytes += bytes;
    trace.push(line);
  }
  return { traceTruncated: truncated, turns: outcomes.map(turn => ({ ...turn, text: textByRun.get(turn.runId) })),
    trace: trace.length === 0 ? "" : trace.join("\n") + "\n" };
}

async function createOutputDirectory(path: string): Promise<FileHandle> {
  const absolute = resolve(path), parent = await open(await realpath(dirname(absolute)), directoryFlags);
  try {
    const target = join(`/proc/self/fd/${parent.fd}`, basename(absolute));
    await mkdir(target, { mode: 0o700 });
    const output = await open(target, directoryFlags);
    const info = await output.stat();
    if (info.uid === process.getuid?.() && (info.mode & 0o077) === 0) return output;
    await output.close();
    throw new Error("The standalone output directory is no longer private.");
  } finally { await parent.close(); }
}

async function privatePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (address === null || typeof address === "string") throw new Error("No private loopback port was available.");
  return address.port;
}

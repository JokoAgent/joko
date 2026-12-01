import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fromJson, toJson, type JsonValue, type MessageInitShape } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, type CallOptions } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { readTaskInput, requireStandalonePlatform } from "./standalone-files.js";
import { readStandaloneProfile, standaloneApiKey, standaloneDefaultTimeoutMs, verifyStandaloneRuntime } from "./standalone-profile.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneInputParts, standaloneProjectContext } from "./standalone-input.js";
import { resolveEvaluationCell } from "./standalone-evaluation.js";
import { approveStandaloneProjectSkills, standaloneProjectSkillReceipt } from "./standalone-project-skills.js";
import { createOrchestratorApplication, type OrchestratorApplication } from "./application.js";
import { loadConfig } from "./config.js";
import { registerConnectServices } from "./connect-services.js";
import { createInternalServer } from "./server.js";

const usage = "joko-orchestrator run-task --profile <profile.json> [--backend <id>] [--model <id>] [--task <text> | --turns-file <turns.json>] [--working-dir <directory>] [--output-dir <new-directory>] [--eval-manifest <file> --cell-id <id>] [--timeout-owner headless|external] [--timeout-ms N] [--trust-workspace]";
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const stoppedRunStates = new Set([contract.RunState.SUCCEEDED, contract.RunState.FAILED, contract.RunState.ABORTED, contract.RunState.CANCELLED]);
const maxTraceEvents = 2_048;

interface StandaloneRunReceipt {
  runId: string;
  queueItemId?: string;
  attemptId?: string;
  state: string;
  usage?: JsonValue;
  errorCode?: string;
}

interface StandaloneTurn extends StandaloneRunReceipt {
  sourceState?: string;
  continuations?: StandaloneRunReceipt[];
}

export function standaloneTrialUsage(turns: readonly StandaloneTurn[], status: string) {
  const runs = turns.flatMap(turn => [turn, ...turn.continuations ?? []]);
  const observed = runs.flatMap(run => run.usage ? [fromJson(contract.RunUsageSummarySchema, run.usage)] : []).filter(summary => summary.usage);
  const complete = observed.length > 0 && observed.length === runs.length && status === "completed";
  const completeTokens = complete && observed.every(summary => summary.tokensComplete);
  const completeDollars = complete && observed.every(summary => summary.costComplete && summary.usage!.currencyCode === "USD");
  const count = (value: bigint) => value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  const sum = (field: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costMicros") =>
    observed.reduce((total, summary) => total + summary.usage![field], 0n);
  const tokens = (value: bigint) => completeTokens || value > 0n ? count(value) : null;
  const micros = completeDollars ? count(sum("costMicros")) : null;
  const costEstimated = observed.some(summary => summary.estimated);
  const tokenTotals = { inputTokens: tokens(sum("inputTokens")), cacheTokens: tokens(sum("cacheReadTokens") + sum("cacheWriteTokens")),
    outputTokens: tokens(sum("outputTokens")) };
  const exact = completeTokens && micros !== null && !costEstimated && Object.values(tokenTotals).every(total => total !== null);
  return { ...tokenTotals, costUsd: micros === null ? null : micros / 1_000_000, costEstimated,
    usageStatus: !observed.length ? "MISSING" : exact ? "COMPLETE" : "PARTIAL" };
}

async function frozenTrial(manifest: string | undefined, cell: string | undefined) {
  if (manifest === undefined && cell === undefined) return undefined;
  if (!manifest || !cell) throw new Error("Supply --eval-manifest and --cell-id together to record a frozen trial.");
  const raw = await readTaskInput(manifest);
  let document: unknown;
  try { document = JSON.parse(raw); } catch { throw new Error("The evaluation manifest must contain valid JSON."); }
  return resolveEvaluationCell(document, cell);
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
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, backend: { type: "string" }, model: { type: "string" }, task: { type: "string" }, "working-dir": { type: "string" },
    "turns-file": { type: "string" }, "output-dir": { type: "string" }, "eval-manifest": { type: "string" }, "cell-id": { type: "string" },
    "timeout-owner": { type: "string" }, "timeout-ms": { type: "string" }, "trust-workspace": { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write("For an evaluation cell, supply its frozen manifest and cell ID from the plan. The result records the cell identity, duration and native usage. Add the grading reward to each result before passing the array to joko-eval report.\n");
    process.stdout.write(`${usage}\nLinux x64. Supply a single task with --task or JOKO_STANDALONE_TASK, or load a sequence from --turns-file. The working directory defaults to the current directory and output to ./results. A profile with multiple chat models can save a default for each Backend. Use --model to select another declared model. Configure a Pi, Codex or Claude Code runtime and supply its API key by environment. Turns accept text strings or {text, attachments: [{type: "file" | "image", path}]} with workspace-relative paths. Generate a profile with --features attachments,projectContext to enable either feature. Project context reads .joko/project-knowledge/TOC.md in a trusted workspace. Each turn has a 30-minute default deadline.\n`);
    process.stdout.write("Enable piProjectSkills in a Pi deployment profile and pass --trust-workspace to approve and load the Skill revisions in the selected workspace's .pi/skills and .agents/skills directories.\n");
    return 0;
  }
  requireStandalonePlatform();
  const { profile: profileFile, "working-dir": workdir = process.cwd(), "turns-file": turnsFile, "output-dir": output = "./results" } = values;
  const task = values.task ?? process.env.JOKO_STANDALONE_TASK;
  if (!profileFile || (!turnsFile && task === undefined)) throw new Error(usage);
  const timeout = standaloneTimeout(values["timeout-owner"], values["timeout-ms"]);
  const trial = await frozenTrial(values["eval-manifest"], values["cell-id"]);
  if (trial && values.model !== undefined && values.model !== trial.modelId) throw new Error("The selected model differs from the frozen trial model.");
  const requestedModel = values.model ?? trial?.modelId;
  const workspace = await realpath(workdir);
  if (!(await stat(workspace)).isDirectory()) throw new Error("Choose an existing working directory.");
  const { profile, backendId, selectedModelId: model, profileDigest, features } = await readStandaloneProfile(profileFile, requestedModel, `cred_${randomUUID()}`, values.backend);
  if (!model) throw new Error("Choose a chat model with --model when the selected Backend declares multiple models.");
  const turns = readStandaloneTurns(turnsFile === undefined ? JSON.stringify([task]) : await readTaskInput(turnsFile), features.inputPolicy);
  if (features.projectContext && !values["trust-workspace"]) throw new Error("Project context requires --trust-workspace.");
  if (features.piProjectSkills && !values["trust-workspace"]) throw new Error("Project Pi skills require --trust-workspace.");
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
  const started = performance.now();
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
    const outcome = await executeTask(application, targetId, profile, model, key, { turns: observed, maximumBytes, prompt, piProjectSkills: features.piProjectSkills === true }, timeout.timeoutMs, stop.signal, encode);
    const directory = `/proc/self/fd/${outputDirectory.fd}`;
    await writeFile(join(directory, "trace.jsonl"), outcome.trace, { flag: "wx", mode: 0o600 });
    const result = encode({ ...(trial && { ...trial, trialAttemptId: outcome.result.sessionId, durationMs: Math.round(performance.now() - started),
      ...standaloneTrialUsage(outcome.result.turns, outcome.result.status) }), ...outcome.result, profileDigest, projectContext, inputPolicy: features.inputPolicy, ...timeout,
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
  input: { turns: Awaited<ReturnType<typeof inspectStandaloneTurns>>; maximumBytes: number; prompt: string | undefined; piProjectSkills: boolean },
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
  const runtime = profile.runtimes[0]!, backendId = runtime.backendId;
  const projectSkills = input.piProjectSkills ? await approveStandaloneProjectSkills(application.piResources, targetId, submit) : undefined;
  const declaredEffort = runtime.models.find(model => model.modelId === modelId)?.defaultEffort;
  const effortId = declaredEffort ?? (backendId === "pi" ? "off" : undefined);
  const created = await submit({ payload: { case: "createSession", value: { backendId, targetId, displayName: "Standalone task",
    ...(input.prompt ? { appendSystemPrompt: input.prompt } : {}), permissionMode: contract.PermissionMode.ASK,
    model: { model: { providerId: profile.providerId, modelId }, ...(effortId === undefined ? {} : { effortId }) } } } });
  if (created?.case !== "session" || created.value.nativeBinding === undefined) throw new Error("The standalone task session could not be confirmed.");
  const observedEffort = created.value.model?.effortId;
  if (declaredEffort !== undefined && observedEffort !== declaredEffort) throw new Error("The native Session did not confirm the configured effort.");
  const { sessionId } = created.value;
  const skillReceipt = projectSkills === undefined ? undefined : standaloneProjectSkillReceipt(projectSkills,
    (await sessions.listSessionResources({ sessionId }, { ...options, signal })).resources, sessionId, created.value.nativeBinding.runtimeGeneration);
  const outcomes: StandaloneTurn[] = [];
  let status = "completed";
  for (const turn of input.turns) {
    if (signal.aborted) { status = "interrupted"; break; }
    const parts = await standaloneInputParts(workspace, application.config.workspace.id, turn, input.maximumBytes, { ...options, signal });
    const session = outcomes.length === 0 ? created.value : (await sessions.getSession({ sessionId }, { ...options, signal })).session;
    if (!session?.nativeBinding || session.sessionId !== sessionId || session.backendId !== backendId || session.targetId !== targetId) {
      throw new Error("The standalone Session no longer belongs to the selected Backend and target.");
    }
    const receipt = await submit({ preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: session.nativeBinding.runtimeGeneration }],
      payload: { case: "sendInput", value: { sessionId, deliveryMode: contract.QueueDeliveryMode.PROMPT,
        input: { parts } } } });
    if (receipt?.case !== "queueItem") throw new Error("The standalone input receipt could not be confirmed.");
    const outcome = await waitForStandaloneTurn(sessionId, receipt.value, signal, timeout, {
      readRun: async (runId, wait) => (await runs.getRun({ runId }, { ...options, signal: wait })).run,
      continuation: runId => application.sessionHost.readAutomaticRunContinuation(sessionId, runId),
      abortRun: async runId => { await submit({ payload: { case: "abortRun", value: { runId } } }, AbortSignal.timeout(5_000)); }
    });
    outcomes.push(outcome);
    status = outcome.state;
    if (status !== "completed") break;
  }
  // This private Host owns only the experiment. Stop a pending recovery timer before exporting its durable timeline.
  if (status === "interrupted" || status === "timed-out") await application.sessionHost.dispose();
  const { turns: results, traceTruncated, trace } = await exportStandaloneTimeline(outcomes,
    beforeCursor => sessions.listSessionTimeline({ sessionId, limit: 64, beforeCursor }, options), encode);
  return { result: { version: 1, status, sessionId, backendId, providerId: profile.providerId, modelId,
    ...(skillReceipt && { piProjectSkills: skillReceipt }), ...(observedEffort ? { effortId: observedEffort } : {}), traceTruncated, turns: results }, trace };
}

export async function waitForStandaloneTurn(sessionId: string, original: { runId: string; queueItemId: string }, signal: AbortSignal, timeout: number | null,
  host: { readRun: (id: string, signal: AbortSignal) => Promise<contract.Run | undefined>;
    continuation: (id: string) => { pending: boolean; child?: { runId: string; id: string } }; abortRun: (id: string) => Promise<void> }): Promise<StandaloneTurn> {
  const wait = timeout === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const chain: StandaloneRunReceipt[] = [];
  let { runId, queueItemId } = original;
  let run: contract.Run | undefined;
  let state: string;
  const receipt = (state: string): StandaloneRunReceipt => ({ runId, queueItemId, state,
    ...(run?.activeAttemptId ? { attemptId: run.activeAttemptId } : {}),
    ...(run?.usage ? { usage: toJson(contract.RunUsageSummarySchema, run.usage) } : {}),
    ...(run?.error?.code ? { errorCode: run.error.code } : {}) });
  try {
    for (;;) {
      wait.throwIfAborted();
      run = await host.readRun(runId, wait);
      if (!run || run.runId !== runId || run.sessionId !== sessionId) throw new Error("The standalone Run changed ownership.");
      if (run.state === contract.RunState.FAILED || run.state === contract.RunState.SUCCEEDED) {
        const sourceState = run.state === contract.RunState.FAILED ? "failed" : "completed";
        const { pending, child } = host.continuation(runId);
        if (child) {
          chain.push(receipt(sourceState));
          if (chain.some(source => source.runId === child.runId)) throw new Error("The standalone recovery chain contains a repeated Run.");
          runId = child.runId;
          queueItemId = child.id;
          run = undefined;
          continue;
        }
        if (!pending) { state = sourceState; break; }
      } else if (stoppedRunStates.has(run.state) || run.state === contract.RunState.DISPATCH_UNKNOWN || run.state === contract.RunState.WAITING) {
        state = run.state === contract.RunState.WAITING ? "action-required"
          : run.state === contract.RunState.DISPATCH_UNKNOWN ? "unconfirmed" : run.state === contract.RunState.ABORTED ? "aborted" : "failed";
        break;
      }
      await delay(100, undefined, { signal: wait });
    }
  } catch (error) {
    if (!wait.aborted) throw error;
    state = signal.aborted ? "interrupted" : "timed-out";
  } finally {
    if (!run || !stoppedRunStates.has(run.state)) await host.abortRun(runId).catch(() => undefined);
  }
  const last = receipt(state), first = chain.shift();
  return first ? { ...first, state, sourceState: first.state, continuations: [...chain, last] } : last;
}

export async function exportStandaloneTimeline(outcomes: readonly StandaloneTurn[],
  readPage: (before: contract.EventCursor | undefined) => Promise<contract.ListSessionTimelineResponse>, encode: (value: unknown) => string) {
  const traceEvents: contract.Event[] = [];
  const replyRunId = (turn: StandaloneTurn) => turn.continuations?.at(-1)?.runId ?? turn.runId;
  const missingReplies = new Set(outcomes.filter(turn => turn.state === "completed").map(replyRunId));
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
  return { traceTruncated: truncated, turns: outcomes.map(turn => ({ ...turn, text: textByRun.get(replyRunId(turn)) })),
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

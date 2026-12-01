import { createHash, randomUUID } from "node:crypto";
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
import { frozenTrialDefinition } from "./standalone-evaluation.js";
import { standaloneRunUsage } from "./standalone-run-usage.js";
import { standaloneExecutionClass, standaloneRetryLineage, type FrozenStandaloneTurn } from "./standalone-trial-retry.js";
import { ownsStandaloneResponse, standaloneNativeIdentity, standaloneOperatorIdentity, standaloneRecoveredDispatch,
  type StandaloneResponseOwner, type StandaloneSessionScope } from "./standalone-native-identity.js";
import { approveStandaloneProjectSkills, standaloneProjectSkillReceipt } from "./standalone-project-skills.js";
import { createOrchestratorApplication, type OrchestratorApplication } from "./application.js";
import { loadConfig } from "./config.js";
import { registerConnectServices } from "./connect-services.js";
import { createInternalServer } from "./server.js";

const usage = "joko-orchestrator run-task --profile <profile.json> [--backend <id>] [--model <id>] [--task <text> | --turns-file <turns.json>] [--working-dir <directory>] [--output-dir <new-directory>] [--eval-manifest <file> --cell-id <id> [--retry-from <result.json>]] [--timeout-owner headless|external] [--timeout-ms N] [--trust-workspace]";
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const stoppedRunStates = new Set([contract.RunState.SUCCEEDED, contract.RunState.FAILED, contract.RunState.ABORTED, contract.RunState.CANCELLED]);
const maxTraceEvents = 2_048;

interface StandaloneRunReceipt extends StandaloneResponseOwner {
  queueItemId?: string;
  state: string;
  usage?: JsonValue;
  errorCode?: string;
}

interface StandaloneTurn extends StandaloneRunReceipt {
  sourceState?: string;
  continuations?: StandaloneRunReceipt[];
}

export function standaloneTrialUsage(turns: readonly StandaloneTurn[], status: string) {
  return standaloneRunUsage(turns.flatMap(turn => [turn, ...turn.continuations ?? []]), status);
}

async function frozenTrial(manifest: string | undefined, cell: string | undefined, retryFrom: string | undefined) {
  if (manifest === undefined && cell === undefined && retryFrom === undefined) return undefined;
  if (!manifest || !cell) throw new Error("Supply --eval-manifest and --cell-id together to record a frozen trial.");
  const raw = await readTaskInput(manifest);
  let document: unknown;
  try { document = JSON.parse(raw); } catch { throw new Error("The evaluation manifest must contain valid JSON."); }
  const definition = frozenTrialDefinition(document, cell);
  let previous: unknown;
  if (retryFrom !== undefined) {
    const raw = await readTaskInput(retryFrom);
    try { previous = JSON.parse(raw); } catch { throw new Error("The original trial receipt must contain valid JSON."); }
  }
  return { ...definition, previous };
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
    "turns-file": { type: "string" }, "output-dir": { type: "string" }, "eval-manifest": { type: "string" }, "cell-id": { type: "string" }, "retry-from": { type: "string" },
    "timeout-owner": { type: "string" }, "timeout-ms": { type: "string" }, "trust-workspace": { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write(`${usage}\nLinux x64. Supply a single task with --task or JOKO_STANDALONE_TASK, or load a sequence from --turns-file. The working directory defaults to the current directory and output to ./results. A profile with multiple chat models can save a default for each Backend. Use --model to select another declared model. Configure a Pi, Codex or Claude Code runtime and supply its API key by environment. Turns accept text strings or {text, attachments: [{type: "file" | "image", path}]} with workspace-relative paths. Generate a profile with --features attachments,projectContext to enable either feature. Project context reads .joko/project-knowledge/TOC.md in a trusted workspace. Each turn has a 30-minute default deadline.\n`);
    process.stdout.write("For an evaluation cell, supply its frozen manifest and cell ID from the plan. A completed trial or a confirmed agent failure exits zero so the supervisor can grade its result. Infrastructure and unconfirmed outcomes exit nonzero. Add the grading reward to the result before passing the array to joko-eval report.\n");
    process.stdout.write("To replace an infrastructure failure, pass --retry-from with the original result, the same frozen inputs and a new output directory. Include both attempt receipts when reporting the scored replacement.\n");
    process.stdout.write("The trial receipt records the native Session's workspace and target IDs, turn text digests, and workspace-relative attachment digests. The caller supplies the working tree for each execution.\n");
    process.stdout.write("The result identifies models and request IDs reported by the original native turns. An operator can assert a model or upstream Provider with JOKO_STANDALONE_ACTUAL_MODEL or JOKO_STANDALONE_UPSTREAM_PROVIDER. The result records the source of each claim.\n");
    process.stdout.write("Enable piProjectSkills in a Pi deployment profile and pass --trust-workspace to approve and load the Skill revisions in the selected workspace's .pi/skills and .agents/skills directories.\n");
    return 0;
  }
  requireStandalonePlatform();
  const { profile: profileFile, "working-dir": workdir = process.cwd(), "turns-file": turnsFile, "output-dir": output = "./results" } = values;
  const task = values.task ?? process.env.JOKO_STANDALONE_TASK;
  if (!profileFile || (!turnsFile && task === undefined)) throw new Error(usage);
  const timeout = standaloneTimeout(values["timeout-owner"], values["timeout-ms"]);
  const operatorIdentity = standaloneOperatorIdentity(process.env);
  const trial = await frozenTrial(values["eval-manifest"], values["cell-id"], values["retry-from"]);
  if (trial && values.model !== undefined && values.model !== trial.cell.modelId) throw new Error("The selected model differs from the frozen trial model.");
  const requestedModel = values.model ?? trial?.cell.modelId;
  const workspace = await realpath(workdir);
  if (!(await stat(workspace)).isDirectory()) throw new Error("Choose an existing working directory.");
  const { profile, backendId, selectedModelId: model, profileDigest, features } = await readStandaloneProfile(profileFile, requestedModel, `cred_${randomUUID()}`, values.backend);
  if (!model) throw new Error("Choose a chat model with --model when the selected Backend declares multiple models.");
  const turns = readStandaloneTurns(turnsFile === undefined ? JSON.stringify([task]) : await readTaskInput(turnsFile), features.inputPolicy);
  if (features.projectContext && !values["trust-workspace"]) throw new Error("Project context requires --trust-workspace.");
  if (features.piProjectSkills && !values["trust-workspace"]) throw new Error("Project Pi skills require --trust-workspace.");
  const key = standaloneApiKey(profile);
  const { executable: nativeExecutable, agentPackage, agentVersion } = await verifyStandaloneRuntime(backendId);
  const redact = (value: string) => redactSecrets(value.replaceAll(key, "[REDACTED]"));
  const encode = (value: unknown, indentation?: number) => redactSecrets(JSON.stringify(value,
    (_name, item: unknown) => typeof item === "string" ? item.replaceAll(key, "[REDACTED]") : item, indentation));

  let outputDirectory: FileHandle | undefined;
  const stop = new AbortController();
  const sigint = () => stop.abort("SIGINT"), sigterm = () => stop.abort("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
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
    internal = await createInternalServer(application);
    internal.log.level = "silent";
    await internal.listen({ host: "127.0.0.1", port: config.internalPort });
    const targetId = backendId === "pi" ? config.workspace.id : config.workspace.id + ":" + backendId;
    const outcome = await executeStandaloneTask(application, targetId, profile, model, key, { turns: observed, maximumBytes, prompt, piProjectSkills: features.piProjectSkills === true,
      trial, profileDigest, projectContext, agentVersion, operatorIdentity, openOutput: async () => { outputDirectory = await createOutputDirectory(output); } }, timeout.timeoutMs, stop.signal, encode);
    if (!outputDirectory) throw new Error("The private trial output was not opened.");
    const directory = `/proc/self/fd/${outputDirectory.fd}`;
    await writeFile(join(directory, "trace.jsonl"), outcome.trace, { flag: "wx", mode: 0o600 });
    const last = outcome.result.turns.at(-1), lastRun = last?.continuations?.at(-1) ?? last;
    const resultClass = standaloneExecutionClass(outcome.result.status, lastRun?.errorCode, stop.signal.reason);
    const result = encode({ ...(trial && { ...trial.cell, trialAttemptId: outcome.result.sessionId, durationMs: Math.round(performance.now() - started),
      ...(resultClass ? { resultClass } : {}), ...standaloneTrialUsage(outcome.result.turns, outcome.result.status) }),
      ...outcome.result, profileDigest, agentPackage, agentVersion, projectContext, inputPolicy: features.inputPolicy, ...timeout,
      ...(outcome.result.status === "interrupted" ? { terminationSignal: stop.signal.reason } : {}) }, 2) + "\n";
    await writeFile(join(directory, "result.json"), result, { flag: "wx", mode: 0o600 });
    process.stdout.write(result);
    return outcome.result.status === "completed" || (trial && resultClass === "FAILED_AGENT") ? 0 : 1;
  } catch (error) {
    const detail = redact(error instanceof Error ? error.message : String(error));
    throw new Error(stop.signal.aborted ? `The standalone task was interrupted. ${detail}` : detail);
  } finally {
    try { await application?.close(); }
    finally {
      try { await internal?.close(); }
      finally {
        try {
          await outputDirectory?.close();
          if (dataDirectory !== undefined && dataIdentity !== undefined) {
            const current = await lstat(dataDirectory);
            if (current.isDirectory() && current.dev === dataIdentity.dev && current.ino === dataIdentity.ino) await rm(dataDirectory, { recursive: true });
          }
        } finally {
          process.off("SIGINT", sigint);
          process.off("SIGTERM", sigterm);
        }
      }
    }
  }
}

export async function executeStandaloneTask(application: OrchestratorApplication, targetId: string, profile: contract.ProviderConfiguration, modelId: string, key: string,
  input: { turns: Awaited<ReturnType<typeof inspectStandaloneTurns>>; maximumBytes: number; prompt: string | undefined; piProjectSkills: boolean;
    trial: Awaited<ReturnType<typeof frozenTrial>>; profileDigest: string; projectContext: { status: string; digest?: string };
    agentVersion: string; operatorIdentity?: ReturnType<typeof standaloneOperatorIdentity>; openOutput: () => Promise<void> },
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
  const { target } = await createClient(contract.TargetService, transport).getTarget({ targetId }, { ...options, signal });
  if (!target || target.backendId !== backendId || target.targetId !== targetId || target.location?.kind.case !== "serviceNode"
    || target.workspaceId !== application.config.workspace.id) throw new Error("The native target does not belong to the selected standalone workspace.");
  const registered = application.workspaces.listRegistrations().find(item => item.id === target.workspaceId);
  if (!registered || registered.remote || registered.root !== await realpath(application.config.workspace.root)) {
    throw new Error("The registered workspace does not match the selected working directory.");
  }
  const workspaceReceipt = { workspaceId: registered.id, targetId: target.targetId, trusted: registered.trusted, treeSnapshot: "unobserved" } as const;
  const projectSkills = input.piProjectSkills ? await approveStandaloneProjectSkills(application.piResources, targetId, submit) : undefined;
  // Freeze the exact bytes that all turns will send before admitting the first input in a scored trial.
  const frozenParts: Awaited<ReturnType<typeof standaloneInputParts>>[] = [];
  let trialReceipt: (ReturnType<typeof standaloneRetryLineage> & { trialInputDigest: string; frozenTurns: FrozenStandaloneTurn[] }) | undefined;
  if (input.trial) {
    const identities = [];
    for (const turn of input.turns) {
      const parts = await standaloneInputParts(workspace, application.config.workspace.id, turn, input.maximumBytes, { ...options, signal });
      frozenParts.push(parts);
      identities.push({ text: turn.text, attachments: turn.attachments.map((file, index) => {
        const content = parts[index + 1]?.content;
        const blob = content?.case === "image" ? content.value.blob : content?.case === "file" ? content.value : undefined;
        if (!blob?.sha256Hex || !blob.mediaType) throw new Error("A frozen trial attachment has no confirmed content identity.");
        return { type: file.type, path: file.path, mediaType: blob.mediaType, sha256: blob.sha256Hex };
      }) });
    }
    const trialInputDigest = createHash("sha256").update(JSON.stringify({ turns: identities, projectContext: input.projectContext,
      projectSkills: projectSkills?.map(({ name, discoveredRevision }) => [name, discoveredRevision]).sort(), agentVersion: input.agentVersion,
      workspaceTrusted: registered.trusted, timeoutMs: timeout })).digest("hex");
    const lineage = standaloneRetryLineage(input.trial.previous, { ...input.trial.cell, profileDigest: input.profileDigest,
      trialInputDigest, backendId, providerId: profile.providerId }, input.trial.infrastructureRetries);
    const frozenTurns = identities.map(({ text, attachments }) => ({ textSha256: createHash("sha256").update(text).digest("hex"), attachments }));
    trialReceipt = { trialInputDigest, frozenTurns, ...lineage };
  }
  await input.openOutput();
  const declaredEffort = runtime.models.find(model => model.modelId === modelId)?.defaultEffort;
  const effortId = declaredEffort ?? (backendId === "pi" ? "off" : undefined);
  const created = await submit({ payload: { case: "createSession", value: { backendId, targetId, displayName: "Standalone task",
    ...(input.prompt ? { appendSystemPrompt: input.prompt } : {}), permissionMode: contract.PermissionMode.ASK,
    model: { model: { providerId: profile.providerId, modelId }, ...(effortId === undefined ? {} : { effortId }) } } } });
  if (created?.case !== "session" || !created.value.nativeBinding || created.value.targetId !== target.targetId
    || created.value.backendId !== backendId || created.value.location?.kind.case !== "serviceNode") throw new Error("The standalone task session could not be confirmed.");
  const observedEffort = created.value.model?.effortId;
  if (declaredEffort !== undefined && observedEffort !== declaredEffort) throw new Error("The native Session did not confirm the configured effort.");
  const { sessionId } = created.value;
  const skillReceipt = projectSkills === undefined ? undefined : standaloneProjectSkillReceipt(projectSkills,
    (await sessions.listSessionResources({ sessionId }, { ...options, signal })).resources, sessionId, created.value.nativeBinding.runtimeGeneration);
  const outcomes: StandaloneTurn[] = [];
  let status = "completed";
  for (const turn of input.turns) {
    if (signal.aborted) { status = "interrupted"; break; }
    const parts = frozenParts[outcomes.length] ?? await standaloneInputParts(workspace, application.config.workspace.id, turn, input.maximumBytes, { ...options, signal });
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
    for (const run of [outcome, ...outcome.continuations ?? []]) {
      if (!run.queueItemId) continue;
      const dispatch = standaloneRecoveredDispatch(sessionId, run, application.store.getQueueItem(run.queueItemId));
      if (dispatch) run.recoveredDispatch = dispatch;
    }
    outcomes.push(outcome);
    status = outcome.state;
    if (status !== "completed") break;
  }
  // Fence subsequent dispatch while the live SessionHost can still project the original Session's timeline.
  if (status === "interrupted" || status === "timed-out") {
    const cleanup = AbortSignal.timeout(5_000);
    const { queueControl } = await createClient(contract.QueueService, transport).getQueueControl({ sessionId }, { ...options, signal: cleanup });
    if (!queueControl?.version?.revision || queueControl.sessionId !== sessionId) throw new Error("The stopped Session's queue could not be confirmed.");
    if (queueControl.dispatchState !== contract.QueueDispatchState.PAUSED) {
      await submit({ preconditions: [{ entity: { kind: contract.EntityKind.QUEUE_CONTROL, id: sessionId },
        expectedRevision: queueControl.version.revision, expectedGeneration: queueControl.version.generation }],
        payload: { case: "pauseQueue", value: { sessionId, reason: "Standalone execution ended." } } }, cleanup);
    }
  }
  const scope = { sessionId, backendId, targetId };
  const { turns: results, traceTruncated, trace } = await exportStandaloneTimeline(scope, outcomes,
    beforeCursor => sessions.listSessionTimeline({ sessionId, limit: 64, beforeCursor }, options), encode);
  const modelIdentity = standaloneNativeIdentity(application.store, scope, outcomes, input.operatorIdentity);
  return { result: { version: 1, status, sessionId, backendId, providerId: profile.providerId, modelId, modelIdentity, workspace: workspaceReceipt, ...trialReceipt,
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
    state = signal.aborted && wait.reason === signal.reason ? "interrupted" : "timed-out";
  } finally {
    if (!run || !stoppedRunStates.has(run.state)) await host.abortRun(runId).catch(() => undefined);
  }
  const last = receipt(state), first = chain.shift();
  return first ? { ...first, state, sourceState: first.state, continuations: [...chain, last] } : last;
}

export async function exportStandaloneTimeline(scope: StandaloneSessionScope, outcomes: readonly StandaloneTurn[],
  readPage: (before: contract.EventCursor | undefined) => Promise<contract.ListSessionTimelineResponse>, encode: (value: unknown) => string) {
  const traceEvents: contract.Event[] = [];
  const finalRun = (turn: StandaloneTurn) => turn.continuations?.at(-1) ?? turn;
  const replies = new Map(outcomes.map(finalRun).map(run => [run.runId, run]));
  const missingReplies = new Set(outcomes.filter(turn => turn.state === "completed").map(finalRun).filter(run => run.attemptId).map(run => run.runId));
  const textByRun = new Map<string, string>();
  let truncated = false;
  let beforeCursor: contract.EventCursor | undefined;
  do {
    const page = await readPage(beforeCursor);
    const events = page.events.filter(event => {
      const payload = event.payload?.kind;
      return event.identity?.sessionId === scope.sessionId && event.identity.backendId === scope.backendId && event.identity.targetId === scope.targetId
        && !((payload?.case === "messageCompleted" || payload?.case === "messageStarted") && payload.value.partnerPrivateOrigin);
    });
    const skip = Math.max(0, traceEvents.length + events.length - maxTraceEvents);
    traceEvents.unshift(...events.slice(skip));
    if (skip > 0) truncated = true;
    // Pages arrive newest first, with chronological events inside each page.
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!, payload = event.payload?.kind, identity = event.identity!, runId = identity.runId;
      if (textByRun.has(runId) || payload?.case !== "messageCompleted" || payload.value.role !== contract.MessageRole.ASSISTANT
        || !ownsStandaloneResponse(replies.get(runId), identity.attemptId, identity.operationId, payload.value.nativeIdentity?.entryId)) continue;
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
  return { traceTruncated: truncated, turns: outcomes.map(turn => ({ ...turn, text: textByRun.get(finalRun(turn).runId) })),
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

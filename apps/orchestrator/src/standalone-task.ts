import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { toJson, type JsonValue } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { readTaskInput, requireStandalonePlatform } from "./standalone-files.js";
import { readStandaloneProfile, requireStandaloneSelectedModel, standaloneApiKey, standaloneConfiguredRoute,
  verifyStandaloneRuntime } from "./standalone-profile.js";
import { publicProfileDerivation, type StandaloneProfileDerivation } from "./standalone-profile-derivation.js";
import type { StandalonePiModelRoute } from "./standalone-pi-model-routes.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneInputParts, standaloneProjectContext } from "./standalone-input.js";
import { frozenTrialDefinition } from "./standalone-evaluation.js";
import { standaloneRunUsage } from "./standalone-run-usage.js";
import { standaloneExecutionClass, standaloneExternalReward, standaloneGradedOutcome, standaloneRetryLineage, type FrozenStandaloneTurn } from "./standalone-trial-retry.js";
import { ownsStandaloneResponse, standaloneNativeIdentity, standaloneOperatorIdentity, standaloneRecoveredDispatch,
  type StandaloneResponseOwner, type StandaloneSessionScope } from "./standalone-native-identity.js";
import { approveStandaloneProjectSkills, standaloneProjectSkillReceipt } from "./standalone-project-skills.js";
import { createOrchestratorApplication, type OrchestratorApplication } from "./application.js";
import { loadConfig } from "./config.js";
import { createSessionIdForOperation, providerEntryFromProto } from "./connect-services.js";
import { standaloneMcpBindings, standaloneMcpChildEnvironment } from "./standalone-mcp-config.js";
import { bindStandaloneMcp, provisionStandaloneMcp, standaloneCodexMcpTimeouts, standaloneMcpFactory, standaloneMcpToolName } from "./standalone-mcp-runtime.js";
import { resolveStandaloneMcpPermission, terminalMcpPrompt, type StandaloneMcpPrompt } from "./standalone-mcp-approval.js";
import { connectStandaloneTask } from "./standalone-task-connection.js";
import { applyStandaloneCompaction, type StandaloneCompaction } from "./standalone-compaction.js";
import type { StandalonePermissionMode, StandaloneThroughputCap } from "./standalone-deployment.js";
import { assertSafeStandalonePermissionExecution, toContractPermissionMode, validateStandalonePermissionConfig } from "./standalone-permission.js";
import { hostInstructionsDigest } from "./answer-delivery-prompt.js";
import { readStandaloneCliIdentity } from "./standalone-installation.js";
import { assertStandalonePlanMode, readStandalonePlanReview, type StandalonePlanReview } from "./standalone-plan.js";
import { standaloneTimeout } from "./standalone-timeout.js";
import { standaloneSessionInstructions } from "./standalone-profile-prompt.js";
import { readStandaloneSettings, saveStandaloneMemory, standaloneMemoryReceipt, type StandaloneMemory } from "./standalone-memory.js";
import { MAKER_MEMORY_PROVIDER_ID, MAKER_MEMORY_TOOLS } from "./maker-memory.js";
import { createInternalServer } from "./server.js";

export { standaloneTimeout };

const usage = "joko-orchestrator run-task --profile <profile.json> [--backend <id>] [--model <id>] [--bundle-dir <directory>] [--task <text> | --turns-file <turns.json>] [--working-dir <directory>] [--output-dir <new-directory>] [--eval-manifest <file> --cell-id <id> [--retry-from <result.json>]] [--timeout-owner headless|external] [--timeout-ms N] [--trust-workspace]";
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const stoppedRunStates = new Set([contract.RunState.SUCCEEDED, contract.RunState.FAILED, contract.RunState.ABORTED, contract.RunState.CANCELLED]);
const maxTraceEvents = 2_048;

interface StandaloneRunReceipt extends StandaloneResponseOwner {
  queueItemId?: string;
  planReview?: StandalonePlanReview;
  state: string;
  usage?: JsonValue;
  errorCode?: string;
}

export type StandaloneFailureStage = "mcp-startup" | "session-setup" | "session-start" | "runtime";

interface StandaloneTurn extends StandaloneRunReceipt {
  sourceState?: string;
  continuations?: StandaloneRunReceipt[];
}

export function standaloneTrialUsage(turns: readonly StandaloneTurn[], status: string) {
  return standaloneRunUsage(turns.flatMap(turn => [turn, ...turn.continuations ?? []]), status);
}

export interface StandaloneFailureSettlementInput {
  readonly stage: StandaloneFailureStage;
  readonly error: unknown;
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  readonly encode: (value: unknown) => string;
  readonly cli: Awaited<ReturnType<typeof readStandaloneCliIdentity>>;
  readonly sessionId?: string | null;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly wireModelId?: string | undefined;
  readonly turnStallMs: number | null;
  readonly configuredRoute?: ReturnType<typeof standaloneConfiguredRoute> | undefined;
  readonly modelIdentity?: ReturnType<typeof standaloneNativeIdentity> | undefined;
  readonly workspace?: { readonly workspaceId: string; readonly targetId: string; readonly trusted: boolean; readonly treeSnapshot: "unobserved" } | undefined;
  readonly profileDerivation?: StandaloneProfileDerivation | undefined;
  readonly trialReceipt?: (ReturnType<typeof standaloneRetryLineage> & { trialInputDigest: string; frozenTurns: FrozenStandaloneTurn[] }) | undefined;
  readonly systemPromptDigest?: string | undefined;
  readonly memory?: ReturnType<typeof standaloneMemoryReceipt> | undefined;
  readonly compaction?: Awaited<ReturnType<typeof applyStandaloneCompaction>> | undefined;
  readonly throughputCap?: StandaloneThroughputCap | undefined;
  readonly permissionMode?: StandalonePermissionMode | undefined;
  readonly containerSandbox?: boolean | undefined;
  readonly planMode?: boolean | undefined;
  readonly mcpServers?: Awaited<ReturnType<typeof provisionStandaloneMcp>>["receipts"] | undefined;
  readonly piProjectSkills?: (ReturnType<typeof standaloneProjectSkillReceipt> & { roots?: readonly string[] }) | undefined;
  readonly effortId?: string | undefined;
  readonly externalReward?: number | undefined;
  readonly turns?: readonly StandaloneTurn[];
  readonly tracePrefix?: string;
  readonly traceTruncated?: boolean;
}

export function buildStandaloneFailureSettlement(input: StandaloneFailureSettlementInput) {
  const status = input.signal.aborted ? "interrupted" : "failed";
  const rawMessage = input.error instanceof Error ? input.error.message : String(input.error);
  const errorMessage = input.redact(rawMessage);
  const turns = [...(input.turns ?? [])];
  const usage = standaloneTrialUsage(turns, status);
  const grading = status === "interrupted"
    ? standaloneGradedOutcome(status, undefined, input.signal.reason, input.externalReward)
    : {
        resultClass: "ERRORED_INFRA" as const,
        ...(input.externalReward === undefined
          ? {}
          : { reward: input.externalReward, grading: { source: "external" as const, reward: input.externalReward } })
      };
  const failureTraceLine = input.encode({
    type: "standalone.failure",
    stage: input.stage,
    status,
    error: errorMessage,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    timestamp: new Date().toISOString()
  });
  const prefix = input.tracePrefix ?? "";
  const trace = prefix
    ? `${prefix}${prefix.endsWith("\n") ? "" : "\n"}${failureTraceLine}\n`
    : `${failureTraceLine}\n`;
  return {
    result: {
      version: 1 as const,
      cli: input.cli,
      status,
      failureStage: input.stage,
      error: errorMessage,
      sessionId: input.sessionId ?? null,
      backendId: input.backendId,
      providerId: input.providerId,
      modelId: input.modelId,
      hostInstructionsDigest,
      turnStallMs: input.turnStallMs,
      ...(input.configuredRoute && { configuredRoute: input.configuredRoute }),
      ...(input.modelIdentity && { modelIdentity: input.modelIdentity }),
      ...(input.workspace && { workspace: input.workspace }),
      ...(input.wireModelId && input.wireModelId !== input.modelId && { wireModelId: input.wireModelId }),
      ...(input.profileDerivation && { profileDerivation: input.profileDerivation }),
      ...usage,
      ...grading,
      ...input.trialReceipt,
      ...(input.systemPromptDigest && { systemPromptDigest: input.systemPromptDigest }),
      ...(input.memory && { memory: input.memory }),
      ...(input.compaction && { compaction: input.compaction }),
      ...(input.throughputCap && { throughputCap: input.throughputCap }),
      ...((input.permissionMode !== undefined || input.planMode !== undefined) && { permissionMode: input.permissionMode ?? "ask" }),
      ...(input.containerSandbox !== undefined && { containerSandbox: input.containerSandbox }),
      ...(input.planMode !== undefined && { planMode: input.planMode }),
      ...(input.mcpServers && { mcpServers: input.mcpServers }),
      ...(input.piProjectSkills && { piProjectSkills: input.piProjectSkills }),
      ...(input.effortId ? { effortId: input.effortId } : {}),
      traceTruncated: input.traceTruncated ?? false,
      turns
    },
    trace
  };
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

/** Bound the caller's wait, keeping the original shutdown promise available
 * so a tardy runtime can finish releasing its private files. */
export async function waitForStandaloneClose(closing: Promise<void>): Promise<boolean> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closing.then(() => true),
      new Promise<false>(resolve => { deadline = setTimeout(() => resolve(false), 5_000); })
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

export async function runStandaloneTask(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, backend: { type: "string" }, model: { type: "string" }, task: { type: "string" }, "working-dir": { type: "string" },
    "bundle-dir": { type: "string" },
    "turns-file": { type: "string" }, "output-dir": { type: "string" }, "eval-manifest": { type: "string" }, "cell-id": { type: "string" }, "retry-from": { type: "string" },
    "timeout-owner": { type: "string" }, "timeout-ms": { type: "string" }, "trust-workspace": { type: "boolean" }, interactive: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write(`${usage}\nLinux x64. Supply a single task with --task or JOKO_STANDALONE_TASK, or load a sequence from --turns-file. The working directory defaults to the current directory and output to ./results. A profile with multiple chat models can save a default for each Backend. Use --model to select another declared model. Configure a Pi, Codex or Claude Code runtime and supply its API key by environment. Turns accept text strings or {text, attachments: [{type: "file" | "image", path}]} with workspace-relative paths. Generate a profile with --features attachments,projectContext to enable either feature. Project context reads .joko/project-knowledge/TOC.md in a trusted workspace. Each turn has a 30-minute default deadline.\n`);
    process.stdout.write("Each result includes elapsed time, token counts and USD cost from its native Runs. Unknown costs are null. The result identifies estimated costs and confirmed failures. A successful task remains ungraded until a score is supplied.\n");
    process.stdout.write("For an evaluation cell, supply its frozen manifest and cell ID from the plan. A completed trial or a confirmed agent failure exits zero so the supervisor can grade its result. Infrastructure and unconfirmed outcomes exit nonzero. Supply an external score from 0 to 1 with JOKO_STANDALONE_REWARD, or add the grader's reward to an ungraded result before passing the array to joko-eval report.\n");
    process.stdout.write("To replace an infrastructure failure, pass --retry-from with the original result, the same frozen inputs and a new output directory. Include both attempt receipts when reporting the scored replacement.\n");
    process.stdout.write("The trial receipt records the native Session's workspace and target IDs, turn text digests, and workspace-relative attachment digests. The caller supplies the working tree for each execution.\n");
    process.stdout.write("The result identifies models and request IDs reported by the original native turns. An operator can assert a model or upstream Provider with JOKO_STANDALONE_ACTUAL_MODEL or JOKO_STANDALONE_UPSTREAM_PROVIDER. The result records the source of each claim.\n");
    process.stdout.write("For a declared Pi model route, use its experiment modelId in --model and evaluation cells. The result records the exact wireModelId confirmed by the native Session.\n");
    process.stdout.write("Enable piProjectSkills and pass --trust-workspace to approve project Skill revisions. Set piProjectSkillRoots in the Pi deployment to select directories in a Git checkout. The default directories are .pi/skills and .agents/skills in the working directory.\n");
    process.stdout.write("Set planMode to true in a Codex or Claude Code deployment to start a native planning Session with ASK permissions. A pending review appears in result.json with status action-required and ends the sequence of turns.\n");
    process.stdout.write("Declared Streamable HTTP MCP services use this task's private credentials. An interactive terminal can allow or deny an individual MCP permission request. Use --interactive to read that decision from stdin with prompts on stderr. Unattended requests return action-required.\n");
    return 0;
  }
  requireStandalonePlatform();
  const { profile: profileFile, "working-dir": workdir = process.cwd(), "turns-file": turnsFile, "output-dir": output = "./results" } = values;
  const task = values.task ?? process.env.JOKO_STANDALONE_TASK;
  if (!profileFile || (!turnsFile && task === undefined)) throw new Error(usage);
  const timeout = standaloneTimeout(values["timeout-owner"], values["timeout-ms"]);
  const operatorIdentity = standaloneOperatorIdentity(process.env);
  const externalReward = standaloneExternalReward(process.env.JOKO_STANDALONE_REWARD);
  const trial = await frozenTrial(values["eval-manifest"], values["cell-id"], values["retry-from"]);
  if (trial && values.model !== undefined && values.model !== trial.cell.modelId) throw new Error("The selected model differs from the frozen trial model.");
  const requestedModel = values.model ?? trial?.cell.modelId;
  const workspace = await realpath(workdir);
  if (!(await stat(workspace)).isDirectory()) throw new Error("Choose an existing working directory.");
  const { profile, backendId, selectedModelId, wireModelId, profileDigest, profileLockDigest, features, mcpServers = [], expectedAgentVersion, compaction, throughputCap, permissionMode, containerSandbox, unsafeAllowUnsandboxedBypass, planMode, systemPrompt, memory, profileDerivation }
    = await readStandaloneProfile(profileFile, requestedModel, `cred_${randomUUID()}`, values.backend, values["bundle-dir"]);
  const model = requireStandaloneSelectedModel(wireModelId);
  const piModelRoute = selectedModelId && selectedModelId !== model ? { modelId: selectedModelId, wireModelId: model } : undefined;
  const turns = readStandaloneTurns(turnsFile === undefined ? JSON.stringify([task]) : await readTaskInput(turnsFile), features.inputPolicy);
  if (features.projectContext && !values["trust-workspace"]) throw new Error("Project context requires --trust-workspace.");
  if (features.piProjectSkills && !values["trust-workspace"]) throw new Error("Project Pi skills require --trust-workspace.");
  const effectivePermissionMode = validateStandalonePermissionConfig({ backendId, permissionMode, planMode, containerSandbox, unsafeAllowUnsandboxedBypass });
  assertSafeStandalonePermissionExecution({
    permissionMode: effectivePermissionMode,
    containerSandbox,
    unsafeAllowUnsandboxedBypass,
    trustWorkspace: values["trust-workspace"] === true
  });
  const key = standaloneApiKey(profile);
  const bindings = standaloneMcpBindings(mcpServers, process.env);
  const sensitive = [...new Set([...(key === undefined ? [] : [key]), ...bindings.flatMap(server => server.headers.flatMap(binding => [binding.value, binding.raw]))])].sort((a, b) => b.length - a.length);
  const redactValues = (value: string) => sensitive.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
  const { executable: nativeExecutable, agentPackage, agentVersion } = await verifyStandaloneRuntime(backendId, expectedAgentVersion);
  const redact = (value: string) => redactSecrets(redactValues(value));
  const encode = (value: unknown, indentation?: number) => redactSecrets(JSON.stringify(value,
    (_name, item: unknown) => typeof item === "string" ? redactValues(item) : item, indentation));

  let outputDirectory: FileHandle | undefined;
  const stop = new AbortController();
  const sigint = () => stop.abort("SIGINT"), sigterm = () => stop.abort("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  let dataDirectory: string | undefined;
  let dataIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  let application: OrchestratorApplication | undefined;
  let internal: Awaited<ReturnType<typeof createInternalServer>> | undefined;
  let privateBridge: Awaited<ReturnType<typeof bindPrivateBridge>> | undefined;
  let mcp: Awaited<ReturnType<typeof provisionStandaloneMcp>> | undefined;
  const started = performance.now();
  try {
    dataDirectory = await mkdtemp(join(await realpath(tmpdir()), "joko-task-run-"));
    dataIdentity = await lstat(dataDirectory);
    const runtimeHome = join(dataDirectory, "native-home");
    await mkdir(join(runtimeHome, ".codex"), { recursive: true, mode: 0o700 });
    const bridge = await bindPrivateBridge();
    privateBridge = bridge;
    const config = loadConfig({ JOKO_HOST: "127.0.0.1", JOKO_PORT: "1", JOKO_INTERNAL_PORT: String(bridge.port),
      JOKO_ALLOW_INSECURE_LOOPBACK: "1", JOKO_DATA_DIR: dataDirectory, JOKO_WORKSPACE_ROOT: workspace, JOKO_WORKSPACE_ID: "standalone-task-workspace",
      ...(backendId === "codex" ? { JOKO_CODEX_EXECUTABLE: nativeExecutable } : {}),
      ...(backendId === "claude-code" ? { JOKO_CLAUDE_CODE_EXECUTABLE: nativeExecutable } : {}),
      JOKO_WORKSPACE_TRUSTED: values["trust-workspace"] ? "1" : "0", JOKO_LAN_DISCOVERY: "0", JOKO_VOICE_DICTIONARY_LAN_DISCOVERY: "0", JOKO_BROWSER_ENABLED: "0" });
    application = await createOrchestratorApplication(config, { standaloneRuntimeHome: runtimeHome, standaloneRunSilenceTimeoutMs: timeout.turnStallMs ?? 0,
      agentImportSources: { home: runtimeHome, environment: {} },
      mcpClientFactory: standaloneMcpFactory(backendId, mcpServers),
      standaloneMcpChildEnvironment: standaloneMcpChildEnvironment(bindings, backendId),
      standaloneMcpServerTimeouts: standaloneCodexMcpTimeouts(backendId, mcpServers) });
    stop.signal.throwIfAborted();
    const supportsImages = profile.runtimes[0]!.models.find(candidate => candidate.modelId === model)!.inputModalities.includes(contract.ModelInputModality.IMAGE);
    const maximumBytes = Math.min(application.artifacts.maximumBlobBytes, features.inputPolicy.maxFileBytes);
    const observed = await inspectStandaloneTurns(application.workspaces, config.workspace.id, turns, maximumBytes, supportsImages, stop.signal);
    const { prompt, ...projectContext } = await standaloneProjectContext(application.workspaces, config.workspace, features.projectContext, stop.signal);
    const instructions = standaloneSessionInstructions(systemPrompt, prompt);
    let handleRequest: RequestListener | undefined;
    internal = await createInternalServer(application, handler => {
      handleRequest = handler;
      return bridge.server;
    });
    internal.log.level = "silent";
    await internal.ready();
    if (!handleRequest) throw new Error("The private loopback bridge did not register its routes.");
    bridge.serve(handleRequest);
    const targetId = backendId === "pi" ? config.workspace.id : config.workspace.id + ":" + backendId;
    const connection = connectStandaloneTask(application, stop.signal);
    const openOutput = async () => {
      if (!outputDirectory) outputDirectory = await createOutputDirectory(output);
    };
    const writeArtifacts = async (outcome: { result: Record<string, unknown> & { status: string; sessionId: string | null; resultClass?: string }; trace: string }) => {
      if (!outputDirectory) throw new Error("The private trial output was not opened.");
      const directory = `/proc/self/fd/${outputDirectory.fd}`;
      await writeFile(join(directory, "trace.jsonl"), outcome.trace, { flag: "wx", mode: 0o600 });
      const result = encode({ ...(trial && { ...trial.cell, trialAttemptId: outcome.result.sessionId ?? `early_${randomUUID()}` }), ...outcome.result,
        durationMs: Math.round(performance.now() - started), profileDigest, agentPackage, agentVersion, projectContext, inputPolicy: features.inputPolicy,
        ...(profileLockDigest !== undefined && { profileLockDigest }),
        timeoutOwner: timeout.timeoutOwner, timeoutMs: timeout.timeoutMs,
        ...(outcome.result.status === "interrupted" ? { terminationSignal: stop.signal.reason } : {}) }, 2) + "\n";
      await writeFile(join(directory, "result.json"), result, { flag: "wx", mode: 0o600 });
      process.stdout.write(result);
      return outcome.result.status === "completed" || (trial && outcome.result.resultClass === "FAILED_AGENT") ? 0 : 1;
    };
    if (bindings.length) {
      await openOutput();
      try {
        mcp = await provisionStandaloneMcp(connection, bindings, backendId);
      } catch (error) {
        const cli = await readStandaloneCliIdentity();
        const configuredRoute = standaloneConfiguredRoute(providerEntryFromProto(profile).runtimes[0]!, model);
        const settled = buildStandaloneFailureSettlement({
          stage: "mcp-startup",
          error,
          signal: stop.signal,
          redact,
          encode,
          cli,
          sessionId: null,
          backendId,
          providerId: profile.providerId,
          modelId: piModelRoute?.modelId ?? model,
          wireModelId: piModelRoute?.wireModelId,
          turnStallMs: timeout.turnStallMs ?? null,
          configuredRoute,
          profileDerivation: publicProfileDerivation(profileDerivation, redact),
          systemPromptDigest: instructions.systemPromptDigest,
          throughputCap,
          permissionMode: effectivePermissionMode,
          containerSandbox,
          planMode,
          externalReward
        });
        return await writeArtifacts(settled);
      }
    }
    const askMcp = values.interactive || (process.stdin.isTTY && process.stderr.isTTY) ? terminalMcpPrompt : undefined;
    const outcome = await executeStandaloneTask(application, targetId, profile, model, key, { turns: observed, maximumBytes, ...instructions, piProjectSkills: features.piProjectSkills === true,
      piProjectSkillRoots: features.piProjectSkillRoots,
      trial, profileDigest, profileLockDigest, piModelRoute, profileDerivation: publicProfileDerivation(profileDerivation, redact), projectContext, agentVersion, operatorIdentity, mcp, askMcp, redact, compaction, throughputCap, permissionMode, containerSandbox, unsafeAllowUnsandboxedBypass, planMode, memory, externalReward,
      openOutput }, timeout.timeoutMs, stop.signal, encode, connection);
    return await writeArtifacts(outcome);
  } catch (error) {
    const detail = redact(error instanceof Error ? error.message : String(error));
    throw new Error(stop.signal.aborted ? `The standalone task was interrupted. ${detail}` : detail);
  } finally {
    const cleanup = async (label: string, action: () => unknown) => {
      try { await action(); }
      catch {
        try { process.stderr.write(`Standalone task could not clean up ${label}.\n`); } catch { /* The output channel is optional during shutdown. */ }
      }
    };
    try {
      await cleanup("MCP registrations", () => mcp?.close());
      const closing = cleanup("the task service", () => application?.close());
      const closed = await waitForStandaloneClose(closing);
      if (!closed) {
        try { process.stderr.write("Standalone task service shutdown is still pending after five seconds.\n"); } catch { /* Optional channel. */ }
      }
      await cleanup("the internal server", () => internal?.close());
      await cleanup("the loopback bridge", () => privateBridge?.close());
      await cleanup("the result directory handle", () => outputDirectory?.close());
      const releaseDirectory = () => cleanup("the private runtime directory", async () => {
        if (dataDirectory === undefined || dataIdentity === undefined) return;
        const current = await lstat(dataDirectory).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        });
        if (current?.isDirectory() && current.dev === dataIdentity.dev && current.ino === dataIdentity.ino) {
          // Native helpers can finish writing their private cache just after the app-server exits.
          await rm(dataDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
        }
      });
      if (closed) await releaseDirectory();
      else void closing.then(releaseDirectory);
    } finally {
      process.off("SIGINT", sigint);
      process.off("SIGTERM", sigterm);
    }
  }
}

export async function executeStandaloneTask(application: OrchestratorApplication, targetId: string, profile: contract.ProviderConfiguration, modelId: string, key: string | undefined,
  input: { turns: Awaited<ReturnType<typeof inspectStandaloneTurns>>; maximumBytes: number; prompt: string | undefined; piProjectSkills: boolean;
    piProjectSkillRoots?: readonly string[] | undefined;
    systemPromptDigest?: string;
    profileDerivation?: StandaloneProfileDerivation | undefined;
    piModelRoute?: StandalonePiModelRoute | undefined;
    memory?: StandaloneMemory | undefined;
    permissionMode?: StandalonePermissionMode | undefined;
    containerSandbox?: boolean | undefined;
    unsafeAllowUnsandboxedBypass?: boolean | undefined;
    planMode?: boolean | undefined;
    externalReward?: number | undefined;
    trial: Awaited<ReturnType<typeof frozenTrial>>; profileDigest: string; profileLockDigest?: string; projectContext: { status: string; digest?: string };
    agentVersion: string; operatorIdentity?: ReturnType<typeof standaloneOperatorIdentity>; openOutput: () => Promise<void>; compaction?: StandaloneCompaction; throughputCap?: StandaloneThroughputCap;
    mcp?: Awaited<ReturnType<typeof provisionStandaloneMcp>>; askMcp?: StandaloneMcpPrompt; redact?: (text: string) => string },
  timeout: number | null, signal: AbortSignal, encode: (value: unknown) => string, connection = connectStandaloneTask(application, signal)) {
  const { transport, options, submit } = connection;
  const sessions = createClient(contract.SessionService, transport), runs = createClient(contract.RunService, transport);
  const workspace = createClient(contract.WorkspaceService, transport);
  const cli = await readStandaloneCliIdentity();
  const turnStallMs = application.sessionHost.runSilenceTimeoutMs || null;
  const runtime = profile.runtimes[0]!, backendId = runtime.backendId;
  const piModelRoute = input.piModelRoute, requestedModelId = piModelRoute?.modelId ?? modelId;
  if ((piModelRoute && (backendId !== "pi" || piModelRoute.wireModelId !== modelId))
    || (input.trial && input.trial.cell.modelId !== requestedModelId)) throw new Error("The requested trial model differs from its declared native route.");
  assertStandalonePlanMode(backendId, input.planMode);
  const effectivePermissionMode = validateStandalonePermissionConfig({
    backendId,
    permissionMode: input.permissionMode,
    planMode: input.planMode,
    containerSandbox: input.containerSandbox,
    unsafeAllowUnsandboxedBypass: input.unsafeAllowUnsandboxedBypass
  });
  const expectedContractPermissionMode = toContractPermissionMode(effectivePermissionMode);
  if (runtime.keyless) {
    if (backendId !== "pi" || key !== undefined || runtime.credentialReferenceId || runtime.apiKeyEnvironment || runtime.headers.length || runtime.authHeader) {
      throw new Error("A standalone keyless Pi Provider cannot receive an inference credential.");
    }
  } else {
    if (!key || !runtime.credentialReferenceId) throw new Error("The standalone inference credential is missing.");
    await connection.installCredential(profile.providerId, runtime.credentialReferenceId, "Standalone task API key", contract.CredentialKind.API_KEY, key);
  }
  await submit({ payload: { case: "upsertProvider", value: { provider: profile } } });
  if (input.memory) await saveStandaloneMemory(input.memory, backendId, connection);
  const settingsService = createClient(contract.SettingsService, transport);
  const settings = await readStandaloneSettings(async readSignal => (await settingsService.getSettings({}, { ...options, signal: readSignal })).settings,
    signal, input.memory ? backendId : undefined);
  const memory = input.memory && standaloneMemoryReceipt(input.memory, backendId, settings?.memory);
  const savedProvider = settings?.providers.find(provider => provider.providerId === profile.providerId);
  const savedRuntime = savedProvider && providerEntryFromProto(savedProvider).runtimes.find(candidate => candidate.backendId === backendId);
  if (!savedRuntime) throw new Error("The standalone Provider was not confirmed for the selected Backend.");
  const configuredRoute = standaloneConfiguredRoute(savedRuntime, modelId);
  const { target } = await createClient(contract.TargetService, transport).getTarget({ targetId }, { ...options, signal });
  if (!target || target.backendId !== backendId || target.targetId !== targetId || target.location?.kind.case !== "serviceNode"
    || target.workspaceId !== application.config.workspace.id) throw new Error("The native target does not belong to the selected standalone workspace.");
  const registered = application.workspaces.listRegistrations().find(item => item.id === target.workspaceId);
  if (!registered || registered.remote || registered.root !== await realpath(application.config.workspace.root)) {
    throw new Error("The registered workspace does not match the selected working directory.");
  }
  assertSafeStandalonePermissionExecution({
    permissionMode: effectivePermissionMode,
    containerSandbox: input.containerSandbox,
    unsafeAllowUnsandboxedBypass: input.unsafeAllowUnsandboxedBypass,
    trustWorkspace: registered.trusted
  });
  const workspaceReceipt = { workspaceId: registered.id, targetId: target.targetId, trusted: registered.trusted, treeSnapshot: "unobserved" } as const;
  const projectSkills = input.piProjectSkills ? await approveStandaloneProjectSkills(application.piResources, targetId, submit, input.piProjectSkillRoots) : undefined;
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
    const trialInputDigest = createHash("sha256").update(JSON.stringify({ turns: identities, projectContext: input.projectContext, systemPromptDigest: input.systemPromptDigest, memory,
      projectSkills: projectSkills?.map(({ name, discoveredRevision }) => [name, discoveredRevision]).sort(),
      piProjectSkillRoots: input.piProjectSkills ? input.piProjectSkillRoots : undefined, agentVersion: input.agentVersion,
      workspaceTrusted: registered.trusted,
      ...(input.permissionMode !== undefined && { permissionMode: input.permissionMode }),
      ...(input.containerSandbox !== undefined && { containerSandbox: input.containerSandbox }),
      timeoutMs: timeout, mcpCatalogs: input.mcp?.receipts.map(server => [server.id, server.catalogSha256]) })).digest("hex");
    const lineage = standaloneRetryLineage(input.trial.previous, { ...input.trial.cell, profileDigest: input.profileDigest, profileLockDigest: input.profileLockDigest,
      profileDerivation: input.profileDerivation,
      wireModelId: piModelRoute?.wireModelId,
      trialInputDigest, hostInstructionsDigest, systemPromptDigest: input.systemPromptDigest, throughputCap: input.throughputCap,
      ...(input.permissionMode !== undefined && { permissionMode: input.permissionMode }),
      ...(input.containerSandbox !== undefined && { containerSandbox: input.containerSandbox }),
      planMode: input.planMode, turnStallMs, timeoutMs: timeout,
      cli, backendId, providerId: profile.providerId }, input.trial.infrastructureRetries);
    const frozenTurns = identities.map(({ text, attachments }) => ({ textSha256: createHash("sha256").update(text).digest("hex"), attachments }));
    trialReceipt = { trialInputDigest, frozenTurns, ...lineage };
  }
  const compaction = input.compaction ? await applyStandaloneCompaction(input.compaction, { backendId, providerId: profile.providerId, modelId }, connection, signal) : undefined;
  await input.openOutput();
  const redact = input.redact ?? redactSecrets;
  let stage: StandaloneFailureStage = "session-start";
  let createdSessionId: string | undefined;
  let confirmedScope: StandaloneSessionScope | undefined;
  let confirmedPlanMode: boolean | undefined;
  let observedEffort: string | undefined;
  let skillReceipt: ReturnType<typeof standaloneProjectSkillReceipt> | undefined;
  let stopDispatch: (() => Promise<void>) | undefined;
  const outcomes: StandaloneTurn[] = [];
  let activeDispatch: { runId: string; queueItemId: string } | undefined;
  try {
    const declaredEffort = runtime.models.find(model => model.modelId === modelId)?.defaultEffort;
    const effortId = declaredEffort ?? (backendId === "pi" ? "off" : undefined);
    const creation = randomUUID(), expectedSessionId = createSessionIdForOperation(creation);
    let confirmedGeneration: bigint | undefined;
    if (input.mcp) bindStandaloneMcp(application, connection, { sessionId: expectedSessionId, backendId, targetId, generation: () => confirmedGeneration }, input.mcp);
    const created = await submit({ payload: { case: "createSession", value: { backendId, targetId, displayName: "Standalone task",
      ...(input.prompt ? { appendSystemPrompt: input.prompt } : {}), permissionMode: expectedContractPermissionMode, planMode: input.planMode ?? false,
      model: { model: { providerId: profile.providerId, modelId }, ...(effortId === undefined ? {} : { effortId }) } } } }, signal, creation);
    if (created?.case !== "session" || !created.value.nativeBinding || created.value.sessionId !== expectedSessionId || created.value.targetId !== target.targetId
      || created.value.backendId !== backendId || created.value.location?.kind.case !== "serviceNode") throw new Error("The standalone task session could not be confirmed.");
    const selected = created.value.model?.model;
    if (selected?.providerId !== profile.providerId || selected.modelId !== modelId) throw new Error("The native Session did not confirm the selected Provider and model.");
    if (created.value.permissionMode !== expectedContractPermissionMode || created.value.planMode !== (input.planMode ?? false)) {
      throw new Error("The native Session did not confirm its standalone permission and Plan modes.");
    }
    observedEffort = created.value.model?.effortId;
    if (declaredEffort !== undefined && observedEffort !== declaredEffort) throw new Error("The native Session did not confirm the configured effort.");
    const { sessionId } = created.value;
    createdSessionId = sessionId;
    confirmedPlanMode = created.value.planMode;
    confirmedScope = { sessionId, backendId, targetId };
    stage = "runtime";
    confirmedGeneration = created.value.nativeBinding.runtimeGeneration;
    const promptTools = new Map(input.mcp?.tools);
    if (memory?.makerEnabled) {
      for (const { name } of MAKER_MEMORY_TOOLS) {
        promptTools.set(standaloneMcpToolName(backendId, MAKER_MEMORY_PROVIDER_ID, name), { serverId: MAKER_MEMORY_PROVIDER_ID, toolName: name });
      }
    }
    skillReceipt = projectSkills === undefined ? undefined : standaloneProjectSkillReceipt(projectSkills,
      (await sessions.listSessionResources({ sessionId }, { ...options, signal })).resources, sessionId, created.value.nativeBinding.runtimeGeneration);
    let status = "completed";
    let dispatchStopped = false;
    stopDispatch = async () => {
      if (dispatchStopped) return;
      const cleanup = AbortSignal.timeout(5_000);
      const { queueControl } = await createClient(contract.QueueService, transport).getQueueControl({ sessionId }, { ...options, signal: cleanup });
      if (!queueControl?.version?.revision || queueControl.sessionId !== sessionId) throw new Error("The stopped Session's queue could not be confirmed.");
      if (queueControl.dispatchState !== contract.QueueDispatchState.PAUSED) {
        await submit({ preconditions: [{ entity: { kind: contract.EntityKind.QUEUE_CONTROL, id: sessionId },
          expectedRevision: queueControl.version.revision, expectedGeneration: queueControl.version.generation }],
          payload: { case: "pauseQueue", value: { sessionId, reason: "Standalone execution ended." } } }, cleanup);
      }
      dispatchStopped = true;
    };
    for (const turn of input.turns) {
      if (signal.aborted) { status = "interrupted"; break; }
      const parts = frozenParts[outcomes.length] ?? await standaloneInputParts(workspace, application.config.workspace.id, turn, input.maximumBytes, { ...options, signal });
      const session = outcomes.length === 0 ? created.value : (await sessions.getSession({ sessionId }, { ...options, signal })).session;
      if (!session?.nativeBinding || session.sessionId !== sessionId || session.backendId !== backendId || session.targetId !== targetId) {
        throw new Error("The standalone Session no longer belongs to the selected Backend and target.");
      }
      if (outcomes.length && (session.model?.model?.providerId !== selected.providerId || session.model.model.modelId !== selected.modelId)) {
        throw new Error("The standalone Session's selected Provider or model changed before its next input.");
      }
      const receipt = await submit({ preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: session.nativeBinding.runtimeGeneration }],
        payload: { case: "sendInput", value: { sessionId, deliveryMode: contract.QueueDeliveryMode.PROMPT,
          input: { parts } } } });
      if (receipt?.case !== "queueItem") throw new Error("The standalone input receipt could not be confirmed.");
      activeDispatch = { runId: receipt.value.runId, queueItemId: receipt.value.queueItemId };
      const outcome = await waitForStandaloneTurn(sessionId, receipt.value, signal, timeout, {
        readRun: async (runId, wait) => (await runs.getRun({ runId }, { ...options, signal: wait })).run,
        readPlanReview: input.planMode ? (run, wait) => readStandalonePlanReview(connection, { sessionId, backendId, targetId }, run, wait) : undefined,
        resolvePermission: promptTools.size ? (run, wait) => resolveStandaloneMcpPermission(connection, { sessionId, backendId, targetId }, run,
          promptTools, input.askMcp, wait, redact) : undefined,
        continuation: runId => application.sessionHost.readAutomaticRunContinuation(sessionId, runId),
        stopDispatch,
        abortRun: async runId => { await submit({ payload: { case: "abortRun", value: { runId } } }, AbortSignal.timeout(5_000)); }
      });
      activeDispatch = undefined;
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
    if (status === "interrupted" || status === "timed-out") await stopDispatch();
    const scope = { sessionId, backendId, targetId };
    const { turns: results, traceTruncated, trace } = await exportStandaloneTimeline(scope, outcomes,
      beforeCursor => sessions.listSessionTimeline({ sessionId, limit: 64, beforeCursor }, options), encode);
    const modelIdentity = standaloneNativeIdentity(application.store, scope, outcomes, input.operatorIdentity);
    const last = results.at(-1), lastRun = last?.continuations?.at(-1) ?? last;
    const grading = standaloneGradedOutcome(status, lastRun?.errorCode, signal.reason, input.externalReward);
    return { result: { version: 1, cli, status, sessionId, backendId, providerId: selected.providerId, modelId: requestedModelId, hostInstructionsDigest, turnStallMs, configuredRoute, modelIdentity, workspace: workspaceReceipt,
      ...(piModelRoute && { wireModelId: selected.modelId }),
      ...(input.profileDerivation && { profileDerivation: input.profileDerivation }),
      ...standaloneTrialUsage(results, status), ...grading, ...trialReceipt,
      ...(input.systemPromptDigest && { systemPromptDigest: input.systemPromptDigest }),
      ...(memory && { memory }),
      ...(compaction && { compaction }),
      ...(input.throughputCap && { throughputCap: input.throughputCap }),
      ...((input.permissionMode !== undefined || input.planMode !== undefined) && { permissionMode: effectivePermissionMode }),
      ...(input.containerSandbox !== undefined && { containerSandbox: input.containerSandbox }),
      ...(input.planMode !== undefined && { planMode: created.value.planMode }),
      ...(input.mcp && { mcpServers: input.mcp.receipts }),
      ...(skillReceipt && { piProjectSkills: { ...skillReceipt, ...(input.piProjectSkillRoots && { roots: input.piProjectSkillRoots }) } }),
      ...(observedEffort ? { effortId: observedEffort } : {}), traceTruncated, turns: results }, trace };
  } catch (error) {
    if (stopDispatch) await stopDispatch().catch(() => undefined);
    const settledTurns: StandaloneTurn[] = [...outcomes];
    if (createdSessionId && activeDispatch && !settledTurns.some(turn => turn.runId === activeDispatch!.runId)) {
      const recovered = (() => {
        try {
          return standaloneRecoveredDispatch(createdSessionId, { runId: activeDispatch.runId }, application.store.getQueueItem(activeDispatch.queueItemId));
        } catch {
          return undefined;
        }
      })();
      settledTurns.push({
        runId: activeDispatch.runId,
        queueItemId: activeDispatch.queueItemId,
        state: "unconfirmed",
        ...(recovered ? { recoveredDispatch: recovered } : {})
      });
    }
    let exportedTurns: readonly StandaloneTurn[] = settledTurns;
    let tracePrefix = "";
    let traceTruncated = false;
    if (confirmedScope) {
      const recoverySignal = AbortSignal.timeout(5_000);
      const exported = await exportStandaloneTimeline(
        confirmedScope,
        settledTurns,
        beforeCursor => sessions.listSessionTimeline({ sessionId: confirmedScope!.sessionId, limit: 64, beforeCursor }, { ...options, signal: recoverySignal }),
        encode
      ).catch(() => undefined);
      if (exported) {
        exportedTurns = exported.turns;
        tracePrefix = exported.trace;
        traceTruncated = exported.traceTruncated;
      }
    }
    const modelIdentity = confirmedScope
      ? (() => {
          try {
            return standaloneNativeIdentity(application.store, confirmedScope, exportedTurns, input.operatorIdentity);
          } catch {
            return undefined;
          }
        })()
      : undefined;
    return buildStandaloneFailureSettlement({
      stage,
      error,
      signal,
      redact,
      encode,
      cli,
      sessionId: createdSessionId ?? null,
      backendId,
      providerId: profile.providerId,
      modelId: requestedModelId,
      wireModelId: piModelRoute?.wireModelId,
      turnStallMs,
      configuredRoute,
      modelIdentity,
      workspace: workspaceReceipt,
      profileDerivation: input.profileDerivation,
      trialReceipt,
      systemPromptDigest: input.systemPromptDigest,
      memory,
      compaction,
      throughputCap: input.throughputCap,
      permissionMode: input.permissionMode !== undefined || input.planMode !== undefined ? effectivePermissionMode : undefined,
      containerSandbox: input.containerSandbox,
      planMode: input.planMode !== undefined ? (confirmedPlanMode ?? input.planMode) : undefined,
      mcpServers: input.mcp?.receipts,
      piProjectSkills: skillReceipt ? { ...skillReceipt, ...(input.piProjectSkillRoots && { roots: input.piProjectSkillRoots }) } : undefined,
      effortId: observedEffort,
      externalReward: input.externalReward,
      turns: exportedTurns,
      tracePrefix,
      traceTruncated
    });
  }
}

export async function waitForStandaloneTurn(sessionId: string, original: { runId: string; queueItemId: string }, signal: AbortSignal, timeout: number | null,
  host: { readRun: (id: string, signal: AbortSignal) => Promise<contract.Run | undefined>;
    readPlanReview?: ((run: contract.Run, signal: AbortSignal) => Promise<StandalonePlanReview | undefined>) | undefined;
    resolvePermission?: (run: contract.Run, signal: AbortSignal) => Promise<boolean | undefined>;
    continuation: (id: string) => { pending: boolean; child?: { runId: string; id: string } };
    stopDispatch?: () => Promise<void>; abortRun: (id: string) => Promise<void> }): Promise<StandaloneTurn> {
  const wait = timeout === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const chain: StandaloneRunReceipt[] = [];
  let { runId, queueItemId } = original;
  let run: contract.Run | undefined;
  let planReview: StandalonePlanReview | undefined;
  let stoppedEarly = false;
  let state: string;
  const receipt = (state: string): StandaloneRunReceipt => ({ runId, queueItemId, state,
    ...(run?.activeAttemptId ? { attemptId: run.activeAttemptId } : {}),
    ...(planReview && { planReview }),
    ...(run?.usage ? { usage: toJson(contract.RunUsageSummarySchema, run.usage) } : {}),
    ...(run?.error?.code ? { errorCode: run.error.code } : {}) });
  try {
    for (;;) {
      wait.throwIfAborted();
      run = await host.readRun(runId, wait);
      if (!run || run.runId !== runId || run.sessionId !== sessionId) throw new Error("The standalone Run changed ownership.");
      // Codex can open the original plan review in the same transaction that finishes its Run.
      if (host.readPlanReview && (run.state === contract.RunState.RUNNING || run.state === contract.RunState.WAITING || run.state === contract.RunState.SUCCEEDED)) {
        planReview = await host.readPlanReview(run, wait);
        if (planReview) { state = "action-required"; break; }
      }
      // Some native runtimes keep their Run running while an original permission Interaction is open.
      const permission = run.state === contract.RunState.RUNNING || run.state === contract.RunState.WAITING ? await host.resolvePermission?.(run, wait) : undefined;
      if (permission === false) { state = "action-required"; break; }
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
      } else if (permission === true) {
        await delay(100, undefined, { signal: wait });
        continue;
      } else if (stoppedRunStates.has(run.state) || run.state === contract.RunState.DISPATCH_UNKNOWN || run.state === contract.RunState.WAITING) {
        state = run.state === contract.RunState.WAITING ? "action-required"
          : run.state === contract.RunState.DISPATCH_UNKNOWN ? "unconfirmed" : run.state === contract.RunState.ABORTED ? "aborted" : "failed";
        break;
      }
      await delay(100, undefined, { signal: wait });
    }
  } catch (error) {
    if (!wait.aborted) throw error;
    stoppedEarly = true;
    state = signal.aborted && wait.reason === signal.reason ? "interrupted" : "timed-out";
  } finally {
    try {
      if (stoppedEarly) await host.stopDispatch?.();
    } finally {
      if (!run || !stoppedRunStates.has(run.state)) await host.abortRun(runId).catch(() => undefined);
    }
  }
  if (stoppedEarly) {
    const cleanup = AbortSignal.timeout(5_000);
    while (!cleanup.aborted) {
      const settled = await host.readRun(runId, cleanup).catch(() => undefined);
      if (!settled || settled.runId !== runId || settled.sessionId !== sessionId) break;
      run = settled;
      if (stoppedRunStates.has(settled.state) || settled.state === contract.RunState.DISPATCH_UNKNOWN) break;
      await delay(50, undefined, { signal: cleanup }).catch(() => undefined);
    }
    if (run?.state === contract.RunState.FAILED && standaloneExecutionClass("failed", run.error?.code) === "ERRORED_INFRA") {
      state = "failed";
    }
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

async function bindPrivateBridge() {
  let serve: RequestListener | undefined;
  const server = createServer((request, response) => {
    if (serve) serve(request, response);
    else response.writeHead(503, { connection: "close" }).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const close = async () => {
    if (!server.listening) return;
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  };
  if (address === null || typeof address === "string") {
    await close();
    throw new Error("No private loopback port was available.");
  }
  return { server, port: address.port, serve(handler: RequestListener) { serve = handler; }, close };
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { ZodError } from "zod";
import { create, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { EntityVersionSchema, ModelInputModality, ProviderConfigurationSchema, ProviderKind, type ProviderConfiguration } from "@joko/contracts";
import { isManagedChatModel, PI_MANAGED_PROVIDER_SUPPORT, PUBLISHED_PI_LOCAL_CLI, PUBLISHED_PI_PACKAGE_NAME, PUBLISHED_PI_PACKAGE_ROOT, supportedPiThinkingLevels, validatePiManagedProvider } from "@joko/adapter-pi";
import { CODEX_APP_SERVER_VERSION, CODEX_MANAGED_PROVIDER_SUPPORT, codexManagedThinkingLevels } from "@joko/adapter-codex";
import { codexModelEfforts } from "./codex-model-effort.js";
import { CLAUDE_AGENT_SDK_CLI_VERSION, CLAUDE_AGENT_SDK_PACKAGE, CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, claudeManagedThinkingLevels, locateClaudeNativeRuntime } from "@joko/adapter-claude-code";
import { redactSecrets } from "@joko/core";
import { fileURLToPath } from "node:url";
import { isLoopbackHost } from "./config.js";
import { discoverCodexExecutable } from "./codex-executable.js";
import { assertProviderRuntimeFields, providerEntryFromProto } from "./connect-services.js";
import { validateProviderConfiguration, type ManagedProviderRuntimeInput } from "./credential-manager.js";
import { readStandaloneInputBytes, readTaskInput, requireStandalonePlatform, writeStandaloneJson } from "./standalone-files.js";
import { assertStandaloneProfileLock, freezeStandaloneProfileLock, readStandaloneProfileLock, type StandaloneProfileLockEvidence } from "./standalone-profile-lock.js";
import { readStandaloneProfilePrompt, rebaseStandalonePromptFile } from "./standalone-profile-prompt.js";
import { publicProfileDerivation, readProfileDerivation } from "./standalone-profile-derivation.js";
import { standaloneChatModel, standalonePiModelChoices } from "./standalone-pi-model-routes.js";
import { defaultStandaloneFeatures, selectStandaloneFeatures, standaloneBackendFeatures, standaloneDeployment, type StandaloneFeatures, type StandalonePermissionMode, type StandaloneThroughputCap } from "./standalone-deployment.js";
import { assertSafeStandaloneBypassPolicy, standalonePermissionMode, standaloneSecuritySummary, standaloneSupportedPermissionModes, validateStandalonePermissionConfig } from "./standalone-permission.js";
import { assertStandalonePlanMode } from "./standalone-plan.js";
import { standaloneTurnLimit } from "./standalone-input.js";
import { discoverStandaloneCatalog, standaloneMemoryConstraints, standaloneTransports } from "./standalone-catalog.js";
import { generateFromPackage } from "./standalone-generate.js";
import { hostInstructionsDigest } from "./answer-delivery-prompt.js";
import { standaloneCompactionThreshold, type StandaloneCompaction } from "./standalone-compaction.js";
import { standaloneMemorySelection } from "./standalone-memory.js";
import { normalizePiSkillRoots } from "./project-skill-roots.js";
import { readStandaloneCliIdentity, standaloneVersion } from "./standalone-installation.js";
import { readStandaloneMcpServers, standaloneMcpBindings, standaloneMcpProfileEvidence, type StandaloneMcpServer } from "./standalone-mcp-config.js";
import { standaloneDefaultTimeoutMs, standaloneTurnStallMs } from "./standalone-timeout.js";

export { standaloneDefaultTimeoutMs };

export function requireStandaloneSelectedModel(selected: string | undefined): string {
  if (!selected) throw new Error("Choose a chat model with --model when the selected Backend declares multiple models.");
  return selected;
}

/** Identify the configured route without disclosing private endpoint paths or credential bindings. */
export function standaloneConfiguredRoute(runtime: Pick<ManagedProviderRuntimeInput, "provider" | "requestPath">, modelId: string) {
  const model = runtime.provider.models.find(candidate => candidate.id === modelId);
  const baseUrl = model?.baseUrl ?? runtime.provider.baseUrl;
  const providerProtocol = model?.api ?? runtime.provider.api;
  if (!model || !baseUrl || !providerProtocol) throw new Error("The selected chat model has no configured inference route.");
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  return { providerProtocol, baseUrlSource: model.baseUrl ? "model" : "provider", baseUrlSha256: digest(new URL(baseUrl).href),
    ...(runtime.requestPath ? { requestPathSha256: digest(runtime.requestPath) } : {}) } as const;
}

function parseProfileDocument(document: string): JsonValue {
  try { return JSON.parse(document); }
  catch { throw new Error("The standalone profile or package manifest must contain valid JSON."); }
}

async function readProfileDocument(file: string): Promise<JsonValue> {
  return parseProfileDocument(await readTaskInput(file));
}

async function resolveStandaloneProfileFile(file: string, model?: string, credentialReferenceId = "", backend?: string,
  bundleDirectory?: string, lockedFileSha256?: string) {
  const raw = await readStandaloneInputBytes(file, dirname(file), { exactPath: true });
  const profileFileSha256 = createHash("sha256").update(raw).digest("hex");
  if (lockedFileSha256 !== undefined && lockedFileSha256 !== profileFileSha256) {
    throw new Error("The standalone profile file differs from profile.lock.json.");
  }
  const selected = resolveStandaloneProfile(parseProfileDocument(new TextDecoder("utf-8", { fatal: true }).decode(raw)), model, credentialReferenceId, backend);
  if (selected.expectedHostInstructionsDigest !== undefined && selected.expectedHostInstructionsDigest !== hostInstructionsDigest) {
    throw new Error("The installed host instructions differ from the digest pinned in the deployment profile.");
  }
  const systemPrompt = await readStandaloneProfilePrompt(file, selected.systemPromptFile, selected.expectedSystemPromptDigest, bundleDirectory);
  return { ...selected, systemPrompt, profileFileSha256 };
}

export async function readStandaloneProfile(file: string, model?: string, credentialReferenceId = "", backend?: string, bundleDirectory?: string) {
  const canonicalProfile = await realpath(file);
  const frozen = await readStandaloneProfileLock(canonicalProfile);
  const selected = await resolveStandaloneProfileFile(canonicalProfile, model, credentialReferenceId, backend, bundleDirectory, frozen?.lock.profileFileSha256);
  if (!frozen) return { ...selected, profileLockDigest: undefined };
  const evidence = await profileLockEvidence(selected);
  assertStandaloneProfileLock(frozen.lock, evidence);
  return { ...selected, expectedAgentVersion: frozen.lock.agentVersions[selected.backendId], profileLockDigest: frozen.profileLockDigest };
}

async function profileLockEvidence(selected: Awaited<ReturnType<typeof resolveStandaloneProfileFile>>): Promise<StandaloneProfileLockEvidence> {
  const agentVersions: StandaloneProfileLockEvidence["agentVersions"] = {};
  for (const id of selected.declaredBackends) {
    switch (id) {
      case "pi": agentVersions.pi = (await readPublishedPiVersion()); break;
      case "codex": agentVersions.codex = CODEX_APP_SERVER_VERSION; break;
      case "claude-code": agentVersions["claude-code"] = CLAUDE_AGENT_SDK_CLI_VERSION; break;
      default: throw new Error("A frozen standalone profile must declare only supported Backends.");
    }
  }
  if (selected.expectedAgentVersion !== undefined && selected.expectedAgentVersion !== agentVersions[selected.backendId]) {
    throw new Error("The selected Backend version differs from the supported runtime.");
  }
  return { providerId: selected.profile.providerId, profileFileSha256: selected.profileFileSha256,
    profileDigest: selected.profileDigest, systemPromptDigest: selected.systemPrompt?.digest ?? null,
    cli: await readStandaloneCliIdentity(), agentVersions, hostInstructionsDigest };
}

function resolveStandaloneProfile(document: JsonValue, model?: string, credentialReferenceId = "", backend?: string) {
  let input: ProviderConfiguration;
  let features: StandaloneFeatures = defaultStandaloneFeatures;
  let defaults: NonNullable<ReturnType<typeof standaloneDeployment.parse>["defaultModels"]> = [];
  let mcpServers: StandaloneMcpServer[] | undefined;
  let expectedAgentVersion: string | undefined;
  let expectedHostInstructionsDigest: string | undefined;
  let systemPromptFile: string | undefined, expectedSystemPromptDigest: string | undefined;
  let compaction: StandaloneCompaction | undefined;
  let throughputCap: StandaloneThroughputCap | undefined;
  let permissionMode: StandalonePermissionMode | undefined;
  let containerSandbox: boolean | undefined;
  let unsafeAllowUnsandboxedBypass: boolean | undefined;
  let planMode: boolean | undefined;
  let deployment: ReturnType<typeof standaloneDeployment.parse> | undefined;
  try {
    if (document && typeof document === "object" && Object.hasOwn(document, "schemaVersion")) {
      const settings = standaloneDeployment.parse(document);
      deployment = settings;
      input = fromJson(ProviderConfigurationSchema, settings.provider);
      expectedAgentVersion = settings.expectedAgentVersion;
      expectedHostInstructionsDigest = settings.expectedHostInstructionsDigest;
      systemPromptFile = settings.systemPromptFile;
      expectedSystemPromptDigest = settings.expectedSystemPromptDigest;
      compaction = settings.compaction;
      throughputCap = settings.throughputCap;
      permissionMode = settings.permissionMode;
      containerSandbox = settings.containerSandbox;
      unsafeAllowUnsandboxedBypass = settings.unsafeAllowUnsandboxedBypass;
      planMode = settings.planMode;
      defaults = settings.defaultModels ?? [];
      mcpServers = settings.mcpServers;
      features = { projectContext: settings.projectContext, inputPolicy: settings.inputPolicy, ...(settings.piProjectSkills ? { piProjectSkills: true } : {}),
        ...(settings.piProjectSkillRoots !== undefined && { piProjectSkillRoots: settings.piProjectSkillRoots }),
        makerMemory: settings.makerMemory, nativeMemory: settings.nativeMemory };
    } else {
      input = fromJson(ProviderConfigurationSchema, document);
    }
  } catch (error) {
    if (error instanceof ZodError && error.issues.some(issue => issue.path[0] === "makerMemory" || issue.path[0] === "nativeMemory")) {
      throw new Error("Declare makerMemory and nativeMemory as booleans in the deployment profile.");
    }
    throw new Error("Choose a valid v1 standalone deployment profile or ProviderConfiguration.");
  }
  const profileDerivation = readProfileDerivation(deployment?.parentProfile, deployment?.changedDimensions);
  if (expectedAgentVersion !== undefined && input.runtimes.length !== 1) throw new Error("A pinned agent version requires exactly one Backend in the deployment profile.");
  if (new Set(input.runtimes.map(runtime => runtime.backendId)).size !== input.runtimes.length) throw new Error("Duplicate Backend in provider profile.");
  const piModelRoutes = deployment?.piModelRoutes;
  const pi = input.runtimes.find(candidate => candidate.backendId === "pi");
  const piChoices = piModelRoutes?.length ? standalonePiModelChoices(pi?.models ?? [], piModelRoutes) : undefined;
  const invalidDefault = defaults.some(({ providerId, backendId, modelId }) => {
    if (providerId !== input.providerId) return true;
    if (backendId === "pi" && piChoices) return !piChoices.has(modelId);
    const runtime = input.runtimes.find(candidate => candidate.backendId === backendId);
    return !runtime?.models.some(model => model.modelId === modelId);
  });
  if (invalidDefault || new Set(defaults.map(route => route.backendId)).size !== defaults.length) {
    throw new Error("Each default model must belong to its own declared Backend and Provider.");
  }
  if (!backend && input.runtimes.length !== 1) throw new Error("Choose a runtime in the profile with --backend.");
  const runtime = backend === undefined ? input.runtimes[0] : input.runtimes.find(item => item.backendId === backend);
  const backendId = runtime?.backendId;
  if (!runtime || (backendId !== "pi" && backendId !== "codex" && backendId !== "claude-code")) throw new Error("Choose a declared Pi, Codex or Claude Code Backend.");
  if (mcpServers) readStandaloneMcpServers(mcpServers, backendId);
  if (compaction) standaloneCompactionThreshold(compaction, backendId);
  assertStandalonePlanMode(backendId, planMode);
  validateStandalonePermissionConfig({ backendId, permissionMode, planMode, containerSandbox, unsafeAllowUnsandboxedBypass });
  const memory = standaloneMemorySelection(features.makerMemory, features.nativeMemory, backendId);
  const defaultModelId = defaults.find(route => route.backendId === backendId)?.modelId;
  if ((features.piProjectSkills || features.piProjectSkillRoots !== undefined) && backendId !== "pi") throw new Error("Project Pi skills require the Pi Backend.");
  if (features.piProjectSkillRoots !== undefined) {
    features.piProjectSkillRoots = normalizePiSkillRoots(features.piProjectSkillRoots);
    if (features.piProjectSkills && !features.piProjectSkillRoots.length) throw new Error("Enable at least one project Skill root.");
  }
  const invalidModel = "Choose a provider profile with a supported chat model and a private API key environment name.";
  if (runtime.headers.length || runtime.credentialReferenceId) throw new Error(invalidModel);
  if (runtime.keyless) {
    if (backendId !== "pi" || runtime.apiKeyEnvironment || runtime.credentialOrigin || runtime.authHeader) {
      throw new Error("A standalone keyless Pi Provider cannot bind inference credentials or authentication headers.");
    }
  } else if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(runtime.apiKeyEnvironment)) throw new Error(invalidModel);
  let endpoint: URL;
  try { endpoint = new URL(runtime.endpoint); } catch { throw new Error("The profile endpoint must be a valid URL."); }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (runtime.credentialOrigin && runtime.credentialOrigin !== endpoint.origin)
    || (endpoint.protocol !== "https:" && (endpoint.protocol !== "http:" || !isLoopbackHost(endpoint.hostname)))) {
    throw new Error("The profile endpoint must use HTTPS or loopback HTTP, with credentials supplied by the environment.");
  }
  const profile = create(ProviderConfigurationSchema, { providerId: input.providerId, displayName: input.displayName,
    kind: runtime.keyless ? ProviderKind.LOCAL_KEYLESS : ProviderKind.API_KEY, enabled: true,
    version: create(EntityVersionSchema, { revision: { value: 0n } }),
    runtimes: [{ ...runtime, ...(runtime.keyless ? {} : { credentialReferenceId, credentialOrigin: endpoint.origin }) }] });
  let modelIds: string[], protocol: string, selectedModelId: string | undefined, wireModelId: string | undefined;
  let configuredRoute: ReturnType<typeof standaloneConfiguredRoute> | undefined;
  try {
    const entry = providerEntryFromProto(profile);
    const provider = entry.runtimes[0]!.provider;
    validateProviderConfiguration(entry);
    const support = backendId === "pi" ? PI_MANAGED_PROVIDER_SUPPORT : backendId === "codex" ? CODEX_MANAGED_PROVIDER_SUPPORT : CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT;
    if (!provider.api || !support.protocols.includes(provider.api)) throw new Error();
    assertProviderRuntimeFields(entry.runtimes[0]!, support);
    if (backendId === "pi") validatePiManagedProvider(provider);
    if (backendId === "codex") {
      for (const candidate of provider.models) {
        if (candidate.maxTokens !== undefined) throw new Error();
        const levels = codexManagedThinkingLevels(codexModelEfforts(candidate, provider.api,
          supportedPiThinkingLevels(candidate.reasoning, candidate.thinkingLevelMap)), candidate.thinkingLevelMap);
        if (candidate.defaultEffort !== undefined && !levels.includes(candidate.defaultEffort)) throw new Error();
      }
    }
    if (backendId === "claude-code") {
      for (const candidate of provider.models) {
        const levels = claudeManagedThinkingLevels(supportedPiThinkingLevels(candidate.reasoning, candidate.thinkingLevelMap), candidate.thinkingLevelMap ?? {});
        if (candidate.defaultEffort !== undefined && !levels.includes(candidate.defaultEffort)) throw new Error();
      }
    }
    const choices = backendId === "pi" ? piChoices : undefined;
    modelIds = choices ? [...choices.keys()] : provider.models.filter(isManagedChatModel).map(candidate => candidate.id);
    selectedModelId = model ?? defaultModelId ?? (modelIds.length === 1 ? modelIds[0] : undefined);
    wireModelId = selectedModelId && modelIds.includes(selectedModelId) ? choices?.get(selectedModelId) ?? selectedModelId : undefined;
    configuredRoute = wireModelId ? standaloneConfiguredRoute(entry.runtimes[0]!, wireModelId) : undefined;
    protocol = configuredRoute?.providerProtocol ?? provider.api;
  } catch {
    throw new Error("The declared Provider configuration or model metadata is invalid for the " + backendId + " runtime.");
  }
  if (!modelIds.length || model !== undefined && !modelIds.includes(model) || defaultModelId !== undefined && !modelIds.includes(defaultModelId)) throw new Error(invalidModel);
  if (modelIds.some(id => id === "*" || id === "latest")) throw new Error("The standalone profile requires exact chat model IDs.");
  const hash = createHash("sha256").update(toBinary(ProviderConfigurationSchema, input));
  if (deployment) hash.update("\0standalone-v1\0" + JSON.stringify(features));
  if (profileDerivation) hash.update("\0profile-derivation\0" + JSON.stringify(profileDerivation));
  if (piModelRoutes?.length) hash.update("\0pi-model-routes\0" + JSON.stringify(piModelRoutes));
  if (expectedAgentVersion !== undefined) hash.update("\0agent-version\0" + expectedAgentVersion);
  if (expectedHostInstructionsDigest !== undefined) hash.update("\0host-instructions\0" + expectedHostInstructionsDigest);
  if (systemPromptFile !== undefined) hash.update("\0system-prompt\0" + JSON.stringify({ systemPromptFile, expectedSystemPromptDigest }));
  if (compaction) hash.update("\0compaction\0" + JSON.stringify(compaction));
  if (throughputCap) hash.update("\0throughput-cap\0" + JSON.stringify(throughputCap));
  if (permissionMode !== undefined) hash.update("\0permission-mode\0" + permissionMode);
  if (containerSandbox !== undefined) hash.update("\0container-sandbox\0" + String(containerSandbox));
  if (unsafeAllowUnsandboxedBypass !== undefined) hash.update("\0unsafe-allow-unsandboxed-bypass\0" + String(unsafeAllowUnsandboxedBypass));
  if (planMode !== undefined) hash.update("\0plan-mode\0" + String(planMode));
  if (mcpServers?.length) hash.update("\0mcp-servers\0" + JSON.stringify(mcpServers));
  if (defaults.length) hash.update("\0default-models\0" + JSON.stringify(defaults.sort((a, b) => a.backendId.localeCompare(b.backendId))));
  return { profile, modelIds, defaultModelId, selectedModelId, wireModelId, declaredBackends: input.runtimes.map(runtime => runtime.backendId),
    piModelRoutes: backendId === "pi" ? piModelRoutes : undefined,
    configuredRoute, protocol, backendId, features, mcpServers, profileDerivation,
    expectedAgentVersion, expectedHostInstructionsDigest, systemPromptFile, expectedSystemPromptDigest, compaction, throughputCap,
    permissionMode, containerSandbox, unsafeAllowUnsandboxedBypass, planMode, memory, deployment: deployment !== undefined, profileDigest: hash.digest("hex") } as const;
}

export function standaloneApiKey(profile: ProviderConfiguration): string | undefined {
  if (profile.runtimes[0]!.keyless) return undefined;
  const key = process.env[profile.runtimes[0]!.apiKeyEnvironment];
  if (!key?.trim() || Buffer.byteLength(key) > 4096) throw new Error("The profile's API key environment value is unavailable or too large.");
  return key;
}

async function readPublishedPiVersion(): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(join(PUBLISHED_PI_PACKAGE_ROOT, "package.json"), "utf8"));
  if (typeof manifest !== "object" || manifest === null || !("name" in manifest) || manifest.name !== PUBLISHED_PI_PACKAGE_NAME
    || !("version" in manifest)) throw new Error("The published Pi package identity is invalid.");
  return standaloneVersion.parse(manifest.version);
}

async function verifyPublishedPiVersion(): Promise<string> {
  try {
    const version = await readPublishedPiVersion();
    const { stdout } = await promisify(execFile)(process.execPath, [PUBLISHED_PI_LOCAL_CLI, "--version"], {
      timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8", env: { PATH: process.env.PATH }, cwd: PUBLISHED_PI_PACKAGE_ROOT
    });
    if (stdout.trim() === version) return version;
  } catch { /* Runtime output may contain private local paths. */ }
  throw new Error("The installed Pi CLI did not report its published package version.");
}

export async function verifyStandaloneRuntime(backendId: string, expectedAgentVersion?: string) {
  const observed = await probeStandaloneRuntime(backendId);
  if (expectedAgentVersion !== undefined && expectedAgentVersion !== observed.agentVersion) {
    throw new Error("The native executable version differs from the version pinned in the deployment profile.");
  }
  return observed;
}

async function probeStandaloneRuntime(backendId: string): Promise<{ agentPackage: string; agentVersion: string; executable?: string }> {
  if (backendId === "pi") return { agentPackage: PUBLISHED_PI_PACKAGE_NAME, agentVersion: await verifyPublishedPiVersion() };
  if (backendId !== "codex" && backendId !== "claude-code") throw new Error("Unsupported standalone runtime.");
  const codex = backendId === "codex";
  try {
    let executable: string;
    if (codex) {
      const configured = discoverCodexExecutable();
      let candidate = configured;
      if (!candidate) {
        for (const directory of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
          const path = join(directory, "codex");
          try { await access(path, constants.X_OK); candidate = await realpath(path); break; }
          catch { /* Continue to the next installed CLI. */ }
        }
      }
      if (!candidate) throw new Error();
      executable = candidate;
    } else {
      const require = createRequire(fileURLToPath(import.meta.resolve("@joko/adapter-claude-code")));
      executable = (await locateClaudeNativeRuntime({ sdkEntry: await realpath(require.resolve(CLAUDE_AGENT_SDK_PACKAGE)) })).executable;
    }
    const { stdout } = await promisify(execFile)(executable, ["--version"], {
      timeout: 15_000, maxBuffer: 4096, encoding: "utf8", env: { PATH: process.env.PATH }
    });
    const agentVersion = codex ? CODEX_APP_SERVER_VERSION : CLAUDE_AGENT_SDK_CLI_VERSION;
    if ((codex ? stdout.trim() === "codex-cli " + agentVersion : stdout.trim().split(/\s+/u)[0] === agentVersion)) {
      return { agentPackage: codex ? "@openai/codex" : CLAUDE_AGENT_SDK_PACKAGE, agentVersion, executable };
    }
  } catch { /* Exclude binary output and private paths from the public diagnostic. */ }
  throw new Error("The " + backendId + " executable did not report the supported version.");
}

async function checkNewOutputDirectory(path: string): Promise<void> {
  const target = resolve(path);
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw new Error("Choose a new directory for the standalone result.");
  const parent = await open(await realpath(dirname(target)), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await access(`/proc/self/fd/${parent.fd}`, constants.W_OK | constants.X_OK); }
  finally { await parent.close(); }
}

type StandaloneProfileCommand = "profile" | "doctor" | "verify-agent" | "capabilities" | "compatibility-report";

export async function runStandaloneProfileCommand(command: StandaloneProfileCommand, args: string[]): Promise<void> {
  const doctor = command === "doctor" || command === "verify-agent";
  const validate = command === "profile";
  const freezeUsage = "joko-orchestrator profile freeze --profile <provider.json> [--backend <id>] [--bundle-dir <directory>]";
  const generationUsage = "joko-orchestrator profile generate --manifest <file> --backend <id> --output <profile.json> [--model <id> | --default-model <id>] [--effort <level>] [--permission-mode <ask|acceptEdits|auto|bypassPermissions>] [--features attachments,projectContext,piProjectSkills,makerMemory,nativeMemory]"
    + "\nOn a Provider profile, --default-model saves the selected chat model while keeping the Backend's other models available."
    + "\nA deployment can declare its parentProfile label and a nonempty changedDimensions list. They identify the operator's declared comparison."
    + '\nA Pi deployment can declare piModelRoutes with modelId (the experiment selection) and wireModelId (a chat model in its Pi Provider configuration).'
    + "\nDeployment profiles may declare systemPromptFile beside the profile or as an absolute path, and optionally expectedSystemPromptDigest (SHA-256). A bundle: resource requires --bundle-dir <directory>."
    + "\nChoose makerMemory or nativeMemory with --features. Deployment profiles require both booleans. Codex and Claude support one memory owner at a time. On Pi, nativeMemory controls compaction digests when Maker Memory is enabled. These settings belong to this task's private service."
    + '\nA Pi deployment can set piProjectSkillRoots, for example [".agents/skills","experiments/skills"]. Custom roots are relative to the Git checkout. Only SKILL.md packages inside the registered working directory can be approved. The .pi/skills and .agents/skills selectors use that working directory.'
    + '\nA deployment can declare permissionMode (ask, auto, bypassPermissions, and acceptEdits on Claude Code). Full-access bypassPermissions requires --trust-workspace and containerSandbox=true (or explicit unsafeAllowUnsandboxedBypass=true / JOKO_STANDALONE_ALLOW_UNSANDBOXED_BYPASS=1 in a controlled environment).'
    + '\nA Codex or Claude Code deployment can set planMode to true to start its native Session in Plan mode with the ASK permission policy.'
    + '\nPi, Codex and Claude Code deployment profiles can declare "compaction": { "enabled": true, "thresholdPct": 80 }. Use a percentage from 50 to 95. Pi requires whole percentages. A disabled override leaves the native threshold in effect.'
    + "\nUse --mcp-config <services.json> to bind explicit Streamable HTTP services to this task. Each entry declares id, transport http, url and optional bearerTokenEnvVar or headerEnvVars. Use dedicated credential variables. Keep system paths, the shell and runtime home variables available to the Backend."
    + "\nFor a standalone package manifest, supply --provider <id> [--provider-name <name>] --base-url <url> --api <protocol> --model <id>. Use --api-key-env-var <name> or declare a credential-free Pi Provider with --keyless. Custom Pi models also require --context-limit N --max-output-tokens N; Codex accepts --context-limit N and --effort (minimal|low|medium|high|xhigh) but does not support --max-output-tokens. A Codex openai-responses model can also declare max, ultra or persistent. On package input, --effort declares a reasoning model with that default. On an existing Provider, choose a level supported by its selected model.";
  if (validate && args[0] === "generate") {
    const option = { type: "string" } as const;
    const { values } = parseArgs({ args: args.slice(1), options: { manifest: option, backend: option, model: option, "default-model": option,
      features: option, effort: option, "permission-mode": option, output: option, provider: option, "provider-name": option, "base-url": option, api: option, "mcp-config": option, "bundle-dir": option,
      "api-key-env-var": option, keyless: { type: "boolean" }, "context-limit": option, "max-output-tokens": option, help: { type: "boolean" } } });
    if (values.help) { process.stdout.write(generationUsage + "\n"); return; }
    if (!values.manifest || !values.backend || !values.output) throw new Error(generationUsage);
    requireStandalonePlatform();
    const manifest = await readProfileDocument(values.manifest);
    const packaged = manifest !== null && typeof manifest === "object" && Object.hasOwn(manifest, "capabilityCatalog");
    if (values["default-model"] !== undefined && (packaged || values.model !== undefined)) throw new Error(generationUsage);
    if (!packaged && [values.provider, values["provider-name"], values["base-url"], values.api, values["api-key-env-var"], values.keyless, values["context-limit"],
      values["max-output-tokens"]].some(value => value !== undefined)) throw new Error("Route options require a standalone package manifest.");
    const input = packaged ? generateFromPackage(manifest, { ...values, backend: values.backend }) : manifest;
    const selected = resolveStandaloneProfile(input, values.model ?? values["default-model"], "", values.backend);
    await readStandaloneProfilePrompt(values.manifest, selected.systemPromptFile, selected.expectedSystemPromptDigest, values["bundle-dir"]);
    const systemPromptFile = rebaseStandalonePromptFile(selected.systemPromptFile, values.manifest, values.output);
    const mcpServers = values["mcp-config"] === undefined ? selected.mcpServers : readStandaloneMcpServers(await readProfileDocument(values["mcp-config"]), selected.backendId);
    const runtime = selected.profile.runtimes[0]!;
    if (values.model !== undefined) runtime.models = runtime.models.filter(candidate => candidate.modelId === selected.wireModelId);
    const piModelRoutes = selected.piModelRoutes?.filter(route => values.model === undefined || route.modelId === values.model);
    if (!packaged && values.effort !== undefined) {
      const modelId = selected.wireModelId;
      if (!modelId) throw new Error("Choose one chat model with --model before setting its effort.");
      runtime.models.find(candidate => candidate.modelId === modelId)!.defaultEffort = values.effort;
    }
    const provider = toJson(ProviderConfigurationSchema, selected.profile);
    if (!packaged && values.effort !== undefined) resolveStandaloneProfile(provider, selected.wireModelId, "", values.backend);
    const features = selectStandaloneFeatures(values.features, selected.features);
    standaloneMemorySelection(features.makerMemory, features.nativeMemory, selected.backendId);
    if (features.piProjectSkills && selected.backendId !== "pi") throw new Error("Project Pi skills require the Pi Backend.");
    if (features.piProjectSkills && features.piProjectSkillRoots?.length === 0) throw new Error("Enable at least one project Skill root.");
    const requestedPermissionMode = values["permission-mode"] === undefined
      ? selected.permissionMode
      : (() => {
          const parsed = standalonePermissionMode.safeParse(values["permission-mode"]);
          if (!parsed.success) throw new Error("Choose a supported --permission-mode: ask, acceptEdits, auto, bypassPermissions.");
          return parsed.data;
        })();
    validateStandalonePermissionConfig({
      backendId: selected.backendId,
      permissionMode: requestedPermissionMode,
      planMode: selected.planMode,
      containerSandbox: selected.containerSandbox,
      unsafeAllowUnsandboxedBypass: selected.unsafeAllowUnsandboxedBypass
    });
    const savedModelId = values["default-model"] ?? (values.model === undefined || values.model === selected.defaultModelId ? selected.defaultModelId : undefined);
    const defaultModels = savedModelId === undefined ? undefined : [{ backendId: selected.backendId, providerId: selected.profile.providerId, modelId: savedModelId }];
    await mkdir(dirname(resolve(values.output)), { recursive: true, mode: 0o700 });
    await writeStandaloneJson(values.output, selected.deployment || values.features !== undefined || defaultModels || mcpServers || requestedPermissionMode !== undefined
      ? { schemaVersion: 1, provider, ...features, defaultModels, ...(piModelRoutes?.length && { piModelRoutes }), mcpServers, expectedAgentVersion: selected.expectedAgentVersion,
        parentProfile: selected.profileDerivation?.parentProfile, changedDimensions: selected.profileDerivation?.changedDimensions,
        expectedHostInstructionsDigest: selected.expectedHostInstructionsDigest, systemPromptFile, expectedSystemPromptDigest: selected.expectedSystemPromptDigest,
        compaction: selected.compaction, throughputCap: selected.throughputCap,
        ...(requestedPermissionMode !== undefined && { permissionMode: requestedPermissionMode }),
        ...(selected.containerSandbox !== undefined && { containerSandbox: selected.containerSandbox }),
        ...(selected.unsafeAllowUnsandboxedBypass !== undefined && { unsafeAllowUnsandboxedBypass: selected.unsafeAllowUnsandboxedBypass }),
        planMode: selected.planMode } : provider);
    const sourceDigest = packaged ? createHash("sha256").update(JSON.stringify(manifest)).digest("hex") : selected.profileDigest;
    process.stdout.write(JSON.stringify({ ok: true, backendId: selected.backendId, sourceDigest, output: values.output }) + "\n");
    return;
  }
  if (validate && args[0] === "freeze") {
    const option = { type: "string" } as const;
    const { values } = parseArgs({ args: args.slice(1), options: { profile: option, backend: option, "bundle-dir": option, help: { type: "boolean" } } });
    if (values.help) { process.stdout.write(freezeUsage + "\n"); return; }
    if (!values.profile) throw new Error(freezeUsage);
    requireStandalonePlatform();
    const canonicalProfile = await realpath(values.profile);
    const selected = await resolveStandaloneProfileFile(canonicalProfile, undefined, "", values.backend, values["bundle-dir"]);
    const evidence = await profileLockEvidence(selected);
    const profileLockDigest = await freezeStandaloneProfileLock(canonicalProfile, evidence);
    process.stdout.write(JSON.stringify({ ok: true, profileDigest: evidence.profileDigest, profileLockDigest, agentVersions: evidence.agentVersions }) + "\n");
    return;
  }
  const usage = `joko-orchestrator ${validate ? "profile validate" : command} --profile <provider.json> [--backend <id>] [--model <id>] [--bundle-dir <directory>]${doctor ? " [--output-dir <new-directory>]" : ""}`
    + (validate ? "\n" + freezeUsage + "\n" + generationUsage : command === "capabilities" ? "\njoko-orchestrator capabilities --manifest <standalone-manifest.json>" : "");
  if (validate && args[0] !== "validate" && args[0] !== "--help") throw new Error(usage);
  const { values } = parseArgs({ args: validate && args[0] === "validate" ? args.slice(1) : args, options: {
    profile: { type: "string" }, manifest: { type: "string" }, model: { type: "string" }, backend: { type: "string" }, help: { type: "boolean" }, "output-dir": { type: "string" },
    "bundle-dir": { type: "string" }
  } });
  if (values.help) { process.stdout.write(usage + "\n"); return; }
  if (values.manifest !== undefined) {
    if (command !== "capabilities" || [values.profile, values.backend, values.model, values["output-dir"], values["bundle-dir"]].some(value => value !== undefined)) throw new Error(usage);
    requireStandalonePlatform();
    process.stdout.write(JSON.stringify(discoverStandaloneCatalog(await readProfileDocument(values.manifest))) + "\n");
    return;
  }
  if (!values.profile || !doctor && values["output-dir"] !== undefined) throw new Error(usage);
  requireStandalonePlatform();
  const { profile, modelIds, defaultModelId, selectedModelId, wireModelId, piModelRoutes, configuredRoute, profileDigest, profileLockDigest, backendId, protocol, features, mcpServers, expectedAgentVersion, compaction, throughputCap, permissionMode, containerSandbox, unsafeAllowUnsandboxedBypass, planMode, systemPrompt, memory, profileDerivation }
    = await readStandaloneProfile(values.profile, values.model, "", values.backend, values["bundle-dir"]);
  const effectivePermissionMode = validateStandalonePermissionConfig({ backendId, permissionMode, planMode, containerSandbox, unsafeAllowUnsandboxedBypass });
  const key = process.env[profile.runtimes[0]!.apiKeyEnvironment];
  const publicId = (id: string) => redactSecrets(key ? id.replaceAll(key, "[REDACTED]") : id);
  const identity = { cli: await readStandaloneCliIdentity(), profileDigest, hostInstructionsDigest, backendId, providerId: publicId(profile.providerId),
    ...(profileLockDigest !== undefined && { profileLockDigest }),
    profileDerivation: publicProfileDerivation(profileDerivation, publicId),
    ...(piModelRoutes?.length && { piModelRoutes: piModelRoutes.map(route => ({ modelId: publicId(route.modelId), wireModelId: publicId(route.wireModelId) })) }),
    ...(wireModelId && wireModelId !== selectedModelId && { wireModelId: publicId(wireModelId) }),
    ...(systemPrompt && { systemPromptDigest: systemPrompt.digest }),
    ...memory,
    requiredCredentialSource: profile.runtimes[0]!.keyless ? "none" : "environment",
    ...(expectedAgentVersion === undefined ? {} : { expectedAgentVersion }),
    ...(compaction && { compaction }),
    ...(throughputCap && { throughputCap }),
    ...((permissionMode !== undefined || planMode !== undefined) && { permissionMode: effectivePermissionMode }),
    ...(containerSandbox !== undefined && { containerSandbox }),
    ...(planMode !== undefined && { planMode }),
    ...(mcpServers?.length ? { mcpServers: standaloneMcpProfileEvidence(mcpServers) } : {}),
    ...(selectedModelId ? { selectedModelId: publicId(selectedModelId), configuredRoute } : { requiresModelSelection: true }) };
  const agentPackage = backendId === "pi" ? PUBLISHED_PI_PACKAGE_NAME : backendId === "codex" ? "@openai/codex" : CLAUDE_AGENT_SDK_PACKAGE;
  let report: object;
  if (doctor) {
    requireStandaloneSelectedModel(selectedModelId);
    assertSafeStandaloneBypassPolicy({ permissionMode: effectivePermissionMode, containerSandbox, unsafeAllowUnsandboxedBypass });
    standaloneApiKey(profile);
    if (mcpServers) standaloneMcpBindings(mcpServers, process.env);
    const { agentVersion } = await verifyStandaloneRuntime(backendId, expectedAgentVersion);
    if (values["output-dir"] !== undefined) {
      try { await checkNewOutputDirectory(values["output-dir"]); }
      catch { throw new Error("Choose a new standalone output directory with a writable parent."); }
    }
    report = { ok: true, ...identity, checks: { agentPackage, agentVersion, authEnvironment: !profile.runtimes[0]!.keyless,
      endpointConfigured: true, outputDirectory: values["output-dir"] ? "available" : "not-requested" } };
  } else if (validate) {
    report = { ok: true, ...identity };
  } else {
    const transport = standaloneTransports[backendId as keyof typeof standaloneTransports];
    const images = profile.runtimes[0]!.models.some(model => (wireModelId ? model.modelId === wireModelId : standaloneChatModel(model))
      && model.inputModalities.includes(ModelInputModality.IMAGE));
    const defaultEffort = profile.runtimes[0]!.models.find(candidate => candidate.modelId === wireModelId)?.defaultEffort;
    report = { ...identity, contractVersion: 1, platform: "linux-x64", transport, providerProtocol: protocol, ...(defaultEffort ? { defaultEffort } : {}),
      supportedModelIds: modelIds.map(publicId), ...(defaultModelId && { defaultModelId: publicId(defaultModelId) }),
      permissionMode: effectivePermissionMode, supportedPermissionModes: standaloneSupportedPermissionModes(backendId),
      security: standaloneSecuritySummary({ permissionMode: effectivePermissionMode, containerSandbox }),
      trustWorkspaceByDefault: false, supportedFeatures: standaloneBackendFeatures(backendId), constraints: standaloneMemoryConstraints([backendId]), ...features,
      customMcp: { transports: ["streamable-http"], credentials: "environment", perServerTimeouts: backendId === "pi" },
      inputModalities: ["text", ...(features.inputPolicy.attachments ? ["file", ...(images ? ["image"] : [])] : [])],
      ...(command === "compatibility-report" ? { agentPackage,
        nodeVersion: process.versions.node, outputDirectory: "new-private-directory" } : {}),
      maxTurns: standaloneTurnLimit, timeoutOwners: ["headless", "external"], defaultTurnTimeoutMs: standaloneDefaultTimeoutMs,
      defaultTurnStallMs: standaloneTurnStallMs(standaloneDefaultTimeoutMs), artifacts: ["result.json", "trace.jsonl"] };
  }
  process.stdout.write(JSON.stringify(report) + "\n");
}

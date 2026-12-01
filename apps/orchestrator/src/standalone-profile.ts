import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { constants } from "node:fs";
import { access, lstat, open, readFile, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { create, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { EntityVersionSchema, ModelInputModality, ProviderConfigurationSchema, ProviderKind, type ProviderConfiguration } from "@joko/contracts";
import { isManagedChatModel, PI_MANAGED_PROVIDER_SUPPORT, PUBLISHED_PI_LOCAL_CLI, PUBLISHED_PI_PACKAGE_NAME, PUBLISHED_PI_PACKAGE_ROOT, supportedPiThinkingLevels, validatePiManagedProvider } from "@joko/adapter-pi";
import { CODEX_APP_SERVER_VERSION, CODEX_MANAGED_PROVIDER_SUPPORT } from "@joko/adapter-codex";
import { CLAUDE_AGENT_SDK_CLI_VERSION, CLAUDE_AGENT_SDK_PACKAGE, CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, claudeManagedThinkingLevels, locateClaudeNativeRuntime } from "@joko/adapter-claude-code";
import { redactSecrets } from "@joko/core";
import { fileURLToPath } from "node:url";
import { isLoopbackHost } from "./config.js";
import { discoverCodexExecutable } from "./codex-executable.js";
import { assertProviderRuntimeFields, providerEntryFromProto } from "./connect-services.js";
import { validateProviderConfiguration } from "./credential-manager.js";
import { readTaskInput, requireStandalonePlatform, writeStandaloneJson } from "./standalone-files.js";
import { defaultInputPolicy, selectStandaloneFeatures, standaloneBackendFeatures, standaloneDeployment, type StandaloneFeatures } from "./standalone-deployment.js";
import { standaloneTurnLimit } from "./standalone-input.js";
import { discoverStandaloneCatalog, standaloneTransports } from "./standalone-catalog.js";
import { generateFromPackage } from "./standalone-generate.js";

export const standaloneDefaultTimeoutMs = 30 * 60_000;

async function readProfileDocument(file: string): Promise<JsonValue> {
  const document = await readTaskInput(file);
  try { return JSON.parse(document); }
  catch { throw new Error("The standalone profile or package manifest must contain valid JSON."); }
}

export async function readStandaloneProfile(file: string, model?: string, credentialReferenceId = "", backend?: string) {
  return resolveStandaloneProfile(await readProfileDocument(file), model, credentialReferenceId, backend);
}

function resolveStandaloneProfile(document: JsonValue, model?: string, credentialReferenceId = "", backend?: string) {
  let input: ProviderConfiguration;
  let features: StandaloneFeatures = { projectContext: false, inputPolicy: defaultInputPolicy };
  let defaults: NonNullable<ReturnType<typeof standaloneDeployment.parse>["defaultModels"]> = [];
  let deployment = false;
  try {
    if (document && typeof document === "object" && Object.hasOwn(document, "schemaVersion")) {
      const settings = standaloneDeployment.parse(document);
      input = fromJson(ProviderConfigurationSchema, settings.provider);
      defaults = settings.defaultModels ?? [];
      features = { projectContext: settings.projectContext, inputPolicy: settings.inputPolicy, ...(settings.piProjectSkills ? { piProjectSkills: true } : {}) };
      deployment = true;
    } else {
      input = fromJson(ProviderConfigurationSchema, document);
    }
  } catch { throw new Error("Choose a valid v1 standalone deployment profile or ProviderConfiguration."); }
  if (new Set(input.runtimes.map(runtime => runtime.backendId)).size !== input.runtimes.length) throw new Error("Duplicate Backend in provider profile.");
  if (new Set(defaults.map(route => route.backendId)).size !== defaults.length || defaults.some(route => route.providerId !== input.providerId
    || !input.runtimes.some(runtime => runtime.backendId === route.backendId && runtime.models.some(model => model.modelId === route.modelId)))) {
    throw new Error("Each default model must belong to its own declared Backend and Provider.");
  }
  if (!backend && input.runtimes.length !== 1) throw new Error("Choose a runtime in the profile with --backend.");
  const runtime = backend === undefined ? input.runtimes[0] : input.runtimes.find(item => item.backendId === backend);
  const backendId = runtime?.backendId;
  if (!runtime || (backendId !== "pi" && backendId !== "codex" && backendId !== "claude-code")) throw new Error("Choose a declared Pi, Codex or Claude Code Backend.");
  const defaultModelId = defaults.find(route => route.backendId === backendId)?.modelId;
  if (features.piProjectSkills && backendId !== "pi") throw new Error("Project Pi skills require the Pi Backend.");
  const invalidModel = "Choose a provider profile with a supported chat model and a private API key environment name.";
  if (runtime.headers.length || runtime.credentialReferenceId || runtime.keyless || !/^[A-Z_][A-Z0-9_]{0,127}$/u.test(runtime.apiKeyEnvironment)) throw new Error(invalidModel);
  let endpoint: URL;
  try { endpoint = new URL(runtime.endpoint); } catch { throw new Error("The profile endpoint must be a valid URL."); }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (runtime.credentialOrigin && runtime.credentialOrigin !== endpoint.origin)
    || (endpoint.protocol !== "https:" && (endpoint.protocol !== "http:" || !isLoopbackHost(endpoint.hostname)))) {
    throw new Error("The profile endpoint must use HTTPS or loopback HTTP, with credentials supplied by the environment.");
  }
  const profile = create(ProviderConfigurationSchema, { providerId: input.providerId, displayName: input.displayName, kind: ProviderKind.API_KEY, enabled: true,
    version: create(EntityVersionSchema, { revision: { value: 0n } }),
    runtimes: [{ ...runtime, credentialReferenceId, credentialOrigin: endpoint.origin }] });
  let modelIds: string[], protocol: string, selectedModelId: string | undefined;
  try {
    const entry = providerEntryFromProto(profile);
    const provider = entry.runtimes[0]!.provider;
    validateProviderConfiguration(entry);
    const support = backendId === "pi" ? PI_MANAGED_PROVIDER_SUPPORT : backendId === "codex" ? CODEX_MANAGED_PROVIDER_SUPPORT : CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT;
    if (!provider.api || !support.protocols.includes(provider.api)) throw new Error();
    assertProviderRuntimeFields(entry.runtimes[0]!, support);
    if (backendId === "pi") validatePiManagedProvider(provider);
    if (backendId === "claude-code") {
      for (const candidate of provider.models) {
        const levels = claudeManagedThinkingLevels(supportedPiThinkingLevels(candidate.reasoning, candidate.thinkingLevelMap), candidate.thinkingLevelMap ?? {});
        if (candidate.defaultEffort !== undefined && !levels.includes(candidate.defaultEffort)) throw new Error();
      }
    }
    modelIds = provider.models.filter(isManagedChatModel).map(candidate => candidate.id);
    selectedModelId = model ?? defaultModelId ?? (modelIds.length === 1 ? modelIds[0] : undefined);
    protocol = provider.models.find(candidate => candidate.id === selectedModelId)?.api ?? provider.api;
  } catch {
    throw new Error("The declared Provider configuration or model metadata is invalid for the " + backendId + " runtime.");
  }
  if (!modelIds.length || model !== undefined && !modelIds.includes(model) || defaultModelId !== undefined && !modelIds.includes(defaultModelId)) throw new Error(invalidModel);
  if (modelIds.some(id => id === "*" || id === "latest")) throw new Error("The standalone profile requires exact chat model IDs.");
  const hash = createHash("sha256").update(toBinary(ProviderConfigurationSchema, input));
  if (deployment) hash.update("\0standalone-v1\0" + JSON.stringify(features));
  if (defaults.length) hash.update("\0default-models\0" + JSON.stringify(defaults.sort((a, b) => a.backendId.localeCompare(b.backendId))));
  return { profile, modelIds, defaultModelId, selectedModelId, protocol, backendId, features, deployment, profileDigest: hash.digest("hex") };
}

export function standaloneApiKey(profile: ProviderConfiguration): string {
  const key = process.env[profile.runtimes[0]!.apiKeyEnvironment];
  if (!key?.trim() || Buffer.byteLength(key) > 4096) throw new Error("The profile's API key environment value is unavailable or too large.");
  return key;
}

async function verifyPublishedPiVersion(): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(join(PUBLISHED_PI_PACKAGE_ROOT, "package.json"), "utf8")) as { name?: string; version?: string };
    const { stdout } = await promisify(execFile)(process.execPath, [PUBLISHED_PI_LOCAL_CLI, "--version"], {
      timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8", env: { PATH: process.env.PATH }, cwd: PUBLISHED_PI_PACKAGE_ROOT
    });
    if (manifest.name === PUBLISHED_PI_PACKAGE_NAME && typeof manifest.version === "string" && stdout.trim() === manifest.version) return manifest.version;
  } catch { /* Runtime output may contain private local paths. */ }
  throw new Error("The installed Pi CLI did not report its published package version.");
}

export async function verifyStandaloneRuntime(backendId: string): Promise<{ agentPackage: string; agentVersion: string; executable?: string }> {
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
  const generationUsage = "joko-orchestrator profile generate --manifest <file> --backend <id> --output <profile.json> [--model <id> | --default-model <id>] [--effort <level>] [--features attachments,projectContext,piProjectSkills]"
    + "\nOn a Provider profile, --default-model saves the selected chat model while keeping the Backend's other models available."
    + "\nFor a standalone package manifest, supply --provider <id> [--provider-name <name>] --base-url <url> --api <protocol> --api-key-env-var <name> --model <id>. Custom Pi models also require --context-limit N --max-output-tokens N. On package input, --effort declares a reasoning model with that default. On an existing Provider, choose a level supported by its selected model.";
  if (validate && args[0] === "generate") {
    const option = { type: "string" } as const;
    const { values } = parseArgs({ args: args.slice(1), options: { manifest: option, backend: option, model: option, "default-model": option,
      features: option, effort: option, output: option, provider: option, "provider-name": option, "base-url": option, api: option,
      "api-key-env-var": option, "context-limit": option, "max-output-tokens": option, help: { type: "boolean" } } });
    if (values.help) { process.stdout.write(generationUsage + "\n"); return; }
    if (!values.manifest || !values.backend || !values.output) throw new Error(generationUsage);
    requireStandalonePlatform();
    const manifest = await readProfileDocument(values.manifest);
    const packaged = manifest !== null && typeof manifest === "object" && Object.hasOwn(manifest, "capabilityCatalog");
    if (values["default-model"] !== undefined && (packaged || values.model !== undefined)) throw new Error(generationUsage);
    if (!packaged && [values.provider, values["provider-name"], values["base-url"], values.api, values["api-key-env-var"], values["context-limit"],
      values["max-output-tokens"]].some(value => value !== undefined)) throw new Error("Route options require a standalone package manifest.");
    const input = packaged ? generateFromPackage(manifest, { ...values, backend: values.backend }) : manifest;
    const selected = resolveStandaloneProfile(input, values.model ?? values["default-model"], "", values.backend);
    const runtime = selected.profile.runtimes[0]!;
    if (values.model !== undefined) runtime.models = runtime.models.filter(candidate => candidate.modelId === values.model);
    if (!packaged && values.effort !== undefined) {
      const modelId = selected.selectedModelId;
      if (!modelId) throw new Error("Choose one chat model with --model before setting its effort.");
      runtime.models.find(candidate => candidate.modelId === modelId)!.defaultEffort = values.effort;
    }
    const provider = toJson(ProviderConfigurationSchema, selected.profile);
    if (!packaged && values.effort !== undefined) resolveStandaloneProfile(provider, values.model, "", values.backend);
    const features = selectStandaloneFeatures(values.features, selected.features);
    if (features.piProjectSkills && selected.backendId !== "pi") throw new Error("Project Pi skills require the Pi Backend.");
    const savedModelId = values["default-model"] ?? (values.model === undefined || values.model === selected.defaultModelId ? selected.defaultModelId : undefined);
    const defaultModels = savedModelId === undefined ? undefined : [{ backendId: selected.backendId, providerId: selected.profile.providerId, modelId: savedModelId }];
    await writeStandaloneJson(values.output, selected.deployment || values.features !== undefined || defaultModels
      ? { schemaVersion: 1, provider, ...features, defaultModels } : provider);
    const sourceDigest = packaged ? createHash("sha256").update(JSON.stringify(manifest)).digest("hex") : selected.profileDigest;
    process.stdout.write(JSON.stringify({ ok: true, backendId: selected.backendId, sourceDigest, output: values.output }) + "\n");
    return;
  }
  const usage = `joko-orchestrator ${validate ? "profile validate" : command} --profile <provider.json> [--backend <id>] [--model <id>]${doctor ? " [--output-dir <new-directory>]" : ""}`
    + (validate ? "\n" + generationUsage : command === "capabilities" ? "\njoko-orchestrator capabilities --manifest <standalone-manifest.json>" : "");
  if (validate && args[0] !== "validate" && args[0] !== "--help") throw new Error(usage);
  const { values } = parseArgs({ args: validate && args[0] === "validate" ? args.slice(1) : args, options: {
    profile: { type: "string" }, manifest: { type: "string" }, model: { type: "string" }, backend: { type: "string" }, help: { type: "boolean" }, "output-dir": { type: "string" }
  } });
  if (values.help) { process.stdout.write(usage + "\n"); return; }
  if (values.manifest !== undefined) {
    if (command !== "capabilities" || [values.profile, values.backend, values.model, values["output-dir"]].some(value => value !== undefined)) throw new Error(usage);
    requireStandalonePlatform();
    process.stdout.write(JSON.stringify(discoverStandaloneCatalog(await readProfileDocument(values.manifest))) + "\n");
    return;
  }
  if (!values.profile || !doctor && values["output-dir"] !== undefined) throw new Error(usage);
  requireStandalonePlatform();
  const { profile, modelIds, defaultModelId, selectedModelId, profileDigest, backendId, protocol, features } = await readStandaloneProfile(values.profile, values.model, "", values.backend);
  const key = process.env[profile.runtimes[0]!.apiKeyEnvironment];
  const publicId = (id: string) => redactSecrets(key ? id.replaceAll(key, "[REDACTED]") : id);
  const identity = { profileDigest, backendId, providerId: publicId(profile.providerId) };
  const agentPackage = backendId === "pi" ? PUBLISHED_PI_PACKAGE_NAME : backendId === "codex" ? "@openai/codex" : CLAUDE_AGENT_SDK_PACKAGE;
  let report: object;
  if (doctor) {
    standaloneApiKey(profile);
    const { agentVersion } = await verifyStandaloneRuntime(backendId);
    if (values["output-dir"] !== undefined) {
      try { await checkNewOutputDirectory(values["output-dir"]); }
      catch { throw new Error("Choose a new standalone output directory with a writable parent."); }
    }
    report = { ok: true, ...identity, checks: { agentPackage, agentVersion, authEnvironment: true,
      endpointConfigured: true, outputDirectory: values["output-dir"] ? "available" : "not-requested" } };
  } else if (validate) {
    report = { ok: true, ...identity };
  } else {
    const transport = standaloneTransports[backendId as keyof typeof standaloneTransports];
    const images = profile.runtimes[0]!.models.some(model => modelIds.includes(model.modelId) && (!selectedModelId || model.modelId === selectedModelId)
      && model.inputModalities.includes(ModelInputModality.IMAGE));
    const defaultEffort = profile.runtimes[0]!.models.find(candidate => candidate.modelId === selectedModelId)?.defaultEffort;
    report = { ...identity, contractVersion: 1, platform: "linux-x64", transport, providerProtocol: protocol, ...(defaultEffort ? { defaultEffort } : {}),
      supportedModelIds: modelIds.map(publicId), ...(defaultModelId && { defaultModelId: publicId(defaultModelId) }),
      permissionMode: "ask", trustWorkspaceByDefault: false, supportedFeatures: standaloneBackendFeatures(backendId), ...features,
      inputModalities: ["text", ...(features.inputPolicy.attachments ? ["file", ...(images ? ["image"] : [])] : [])],
      ...(command === "compatibility-report" ? { agentPackage, requiredCredentialSource: "environment",
        nodeVersion: process.versions.node, outputDirectory: "new-private-directory" } : {}),
      maxTurns: standaloneTurnLimit, timeoutOwners: ["headless", "external"], defaultTurnTimeoutMs: standaloneDefaultTimeoutMs, artifacts: ["result.json", "trace.jsonl"] };
  }
  process.stdout.write(JSON.stringify(report) + "\n");
}

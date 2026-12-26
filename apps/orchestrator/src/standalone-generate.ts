import { CODEX_RESPONSES_EFFORTS } from "@joko/adapter-codex/cli-version";
import { discoverStandaloneCatalog } from "./standalone-catalog.js";
import { defaultInputPolicy, selectStandaloneFeatures } from "./standalone-deployment.js";
import { standaloneMemorySelection } from "./standalone-memory.js";

export interface StandaloneRouteOptions {
  backend: string;
  model?: string | undefined;
  provider?: string | undefined;
  "provider-name"?: string | undefined;
  "base-url"?: string | undefined;
  api?: string | undefined;
  "api-key-env-var"?: string | undefined;
  keyless?: boolean | undefined;
  "context-limit"?: string | undefined;
  "max-output-tokens"?: string | undefined;
  features?: string | undefined;
  effort?: string | undefined;
}

export function generateFromPackage(manifest: unknown, options: StandaloneRouteOptions) {
  const catalog = discoverStandaloneCatalog(manifest);
  const harness = catalog.harnesses.find(candidate => candidate.backend === options.backend);
  if (!harness?.adapterSupported || Object.values(catalog.features).some(feature => !feature.supported)) {
    throw new Error("The selected Backend or package feature is unavailable to this profile generator.");
  }
  const requested = options.features ?? harness.features.filter(name => catalog.features[name]!.default === true).join(",");
  const declaresMemory = harness.features.includes("makerMemory") || harness.features.includes("nativeMemory");
  const settings = selectStandaloneFeatures(requested, { projectContext: false, inputPolicy: defaultInputPolicy,
    ...(declaresMemory && { makerMemory: false, nativeMemory: false }) });
  if ((settings.projectContext && !harness.features.includes("projectContext")) || (settings.inputPolicy.attachments && !harness.features.includes("attachments"))
    || (settings.piProjectSkills && !harness.features.includes("piProjectSkills"))
    || (settings.makerMemory && !harness.features.includes("makerMemory")) || (settings.nativeMemory && !harness.features.includes("nativeMemory"))) {
    throw new Error("The selected Backend did not declare the requested features.");
  }
  standaloneMemorySelection(settings.makerMemory, settings.nativeMemory, harness.backend);
  const selected = new Set(requested.split(",").map(name => name.trim()));
  for (const rule of catalog.constraints) {
    if ((!rule.harnesses || rule.harnesses.includes(harness.backend)) && rule.features.filter(name => selected.has(name)).length > 1) {
      throw new Error("The selected Backend declares mutually exclusive features: " + rule.features.join(", "));
    }
  }
  if (!options.provider || !options.model || !options["base-url"] || !options.api) {
    throw new Error("Package profiles require --provider, --model, --base-url and --api.");
  }
  if (options.keyless ? harness.backend !== "pi" || options["api-key-env-var"] !== undefined : !options["api-key-env-var"]) {
    throw new Error("Declare an inference key with --api-key-env-var or select --keyless for a credential-free Pi Provider.");
  }
  if (harness.backend === "codex" && options["max-output-tokens"] !== undefined) {
    throw new Error("--max-output-tokens is not supported by the codex Backend.");
  }
  if (harness.backend === "pi" && (!options["context-limit"] || !options["max-output-tokens"])) {
    throw new Error("A custom Pi model requires --context-limit and --max-output-tokens.");
  }
  for (const limit of [options["context-limit"], options["max-output-tokens"]]) {
    if (limit !== undefined && (!/^[1-9][0-9]*$/u.test(limit) || !Number.isSafeInteger(Number(limit)))) {
      throw new Error("Model token limits must be positive safe integers.");
    }
  }
  const provider = { providerId: options.provider, displayName: options["provider-name"] || options.provider, runtimes: [{
    backendId: harness.backend, endpoint: options["base-url"], ...(options.keyless ? { keyless: true } : { apiKeyEnvironment: options["api-key-env-var"]! }),
    apiCompatibility: "PROVIDER_API_COMPATIBILITY_" + options.api.replaceAll("-", "_").toUpperCase(),
    models: [{ modelId: options.model,
      ...(options.effort === undefined ? {} : {
        reasoning: true,
        defaultEffort: options.effort,
        ...(harness.backend === "codex" && (options.effort === "xhigh" || CODEX_RESPONSES_EFFORTS.includes(options.effort))
          ? { thinkingLevels: [{ effortId: options.effort, nativeLevel: options.effort }] }
          : {})
      }),
      ...(options["context-limit"] ? { contextWindowTokens: options["context-limit"] } : {}),
      ...(options["max-output-tokens"] ? { maximumOutputTokens: options["max-output-tokens"] } : {}) }]
  }] };
  return { schemaVersion: 1, provider, ...settings, ...(harness.agentVersion ? { expectedAgentVersion: harness.agentVersion } : {}),
    ...(catalog.hostInstructionsDigest ? { expectedHostInstructionsDigest: catalog.hostInstructionsDigest } : {}) };
}

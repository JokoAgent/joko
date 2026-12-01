import { discoverStandaloneCatalog } from "./standalone-catalog.js";
import { defaultInputPolicy, selectStandaloneFeatures } from "./standalone-deployment.js";

export interface StandaloneRouteOptions {
  backend: string;
  model?: string | undefined;
  provider?: string | undefined;
  "provider-name"?: string | undefined;
  "base-url"?: string | undefined;
  api?: string | undefined;
  "api-key-env-var"?: string | undefined;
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
  const settings = selectStandaloneFeatures(requested, { projectContext: false, inputPolicy: defaultInputPolicy });
  if ((settings.projectContext && !harness.features.includes("projectContext")) || (settings.inputPolicy.attachments && !harness.features.includes("attachments"))
    || (settings.piProjectSkills && !harness.features.includes("piProjectSkills"))) {
    throw new Error("The selected Backend did not declare the requested features.");
  }
  if (!options.provider || !options.model || !options["base-url"] || !options.api || !options["api-key-env-var"]) {
    throw new Error("Package profiles require --provider, --model, --base-url, --api and --api-key-env-var.");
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
    backendId: harness.backend, endpoint: options["base-url"], apiKeyEnvironment: options["api-key-env-var"],
    apiCompatibility: "PROVIDER_API_COMPATIBILITY_" + options.api.replaceAll("-", "_").toUpperCase(),
    models: [{ modelId: options.model, ...(options.effort === undefined ? {} : { reasoning: true, defaultEffort: options.effort }),
      ...(options["context-limit"] ? { contextWindowTokens: options["context-limit"] } : {}),
      ...(options["max-output-tokens"] ? { maximumOutputTokens: options["max-output-tokens"] } : {}) }]
  }] };
  return { schemaVersion: 1, provider, ...settings };
}

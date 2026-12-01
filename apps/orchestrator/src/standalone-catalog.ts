import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { hostInstructionsDigest } from "./answer-delivery-prompt.js";
import { standaloneVersion } from "./standalone-installation.js";

const commonFeatures = ["attachments", "projectContext", "makerMemory", "nativeMemory"] as const;
export const standaloneFeatures = [...commonFeatures, "piProjectSkills"] as const;
export const standaloneBackendFeatures = (backend: string) => backend === "pi" ? standaloneFeatures : commonFeatures;

export const standaloneTransports = {
  pi: "pi-rpc", codex: "codex-app-server", "claude-code": "claude-agent-sdk-stdio"
} as const;

const memoryOwners = ["makerMemory", "nativeMemory"] as const;
export const standaloneUsesOneMemoryOwner = (backend: string) => backend !== "pi";
export function standaloneMemoryConstraints(backends: readonly string[]) {
  const harnesses = backends.filter(standaloneUsesOneMemoryOwner);
  return harnesses.length ? [{ type: "mutuallyExclusive" as const, features: [...memoryOwners], harnesses }] : [];
}

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,127}$/u);
export const standaloneAgentVersion = standaloneVersion;
export const standaloneSha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const feature = z.object({ type: z.enum(["boolean", "object", "array"]), control: z.literal("profile"), default: z.json() });
const distinctIds = z.array(id).refine(values => new Set(values).size === values.length);
const featureConstraint = z.object({ type: z.literal("mutuallyExclusive"), features: distinctIds.min(2), harnesses: distinctIds.min(1).optional() });
const catalogSchema = z.object({
  schemaVersion: z.literal(1), contractVersion: z.literal(1),
  features: z.record(id, feature), constraints: z.array(featureConstraint).default([]),
  harnesses: z.array(z.object({ backend: id, transport: id, features: z.array(id), adapterSupported: z.boolean(), agentVersion: standaloneAgentVersion.optional() })).min(1)
});

export function discoverStandaloneCatalog(manifest: unknown) {
  const parsed = z.object({ schemaVersion: z.literal(1), platform: z.literal("linux-x64"), capabilityCatalog: catalogSchema,
    hostInstructionsDigest: standaloneSha256.optional() }).safeParse(manifest);
  if (!parsed.success) throw new Error("Choose a Linux x64 standalone package manifest with a v1 capability catalog.");
  const catalog = parsed.data.capabilityCatalog;
  const features = Object.fromEntries(Object.entries(catalog.features).map(([name, description]) => [name, {
    ...description, supported: standaloneFeatures.some(known => known === name) && description.type === "boolean" && typeof description.default === "boolean"
  }]));
  if (new Set(catalog.harnesses.map(harness => harness.backend)).size !== catalog.harnesses.length) throw new Error("Duplicate Backend in the package manifest.");
  const harnesses = catalog.harnesses.map(harness => {
    if (new Set(harness.features).size !== harness.features.length || harness.features.some(name => !Object.hasOwn(features, name))) {
      throw new Error("The package includes an invalid harness feature declaration.");
    }
    const supported = harness.adapterSupported && Object.hasOwn(standaloneTransports, harness.backend)
      && harness.transport === standaloneTransports[harness.backend as keyof typeof standaloneTransports]
      && harness.features.every(name => features[name]!.supported && standaloneBackendFeatures(harness.backend).some(known => known === name));
    return { ...harness, adapterSupported: supported, status: supported ? "SUPPORTED" : "DETECTED_BUT_UNSUPPORTED" };
  });
  for (const rule of catalog.constraints) {
    if (rule.features.some(name => !Object.hasOwn(features, name))
      || rule.harnesses?.some(backend => !harnesses.some(harness => harness.backend === backend))) {
      throw new Error("The package feature constraint refers to an undeclared feature or Backend.");
    }
  }
  // Older packages declared the two owners individually. Their native selection rule still applies.
  const implicit = harnesses.filter(harness => harness.adapterSupported && memoryOwners.every(name => harness.features.includes(name))
    && !catalog.constraints.some(rule => (!rule.harnesses || rule.harnesses.includes(harness.backend)) && memoryOwners.every(name => rule.features.includes(name))));
  const constraints = [...catalog.constraints, ...standaloneMemoryConstraints(implicit.map(harness => harness.backend))];
  return { schemaVersion: 1, contractVersion: 1, platform: parsed.data.platform, harnesses, features, constraints, hostInstructionsDigest: parsed.data.hostInstructionsDigest };
}

if (import.meta.main) {
  const directory = new URL("./", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("../package.json", directory), "utf8")) as { version: string; bin: Record<string, string> };
  const commands = Object.fromEntries(await Promise.all(Object.entries(manifest.bin).map(async ([name, path]) => {
    const bytes = await readFile(new URL(path, new URL("../", directory)));
    return [name, { path, sha256: createHash("sha256").update(bytes).digest("hex") }];
  })));
  const [{ CODEX_APP_SERVER_VERSION }, { CLAUDE_AGENT_SDK_CLI_VERSION }, piPackage] = await Promise.all([
    import("@joko/adapter-codex/cli-version"), import("@joko/adapter-claude-code/cli-version"),
    readFile(new URL("../package.json", import.meta.resolve("@earendil-works/pi-coding-agent")), "utf8")
  ]);
  const pi = z.object({ name: z.literal("@earendil-works/pi-coding-agent"), version: standaloneAgentVersion }).parse(JSON.parse(piPackage));
  const versions = { pi: pi.version, codex: CODEX_APP_SERVER_VERSION, "claude-code": CLAUDE_AGENT_SDK_CLI_VERSION };
  const capabilityCatalog = {
    schemaVersion: 1, contractVersion: 1,
    constraints: standaloneMemoryConstraints(Object.keys(standaloneTransports)),
    harnesses: (Object.keys(standaloneTransports) as (keyof typeof standaloneTransports)[]).map(backend => ({
      backend, transport: standaloneTransports[backend], agentVersion: versions[backend], features: standaloneBackendFeatures(backend), adapterSupported: true
    })),
    features: Object.fromEntries(standaloneFeatures.map(name => [name, { type: "boolean", control: "profile", default: false }]))
  };
  const bundle = { schemaVersion: 1, platform: "linux-x64", version: manifest.version, commands, capabilityCatalog, hostInstructionsDigest };
  await writeFile(new URL("standalone-manifest.json", directory), JSON.stringify(bundle, null, 2) + "\n");
}

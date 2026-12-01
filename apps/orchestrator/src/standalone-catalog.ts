import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { standaloneBackendFeatures, standaloneFeatures } from "./standalone-deployment.js";

export const standaloneTransports = {
  pi: "pi-rpc", codex: "codex-app-server", "claude-code": "claude-agent-sdk-stdio"
} as const;

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,127}$/u);
const feature = z.object({ type: z.enum(["boolean", "object", "array"]), control: z.literal("profile"), default: z.json() });
const catalogSchema = z.object({
  schemaVersion: z.literal(1), contractVersion: z.literal(1),
  features: z.record(id, feature),
  harnesses: z.array(z.object({ backend: id, transport: id, features: z.array(id), adapterSupported: z.boolean() })).min(1)
});

export function discoverStandaloneCatalog(manifest: unknown) {
  const parsed = z.object({ schemaVersion: z.literal(1), platform: z.literal("linux-x64"), capabilityCatalog: catalogSchema }).safeParse(manifest);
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
  return { schemaVersion: 1, contractVersion: 1, platform: parsed.data.platform, harnesses, features };
}

if (import.meta.main) {
  const directory = new URL("./", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("../package.json", directory), "utf8")) as { version: string; bin: Record<string, string> };
  const commands = Object.fromEntries(await Promise.all(Object.entries(manifest.bin).map(async ([name, path]) => {
    const bytes = await readFile(new URL(path, new URL("../", directory)));
    return [name, { path, sha256: createHash("sha256").update(bytes).digest("hex") }];
  })));
  const capabilityCatalog = {
    schemaVersion: 1, contractVersion: 1,
    harnesses: Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, features: standaloneBackendFeatures(backend), adapterSupported: true })),
    features: Object.fromEntries(standaloneFeatures.map(name => [name, { type: "boolean", control: "profile", default: false }]))
  };
  const bundle = { schemaVersion: 1, platform: "linux-x64", version: manifest.version, commands, capabilityCatalog };
  await writeFile(new URL("standalone-manifest.json", directory), JSON.stringify(bundle, null, 2) + "\n");
}

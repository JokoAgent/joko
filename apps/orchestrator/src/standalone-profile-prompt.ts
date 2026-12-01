import { createHash } from "node:crypto";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { readStandaloneInputBytes } from "./standalone-files.js";

export interface StandaloneProfilePrompt { text: string; digest: string }

function validateInstructions(text: string): void {
  if (text.length > 8_000 || text.includes("\0")) throw new Error("The combined system prompt and project context exceed the private Session instruction limits.");
}

export function standaloneSessionInstructions(profilePrompt?: StandaloneProfilePrompt, projectContext?: string) {
  const text = [profilePrompt?.text, projectContext].filter(Boolean).join("\n\n");
  validateInstructions(text);
  return { prompt: text || undefined, ...(profilePrompt && { systemPromptDigest: profilePrompt.digest }) };
}

export async function readStandaloneProfilePrompt(profile: string, file?: string, expectedDigest?: string, bundleDirectory?: string): Promise<StandaloneProfilePrompt | undefined> {
  if (file === undefined) {
    if (expectedDigest !== undefined) throw new Error("expectedSystemPromptDigest requires systemPromptFile.");
    return undefined;
  }
  if (!file || file.includes("\0")) throw new Error("Choose a system prompt file in the deployment profile.");
  let path: string, bundleRoot: string | undefined;
  if (file.startsWith("bundle:")) {
    if (!bundleDirectory) throw new Error("A bundle system prompt requires an explicit --bundle-dir.");
    const logical = file.slice("bundle:".length);
    const parts = logical.split(/[\\/]/u);
    if (/^[A-Za-z]:/u.test(logical) || parts.some(part => !part || part === "." || part === "..")) {
      throw new Error("The system prompt must use a relative bundle path with valid segments.");
    }
    bundleRoot = resolve(bundleDirectory);
    path = resolve(bundleRoot, ...parts);
  } else {
    path = resolve(dirname(resolve(profile)), file);
  }
  let bytes: Buffer;
  try { bytes = await readStandaloneInputBytes(path, bundleRoot); }
  catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    throw new Error("The standalone system prompt file could not be read.");
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  validateInstructions(text);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error("The standalone system prompt differs from expectedSystemPromptDigest.");
  return { text, digest };
}

export function rebaseStandalonePromptFile(file: string | undefined, sourceProfile: string, outputProfile: string): string | undefined {
  if (file === undefined || file.startsWith("bundle:") || isAbsolute(file)) return file;
  const source = dirname(resolve(sourceProfile)), output = dirname(resolve(outputProfile));
  return relative(source, output) ? relative(output, resolve(source, file)) : file;
}

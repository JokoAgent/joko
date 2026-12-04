import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { readStandaloneInputBytes, writeStandaloneJson } from "./standalone-files.js";
import { standaloneCliIdentity, standaloneVersion } from "./standalone-installation.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const backend = z.enum(["pi", "codex", "claude-code"]);
const lockSchema = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.literal("frozen"),
  profileFile: z.string().min(1),
  providerId: z.string().min(1),
  profileFileSha256: digest,
  profileDigest: digest,
  systemPromptDigest: digest.nullable(),
  hostInstructionsDigest: digest,
  cli: standaloneCliIdentity,
  agentVersions: z.partialRecord(backend, standaloneVersion)
});

export type StandaloneProfileLockEvidence = Omit<z.infer<typeof lockSchema>, "schemaVersion" | "status" | "profileFile">;

function lockPath(canonicalProfile: string) {
  return join(dirname(canonicalProfile), "profile.lock.json");
}

export async function readStandaloneProfileLock(canonicalProfile: string) {
  let bytes: Buffer;
  try { bytes = await readStandaloneInputBytes(lockPath(canonicalProfile), dirname(canonicalProfile), { exactPath: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("The adjacent standalone profile lock could not be read.");
  }
  let document: unknown;
  try { document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("The adjacent standalone profile lock must contain valid JSON."); }
  if (typeof document !== "object" || document === null || !("profileFile" in document) || typeof document.profileFile !== "string") {
    throw new Error("The adjacent standalone profile lock does not identify a profile file.");
  }
  if (document.profileFile !== basename(canonicalProfile)) return undefined;
  const parsed = lockSchema.safeParse(document);
  if (!parsed.success) throw new Error("The adjacent standalone profile lock has an invalid format.");
  return { lock: parsed.data, profileLockDigest: createHash("sha256").update(bytes).digest("hex") };
}

export function assertStandaloneProfileLock(lock: z.infer<typeof lockSchema>, expected: StandaloneProfileLockEvidence): void {
  if (lock.providerId !== expected.providerId) throw new Error("The selected Provider differs from profile.lock.json.");
  if (lock.profileFileSha256 !== expected.profileFileSha256 || lock.profileDigest !== expected.profileDigest) {
    throw new Error("The standalone profile differs from profile.lock.json.");
  }
  if (lock.systemPromptDigest !== expected.systemPromptDigest) throw new Error("The standalone system prompt differs from profile.lock.json.");
  if (lock.cli.name !== expected.cli.name || lock.cli.version !== expected.cli.version || lock.hostInstructionsDigest !== expected.hostInstructionsDigest) {
    throw new Error("The installed standalone host differs from profile.lock.json.");
  }
  if (Object.keys(lock.agentVersions).length !== Object.keys(expected.agentVersions).length
    || Object.entries(expected.agentVersions).some(([id, version]) => lock.agentVersions[backend.parse(id)] !== version)) {
    throw new Error("The supported native Agent versions differ from profile.lock.json.");
  }
}

export async function freezeStandaloneProfileLock(canonicalProfile: string, evidence: StandaloneProfileLockEvidence) {
  const path = lockPath(canonicalProfile), profileFile = basename(canonicalProfile);
  if (profileFile === basename(path)) throw new Error("Choose a standalone profile other than profile.lock.json.");
  const profile = await readStandaloneInputBytes(canonicalProfile, dirname(canonicalProfile), { exactPath: true });
  if (createHash("sha256").update(profile).digest("hex") !== evidence.profileFileSha256) {
    throw new Error("The standalone profile file changed before freezing.");
  }
  const document = lockSchema.parse({ schemaVersion: 1, status: "frozen", profileFile, ...evidence });
  try {
    const body = await writeStandaloneJson(path, document, { replace: false });
    return createHash("sha256").update(body).digest("hex");
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const current = await readStandaloneProfileLock(canonicalProfile);
  if (!current) throw new Error("The adjacent profile.lock.json must identify the selected profile.");
  assertStandaloneProfileLock(current.lock, evidence);
  return current.profileLockDigest;
}

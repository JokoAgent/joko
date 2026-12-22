import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteUserSelectedFile, captureUserSelectedFile, readRegularFileSnapshot, sameStableFile } from "@joko/device-peer/private-files";
import { sshPublicKeyIdentity } from "@joko/remote-ssh";

const MAXIMUM_BYTES = 1024 * 1024;
const MARK = /^# joko ssh (begin|end) ([0-9a-f]{64})$/u;
const KEY = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: [^\x00-\x1f\x7f]+)?$/u;

export type DeviceSshKey = {
  readonly identity: string;
  readonly fingerprint: string;
  readonly label: string;
  readonly deviceId?: string;
};

export function deviceSshKey(value: string, label: string, deviceId?: string): DeviceSshKey {
  const match = KEY.exec(value.trim());
  if (!match || /[\r\n\0]/u.test(value.trim())) throw new Error("Invalid SSH public key.");
  const key = sshPublicKeyIdentity("ssh-ed25519 " + match[1]);
  if (key.identity !== "ssh-ed25519 " + match[1]) throw new Error("Invalid SSH public key.");
  const name = label.replace(/[\x00-\x1f\x7f]/gu, " ").replace(/\s+/gu, " ").trim();
  return { ...key, label: Array.from(name).slice(0, 64).join(""), ...(deviceId ? { deviceId } : {}) };
}

function render(original: string, scope: string, requested: readonly DeviceSshKey[], removeOnly: boolean) {
  const lines = original.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const seen = new Set<string>();
  let block: string | undefined, first = -1, last = -1;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/u, "");
    const marker = MARK.exec(line);
    if (!marker) {
      if (/^# joko ssh (?:begin|end)/u.test(line) || block === scope &&
        !/^ssh-ed25519 [A-Za-z0-9+/]{68} joko-(?:manual|device)$/u.test(line)) throw new Error("Invalid managed SSH section.");
      continue;
    }
    const owner = marker[2]!;
    if (marker[1] === "begin") {
      if (block || seen.has(owner)) throw new Error("Ambiguous managed SSH section.");
      seen.add(owner);
      block = owner;
      if (owner === scope) first = index;
    } else {
      if (block !== owner) throw new Error("Mismatched managed SSH section.");
      if (owner === scope) last = index;
      block = undefined;
    }
  }
  if (block) throw new Error("Unclosed managed SSH section.");
  const before = first < 0 ? "" : lines.slice(0, first).join("");
  const after = first < 0 ? original : lines.slice(last + 1).join("");
  const retained = new Set(first < 0 ? [] : lines.slice(first + 1, last).map(raw => raw.trimEnd()));
  const keys = removeOnly ? requested.filter(key => retained.has(authorizedLine(key))) : requested;
  if (!keys.length) return { text: before + after, published: [] };

  // A pre-existing entry may carry restrictions. Never add a second, less restricted copy.
  const occupied = new Set(Array.from((before + after).matchAll(/(?:^|[ \t])ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?=\s|$)/gmu), m => m[1]));
  const managed = ["# joko ssh begin " + scope];
  for (const stored of keys) {
    const key = deviceSshKey(stored.identity, stored.label);
    const encoded = key.identity.split(" ")[1]!;
    if (key.fingerprint !== stored.fingerprint || occupied.has(encoded)) throw new Error("SSH key is already in use.");
    occupied.add(encoded);
    managed.push(authorizedLine(stored));
  }
  return { text: before + [...managed, "# joko ssh end " + scope, ""].join("\n") + after,
    published: keys.map(key => key.fingerprint) };
}

function authorizedLine(key: DeviceSshKey): string {
  return key.identity + (key.deviceId ? " joko-device" : " joko-manual");
}

function safeOwner(info: { readonly uid: number; readonly mode: number }): boolean {
  return process.platform === "win32" || info.uid === process.getuid?.() && (info.mode & 0o022) === 0;
}

/** Replace only this desktop's keys. The caller serializes mutations and fences the original settings operation. */
export async function publishDeviceSshKeys(
  home: string, deviceId: string, keys: readonly DeviceSshKey[], assertCurrent: () => void, removeOnly = false
): Promise<readonly string[]> {
  const directory = join(home, ".ssh");
  const file = join(directory, "authorized_keys");
  const scope = createHash("sha256").update(deviceId).digest("hex");
  assertCurrent();
  if (await realpath(home) !== home || !safeOwner(await lstat(home))) throw new Error("Unsafe home directory.");
  const previous = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!previous) {
    if (!keys.length || removeOnly) return [];
    assertCurrent();
    await mkdir(directory, { mode: 0o700 });
  }
  const parent = previous ?? await lstat(directory);
  if (!parent.isDirectory() || !safeOwner(parent) || await realpath(directory) !== directory) throw new Error("Unsafe SSH directory.");
  const target = await captureUserSelectedFile(file);
  if (target.path !== file || target.parent.dev !== parent.dev || target.parent.ino !== parent.ino) throw new Error("SSH directory changed.");
  let original = "";
  if (target.existing) {
    const current = await lstat(file);
    if (current.nlink !== 1 || !safeOwner(current) || !sameStableFile(target.existing, current)) throw new Error("Unsafe SSH file.");
    const bytes = await readRegularFileSnapshot(file, MAXIMUM_BYTES);
    original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (original.includes("\0")) throw new Error("Invalid SSH file.");
  }
  const { text, published } = render(original, scope, keys, removeOnly);
  assertCurrent();
  if (text !== original) await atomicWriteUserSelectedFile(target, Buffer.from(text), MAXIMUM_BYTES, assertCurrent);
  return published;
}

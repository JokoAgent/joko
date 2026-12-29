import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, posix, sep, win32 } from "node:path";
import { operationBodyHash } from "@joko/store";
import { isDisplayableLocalPath, type DocumentPathAuthorizer } from "@joko/tool-document";
import type { ArtifactStore } from "./artifact-store.js";
import { isShareCredentialPath } from "./hosted-agent-credentials.js";
import { ingestNetworkReplyFile, networkReplyBytes, replyContainsSecret } from "./partner-network-reply-files.js";
import type { RemoteWorkspaceAuthority } from "./remote-execution-router.js";
import { workspaceMediaTypeForPath } from "./workspace-file-media.js";

type Guard = () => void;
const unavailable = () => new Error("Cannot deliver this file. Check its path, size and original access.");
const protectedSegment = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.git|\.mozilla|\.var[\\/]app|Keychains?|keyrings|Login Data|Cookies|Local State|(?:Chrome(?: Beta| Dev| SxS)?|Edge(?: Beta| Dev| SxS)?|Brave-Browser|Vivaldi)[\\/]User Data|Firefox[\\/]Profiles|\.config[\\/](?:google-chrome[^\\/]*|chromium|microsoft-edge[^\\/]*|BraveSoftware|vivaldi|opera[^\\/]*)|Library[\\/](?:Safari|Cookies|Application Support[\\/](?:Google[\\/]Chrome[^\\/]*|Firefox|Microsoft Edge[^\\/]*|BraveSoftware|Chromium|Vivaldi)))(?:[\\/]|$)/iu;

function permitted(path: string) {
  return !!path.trim() && !/^[\\/]{2}|[\p{Cc}\p{Bidi_Control}]/u.test(path) && !protectedSegment.test(path) && !isShareCredentialPath(path);
}

export function deliveryPaths(files: readonly { path: string; title?: string }[], root: string, remote?: "win32" | "posix") {
  const paths = new Map<string, { path: string; relativeName?: string; title?: string }>();
  const system = (remote ? remote === "win32" : sep === "\\") ? win32 : posix;
  if (!system.isAbsolute(root) || !permitted(root)) throw unavailable();
  for (const file of files) {
    if (!permitted(file.path) || system === posix && file.path.includes("\\")
      || system === win32 && /^[a-z]:(?![\\/])/iu.test(file.path)) throw unavailable();
    const path = system.resolve(root, file.path);
    if (!permitted(path) || !remote && !isDisplayableLocalPath(path)) throw unavailable();
    if (system === win32 && (!/^[a-z]:\\/iu.test(path) || path.slice(3).split("\\").some(part =>
      /[:<>"|?*]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)))) throw unavailable();
    const name = system.relative(root, path);
    if (!name || name.split(system.sep).some(part => part.startsWith(".") && part !== "..")) throw unavailable();
    const external = name === ".." || name.startsWith(".." + system.sep) || system.isAbsolute(name);
    if (external && (remote || /(?:^|[\\/])\.joko(?:[\\/]|$)/iu.test(path))) throw unavailable();
    if (paths.has(path)) continue;
    const title = file.title?.trim();
    paths.set(path, { path, ...(external ? {} : { relativeName: name.replaceAll("\\", "/") }), ...(title ? { title } : {}) });
  }
  return [...paths.values()];
}

interface Source {
  readonly root: string;
  readonly path: string;
  readonly artifacts: ArtifactStore;
  readonly signal: AbortSignal;
  readonly check: Guard;
  readonly expiresAt: number;
}

/** Reuse group file inspection and immutable snapshots. A separate read grant
 * applies only to the same canonical external object seen before approval. */
export async function stageLocalDelivery(input: Source & {
  readonly relativeName?: string;
  readonly remainingBytes?: number;
  readonly authorize?: DocumentPathAuthorizer;
  readonly retain: (assertCurrent: Guard) => void;
}) {
  const { root, path, artifacts, check, signal, expiresAt } = input;
  const maximum = Math.min(input.remainingBytes ?? networkReplyBytes, networkReplyBytes, artifacts.maximumBlobBytes);
  check();
  if (!input.relativeName && !input.authorize) throw unavailable();
  if (await realpath(root) !== root || await realpath(path) !== path) throw unavailable();
  const expected = await lstat(path, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || !expected.dev || !expected.ino || expected.size < 1n ||
    expected.size > BigInt(maximum)) throw unavailable();
  check();
  if (!input.relativeName) {
    input.retain(await input.authorize!({ operation: "read", path, signal }));
    check();
  }
  const file = await ingestNetworkReplyFile(input.relativeName ? root : dirname(path), input.relativeName ?? basename(path),
    artifacts, maximum, signal, check, { expiresAt, expected });
  if (!file) throw unavailable();
  return file.artifact;
}

export async function stageRemoteDelivery(input: Source, remote: RemoteWorkspaceAuthority) {
  const { root, path, signal, artifacts, check, expiresAt } = input;
  const { files, binding } = remote;
  const system = remote.pathStyle === "win32" ? win32 : posix;
  const name = system.relative(root, path);
  if (binding.kind === "ssh" && remote.pathStyle !== "posix" || binding.workspaceRoot !== root || !system.isAbsolute(root)
    || !name || system.isAbsolute(name) || name.startsWith(".." + system.sep) || name === ".." || !permitted(path)) throw unavailable();
  check();
  if (await files.realpath(root, signal) !== root || await files.realpath(path, signal) !== path) throw unavailable();
  const before = await files.stat(path, signal);
  const peer = binding.kind === "device_peer";
  if (before.kind !== "file" || !Number.isSafeInteger(before.size) || before.size < 1
    || peer && (before.size > 64 * 1024 * 1024 || !before.version || !/^[a-f0-9]{64}$/u.test(before.version))
    || before.size > Math.min(networkReplyBytes, artifacts.maximumBlobBytes)) throw unavailable();
  check();
  const content = await files.read({ path, maximumBytes: before.size, allowTruncated: false, signal,
    ...(peer ? {} : { delivery: { root, expected: before, assertCurrent: check } }),
    ...(before.version === undefined ? {} : { expectedVersion: before.version }) });
  check();
  if (content.byteLength !== before.size || await files.realpath(path, signal) !== path
    || operationBodyHash(before) !== operationBodyHash(await files.stat(path, signal)) || replyContainsSecret(content)) throw unavailable();
  check();
  return artifacts.ingestBytes(content, { fileName: system.basename(path), mimeType: workspaceMediaTypeForPath(path), expiresAt, assertCurrent: check });
}

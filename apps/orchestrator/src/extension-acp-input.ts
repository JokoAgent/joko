import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, relative, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import type { AdapterContext, BlobRef, PromptInput } from "@joko/core";
import { captureWorkspaceInputPath } from "./workspace-input-path.js";

export type ResolveAcpFile = (blob: BlobRef) => Promise<{ readonly path: string; readonly fileName?: string }>;

type ResourceLink = { type: "resource_link"; uri: string; name: string; mimeType?: string };

export function attachmentName(value: string | undefined): string | undefined {
  const name = win32.basename(value ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, "").trim();
  return name && name !== "." && name !== ".." ? name.slice(0, 512) : undefined;
}

export async function prepareAcpResources(
  input: PromptInput, context: AdapterContext, resolveFile: ResolveAcpFile | undefined, guard: () => void
) {
  const links: ResourceLink[] = [];
  const checks: (() => void)[] = [];
  const capture = async (reference: string, directory: boolean) => {
    if (/^[A-Za-z]:/u.test(reference) || reference.split(/[\\/]/u).includes("..")) throw new Error("Invalid workspace path.");
    const entry = await captureWorkspaceInputPath(reference, directory, context.target.workspaceRoot, guard);
    checks.push(entry.assertCurrent);
    return entry.path;
  };
  for (const { blob, workspacePath } of input.files) {
    guard();
    if (!resolveFile) throw new Error("Missing file resolver.");
    const file = workspacePath === undefined ? await resolveFile(blob) : { path: await capture(workspacePath, false) };
    guard();
    checks.push(await verifyAttachment(file.path, blob, context.signal));
    links.push({ type: "resource_link", uri: pathToFileURL(file.path).href,
      name: attachmentName(file.fileName) ?? basename(file.path), mimeType: blob.mimeType });
  }
  for (const mention of input.mentions) {
    if (mention.kind !== "workspace_file" && mention.kind !== "workspace_directory") continue;
    guard();
    const range = mention.lineRange;
    if (range && (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)
      || range.startLine < 1 || range.endLine < range.startLine || range.endLine > 0xffff_ffff)) throw new Error("Invalid line range.");
    const path = await capture(mention.reference, mention.kind === "workspace_directory");
    links.push({ type: "resource_link", uri: pathToFileURL(path).href, name: attachmentName(mention.label) ?? basename(path) });
  }
  return { links, assertCurrent: () => { for (const check of checks) check(); } };
}

// The native reader opens a URI later. Bind the verified bytes to the same
// regular file until the transport actually accepts the message.
async function verifyAttachment(path: string, blob: BlobRef, signal: AbortSignal) {
  if (!isAbsolute(path) || relative(path, realpathSync(path)) !== "") throw new Error("Invalid file path.");
  const handle = await open(path, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(blob.byteLength)) throw new Error("Unexpected attachment size.");
    const assertCurrent = () => {
      const current = lstatSync(path, { bigint: true });
      if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size
        || current.ctimeNs !== before.ctimeNs || current.mtimeNs !== before.mtimeNs || relative(path, realpathSync(path)) !== "") {
        throw new Error("File changed before dispatch.");
      }
    };
    assertCurrent();
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      bytes += chunk.length;
      if (bytes > blob.byteLength) throw new Error("Unexpected attachment size.");
      hash.update(chunk);
    }
    if (bytes !== blob.byteLength || hash.digest("hex") !== blob.sha256) throw new Error("File integrity mismatch.");
    assertCurrent();
    return assertCurrent;
  } finally { await handle.close(); }
}

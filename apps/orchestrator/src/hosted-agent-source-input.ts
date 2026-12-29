import { isAbsolute, posix, relative, sep, win32 } from "node:path";
import { captureWorkspaceInputPath } from "./workspace-input-path.js";
import { validInputMentionRanges, type AdapterContext, type DurableNativeDispatchPreparation, type PromptInput } from "@joko/core";
import { HostedAgentSourceResources, projectSourceInput } from "./hosted-agent-source-resources.js";
import type { SourceAttachmentPreparation } from "./hosted-agent-source-attachments.js";

/** References retain the task computer's identity; only their virtual native
 * paths enter the prompt. File contents still pass through the Source gate. */
export async function prepareSourceWorkspaceInput(input: PromptInput, context: AdapterContext, options: {
  readonly shadow: string; readonly workspaceId: string; readonly resources: HostedAgentSourceResources; readonly assertCurrent: () => void;
  readonly attachments?: SourceAttachmentPreparation;
  readonly capturePath?: (reference: string, directory: boolean, stageFile: boolean) => Promise<{ readonly path: string; readonly nativePath: string; readonly assertCurrent: () => void; readonly validate?: () => Promise<void>; readonly release?: () => Promise<void> }>;
}): Promise<{ readonly input: PromptInput; readonly assertCurrent: () => void; readonly commit?: (preparation: DurableNativeDispatchPreparation) => Promise<void> }> {
  const guard = () => { context.signal.throwIfAborted(); options.assertCurrent(); };
  guard();
  if (input.files.length && !options.attachments || input.files.length + input.mentions.length + input.images.length > 256
    || !validInputMentionRanges(input.text, input.mentions, input.mentionRanges ?? [], input.pastedTextRanges ?? [])) throw new Error("The Source input shape is unsupported or invalid.");
  const native = /^[A-Za-z]:|^\\/u.test(options.shadow) ? win32 : posix;
  if (!native.isAbsolute(options.shadow) || options.shadow.length > 16_384 || /[\x00-\x1f\x7f]/u.test(options.shadow)) throw new Error("The Source native workspace is invalid.");
  const blocks: string[] = [], guards = [guard], files: string[] = [], validations: (() => Promise<void>)[] = [];
  for (const [index, file] of input.files.entries()) {
    const workspace = file.workspacePath === undefined ? undefined : await (options.capturePath ? options.capturePath(file.workspacePath, false, true) : capturePath(file.workspacePath, false, context, options.shadow, guard));
    if (workspace && "validate" in workspace && typeof workspace.validate === "function") validations.push(workspace.validate as () => Promise<void>);
    try { const value = await options.attachments!.file(file, index, workspace); files.push(value.text); guards.push(value.assertCurrent); }
    finally { if (workspace && "release" in workspace && typeof workspace.release === "function") await workspace.release(); }
  }
  for (const mention of input.mentions) {
    guard();
    if (mention.kind === "resource") {
      const resource = options.resources.resolve(mention, context); blocks.push(resource.text); guards.push(resource.assertCurrent); continue;
    }
    if (mention.kind === "artifact") {
      if (!options.attachments) throw new Error("This Source Artifact requires its original authority resolver.");
      const value = await options.attachments.artifact(mention.reference, mention.sourceSessionId, mention.label); blocks.push(value.text); guards.push(value.assertCurrent); continue;
    }
    if (mention.kind !== "workspace_file" && mention.kind !== "workspace_directory") throw new Error("This Source mention requires its authority resolver.");
    if (mention.workspaceId !== options.workspaceId || !mention.reference || mention.reference.length > 4096
      || isAbsolute(mention.reference) || win32.isAbsolute(mention.reference) || /[\x00-\x1f\x7f]/u.test(mention.reference)) throw new Error("The Source workspace reference is stale or outside its workspace.");
    if (mention.lineRange !== undefined && (mention.kind !== "workspace_file" || !Number.isSafeInteger(mention.lineRange.startLine)
      || !Number.isSafeInteger(mention.lineRange.endLine) || mention.lineRange.startLine < 1 || mention.lineRange.endLine < mention.lineRange.startLine
      || mention.lineRange.endLine > 0xffff_ffff)) throw new Error("The Source line range is invalid.");
    const value = await (options.capturePath ? options.capturePath(mention.reference, mention.kind === "workspace_directory", false) : capturePath(mention.reference, mention.kind === "workspace_directory", context, options.shadow, guard));
    if ("validate" in value && typeof value.validate === "function") validations.push(value.validate as () => Promise<void>);
    guards.push(value.assertCurrent);
    blocks.push(`Workspace ${mention.kind === "workspace_directory" ? "directory" : "file"} reference: ${JSON.stringify({ name: mention.label,
      ...(mention.lineRange === undefined ? {} : { lineRange: { ...mention.lineRange } }) })}\nPath: ${value.nativePath}`);
  }
  const retained = options.attachments?.retained() ?? [];
  guards.push(...retained.map(file => file.assertCurrent));
  const prepared = projectSourceInput(input, context, blocks, guards, files, retained.map(file => file.text));
  const attachments = input.files.length || input.mentions.some(mention => mention.kind === "artifact");
  return { ...prepared, ...(attachments || validations.length ? { commit: async (preparation: DurableNativeDispatchPreparation) => {
    guard(); for (const validate of validations) { await validate(); guard(); } if (attachments) await options.attachments!.commit(preparation); guard();
  } } : {}) };
}

async function capturePath(reference: string, directory: boolean, context: AdapterContext, shadow: string, guard: () => void): Promise<{ readonly path: string; readonly nativePath: string; readonly assertCurrent: () => void }> {
  const native = /^[A-Za-z]:|^\\/u.test(shadow) ? win32 : posix;
  const root = context.target.workspaceRoot;
  const captured = await captureWorkspaceInputPath(reference, directory, root, guard);
  return { ...captured, nativePath: native.join(shadow, ...relative(root, captured.path).split(sep)) };
}

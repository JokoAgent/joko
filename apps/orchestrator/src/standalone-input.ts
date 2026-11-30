import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { type CallOptions, type Client } from "@connectrpc/connect";
import type { InputPartSchema, WorkspaceService } from "@joko/contracts";
import { NATIVE_PROMPT_IMAGE_MEDIA_TYPES } from "@joko/core";
import { z } from "zod";
import type { StandaloneFeatures } from "./standalone-deployment.js";
import type { WorkspaceService as RegisteredWorkspaces } from "./workspace-service.js";

export const standaloneTurnLimit = 64;
const text = z.string().max(60_000).refine(value => value.trim() !== "");
const attachment = z.strictObject({
  type: z.enum(["file", "image"]), path: z.string().min(1), mimeType: z.string().max(255).optional()
});
const turnsSchema = z.array(z.union([text, z.strictObject({ text, attachments: z.array(attachment).optional() })])).min(1).max(standaloneTurnLimit);
type Attachment = z.infer<typeof attachment>;
interface Turn<Part> { text: string; attachments: Part[] }
type ObservedAttachment = Attachment & { revision: string };

export function readStandaloneTurns(raw: string, policy: StandaloneFeatures["inputPolicy"]): Turn<Attachment>[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("The turns file must be a JSON array."); }
  const parsed = turnsSchema.safeParse(value);
  if (!parsed.success) throw new Error("Supply one to 64 turns with nonempty text (up to 60000 characters) and optional file or image attachments.");
  return parsed.data.map(turn => {
    const attachments = typeof turn === "string" ? [] : turn.attachments ?? [];
    if (attachments.length && !policy.attachments) throw new Error("Enable attachments in the standalone profile before supplying files.");
    if (attachments.length > policy.maxFiles) throw new Error("A turn exceeds the profile's attachment count limit.");
    return { text: typeof turn === "string" ? turn : turn.text, attachments };
  });
}

export async function inspectStandaloneTurns(workspaces: RegisteredWorkspaces, workspaceId: string, turns: Turn<Attachment>[],
  maxFileBytes: number, supportsImages: boolean, signal: AbortSignal): Promise<Turn<ObservedAttachment>[]> {
  const result: Turn<ObservedAttachment>[] = [];
  for (const turn of turns) {
    const attachments: ObservedAttachment[] = [];
    for (const item of turn.attachments) {
      const file = await workspaces.preview(workspaceId, item.path, 1, maxFileBytes, { signal, assertCurrent: () => signal.throwIfAborted() });
      if (item.mimeType && item.mimeType !== file.mediaType) throw new Error("The attachment MIME type differs from the workspace file.");
      if (item.type === "image" && (!supportsImages || !NATIVE_PROMPT_IMAGE_MEDIA_TYPES.includes(file.mediaType))) {
        throw new Error("Choose an image type and model that support native image input.");
      }
      attachments.push({ ...item, revision: file.entry.revision });
    }
    result.push({ text: turn.text, attachments });
  }
  return result;
}

export async function standaloneInputParts(client: Client<typeof WorkspaceService>, workspaceId: string, turn: Turn<ObservedAttachment>,
  maximumBytes: number, options: CallOptions): Promise<MessageInitShape<typeof InputPartSchema>[]> {
  const parts: MessageInitShape<typeof InputPartSchema>[] = [{ content: { case: "text", value: turn.text } }];
  for (const item of turn.attachments) {
    const { preview } = await client.readWorkspaceFile({ workspaceId, relativePath: item.path, expectedRevision: { opaqueRevision: item.revision },
      requireBlob: true, maximumBytes: BigInt(maximumBytes) }, options);
    const content = preview?.content;
    const blob = content?.case === "blob" ? content.value : content?.case === "image" ? content.value.blob : undefined;
    if (!blob || preview?.truncated || (item.type === "image" && content?.case !== "image")) throw new Error("Could not confirm the complete standalone attachment.");
    parts.push(item.type === "image" && content?.case === "image" ? { content } : { content: { case: "file", value: blob } });
  }
  return parts;
}

export async function standaloneProjectContext(workspaces: RegisteredWorkspaces, workspace: { id: string; root: string; trusted: boolean },
  enabled: boolean, signal: AbortSignal): Promise<{ status: "disabled" | "missing" | "empty" | "injected"; digest?: string; prompt?: string }> {
  if (!enabled) return { status: "disabled" };
  if (!workspace.trusted) throw new Error("Project context requires --trust-workspace.");
  const path = ".joko/project-knowledge/TOC.md";
  try { await lstat(join(workspace.root, path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw error;
  }
  const snapshot = await workspaces.preview(workspace.id, path, 32_000, 32_000, { signal, assertCurrent: () => signal.throwIfAborted() });
  if (snapshot.text === undefined || snapshot.truncated) throw new Error("The project context must be a complete UTF-8 table of contents.");
  const digest = createHash("sha256").update(snapshot.text).digest("hex");
  if (!snapshot.text.trim()) return { status: "empty", digest };
  const prompt = "<project-context-toc>\n" + snapshot.text.trim() + "\n</project-context-toc>";
  if (prompt.length > 8_000 || prompt.includes("\0")) throw new Error("The project context exceeds the private session instruction limits.");
  return { status: "injected", prompt, digest };
}

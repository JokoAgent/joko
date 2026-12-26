import { createHash, randomUUID } from "node:crypto";
import {
  NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD, evaluateOrderedPolicyRules, policyRiskForToolRisk,
  redactSecrets, type ProjectSnapshotRequest
} from "@joko/core";
import { operationBodyHash, StoreError } from "@joko/store";
import { prepareTaskAttachment } from "@joko/tool-document";
import { DOCUMENT_TOOL_POLICY_ID, DOCUMENT_TOOL_PROVIDER_ID } from "./document-tool-provider.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";
import { policySnapshotFor } from "./policy-settings.js";
import { persistedLocale } from "./service-locale.js";
import type { ProjectTurnAuthority } from "./session-project-checkout.js";

/** Only the Artifact service receives bytes. The reserved directory is
 * never an output path, and the model never receives a private file URL. */
export async function attachProjectDocument(
  owner: ProjectTurnAuthority, request: Extract<ProjectSnapshotRequest, { kind: "document" }>,
  signal: AbortSignal, assertTurn: () => void
): Promise<string> {
  const { store, session, item, artifacts, connectionId, attemptId } = owner;
  const { id: sessionId, targetId, backendId, binding, worktree } = session.descriptor;
  const { runId } = item, generation = binding.generation;
  if (!worktree?.checkoutPending || session.descriptor.planMode || item.executionOverrides?.planMode) {
    throw new StoreError("This project turn cannot create attachments.");
  }
  const document = prepareTaskAttachment(request.args);
  const { format, fileName, mimeType, content, title } = document;
  const target = store.getTarget(targetId).descriptor;
  const policy = policySnapshotFor(store, target);
  const denied = ["snapshot_document", ...(format === "docx" ? ["make_docx"] : [])].some(toolName =>
    evaluateOrderedPolicyRules(policy, { subjectKind: "mcp", toolProviderId: DOCUMENT_TOOL_PROVIDER_ID,
      toolName, risk: policyRiskForToolRisk("ambiguous") })?.action === "deny");
  const assertCurrent = () => {
    assertTurn();
    if (denied || !owner.includeToolPolicy(DOCUMENT_TOOL_POLICY_ID) ||
      policySnapshotFor(store, target).generation !== policy.generation ||
      store.findWorktreeActivation(sessionId) || store.getSession(sessionId).descriptor.planMode) {
      throw new StoreError("The original task no longer permits this document.");
    }
  };
  assertCurrent();
  await owner.worktrees.verifyReservation(session, { assertCurrent, signal });
  assertCurrent();
  const zh = persistedLocale(store) === "zh-CN";
  const preview = redactSecrets((title ? title + "\n\n" : "") + content);
  const approved = await owner.confirm({
    id: randomUUID(), queueId: item.id, connectionId, generation, tool: "snapshot_document",
    title: zh ? "将文档附到此任务？" : "Attach a document to this task?",
    summary: fileName + "\n" + (zh ? "仅保存为任务附件，项目文件保持不变。" : "Save as a task attachment. Project files stay unchanged.")
      + "\n\n" + (preview.length > 1800 ? preview.slice(0, 1800) + "…" : preview),
    assertCurrent
  }, signal);
  assertCurrent();
  if (!approved) throw new StoreError("The original device did not approve this attachment.");
  const bytes = await document.render();
  const digest = createHash("sha256").update(bytes).digest("hex");
  const roots = [worktree.repositoryRoot, worktree.path];
  await owner.worktrees.verifyReservation(session, { assertCurrent, signal });
  await artifacts.assertStorageSeparateFrom(roots, digest);
  assertCurrent();
  const staged = await artifacts.ingestBytes(bytes, { fileName, mimeType, expiresAt: Date.now() + 600_000, assertCurrent });
  let published = false;
  try {
    if (staged.sha256 !== digest || staged.byteLength !== bytes.length) throw new StoreError("The attachment bytes changed.");
    await artifacts.assertStorageSeparateFrom(roots, digest);
    await owner.worktrees.verifyReservation(session, { assertCurrent, signal });
    assertCurrent();
    const operationId = "project-document:" + operationBodyHash([sessionId, attemptId, request.callId]);
    const receipt = store.runOperation({
      id: operationId, connectionId, kind: "project_document",
      body: { sessionId, targetId, runId, attemptId, generation, sourceCommit: worktree.sourceCommit,
        format, inputHash: operationBodyHash([title ?? null, content]) }
    }, tx => {
      assertCurrent();
      const { blob } = tx.adoptSessionArtifact({ blob: tx.getArtifact(staged.id).blob, sessionId, runId });
      tx.appendEvent({ backendId, targetId, sessionId, runId, attemptId, generation, operationId,
        traceId: "artifact:" + blob.id, metadata: { namespace: "joko.project_document", fields: {
          [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: nativeBindingFingerprint(binding.opaqueRef)
        } }, payload: { type: "artifact", artifact: blob, purpose: "file" } });
      return { fileName, format, size: blob.byteLength, artifactId: blob.id };
    });
    published = !receipt.replayed;
    return JSON.stringify(receipt.value);
  } finally {
    if (!published) store.releaseArtifactStaging([staged.id]);
  }
}

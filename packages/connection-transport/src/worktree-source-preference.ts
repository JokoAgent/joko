import { createClient, type Transport } from "@connectrpc/connect";
import { WorktreeService, type TargetWorktreeSourcePreference } from "@joko/contracts";

export interface WorktreeSourcePreference {
  readonly revision: string;
  readonly projectBinding: string;
  readonly sequence: bigint;
  readonly sourceRef?: string;
}

export function readWorktreeSourcePreference(targetId: string, value: TargetWorktreeSourcePreference | undefined): WorktreeSourcePreference {
  if (!value || value.targetId !== targetId || !/^[a-f0-9]{64}$/u.test(value.projectBinding)
    || value.sequence < 0n || !/^[a-f0-9]{64}$/u.test(value.revision)
    || (value.sourceRef !== undefined && (value.sourceRef.length > 1024 || !/^refs\/(heads|remotes)\/[^\p{Cc}\u2028\u2029]+$/u.test(value.sourceRef)))) {
    throw new Error("The project returned an invalid source preference.");
  }
  return { revision: value.revision, sequence: value.sequence, projectBinding: value.projectBinding, ...(value.sourceRef && { sourceRef: value.sourceRef }) };
}

export async function writeWorktreeSourcePreference(transport: Transport, targetId: string, expectedRevision: string,
  sourceRef: string | undefined, signal: AbortSignal): Promise<WorktreeSourcePreference> {
  signal.throwIfAborted();
  const response = await createClient(WorktreeService, transport).setTargetWorktreeSourcePreference(
    { targetId, expectedRevision, sourceRef }, { signal });
  signal.throwIfAborted();
  const saved = readWorktreeSourcePreference(targetId, response.preference);
  if (saved.sourceRef !== sourceRef) throw new Error("The project did not confirm the selected source branch.");
  return saved;
}

export async function* watchWorktreeSourcePreference(transport: Transport, targetId: string,
  initial: WorktreeSourcePreference, signal: AbortSignal): AsyncIterable<WorktreeSourcePreference> {
  const { projectBinding } = initial;
  let previous = initial;
  for await (const response of createClient(WorktreeService, transport)
    .watchTargetWorktreeSourcePreference({ targetId, projectBinding }, { signal })) {
    if (signal.aborted) return;
    const value = readWorktreeSourcePreference(targetId, response.preference);
    if (value.projectBinding !== projectBinding || (value.sequence === previous.sequence && value.revision !== previous.revision)) {
      throw new Error("The project source changed outside the original connection.");
    }
    if (value.sequence <= previous.sequence) continue;
    previous = value;
    yield value;
  }
}

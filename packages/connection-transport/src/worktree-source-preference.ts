import { createClient, type Transport } from "@connectrpc/connect";
import { WorktreeService, NewTaskCheckoutMode, type NewTaskCheckoutDefault, type TargetWorktreeSourcePreference } from "@joko/contracts";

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

const checkoutModes = {
  main: NewTaskCheckoutMode.MAIN,
  immediate: NewTaskCheckoutMode.IMMEDIATE,
  "on-demand": NewTaskCheckoutMode.ON_DEMAND
} as const;
export type WorktreePreference = keyof typeof checkoutModes;
export interface CheckoutDefault {
  readonly mode: WorktreePreference;
  readonly revision: string;
  readonly sequence: bigint;
  readonly projectBinding: string;
  readonly atRepositoryRoot: boolean;
}

export function inheritedCheckoutMode(value: CheckoutDefault, canDefer: boolean, scope: "directory" | "repository"): WorktreePreference {
  if (scope === "directory" && !value.atRepositoryRoot) return "main";
  // A fresh computer prefers deferred checkout on a capable Backend.
  // Never downgrade an explicitly saved selection on capability loss.
  return value.sequence === 0n && value.mode === "on-demand" && !canDefer ? "immediate" : value.mode;
}

export function readCheckoutDefault(targetId: string, projectBinding: string | undefined, value: NewTaskCheckoutDefault | undefined): CheckoutDefault {
  const mode = (Object.keys(checkoutModes) as WorktreePreference[]).find(key => checkoutModes[key] === value?.mode);
  if (!value || !mode || value.targetId !== targetId || !projectBinding || !/^[a-f0-9]{64}$/u.test(projectBinding)
    || value.projectBinding !== projectBinding || value.sequence < 0n || !/^[a-f0-9]{64}$/u.test(value.revision)) {
    throw new Error("The project returned an invalid checkout default.");
  }
  return { mode, revision: value.revision, sequence: value.sequence, projectBinding, atRepositoryRoot: value.atRepositoryRoot };
}

export async function writeCheckoutDefault(transport: Transport, targetId: string, previous: CheckoutDefault,
  mode: WorktreePreference, signal: AbortSignal): Promise<CheckoutDefault> {
  signal.throwIfAborted();
  const response = await createClient(WorktreeService, transport).setNewTaskCheckoutDefault(
    { targetId, expectedRevision: previous.revision, mode: checkoutModes[mode] }, { signal });
  signal.throwIfAborted();
  const saved = readCheckoutDefault(targetId, previous.projectBinding, response.checkoutDefault);
  if (saved.mode !== mode || saved.atRepositoryRoot !== previous.atRepositoryRoot || saved.sequence < previous.sequence
    || (saved.sequence === previous.sequence && (saved.revision !== previous.revision || saved.mode !== previous.mode))
    || (saved.sequence > previous.sequence && saved.revision === previous.revision)) {
    throw new Error("The computer did not confirm the requested checkout default.");
  }
  return saved;
}

export interface WorktreePreferenceUpdate {
  readonly sourcePreference?: WorktreeSourcePreference;
  readonly checkoutDefault?: CheckoutDefault;
}

export async function* watchWorktreePreferences(transport: Transport, targetId: string,
  initial: WorktreeSourcePreference, signal: AbortSignal, initialDefault?: CheckoutDefault): AsyncIterable<WorktreePreferenceUpdate> {
  const snapshots = createClient(WorktreeService, transport)
    .watchTargetWorktreePreferences({ targetId, projectBinding: initial.projectBinding }, { signal });
  yield* worktreePreferenceUpdates(snapshots, targetId, initial, signal, initialDefault);
}

// Source changes and computer defaults have independent revision counters.
// A default-only notification must not select a different source branch.
export async function* worktreePreferenceUpdates(snapshots: AsyncIterable<{
  readonly sourcePreference?: TargetWorktreeSourcePreference;
  readonly checkoutDefault?: NewTaskCheckoutDefault;
}>, targetId: string, initial: WorktreeSourcePreference, signal: AbortSignal, initialDefault?: CheckoutDefault): AsyncIterable<WorktreePreferenceUpdate> {
  const { projectBinding } = initial;
  let previous = initial;
  let lastDefault = initialDefault;
  for await (const response of snapshots) {
    if (signal.aborted) return;
    const value = readWorktreeSourcePreference(targetId, response.sourcePreference);
    if (value.projectBinding !== projectBinding || (value.sequence === previous.sequence && value.revision !== previous.revision)) {
      throw new Error("The project source changed outside the original connection.");
    }
    const choice = readCheckoutDefault(targetId, projectBinding, response.checkoutDefault);
    if (lastDefault && (lastDefault.atRepositoryRoot !== choice.atRepositoryRoot
      || (lastDefault.sequence === choice.sequence && (choice.revision !== lastDefault.revision || choice.mode !== lastDefault.mode)))) {
      throw new Error("The project checkout default changed outside the original connection.");
    }
    const sourceChanged = value.sequence > previous.sequence;
    const defaultChanged = !lastDefault || choice.sequence > lastDefault.sequence;
    if (sourceChanged) previous = value;
    if (defaultChanged) lastDefault = choice;
    if (sourceChanged || defaultChanged) yield {
      ...(sourceChanged && { sourcePreference: value }),
      ...(defaultChanged && { checkoutDefault: choice })
    };
  }
}

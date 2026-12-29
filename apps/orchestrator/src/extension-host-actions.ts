import { createHmac } from "node:crypto";
import { z } from "zod";
import { EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_HOST_UI_PERMISSION,
  EXTENSION_HOST_UI_CONTEXT_PERMISSION, isExtensionSelectedText } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import { extensionControlSession } from "./extension-remote-status.js";
import { acceptsAssistantSelection, hostActionVisible } from "./extension-surface-manifest.js";
import { composerArguments, type ComposerInput } from "./extension-composer.js";
import { projectMessageAction } from "./extension-message-actions.js";
import { policySnapshotFor } from "./policy-settings.js";

export interface ExtensionHostAction {
  readonly extensionId: string; readonly revision: bigint;
  readonly sessionId: string; readonly generation: bigint;
  readonly kind: "command" | "contribution"; readonly id: string;
  readonly connectionId: string; readonly signal: AbortSignal; readonly assertCurrent: () => void;
  readonly composer?: ComposerInput;
  readonly list?: true; readonly value?: string; readonly selectionToken?: string;
  readonly selectedText?: string;
  readonly message?: import("@joko/contracts").ExtensionMessageInput;
  readonly remoteStatus?: import("@joko/contracts").ExtensionRemoteStatusOwner;
  readonly statusSubscriptionId?: string;
}

export interface ExtensionHostItems {
  readonly items: { value: string; title: string; disabled: boolean }[];
  readonly selectionToken: string;
}

const label = z.string().min(1).max(128).refine(value => value.trim() === value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const presentation = z.strictObject({
  visible: z.boolean().optional(), disabled: z.boolean().optional(),
  items: z.array(z.strictObject({ id: label, title: label, visible: z.boolean().optional(), disabled: z.boolean().optional() })).max(64)
});

/** Arguments and target come from the inspected package and original task.
 * A client selects only a declared action and (when applicable) a displayed value. */
export function resolveHostAction(request: ExtensionHostAction, extension: ExtensionCatalogDescriptor, store: OperationalStore) {
  request.signal.throwIfAborted(); request.assertCurrent();
  const host = extension.hostUi;
  const control = request.kind === "contribution" ? host?.contributions.find(item => item.id === request.id) : undefined;
  const session = extensionControlSession(store, request.sessionId, extension, control, request.remoteStatus);
  if (!session || session.worktree?.checkoutPending || BigInt(session.binding.generation) !== request.generation
    || !store.getTarget(session.targetId).descriptor.trusted || extension.id !== request.extensionId || extension.revision !== request.revision
    || extension.owner.kind !== "resource" || !extension.enabled || !extension.installed || !host || !extension.runtime
    || host.extensionEntry !== extension.runtime.extensionEntry || !["ready", "not_required"].includes(extension.setup.state)
    || !extension.permissions.some(item => item.id === EXTENSION_HOST_UI_PERMISSION && item.granted)
    || extension.permissions.some(item => item.required && !item.granted)) throw new Error("The original plugin control is unavailable.");
  if (request.remoteStatus && (request.message || request.composer || request.list || request.selectedText !== undefined
    || request.selectionToken !== undefined || request.value !== undefined)) throw new Error("Remote status accepts only the approved button.");
  const action = request.kind === "command" ? host.commands?.find(item => item.id === request.id) : control;
  if (request.message && !control?.messageAccess) throw new Error("Message access was not declared.");
  const message = control?.messageAccess ? projectMessageAction(request, extension, control.messageAccess, store) : undefined;
  if (control?.position === "message.selection" ? !acceptsAssistantSelection(control) || !isExtensionSelectedText(request.selectedText)
    || request.composer || request.list || request.value !== undefined || request.selectionToken !== undefined
    || !extension.permissions.some(item => item.id === EXTENSION_HOST_UI_CONTEXT_PERMISSION && item.granted)
    : request.selectedText !== undefined) throw new Error("The selected text is not available for this control.");
  if (request.composer) {
    const permission = request.composer.type === "attachment" ? EXTENSION_COMPOSER_ATTACHMENT_PERMISSION : EXTENSION_COMPOSER_COMPLETION_PERMISSION;
    if (!extension.permissions.some(item => item.id === permission && item.granted))
      throw new Error("Composer input is not approved.");
  }
  const tool = action?.tool;
  if (!tool || control?.visible === false && !control.dynamicItems || !extension.runtime.tools.some(item => item.name === tool)
    || !hostActionVisible(extension.runtime, tool))
    throw new Error("The original plugin tool is unavailable.");
  if (control?.dynamicItems) {
    if (request.list ? request.value !== undefined || request.selectionToken !== undefined : !request.value || !request.selectionToken)
      throw new Error("A current dynamic plugin choice is required.");
  } else if (request.list || request.selectionToken !== undefined || (control?.options
    ? !control.options.some(option => option.value === request.value) : request.value !== undefined))
    throw new Error("The plugin choice was not declared.");
  return { session, tool, message, dynamic: control?.dynamicItems === true, visible: control?.visible === true,
    policyGeneration: policySnapshotFor(store, store.getTarget(session.targetId).descriptor).generation,
    args: { ...action.arguments, ...composerArguments(control, request.composer), ...(request.value === undefined ? {} : { value: request.value }),
      ...(message === undefined ? {} : { message }),
      ...(request.selectedText === undefined ? {} : { selection: request.selectedText }) } };
}

/** Never accept a selection from another task, connection, sandbox or prior
 * presentation. Read the current snapshot again immediately before dispatch. */
export function hostActionItems(request: ExtensionHostAction, instance: string, raw: unknown, initiallyVisible: boolean,
  redact: (text: string) => string): ExtensionHostItems {
  const state = presentation.parse(raw);
  if (new Set(state.items.map(item => item.id)).size !== state.items.length) throw new Error("Ambiguous plugin choices.");
  const items = (state.visible ?? initiallyVisible) ? state.items.filter(item => item.visible !== false).map(item => {
    if (redact(item.id) !== item.id) throw new Error("The plugin choice contains a protected value.");
    return { value: item.id, title: redact(item.title), disabled: !!(state.disabled || item.disabled) };
  }) : [];
  const selectionToken = createHmac("sha256", instance).update(JSON.stringify([request.connectionId, request.extensionId,
    request.revision.toString(), request.sessionId, request.generation.toString(), request.id, items])).digest("hex");
  if (!request.list && (selectionToken !== request.selectionToken || !items.some(item => item.value === request.value && !item.disabled)))
    throw new Error("The original plugin choices changed.");
  return { items, selectionToken };
}

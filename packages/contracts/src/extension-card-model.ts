import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import type { AppDefaultModelRouteValue } from "./app-default-model.js";

const actionIdPattern = /^[A-Za-z0-9_:-]{1,128}$/u;
const routeFields = new Set(["backendId", "providerId", "modelId", "effort", "fastMode", "modelGroup"]);

export interface ExtensionCardModelSelection extends AppDefaultModelRouteValue { readonly modelGroup?: string }

export interface ExtensionCardModelPicker {
  readonly actionId: string;
  readonly current?: ExtensionCardModelSelection;
  readonly clearAction?: { readonly id: string; readonly label: string };
}

export function parseExtensionCardModelSelection(value: unknown): ExtensionCardModelSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !routeFields.has(key))) return;
  const { backendId, providerId, modelId, effort, fastMode, modelGroup } = value as Record<string, unknown>;
  const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 512
    && id.trim() === id && !/[\u0000-\u001f\u007f]/u.test(id);
  if (!validId(backendId) || !validId(providerId) || !validId(modelId) || typeof effort !== "string" || effort.length > 64
    || /[\u0000-\u001f\u007f]/u.test(effort) || typeof fastMode !== "boolean" && fastMode !== "ultrafast"
    || modelGroup !== undefined && (!validId(modelGroup) || modelGroup.length > 96)) return;
  return { backendId, providerId, modelId, effort, fastMode, ...(typeof modelGroup === "string" ? { modelGroup } : {}) };
}

export function readExtensionCardModelValue(raw: string): ExtensionCardModelSelection | undefined {
  if (!raw || raw.length > 2048) return;
  try { return parseExtensionCardModelSelection(JSON.parse(raw)); } catch { return; }
}

export function readExtensionCardModelClear(action: string | undefined, label: string | undefined): ExtensionCardModelPicker["clearAction"] {
  const id = action?.trim(), text = label?.trim();
  return id && actionIdPattern.test(id) && text && text.length <= 64 && !/[\u0000-\u001f\u007f]/u.test(text) ? { id, label: text } : undefined;
}

/** Read the same current, enabled button declaration on the host and both clients. */
export function readExtensionCardModelPickers(html: string): Map<string, ExtensionCardModelPicker> {
  const pickers = new Map<string, ExtensionCardModelPicker>();
  const visit = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
    for (const element of parent.childNodes) {
      if (!("tagName" in element)) continue;
      if (element.tagName === "button") {
        const attrs = new Map(element.attrs.map(attr => [attr.name, attr.value]));
        const actionId = attrs.get("data-joko-action"), raw = attrs.get("data-joko-model-select");
        if (actionId && actionIdPattern.test(actionId) && raw !== undefined && !attrs.has("disabled") && !pickers.has(actionId)) {
          const current = readExtensionCardModelValue(raw);
          const clearAction = readExtensionCardModelClear(attrs.get("data-joko-model-clear-action"), attrs.get("data-joko-model-clear-label"));
          pickers.set(actionId, { actionId, ...(current ? { current } : {}), ...(clearAction ? { clearAction } : {}) });
        }
      }
      visit(element);
    }
  };
  visit(parseFragment(html));
  const clearCounts = new Map<string, number>();
  for (const { clearAction } of pickers.values()) {
    if (clearAction) clearCounts.set(clearAction.id, (clearCounts.get(clearAction.id) ?? 0) + 1);
  }
  for (const [id, picker] of pickers) {
    const { clearAction, ...selection } = picker;
    if (clearAction && (pickers.has(clearAction.id) || clearCounts.get(clearAction.id) !== 1)) pickers.set(id, selection);
  }
  return pickers;
}

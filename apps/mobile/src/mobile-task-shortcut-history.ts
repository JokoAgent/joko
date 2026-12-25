import type { MobileTaskHeaderAction } from "./MobileTaskHeader";

const history = new Map<string, { used: string[]; available: string[] }>();
const key = (action: MobileTaskHeaderAction) => action.shortcut?.key ?? action.id;

export function rememberTaskShortcut(scope: string, selected: MobileTaskHeaderAction, actions: readonly MobileTaskHeaderAction[]) {
  if (selected.disabled || !(selected.shortcut || selected.id === "remote-desktop" || selected.id === "files")) return;
  const id = key(selected), used = history.get(scope)?.used ?? [];
  history.delete(scope);
  history.set(scope, {
    used: [id, ...used.filter(item => item !== id)].slice(0, 2),
    available: actions.filter(action => action.shortcut).map(key)
  });
  if (history.size > 100) history.delete(history.keys().next().value!);
}

export function headerTaskShortcuts(scope: string, actions: readonly MobileTaskHeaderAction[]): MobileTaskHeaderAction[] {
  const builtIn = (id: string) => actions.filter(item => item.id === id);
  const contextual = actions.filter(item => item.shortcut);
  const choices = [...builtIn("remote-desktop"), ...contextual, ...builtIn("files")].filter(action => !action.disabled);
  const recent = history.get(scope);
  const used = recent?.used.flatMap(id => choices.filter(item => key(item) === id)) ?? [];
  const fresh = contextual.filter(item => !recent?.available.includes(key(item)));
  const selected = new Set<string>(), icons = new Set<string>();
  for (const action of [used[0], ...fresh, used[1], ...contextual, ...choices]) {
    if (!action || action.disabled) continue;
    const icon = action.shortcut?.icon ?? action.id;
    if (icons.has(icon)) continue;
    icons.add(icon); selected.add(action.id);
    if (selected.size === 2) break;
  }
  return choices.filter(action => selected.has(action.id));
}

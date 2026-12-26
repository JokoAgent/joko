import { useSyncExternalStore } from "react";
import type { ConnectionProfile } from "./model.js";
import { sha256HexSync } from "./web-crypto.js";

// A renderer failure belongs to this tab, not a task, a shared snapshot or a
// server diagnostics bundle. Never serialize thrown values or React stacks.
const STORE = "joko.sidebarDiagnostics.v1";
const LIMIT = 12;
const components = ["Sidebar", "SidebarTaskList", "SidebarRail"] as const;
const kinds = ["TypeError", "RangeError", "Error", "Unknown"] as const;
type Component = typeof components[number];
interface SidebarFailure {
  readonly owner: string;
  readonly component: Component;
  readonly kind: typeof kinds[number];
  readonly at: number;
  readonly count: number;
}

export function sidebarDiagnosticOwner(profile?: ConnectionProfile): string | undefined {
  if (!profile) return undefined;
  return sha256HexSync(new TextEncoder().encode(JSON.stringify([profile.id, profile.deviceId, profile.serverId, profile.origin])));
}

function restore(): readonly SidebarFailure[] {
  try {
    const raw = window.sessionStorage.getItem(STORE);
    if (!raw || raw.length > 8192) return [];
    const stored: unknown = JSON.parse(raw);
    if (!Array.isArray(stored)) return [];
    return stored.slice(-LIMIT).flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const { owner, component, kind, at, count } = item;
      if (typeof owner !== "string" || !/^[a-f0-9]{64}$/u.test(owner) || !components.includes(component)
        || !kinds.includes(kind) || !Number.isSafeInteger(at) || at <= 0 || at > Date.now()
        || !Number.isSafeInteger(count) || count < 1 || count > 999) return [];
      return [{ owner, component, kind, at, count }];
    });
  } catch { return []; }
}

let recent: readonly SidebarFailure[] | undefined;
const listeners = new Set<() => void>();
function subscribe(changed: () => void): () => void {
  listeners.add(changed);
  return () => { listeners.delete(changed); };
}
function snapshot(): readonly SidebarFailure[] { return recent ??= restore(); }
function update(rows: readonly SidebarFailure[]): void {
  recent = rows.slice(-LIMIT);
  try {
    if (recent.length) window.sessionStorage.setItem(STORE, JSON.stringify(recent));
    else window.sessionStorage.removeItem(STORE);
  } catch { /* Still show the local report with storage disabled. */ }
  for (const changed of listeners) changed();
}

export function recordSidebarFailure(owner: string | undefined, component: Component, error: unknown): void {
  if (!owner) return;
  let kind: SidebarFailure["kind"] = "Unknown";
  try {
    kind = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : error instanceof Error ? "Error" : "Unknown";
  } catch { /* A thrown proxy can reject prototype reads. */ }
  const rows = snapshot();
  const previous = rows.find(row => row.owner === owner && row.component === component && row.kind === kind);
  const at = Date.now();
  // Coalesce the same crash during a burst of failed remounts.
  if (previous && at >= previous.at && at - previous.at < 1000) return;
  update([...rows.filter(row => row !== previous), { owner, component, kind, at, count: Math.min(999, (previous?.count ?? 0) + 1) }]);
}

export function useSidebarDiagnostics(profile?: ConnectionProfile) {
  const owner = sidebarDiagnosticOwner(profile);
  const rows = useSyncExternalStore(subscribe, snapshot);
  return {
    failures: rows.filter(row => row.owner === owner).reverse(),
    dismiss: () => update(snapshot().filter(row => row.owner !== owner))
  };
}

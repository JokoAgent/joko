import type { OperationApi } from "./model.js";

export function validWorktreeName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20 && /^[a-z0-9]+(?:-[a-z0-9]+){0,5}$/u.test(value);
}

export function matchesWorktreeName(requested: string | undefined, branch: string | undefined): boolean {
  if (requested === undefined) return true;
  if (!branch || !validWorktreeName(requested)) return false;
  const prefix = "joko/ephemeral/" + requested + "-";
  return branch.startsWith(prefix) && /^[a-f0-9]{12}-[a-f0-9]{8}$/u.test(branch.slice(prefix.length));
}

/** The excerpt leaves the editor only on submit, never on a keystroke or
 * provisional warm-up. Old nodes without this RPC keep assigning their own name. */
export async function resolveTaskWorktreeName(api: Pick<OperationApi, "suggestWorktreeName">, targetId: string,
  revision: bigint, text: string, signal: AbortSignal): Promise<string | undefined> {
  const excerpt = text.trim().slice(0, 2_000).replace(/[\ud800-\udbff]$/u, "");
  if (!excerpt || !targetId || revision < 1n || !api.suggestWorktreeName || signal.aborted) return;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 8_000);
  const lifetime = AbortSignal.any([signal, timeout.signal]);
  try {
    const stopped = new Promise<undefined>(resolve => lifetime.addEventListener("abort", () => resolve(undefined), { once: true }));
    const name = await Promise.race([stopped, api.suggestWorktreeName(targetId, revision, excerpt, lifetime)]);
    return !lifetime.aborted && validWorktreeName(name) ? name : undefined;
  } catch {
    return undefined;
  } finally { clearTimeout(timer); timeout.abort(); }
}

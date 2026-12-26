// The signed console helper can fall back to Control-Command-Q. Yield that
// binding for the whole lifetime of every helper capable of sending it.
const users = new Set<symbol>();
const listeners = new Set<() => void>();

export function macLockShortcutReserved(accelerator: string | null): boolean {
  if (!accelerator || users.size === 0) return false;
  const parts = accelerator.toLowerCase().split("+");
  return parts.length === 3 && parts[2] === "q" && (parts.includes("ctrl") || parts.includes("control"))
    && parts.some(part => ["command", "commandorcontrol", "meta", "super"].includes(part));
}

export function observeMacLockShortcut(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function reserveMacLockShortcut(): () => void {
  const owner = Symbol();
  users.add(owner);
  if (users.size === 1) for (const listener of listeners) listener();
  return () => {
    if (users.delete(owner) && users.size === 0) for (const listener of listeners) listener();
  };
}

export const standaloneDefaultTimeoutMs = 30 * 60_000;

/** Leave cleanup time before the outer deadline while keeping stall strictly below total timeout. */
export function standaloneTurnStallMs(timeoutMs: number): number {
  if (timeoutMs <= 1250) return Math.max(1, Math.floor(timeoutMs * 0.8));
  return Math.max(1000, Math.min(timeoutMs - 10_000, Math.floor(timeoutMs * 0.8)));
}

export function standaloneTimeout(owner = "headless", milliseconds?: string) {
  if (owner !== "headless" && owner !== "external") throw new Error("Choose headless or external for --timeout-owner.");
  if (owner === "external") {
    if (milliseconds !== undefined) throw new Error("--timeout-ms cannot be used with an external timeout owner.");
    return { timeoutOwner: owner, timeoutMs: null, turnStallMs: null } as const;
  }
  const timeoutMs = Number(milliseconds ?? standaloneDefaultTimeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 86_400_000) throw new Error("The per-turn timeout must be between 1000 and 86400000 ms.");
  return { timeoutOwner: owner, timeoutMs, turnStallMs: standaloneTurnStallMs(timeoutMs) } as const;
}

import { validateAntigravityVerificationUrl } from "@joko/contracts";
export { validateAntigravityVerificationUrl };

import type { VerificationCardRequest } from "./input-handoff/account-verification.js";

export type StartVerification = (input: Omit<VerificationCardRequest, "sessionId">, signal: AbortSignal) =>
  Promise<{ update(url: string): void; verified(): void; cancel(): void } | undefined>;

export async function recoverAntigravityVerification(
  start: StartVerification, read: (signal: AbortSignal) => Promise<Record<string, unknown> | undefined>, signal: AbortSignal
): Promise<"ready" | "cancelled" | "unavailable"> {
  if (signal.aborted) return "cancelled";
  const interrupted = new AbortController();
  const active = AbortSignal.any([signal, interrupted.signal]);
  const probe = () => read(active).catch(() => undefined);
  const initial = validateAntigravityVerificationUrl(await probe() ?? {});
  if (active.aborted) return "cancelled";
  if (!initial) return "unavailable";
  let requested = false;
  let wake: (() => void) | undefined;
  const check = () => { requested = true; wake?.(); };
  const ended = () => interrupted.abort();
  let card: Awaited<ReturnType<StartVerification>>;
  try {
    card = await start({ url: initial, check, ended }, active);
    if (!card) return active.aborted ? "cancelled" : "unavailable";
    let lastRefresh = Date.now();
    let nextProbe = lastRefresh + 30_000;
    while (!active.aborted) {
      if (!requested && Date.now() < nextProbe) {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); active.removeEventListener("abort", done); wake = undefined; resolve(); };
          const timer = setTimeout(done, nextProbe - Date.now());
          wake = done;
          active.addEventListener("abort", done, { once: true });
        });
      }
      if (active.aborted) break;
      const refresh = requested || Date.now() - lastRefresh >= 180_000;
      requested = false;
      nextProbe = Date.now() + 30_000;
      const status = await probe();
      if (active.aborted) break;
      if (status?.["status"] === "ready") {
        card.verified();
        return "ready";
      }
      const updated = validateAntigravityVerificationUrl(status ?? {});
      if (refresh && updated) { card.update(updated); lastRefresh = Date.now(); }
    }
    return "cancelled";
  } finally { card?.cancel(); }
}

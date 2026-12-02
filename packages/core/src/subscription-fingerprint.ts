import { createHash } from "node:crypto";

/** Match only an issuing account's subject within its own workspace. */
export function subscriptionPrincipal(subject: unknown, workspace: unknown): string | undefined {
  const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_|-]{0,255}$/u.test(value);
  if (!identifier(subject) || !identifier(workspace)) return undefined;
  return createHash("sha256").update(subject).update("\0").update(workspace).digest("hex");
}

export function subscriptionFingerprint(audience: string, issuer: "openai-chatgpt" | "anthropic-claude", principal: string): string {
  if (!audience || audience.trim() !== audience || audience.length > 1024 || /[\u0000-\u001f\u007f]/u.test(audience)
    || !/^[a-f0-9]{64}$/u.test(principal)) throw new Error("Subscription fingerprint scope is invalid.");
  return createHash("sha256").update(JSON.stringify(["joko/paired-subscription/v1", audience, issuer, principal])).digest("hex");
}

const VERIFICATION_LANDING_PARAMS = ["plt", "continue", "sarp", "scc", "flowName", "authuser"] as const;
const VERIFICATION_ALLOWED_ORIGIN = "https://accounts.google.com";
const VERIFICATION_ALLOWED_PATH = "/v3/signin/continue";
const VERIFICATION_ALLOWED_CONTINUE = "https://developers.google.com/gemini-code-assist/auth/auth_success_gemini";
const MAXIMUM_VERIFICATION_URL_LENGTH = 2048;

/**
 * Validates an upstream Antigravity Google account verification landing URL.
 * Accepts both omitted/empty `authuser=` and up to 3 numeric digits (`^\d{0,3}$`),
 * while enforcing the exact origin, path, continue target and parameter allowlist.
 */
export function validateAntigravityVerificationUrl(input: string | Record<string, unknown>): string | null {
  let rawUrl: unknown;
  if (typeof input === "string") {
    rawUrl = input;
  } else if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    if (input["status"] !== "required") return null;
    rawUrl = input["url"];
  } else {
    return null;
  }
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAXIMUM_VERIFICATION_URL_LENGTH) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.origin !== VERIFICATION_ALLOWED_ORIGIN
      || parsed.username !== ""
      || parsed.password !== ""
      || parsed.hash !== ""
      || parsed.pathname !== VERIFICATION_ALLOWED_PATH
    ) {
      return null;
    }
    for (const key of parsed.searchParams.keys()) {
      if (!(VERIFICATION_LANDING_PARAMS as readonly string[]).includes(key)) return null;
      if (parsed.searchParams.getAll(key).length !== 1) return null;
    }
    if (parsed.searchParams.has("authuser") && !/^\d{0,3}$/u.test(parsed.searchParams.get("authuser")!)) {
      return null;
    }
    if (!parsed.searchParams.get("plt")) return null;
    if (parsed.searchParams.getAll("continue").length !== 1) return null;
    if (parsed.searchParams.get("continue") !== VERIFICATION_ALLOWED_CONTINUE) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Validate again before generating pixels or allowing a user-initiated link. */
export function readAccountVerificationPicture(
  step: Pick<import("./input-handoff-types.js").InputHandoffSnapshot, "accountVerification" | "qr" | "picture" | "source" | "terminal">,
  url: string | undefined
) {
  const validated = url && validateAntigravityVerificationUrl(url);
  if (!step.accountVerification || step.terminal || !step.picture || step.qr !== "scan"
    || step.source.origin !== VERIFICATION_ALLOWED_ORIGIN || !validated || validated.length > MAXIMUM_VERIFICATION_URL_LENGTH) {
    throw new Error("The account verification step is unavailable.");
  }
  return { accountVerification: true as const, qr: { text: validated, url: validated } };
}

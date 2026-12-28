/** Inspect a bounded provider diagnostic. A model denial must not invalidate
 * the account or publish the provider's list of permitted models. */
export function isProviderModelAccessDenied(status: number | undefined, text: string): boolean {
  if (status !== undefined && status !== 400 && status !== 403 && status !== 404) return false;
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  let message = text;
  if (start >= 0) {
    if (end < start) return false;
    try {
      const body: unknown = JSON.parse(text.slice(start, end + 1));
      if (!body || typeof body !== "object") return false;
      const error = "error" in body ? body.error : body;
      if (!error || typeof error !== "object") return false;
      if (("code" in error && error.code === "user_model_access_denied")
        || ("type" in error && error.type === "user_model_access_denied")) return true;
      if (!("message" in error) || typeof error.message !== "string") return false;
      message = error.message;
    } catch { return false; }
  }
  return (status === 403 && /\buser not allowed to access model\b/iu.test(message))
    || ((status === 400 || status === 403) && /\bAccess to Anthropic models is not allowed for this account\b/iu.test(message));
}

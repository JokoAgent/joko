/** A known non-text-only declaration or explicit withdrawal rules out chat.
 * Unrecognized vendor values cannot invalidate an otherwise working native route. */
export function allowsConversationOutput(supportsText: boolean, declared?: readonly string[]): boolean {
  return supportsText && (declared === undefined
    || declared.some(value => !["audio", "image", "video", "embedding"].includes(value)));
}

export function supportsConversationOutput(model: {
  readonly outputModalities?: readonly string[];
  readonly declaredOutputModalities?: readonly string[];
}): boolean {
  return allowsConversationOutput(model.outputModalities?.includes("text") ?? true, model.declaredOutputModalities);
}

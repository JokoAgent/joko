/** Extension ACP adapters have a stable ID issued for the approved engine.
 * The display name, model name and provider's account suffix are not IDs. */
export function isPluginAcpBackend(backendId: string): boolean {
  return /^plugin-acp-[a-f0-9]{32}$/u.test(backendId);
}

interface ModelAccess {
  readonly disabledProviderIds: readonly string[];
  readonly disabledModels: readonly { readonly providerId: string; readonly modelId: string }[];
}

/** Evaluated on each new route only. Keep the saved deny list literal: a
 * native default can resolve to any model of this plugin provider, so its
 * eligibility must recover automatically when the final restriction lifts. */
export function allowsModelRoute(access: ModelAccess | undefined, backendId: string, providerId: string, modelId: string): boolean {
  if (!access) return true;
  if (access.disabledProviderIds.includes(providerId)) return false;
  const nativeDefault = modelId === "default" && isPluginAcpBackend(backendId);
  return !access.disabledModels.some(row => row.providerId === providerId && (nativeDefault || row.modelId === modelId));
}

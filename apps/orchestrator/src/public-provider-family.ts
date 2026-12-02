import { providerInterfaceProfiles, publicProviderCatalogId } from "@joko/contracts";
import type { PiManagedProvider } from "@joko/adapter-pi";

/** Published product identities that use the same brand in the provider selector. */
const aliases: Readonly<Record<string, string>> = {
  "google-gemini-api": "google", gemini: "google", "openai-api": "openai", "anthropic-api": "anthropic", "xai-api": "xai",
  "aliyun-bailian-coding": "alibaba", "aliyun-bailian-token-plan-cn": "alibaba", "aliyun-bailian-token-plan-team-cn": "alibaba",
  "aliyun-model-studio-cn": "alibaba", "aliyun-model-studio-global": "alibaba",
  "zhipu-glm-cn": "zhipu", "zhipu-coding-plan-cn": "zhipu", "zhipu-glm-global": "zai", "zai-coding-plan-global": "zai",
  "moonshot-kimi-cn": "moonshot", "moonshot-kimi-code": "moonshot", "moonshot-kimi-global": "moonshot",
  "minimax-cn": "minimax", "minimax-global": "minimax", "opencode-go": "opencode",
  "xiaomi-mimo-api-cn": "xiaomimimo", "xiaomi-mimo-token-plan-cn": "xiaomimimo",
  "tencentcloud-coding-plan": "tencentcloud", "volcengine-agent-plan": "volcengine", "volcengine-coding-plan": "volcengine",
  "vercel-ai-gateway": "vercel"
};
const families = new Set(["openai", "anthropic", "xai", "google", ...providerInterfaceProfiles.map(row => aliases[row.providerId] ?? row.providerId)]);
const nativeEndpoints = new Map([
  ["https://api.x.ai/v1", "xai"], ["https://api.anthropic.com/v1", "anthropic"],
  ["https://generativelanguage.googleapis.com/v1beta", "google"], ["https://generativelanguage.googleapis.com/v1beta/openai", "google"]
]);
const endpointProducts = new Map<string, Set<string>>();
for (const profile of providerInterfaceProfiles) for (const address of [profile.baseUrl, ...profile.inputBaseUrls]) {
  const endpoint = address.replace(/\/+$/u, ""), products = endpointProducts.get(endpoint) ?? new Set<string>();
  products.add(profile.providerId); endpointProducts.set(endpoint, products);
}
export function isPublicProviderFamily(value: string): boolean {
  return value !== "xd" && value !== "cindy" && families.has(value);
}

export function configuredPublicProviderFamily(provider: PiManagedProvider): string | undefined {
  // An editable connection name or ID cannot identify the original upstream.
  const endpoints = new Set(provider.models.map(model => model.baseUrl ?? provider.baseUrl));
  if (!endpoints.size) return undefined;
  const found = new Set<string>();
  for (const endpoint of endpoints) {
    // A documented loopback port identifies a connection template, not the software serving an editable local endpoint.
    if (!endpoint?.startsWith("https://")) return undefined;
    const address = endpoint.replace(/\/+$/u, ""), published = endpointProducts.get(address);
    const definite = published?.has(provider.catalogPresetId ?? "") ? provider.catalogPresetId
      : nativeEndpoints.get(address) ?? (published ? undefined : publicProviderCatalogId(endpoint));
    const products = definite ? [definite] : published;
    if (!products) return undefined;
    // Co-located plans can prove a common brand even when the specific billing product is unknown.
    for (const product of products) {
      const family = aliases[product] ?? product;
      if (!isPublicProviderFamily(family)) return undefined;
      found.add(family);
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

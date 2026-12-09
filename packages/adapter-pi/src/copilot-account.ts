import { GITHUB_COPILOT_MODELS } from "@earendil-works/pi-ai/providers/github-copilot.models";

/** Account discovery and inference share a public client identity on the official origins. */
export function copilotModelsUrl(value: string | URL | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash
      || !/^(?:api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com|copilot-api\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/iu.test(url.hostname)
      || !/^\/(?:v1\/?|(?:v1\/)?models\/?)?$/u.test(url.pathname)) return undefined;
    url.pathname = "/models";
    return url;
  } catch { return undefined; }
}

const publishedHeaders = Object.values(GITHUB_COPILOT_MODELS)[0]?.headers as Readonly<Record<string, string>> | undefined;
export function copilotClientHeaders(existing: Readonly<Record<string, unknown>> = {}): Record<string, string> {
  const taken = new Set(Object.keys(existing).map(name => name.toLowerCase()));
  return Object.fromEntries(["User-Agent", "Editor-Version", "Editor-Plugin-Version", "Copilot-Integration-Id"].flatMap(name => {
    const value = publishedHeaders?.[name];
    return value && !taken.has(name.toLowerCase()) ? [[name.toLowerCase(), value]] : [];
  }));
}

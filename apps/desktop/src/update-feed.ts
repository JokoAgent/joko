/**
 * Resolve the release feed supplied by the packaging environment. Update
 * endpoints are executable-distribution infrastructure, so fail closed on
 * insecure origins and URL fields that commonly carry credentials.
 */
export function resolveDesktopUpdateFeedUrl(value: string | undefined): string | undefined {
  const candidate = value?.trim();
  if (candidate === undefined || candidate.length === 0) return undefined;
  try {
    const url = new URL(candidate);
    if (
      url.href.length > 2048
      || url.protocol !== "https:"
      || url.hostname.length === 0
      || url.username.length > 0
      || url.password.length > 0
      || url.search.length > 0
      || url.hash.length > 0
    ) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";


export function readPackagedDesktopUpdateFeeds(resourcesPath: string): Readonly<{ release?: string; beta?: string }> {
  try {
    const path = join(resourcesPath, "desktop-update-feeds.json");
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > 8192) return {};
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    const entries = Object.entries(value);
    const feeds: { release?: string; beta?: string } = {};
    for (const [channel, endpoint] of entries) {
      if ((channel !== "release" && channel !== "beta") || typeof endpoint !== "string") return {};
      const url = resolveDesktopUpdateFeedUrl(endpoint);
      if (url !== endpoint) return {};
      feeds[channel] = url;
    }
    return Object.freeze(feeds);
  } catch { return {}; }
}

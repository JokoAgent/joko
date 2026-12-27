import { createHash } from "node:crypto";
import type { AppServerHost, AppServerHostOptions } from "./host.js";
import type { JsonObject } from "./protocol.js";
import { objectValue } from "./protocol.js";

export const SUMMARY_PROVIDER = "joko-native-summary";
export const SUMMARY_HOST_PREFIX = "native-summary:";

export interface NativeSummaryProcess {
  readonly key: string;
  readonly home: string;
  readonly externalAuth: NonNullable<AppServerHostOptions["externalAuth"]>;
  readonly provider: JsonObject;
}

/** The account and endpoint must still belong to the original local OpenAI
 * provider. Never turn a project-level override into a new account route. */
export async function nativeSummaryProvider(
  host: AppServerHost, generation: number, cwd: string, signal: AbortSignal, assertCurrent: () => void
): Promise<JsonObject> {
  const endpoint = async (directory?: string) => {
    const response = await host.request("config/read", { includeLayers: false, ...(directory && { cwd: directory }) },
      { signal, beforeDispatch: assertCurrent });
    assertCurrent();
    const config = objectValue(objectValue(response.value)["config"]);
    const custom = objectValue(config["model_providers"] ?? {});
    if (response.hostGeneration !== generation || (config["model_provider"] ?? "openai") !== "openai"
      || Object.hasOwn(custom, "openai") || Object.hasOwn(custom, SUMMARY_PROVIDER)) throw new Error("The native provider changed.");
    const url = config["openai_base_url"];
    if (url == null || url === "") return;
    if (typeof url !== "string") throw new Error("The native endpoint changed.");
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
      throw new Error("The native endpoint cannot be used for local summaries.");
    }
    return url;
  };
  const base = await endpoint();
  if (base !== await endpoint(cwd)) throw new Error("The native project endpoint changed.");
  // A non-built-in Responses provider instructs the audited native app-server
  // to summarize via the current model instead of server-side compaction.
  return { name: "Joko Native Summary", wire_api: "responses", requires_openai_auth: true, supports_websockets: false,
    ...(base && { base_url: base }) };
}

export function nativeSummaryKey(accountKey: string, generation: number, loginEpoch: number, provider: JsonObject) {
  return SUMMARY_HOST_PREFIX + createHash("sha256").update(JSON.stringify([accountKey, generation, loginEpoch, provider])).digest("hex");
}

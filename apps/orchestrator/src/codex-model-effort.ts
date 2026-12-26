import { CODEX_RESPONSES_EFFORTS } from "@joko/adapter-codex/cli-version";
import type { PiManagedModel } from "@joko/adapter-pi";

/** Only an explicit declaration for this exact Responses model adds a native
 * level. A compatibility route may omit reasoning entirely during translation. */
export function codexModelEfforts(model: PiManagedModel, providerApi: string | undefined, levels: readonly string[]): string[] {
  const mapping = model.thinkingLevelMap;
  const offered = levels.filter(level => !CODEX_RESPONSES_EFFORTS.includes(level) || mapping?.[level] !== level);
  if (model.reasoning && (model.api ?? providerApi) === "openai-responses") {
    for (const level of CODEX_RESPONSES_EFFORTS) {
      if (mapping?.[level] === level) offered.push(level);
    }
  }
  return offered;
}

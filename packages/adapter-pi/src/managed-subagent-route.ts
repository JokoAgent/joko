import { PI_CANONICAL_THINKING_LEVELS } from "./config.js";

// Private launch intent, never a Pi thinking level or a selectable override.
// The durable route must distinguish it from a corrupt or missing effort.
export const NATIVE_SUBAGENT_DEFAULT = "native-default";
const launchEfforts = new Set<string>([...PI_CANONICAL_THINKING_LEVELS, NATIVE_SUBAGENT_DEFAULT]);

/** Local and remote credential retirement must agree on every immutable route. */
export function currentProviderId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const route = value as Record<string, unknown>;
  const providerId = route["provider"];
  const modelId = route["model"];
  const effort = route["effort"];
  if (typeof providerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(providerId)
      || typeof modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,499}$/u.test(modelId)
      || typeof effort !== "string" || !launchEfforts.has(effort)) return undefined;
  return providerId;
}

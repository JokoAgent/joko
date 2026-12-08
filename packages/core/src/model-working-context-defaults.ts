/** Default working context budget (400K) for 1M Claude chat/responses models. */
export const CLAUDE_DEFAULT_WORKING_CONTEXT_TOKENS = 400_000;

const CLAUDE_WIRE_1M_SUFFIX_RE = /\[1m\]$/iu;
const CLAUDE_MODEL_IDENTITY_RE = /^(?:anthropic\/)?claude-[a-z0-9._-]+$/iu;
const CLAUDE_NON_1M_ALIAS_RE = /^(?:haiku|best|opusplan)$/iu;
const CLAUDE_1M_ALIAS_RE = /^(?:opus|sonnet|fable)$/iu;

export interface ClaudeWorkingContextModelIdentity {
  readonly id: string;
  readonly resolvedPublicId?: string;
  readonly mode?: string;
}

/**
 * Identifies Claude chat/responses models eligible for the 400K working-context
 * default when their physical context capacity exceeds 400K.
 *
 * A verified public identity takes precedence over raw model ID text so a known
 * non-Anthropic model aliased with a `claude-*` name is excluded, and arbitrary
 * private namespaces (e.g. `private/claude-opus-5-5`) are rejected.
 */
export function isClaude1MModelIdentity(model: ClaudeWorkingContextModelIdentity): boolean {
  if (model.mode !== undefined && model.mode !== "chat" && model.mode !== "responses") return false;
  if (model.resolvedPublicId !== undefined) {
    return model.resolvedPublicId.toLowerCase().startsWith("anthropic/");
  }
  const stripped = model.id.trim().replace(CLAUDE_WIRE_1M_SUFFIX_RE, "");
  return CLAUDE_MODEL_IDENTITY_RE.test(stripped);
}

/**
 * Returns the 400K default working context budget for 1M+ Claude chat/responses
 * models while leaving 200K models and non-Claude routes untouched.
 */
export function claudeDefaultWorkingContext(
  model: ClaudeWorkingContextModelIdentity,
  contextWindow: number
): number | undefined {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= CLAUDE_DEFAULT_WORKING_CONTEXT_TOKENS) return undefined;
  return isClaude1MModelIdentity(model) ? CLAUDE_DEFAULT_WORKING_CONTEXT_TOKENS : undefined;
}

/**
 * Resolves the wire model ID sent to Claude Code CLI/SDK so 1M-capable Claude
 * models retain their `[1m]` channel even when the active working budget is
 * lowered (e.g. 400K). Driven strictly by physical capacity, never working budget.
 */
export function claudeWireModelId(
  modelId: string,
  physicalCapacityTokens: number | undefined
): string {
  if (physicalCapacityTokens === undefined || !Number.isSafeInteger(physicalCapacityTokens) || physicalCapacityTokens < 1_000_000) {
    return modelId;
  }
  const trimmed = modelId.trim();
  if (trimmed === "" || CLAUDE_WIRE_1M_SUFFIX_RE.test(trimmed) || CLAUDE_NON_1M_ALIAS_RE.test(trimmed)) {
    return modelId;
  }
  if (CLAUDE_1M_ALIAS_RE.test(trimmed) || CLAUDE_MODEL_IDENTITY_RE.test(trimmed)) {
    return `${trimmed}[1m]`;
  }
  return modelId;
}

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ObjectiveLimitsSchema, SetupGoalSettingsSchema, type SetupGoalLimit, type SetupGoalSettings } from "@joko/contracts";
import type { GoalSettings } from "./runtime-governance-settings.js";

export function effectiveGoalLimits(value: GoalSettings) {
  return create(ObjectiveLimitsSchema, {
    maximumTurns: value.maximumTurns ?? undefined, tokenBudget: value.tokenBudget === null ? undefined : BigInt(value.tokenBudget),
    noProgressTurnLimit: value.noProgressTurnLimit ?? undefined
  });
}

export function setupGoalOverrides(overrides: Partial<GoalSettings>) {
  const limit = (value: number | null | undefined) => value === undefined ? undefined : value === null ? {} : { value: BigInt(value) };
  return create(SetupGoalSettingsSchema, { maximumTurns: limit(overrides.maximumTurns), tokenBudget: limit(overrides.tokenBudget),
    noProgressTurnLimit: limit(overrides.noProgressTurnLimit) });
}

export function readGoalPatch(group: SetupGoalSettings): Partial<GoalSettings> {
  function limit(input: SetupGoalLimit, maximum: number) {
    if (input.value === undefined) return null;
    const n = Number(input.value);
    if (!Number.isSafeInteger(n) || n < 1 || n > maximum) throw new ConnectError("The goal limit is out of range.", Code.InvalidArgument);
    return n;
  }
  return {
    ...(group.maximumTurns && { maximumTurns: limit(group.maximumTurns, 10_000) }),
    ...(group.tokenBudget && { tokenBudget: limit(group.tokenBudget, Number.MAX_SAFE_INTEGER) }),
    ...(group.noProgressTurnLimit && { noProgressTurnLimit: limit(group.noProgressTurnLimit, 1_000) })
  };
}

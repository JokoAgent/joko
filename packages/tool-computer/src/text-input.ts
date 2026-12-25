type Values = Readonly<Record<string, unknown>>;

export function textInputError(value: unknown): "background_unavailable" | "type_text_incomplete" | undefined {
  if (typeof value !== "object" || value === null) return;
  const code = "errorCode" in value ? value.errorCode : "code" in value ? value.code : undefined;
  return code === "background_unavailable" || code === "type_text_incomplete" ? code : undefined;
}

function count(value: unknown, maximum: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;
}

function record(value: unknown): Values {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Values : {};
}

export function hasInputProgress(value?: Values): boolean {
  const reported = record(value?.["input_progress"]);
  return [reported["completed_chars"], reported["attempted_chars"], value?.["inserted"], value?.["delivered_chars"]]
    .some(number => typeof number === "number" && number > 0);
}

// Only carry counts across the driver boundary. The original error or lastResult
// may contain text from the field or a suggestion to deliver the input again.
export function textInputFailure(
  failure: unknown,
  completed: number,
  attempted: number,
  requested: number,
  unknown: boolean,
  nextStep: "fresh_state" | "verify_state"
) {
  const value = record(failure);
  const code = textInputError(failure);
  const background = code === "background_unavailable";
  const reported = record(value["input_progress"] ?? value["inputProgress"]);
  const accepted = count(reported["completed_chars"], attempted)
    ?? count(value["inserted"], attempted) ?? count(value["delivered_chars"], attempted) ?? 0;
  const unconfirmed = attempted - accepted;
  const pending = count(reported["remaining_chars"], unconfirmed);
  const attemptedChars = count(reported["attempted_chars"], unconfirmed)
    ?? (unknown ? unconfirmed - (pending ?? 0) : 0);
  const inserted = completed + accepted;
  const message = background
    ? "Background text input was refused. Stop and report it. Do not switch to foreground or simulate keystrokes in a shell. Inspect the field with get_window_state. For web content, use set_value with a fresh element_token only when it is safe to continue. type_text does not accept coordinates."
    : "Text input may be incomplete. Stop and report it. Do not resend the text or its suffix, switch delivery modes or simulate input in a shell. Inspect the field with get_window_state even if the driver reported zero delivered characters. Never overwrite the field automatically.";
  return {
    ok: false,
    errorCode: value["effect"] === "partial" || (completed > 0 && background)
      ? "ACTION_OUTCOME_UNKNOWN" : code ?? "ACTION_OUTCOME_UNKNOWN",
    outcome: { status: unknown ? "unknown" : "failed", next_step: nextStep },
    ...(inserted > 0 ? { inserted_chars: inserted, remaining_chars: requested - inserted } : {}),
    data: {
      message,
      ...(code === undefined ? {} : { code }),
      ...(unknown ? { outcome_unknown: true } : {}),
      input_progress: {
        completed_chars: inserted,
        attempted_chars: attemptedChars,
        remaining_chars: requested - inserted - attemptedChars
      }
    }
  };
}

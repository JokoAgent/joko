import type {
  ErrorRecoveryActionView,
  ErrorView,
  PermissionMode,
  QuestionAnswerDraft,
  QuestionFieldView
} from "../model.js";

export function nextPermissionMode(current: PermissionMode, options: readonly PermissionMode[]): PermissionMode | null {
  const unique = options.filter((mode, index) => options.indexOf(mode) === index);
  if (unique.length < 2) return null;
  const currentIndex = unique.indexOf(current);
  return unique[currentIndex < 0 ? 0 : (currentIndex + 1) % unique.length] ?? null;
}

export interface FuzzyTextMatch {
  readonly score: number;
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
}

/** A deterministic subsequence matcher with strong exact/prefix/word-boundary bonuses. */
/** Translate offsets in case-folded search text back to the original UTF-16 slices. */
export function foldSearchText(value: string) {
  const starts: number[] = [];
  const ends: number[] = [];
  let text = "", offset = 0;
  for (const character of value) {
    const folded = character.toLowerCase();
    text += folded;
    for (let unit = 0; unit < folded.length; unit++) {
      starts.push(offset);
      ends.push(offset + character.length);
    }
    offset += character.length;
  }
  return { text, range: (start: number, end: number) => ({ start: starts[start]!, end: ends[end - 1]! }) };
}

export function fuzzyTextMatch(value: string, rawQuery: string): FuzzyTextMatch | null {
  const query = foldSearchText(rawQuery.trim()).text;
  if (query === "") return { score: 0, ranges: [] };
  const folded = foldSearchText(value);
  const candidate = folded.text;
  const exactIndex = candidate.indexOf(query);
  if (exactIndex >= 0) {
    const boundary = exactIndex === 0 || /[\s/_\-.]/.test(candidate[exactIndex - 1] ?? "");
    return {
      score: 10_000 + (exactIndex === 0 ? 2_000 : boundary ? 1_000 : 0) - exactIndex - Math.max(0, value.length - query.length),
      ranges: [folded.range(exactIndex, exactIndex + query.length)]
    };
  }

  const indexes: number[] = [];
  let cursor = 0;
  for (const character of query) {
    const index = candidate.indexOf(character, cursor);
    if (index < 0) return null;
    for (let unit = 0; unit < character.length; unit++) indexes.push(index + unit);
    cursor = index + character.length;
  }
  let score = 1_000 - indexes[0]! * 4 - Math.max(0, value.length - query.length);
  for (let index = 0; index < indexes.length; index += 1) {
    const at = indexes[index]!;
    const previous = indexes[index - 1];
    if (at === 0 || /[\s/_\-.]/.test(candidate[at - 1] ?? "")) score += 90;
    if (previous !== undefined) score += at === previous + 1 ? 120 : -Math.min(80, (at - previous - 1) * 8);
  }
  return { score, ranges: contiguousRanges(indexes).map(range => folded.range(range.start, range.end)) };
}

export interface SidebarFuzzyMatch {
  readonly score: number;
  readonly nameRanges: FuzzyTextMatch["ranges"];
  readonly targetRanges: FuzzyTextMatch["ranges"];
}

export function fuzzySidebarMatch(name: string, targetName: string, query: string): SidebarFuzzyMatch | null {
  const nameMatch = fuzzyTextMatch(name, query);
  const targetMatch = fuzzyTextMatch(targetName, query);
  if (nameMatch === null && targetMatch === null) return null;
  return {
    score: Math.max(nameMatch?.score ?? Number.NEGATIVE_INFINITY, (targetMatch?.score ?? Number.NEGATIVE_INFINITY) - 160),
    nameRanges: nameMatch?.ranges ?? [],
    targetRanges: targetMatch?.ranges ?? []
  };
}

function contiguousRanges(indexes: readonly number[]): FuzzyTextMatch["ranges"] {
  const ranges: { start: number; end: number }[] = [];
  for (const index of indexes) {
    const previous = ranges.at(-1);
    if (previous !== undefined && previous.end === index) previous.end += 1;
    else ranges.push({ start: index, end: index + 1 });
  }
  return ranges;
}

export type QuestionAnswerMap = Readonly<Record<string, QuestionAnswerDraft>>;
export type QuestionOtherTextMap = Readonly<Record<string, string>>;

export type QuestionWizardKeyIntent =
  | { readonly kind: "choice"; readonly index: number }
  | { readonly kind: "other" }
  | { readonly kind: "advance" }
  | { readonly kind: "skip" }
  | { readonly kind: "minimize" }
  | null;

export interface QuestionWizardKeyInput {
  readonly key: string;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly editableTarget: boolean;
}

export function resolveQuestionWizardKey(
  input: QuestionWizardKeyInput,
  context: { readonly kind: QuestionFieldView["kind"]; readonly optionCount: number; readonly allowOther: boolean; readonly required: boolean; readonly currentValid: boolean }
): QuestionWizardKeyIntent {
  if (input.repeat || input.isComposing || input.metaKey || input.ctrlKey || input.altKey || input.shiftKey) return null;
  if (input.editableTarget) return null;
  if (input.key === "Escape") return context.required ? { kind: "minimize" } : { kind: "skip" };
  if ((context.kind === "single" || context.kind === "multiple") && /^[1-9]$/.test(input.key)) {
    const index = Number(input.key) - 1;
    if (index < context.optionCount) return { kind: "choice", index };
    if (context.allowOther && index === context.optionCount) return { kind: "other" };
  }
  if (input.key === "Enter" && context.currentValid) return { kind: "advance" };
  return null;
}

export interface QuestionWizardDraft {
  readonly answers: QuestionAnswerMap;
  readonly otherText: QuestionOtherTextMap;
  readonly currentIndex: number;
  readonly minimized: boolean;
}

export class QuestionWizardDraftStore {
  readonly #drafts = new Map<string, QuestionWizardDraft>();

  read(sessionId: string, interactionId: string): QuestionWizardDraft | undefined {
    const draft = this.#drafts.get(questionDraftKey(sessionId, interactionId));
    return draft === undefined ? undefined : { ...draft, answers: { ...draft.answers }, otherText: { ...draft.otherText } };
  }

  write(sessionId: string, interactionId: string, draft: QuestionWizardDraft): void {
    this.#drafts.set(questionDraftKey(sessionId, interactionId), { ...draft, answers: { ...draft.answers }, otherText: { ...draft.otherText } });
  }

  delete(sessionId: string, interactionId: string): void {
    this.#drafts.delete(questionDraftKey(sessionId, interactionId));
  }
}

function questionDraftKey(sessionId: string, interactionId: string): string {
  return `${sessionId}\u0000${interactionId}`;
}

export function initialQuestionAnswers(fields: readonly QuestionFieldView[]): QuestionAnswerMap {
  return Object.fromEntries(fields.flatMap((field) => {
    const answer = defaultQuestionAnswer(field);
    return answer === undefined ? [] : [[field.id, answer]];
  }));
}

export function validQuestionAnswer(field: QuestionFieldView, answer: QuestionAnswerDraft | undefined): boolean {
  if (answer === undefined) return !field.required;
  if (field.kind === "text") return answer.kind === "text" && (!field.required || answer.value.trim().length > 0);
  if (field.kind === "boolean") return answer.kind === "boolean";
  if (field.kind === "single") {
    if (answer.kind !== "single") return false;
    const selection = answer.selection;
    if (selection.kind === "choice") return field.options.some((option) => option.id === selection.choiceId);
    return field.allowOther && selection.text.trim().length > 0;
  }
  if (answer.kind !== "multiple" || new Set(answer.choiceIds).size !== answer.choiceIds.length) return false;
  const optionIds = new Set(field.options.map((option) => option.id));
  if (answer.choiceIds.some((value) => !optionIds.has(value))) return false;
  if (answer.otherText !== undefined && (!field.allowOther || answer.otherText.trim().length === 0)) return false;
  const minimum = Math.max(field.required ? 1 : 0, field.minimumSelections);
  const count = answer.choiceIds.length + (answer.otherText === undefined ? 0 : 1);
  return count >= minimum && (field.maximumSelections === undefined || count <= field.maximumSelections);
}

/**
 * True only when the current step contains a meaningful answer. Optionality is
 * handled by the wizard's explicit Skip action, so an empty optional field must
 * not make Next/Submit look enabled.
 */
export function hasQuestionAnswer(field: QuestionFieldView, answer: QuestionAnswerDraft | undefined): boolean {
  return validQuestionAnswer({ ...field, required: true }, answer);
}

export function questionOtherAnswer(field: QuestionFieldView, answer: QuestionAnswerDraft | undefined): string {
  if (!field.allowOther) return "";
  if (field.kind === "single") return answer?.kind === "single" && answer.selection.kind === "other" ? answer.selection.text : "";
  if (field.kind !== "multiple" || answer?.kind !== "multiple") return "";
  return answer.otherText ?? "";
}

export function replaceQuestionOtherAnswer(field: QuestionFieldView, answer: QuestionAnswerDraft | undefined, rawText: string): QuestionAnswerDraft {
  if (!field.allowOther) return answer ?? emptyQuestionAnswer(field);
  const text = rawText.trim();
  if (field.kind === "single") return { kind: "single", selection: { kind: "other", text } };
  if (field.kind !== "multiple") return answer ?? emptyQuestionAnswer(field);
  const choiceIds = answer?.kind === "multiple" ? answer.choiceIds : [];
  if (text === "" || (field.maximumSelections !== undefined && choiceIds.length >= field.maximumSelections)) {
    return { kind: "multiple", choiceIds };
  }
  return { kind: "multiple", choiceIds, otherText: text };
}

export function toggleQuestionOptionAnswer(field: QuestionFieldView, answer: QuestionAnswerDraft | undefined, optionId: string): QuestionAnswerDraft {
  if (field.kind === "single") return { kind: "single", selection: { kind: "choice", choiceId: optionId } };
  if (field.kind !== "multiple") return answer ?? emptyQuestionAnswer(field);
  const selected = answer?.kind === "multiple" ? [...answer.choiceIds] : [];
  const otherText = answer?.kind === "multiple" ? answer.otherText : undefined;
  const index = selected.indexOf(optionId);
  if (index >= 0) return { kind: "multiple", choiceIds: selected.filter((value) => value !== optionId), ...(otherText === undefined ? {} : { otherText }) };
  const count = selected.length + (otherText === undefined ? 0 : 1);
  if (field.maximumSelections !== undefined && count >= field.maximumSelections) {
    return { kind: "multiple", choiceIds: selected, ...(otherText === undefined ? {} : { otherText }) };
  }
  return { kind: "multiple", choiceIds: [...selected, optionId], ...(otherText === undefined ? {} : { otherText }) };
}

function defaultQuestionAnswer(field: QuestionFieldView): QuestionAnswerDraft | undefined {
  const value = field.defaultValue;
  if (value === undefined) return undefined;
  if (field.kind === "text" && typeof value === "string") return { kind: "text", value };
  if (field.kind === "boolean" && typeof value === "boolean") return { kind: "boolean", value };
  if (field.kind === "single" && typeof value === "string") {
    return { kind: "single", selection: { kind: "choice", choiceId: value } };
  }
  if (field.kind === "multiple" && Array.isArray(value)) return { kind: "multiple", choiceIds: [...value] };
  return undefined;
}

function emptyQuestionAnswer(field: QuestionFieldView): QuestionAnswerDraft {
  if (field.kind === "text") return { kind: "text", value: "" };
  if (field.kind === "boolean") return { kind: "boolean", value: false };
  if (field.kind === "multiple") return { kind: "multiple", choiceIds: [] };
  return { kind: "single", selection: { kind: "other", text: "" } };
}

const RECOMMENDATION_WORD_RE = /recommended|推荐|推薦/i;
const RECOMMENDATION_PREFIX_RE = /^(?:\s*(?:recommended|推荐|推薦)\s*(?:[:：—–]|-[ \t]))+\s*/i;
const RECOMMENDATION_SUFFIX_RE = /(?:[ \t]-[ \t]+|[–—·]\s*)(?:recommended|推荐|推薦)\s*$/i;
const RECOMMENDATION_BRACKETS: Readonly<Record<string, string>> = {
  "(": ")",
  "（": "）",
  "[": "]",
  "【": "】",
  "{": "}"
};
const BRACKETED_RECOMMENDATION_RE = /([ \t]?)([([（【{])\s*(?:recommended|推荐|推薦)\s*(?:([)\]）】}])([ \t]?)|[,，、:：—–-][ \t]*)/gi;

function findInlineCodeRanges(text: string): ReadonlyArray<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let fenceEnd = index + 1;
    while (fenceEnd < text.length && text[fenceEnd] === "`") fenceEnd += 1;
    const fenceLength = fenceEnd - index;
    let cursor = fenceEnd;
    let closedAt = -1;
    while (cursor < text.length) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let closeEnd = cursor + 1;
      while (closeEnd < text.length && text[closeEnd] === "`") closeEnd += 1;
      if (closeEnd - cursor === fenceLength) {
        closedAt = closeEnd;
        break;
      }
      cursor = closeEnd;
    }
    if (closedAt >= 0) {
      ranges.push([index, closedAt]);
      index = closedAt;
    } else {
      index = fenceEnd;
    }
  }
  return ranges;
}

function optionBracketPairs(label: string): ReadonlySet<number> {
  const pairs = new Set<number>();
  const stack: number[] = [];
  const codeRanges = findInlineCodeRanges(label);
  let rangeIndex = 0;
  for (const match of label.matchAll(/[()[\]{}（）【】]/g)) {
    const bracket = match[0];
    const index = match.index;
    if (index === undefined) continue;
    while (rangeIndex < codeRanges.length && codeRanges[rangeIndex]![1] <= index) rangeIndex += 1;
    if ((codeRanges[rangeIndex]?.[0] ?? Number.POSITIVE_INFINITY) <= index) continue;
    if (RECOMMENDATION_BRACKETS[bracket] !== undefined) {
      stack.push(index);
    } else {
      const open = stack.at(-1);
      if (open !== undefined && RECOMMENDATION_BRACKETS[label[open]!] === bracket) {
        pairs.add(open);
        stack.pop();
      }
    }
  }
  return pairs;
}

export function parseRecommendedQuestionOptionLabel(
  label: string,
  explicitRecommended = false
): { readonly displayLabel: string; readonly recommended: boolean } {
  if (!RECOMMENDATION_WORD_RE.test(label)) {
    return { displayLabel: label, recommended: explicitRecommended === true };
  }
  const pairs = optionBracketPairs(label);
  const stripped = label.replace(BRACKETED_RECOMMENDATION_RE, (
    match,
    left: string,
    open: string,
    close: string | undefined,
    right: string | undefined,
    offset: number
  ) => {
    if (!pairs.has(offset + left.length) || (close !== undefined && close !== RECOMMENDATION_BRACKETS[open])) {
      return match;
    }
    if (close === undefined) return left + open;
    const before = label[offset - 1] ?? "";
    const after = label[offset + match.length] ?? "";
    if (before === "" || after === "" || /^[：:，,.。;；!?！？)）]/.test(after)) return "";
    const joinsWords = /[a-z0-9]/i.test(before) && /[a-z0-9]/i.test(after);
    return left !== "" || (right ?? "") !== "" || joinsWords ? " " : "";
  });
  const cleaned = stripped.replace(RECOMMENDATION_PREFIX_RE, "").replace(RECOMMENDATION_SUFFIX_RE, "");
  const detected = cleaned !== label;
  return {
    displayLabel: detected ? cleaned.trim() || label : label,
    recommended: detected || explicitRecommended === true
  };
}

function isFreeTextQuestionOptionLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase();
  if (normalized === "") return false;
  return /^(?:其他(?:答案|选项)?|其它(?:答案|选项)?|other|others|something else|その他|기타)(?=$|\s*[（(【[：:，,、.。\-—－…])/.test(normalized);
}

function visibleQuestionOptions<T extends { readonly label: string }>(options: readonly T[] | undefined): readonly T[] {
  return (options ?? []).filter((option) => !isFreeTextQuestionOptionLabel(option.label));
}

export function parseQuestionAnswerItems(
  answer: string,
  question?: { readonly multiSelect?: boolean; readonly options?: readonly { readonly label: string }[] }
): readonly string[] {
  const trimmed = answer.trim();
  if (trimmed === "") return [];
  if (!trimmed.startsWith("[")) return [answer];
  const visibleOptions = question?.options !== undefined
    ? visibleQuestionOptions(question.options)
    : question !== undefined && !question.multiSelect
      ? []
      : undefined;
  if (visibleOptions !== undefined && visibleOptions.length === 0) return [answer];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      if (visibleOptions !== undefined && !question?.multiSelect) {
        const offered = (value: unknown): boolean => visibleOptions.some(({ label }) => label === value);
        if (offered(answer) || parsed.length !== 2 || !offered(parsed[0])) return [answer];
      }
      return parsed.map(String).filter((item) => item.trim() !== "");
    }
  } catch {
    // Keep malformed JSON-like input as a literal single answer.
  }
  return [answer];
}

export function clampQuestionStep(step: number, fieldCount: number): number {
  return Math.max(0, Math.min(Math.max(0, fieldCount - 1), Number.isFinite(step) ? Math.trunc(step) : 0));
}

export type ExecutableRecoveryKind = "wait" | "retry" | "resnapshot" | "openSession" | "openDiagnostics" | "reauthenticate" | "contactOwner" | "abort";
export type SettingsRecoveryKind = Extract<ExecutableRecoveryKind, "openDiagnostics" | "reauthenticate" | "contactOwner">;

export function recoverySettingsHash(kind: SettingsRecoveryKind): "#/settings/about/diagnostics" | "#/settings/providers" | "#/settings/connections" {
  if (kind === "openDiagnostics") return "#/settings/about/diagnostics";
  if (kind === "reauthenticate") return "#/settings/providers";
  return "#/settings/connections";
}

export interface RecoveryActionContext {
  readonly retryRunId?: string;
  readonly activeRunId?: string;
  readonly canAbort: boolean;
  readonly canRefresh: boolean;
  readonly canContactOwner: boolean;
  readonly sessionAvailable: boolean;
}

export interface ExecutableRecoveryAction extends ErrorRecoveryActionView {
  readonly kind: ExecutableRecoveryKind;
}

/**
 * Converts typed protocol recovery into buttons the current UI can actually execute.
 * Stable error-code inference only fills a missing retry/resnapshot/open-session action.
 */
export function executableRecoveryActions(error: ErrorView, context: RecoveryActionContext): readonly ExecutableRecoveryAction[] {
  const candidates: ErrorRecoveryActionView[] = error.recovery.map((action) => action.kind === "resolveInteraction" ? { ...action, kind: "openSession" } : action);
  const code = error.code.toLocaleUpperCase();
  if (error.retryable && !candidates.some((action) => action.kind === "retry")) {
    candidates.push({ id: "inferred:retry", kind: "retry", label: "" });
  }
  if (/SNAPSHOT|EVENT_GAP|STALE_(GENERATION|CURSOR)|RESNAPSHOT/.test(code) && !candidates.some((action) => action.kind === "resnapshot")) {
    candidates.push({ id: "inferred:resnapshot", kind: "resnapshot", label: "" });
  }
  if (/SESSION_(NOT_FOUND|MISSING|UNAVAILABLE)|NATIVE_SESSION/.test(code) && !candidates.some((action) => action.kind === "openSession")) {
    candidates.push({ id: "inferred:open-session", kind: "openSession", label: "" });
  }
  return candidates.filter((action): action is ExecutableRecoveryAction => {
    if (action.kind === "wait") return context.canRefresh;
    if (action.kind === "retry") return error.runId !== undefined && error.runId === context.retryRunId;
    if (action.kind === "resnapshot") return context.canRefresh;
    if (action.kind === "openSession") return context.sessionAvailable;
    if (action.kind === "openDiagnostics" || action.kind === "reauthenticate") return true;
    if (action.kind === "contactOwner") return context.canContactOwner;
    if (action.kind === "abort") return context.canAbort && error.runId !== undefined && error.runId === context.activeRunId;
    return false;
  });
}

export const MINIMUM_RECOVERY_WAIT_MS = 250;
export const MAXIMUM_RECOVERY_WAIT_MS = 30_000;
export const DEFAULT_RECOVERY_WAIT_MS = 1_000;

export function boundedRecoveryWaitMs(retryAfterMs: number | undefined): number {
  const value = retryAfterMs === undefined || !Number.isFinite(retryAfterMs) ? DEFAULT_RECOVERY_WAIT_MS : Math.round(retryAfterMs);
  return Math.min(MAXIMUM_RECOVERY_WAIT_MS, Math.max(MINIMUM_RECOVERY_WAIT_MS, value));
}

/** Resolves false on cancellation so unmounts do not surface a synthetic async error. */
export function waitForRecoveryDelay(retryAfterMs: number | undefined, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (ready: boolean): void => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(ready);
    };
    const abort = (): void => finish(false);
    const timer = globalThis.setTimeout(() => finish(true), boundedRecoveryWaitMs(retryAfterMs));
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export class RecoveryActionSingleFlight {
  readonly #active = new Set<string>();

  run(key: string, action: () => Promise<void>): Promise<void> | undefined {
    if (this.#active.has(key)) return undefined;
    this.#active.add(key);
    return Promise.resolve().then(action).finally(() => this.#active.delete(key));
  }

  isActive(key: string): boolean {
    return this.#active.has(key);
  }
}

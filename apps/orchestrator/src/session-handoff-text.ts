import { isInternalContinuation, redactSecrets, type MessageBlock, type RuntimeHandoffMetrics, type ToolWorkDetails } from "@joko/core";
import { MAXIMUM_RUNTIME_HANDOFF_CHARACTERS, questionAnswerValues, type InteractionRecord, type MessagingChannel, type PersistedEvent } from "@joko/store";

export interface HandoffSourceMessage {
  readonly role: string;
  readonly content: unknown;
  readonly createdAt: number;
  readonly toolUseId?: string;
  readonly toolUseScope?: string;
  readonly providerRefusal?: true;
}
export interface BuildHandoffOptions {
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly sessionId: string;
  readonly mode: "full" | "delta";
  readonly workStateMessages?: HandoffSourceMessage[];
  readonly includeToolResults?: boolean;
  readonly targetContextWindow?: number;
  readonly crossBackend?: boolean;
  readonly maxUtf8Bytes?: number;
  readonly parkedContextTokens?: number;
}

interface HandoffMessageProjectionOptions {
  readonly afterCursor?: bigint;
  readonly findInteraction?: (id: string) => InteractionRecord | undefined;
}

const RECENT_TURNS = 4;

const RECENT_TEXT_CAP = 2000;

const TOOL_INPUT_CAP = 160;

const DIGEST_BUDGET = 3000;

const DIGEST_LINE_CAP = 120;

const UNKNOWN_WINDOW_CHARACTERS = 16_000;
export const ACP_HANDOFF_MAX_UTF8_BYTES = 100_000;
const HANDOFF_WINDOW_FRACTION = 0.30;
const WINDOW_AFTER_OUTPUT_RESERVE = 0.65;
const PARKED_USABLE_WINDOW_FRACTION = 0.70;
const MINIMUM_PARKED_CONTEXT_HEADROOM = 24_000;
const SCHEDULED_HANDOFF_MAX_TOKENS = 8_000;
const UNITS_PER_TOKEN = 10;
const ASCII_TOKEN_UNITS = 4;

const DETAIL_LINES_EDGE_CAP = 20;

const DETAIL_LINES_CHAR_BUDGET = 9000;
const DETAIL_LINE_COMPACT_CAP = 240;

const CHANGED_FILES_CAP = 20;
const FILE_PATH_CHAR_CAP = 240;

const COMMANDS_CAP = 10;

const COMMAND_LINE_CAP = 120;
const USER_ATTACHMENTS_CAP = 4;
const HISTORY_LABEL_CAP = 120;

const FILE_EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'str_replace_editor',
  'edit_file',
  'write_file',
  'patch_file',
  'file_change',
]);

const COMMAND_TOOL_NAMES = new Set(['bash', 'powershell', 'shell', 'command', 'exec', 'exec_command', 'local_shell', 'run_command']);

function truncate(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}…(truncated)`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function extractPlainText(content: unknown): string {
  if (typeof content === 'string') {
    if (content.length === 0) return '';
    const first = content[0];
    if (first === '{' || first === '[') {
      try {
        return extractPlainText(JSON.parse(content));
      } catch {
        return content;
      }
    }
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (typeof c.text === 'string') {
      return c.text;
    }
    if (typeof c.message === 'string') return c.message;
  }
  return '';
}

interface Turn {
  userText: string;

  detailLines: string[];

  lastAssistantText: string;
}

interface WorkState {
  changedFiles: string[];
  commands: Array<{ command: string; outcome?: string }>;
  failedPaths: string[];
}

function commandTextOf(input: unknown): string {
  const record = objectRecord(input);
  const raw = record === undefined ? input : record.command ?? record.cmd ?? record.CommandLine ?? record.description;
  const command = typeof raw === "string" ? raw.trim()
    : Array.isArray(raw) ? raw.filter((part): part is string => typeof part === "string").join(" ").trim() : "";
  const wrapped = command.match(/^(?:\/bin\/)?(?:z|ba)?sh\s+-[a-z]*c\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)')$/su);
  return (wrapped?.[1] ?? wrapped?.[2])?.trim() ?? command;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function editPathsOf(input: unknown, reportedPaths: unknown): string[] {
  const args = objectRecord(input);
  const paths = ["file_path", "path", "notebook_path", "target_file", "filePath", "Path", "TargetFile"].map(key => args?.[key]);
  if (Array.isArray(args?.changes)) {
    for (const value of args.changes) {
      const change = objectRecord(value);
      if (change !== undefined) paths.push(change.path ?? change.file_path, objectRecord(change.kind)?.movePath ?? change.new_path ?? change.target_path);
    }
  }
  if (Array.isArray(reportedPaths)) paths.push(...reportedPaths);
  return paths.flatMap(path => typeof path === "string" && path.trim()
    ? [truncate(path.trim().replace(/[\u0000-\u001f\u007f]/gu, " "), FILE_PATH_CHAR_CAP)] : []);
}

function toolUseIdOf(message: HandoffSourceMessage, content?: Record<string, unknown>): string {
  if (typeof message.toolUseId === 'string' && message.toolUseId) return message.toolUseId;
  if (!content) return '';
  return typeof content.toolUseId === 'string'
    ? content.toolUseId
    : typeof content.id === 'string'
      ? content.id
      : '';
}

function ledgerToolCallKey(message: HandoffSourceMessage, content?: Record<string, unknown>): string | undefined {
  const id = toolUseIdOf(message, content);
  return id === "" ? undefined : JSON.stringify([message.toolUseScope, id]);
}

function extractFailedPathHints(text: string): string[] {
  const hints: string[] = [];
  for (const line of text.split('\n')) {
    const match = line.match(/\bFAIL\s+(\S+)/) ?? line.match(/(\S+\.(?:test|spec)\.\w+)/);
    if (!match?.[1]) continue;
    hints.push(truncate(match[1], 80));
    if (hints.length >= 3) break;
  }
  return hints;
}

function extractCommandOutcome(content: Record<string, unknown>): string | undefined {
  if (content.isError === true) return 'failed';
  if (typeof content.exitCode === 'number' && Number.isFinite(content.exitCode)) {
    return `exit ${content.exitCode}`;
  }
  const text = extractPlainText(content.fullText ?? content.output ?? content.content ?? content);
  const exitMatch = text.match(/exit(?:ed)?(?:\s+code)?[:\s]+(-?\d+)/i);
  if (exitMatch) return `exit ${exitMatch[1]}`;
  if (/\b(tests? failed|failing tests|assertionerror)\b/i.test(text)) return 'tests failed';
  if (content.isError === false) return 'ok';
  return undefined;
}

function isFailedOutcome(outcome: string | undefined): boolean {
  if (!outcome) return false;
  if (outcome === 'ok' || outcome === 'exit 0') return false;
  return true;
}

function extractWorkState(messages: HandoffSourceMessage[]): WorkState {
  const files = new Set<string>();
  const commands: Array<{ command: string; outcome?: string }> = [];
  const commandByToolUseId = new Map<string, number>();
  const failedPaths: string[] = [];
  for (const msg of messages) {
    const objectContent = objectRecord(msg.content);
    if (msg.role === 'tool_use') {
      if (!objectContent) continue;
      const name = typeof objectContent.toolName === 'string' ? objectContent.toolName : '';
      const work = objectRecord(objectContent.work);
      const kind = work?.kind;
      if (kind === "edit" || (kind === undefined && FILE_EDIT_TOOL_NAMES.has(name.toLowerCase()))) {
        for (const path of editPathsOf(objectContent.input, work?.paths)) files.add(path);
      } else if (kind === "execute" || (kind === undefined && COMMAND_TOOL_NAMES.has(name.toLowerCase()))) {
        const cmd = commandTextOf(objectContent.input) || (kind === "execute" ? commandTextOf(name.replace(/^(?:Run|Execute)\s+/iu, "")) : "");
        if (!cmd) continue;
        const entry = { command: truncate(oneLine(cmd), COMMAND_LINE_CAP) };
        const index = commands.push(entry) - 1;
        const key = ledgerToolCallKey(msg, objectContent);
        if (key !== undefined) commandByToolUseId.set(key, index);
      }
      continue;
    }
    if (msg.role !== 'tool_result') continue;
    const key = ledgerToolCallKey(msg, objectContent);
    const index = key === undefined ? undefined : commandByToolUseId.get(key);
    if (index === undefined) continue;
    const outcomeSource =
      objectContent ??
      (typeof msg.content === 'string' ? { fullText: msg.content } : undefined);
    if (!outcomeSource) continue;
    const outcome = extractCommandOutcome(outcomeSource);
    if (!outcome) continue;
    commands[index] = { ...commands[index]!, outcome };
    if (isFailedOutcome(outcome)) {
      const rawText =
        typeof msg.content === 'string'
          ? msg.content
          : extractPlainText(outcomeSource.fullText ?? outcomeSource.output ?? outcomeSource);
      const hints = extractFailedPathHints(rawText);
      if (hints.length > 0) failedPaths.push(...hints);
      else failedPaths.push(`${commands[index]!.command} → ${outcome}`);
    }
  }
  return {
    changedFiles: [...files].slice(-CHANGED_FILES_CAP),
    commands: commands.slice(-COMMANDS_CAP),
    failedPaths: failedPaths.slice(-COMMANDS_CAP),
  };
}

function toolResultText(content: unknown): string {
  let value = content;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return value as string; }
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (item && typeof item === 'object') {
        const block = item as Record<string, unknown>;
        if (block.type === 'image' || block.type === 'input_image' || block.type === 'image_url' ||
          (typeof block.mimeType === 'string' && block.mimeType.startsWith('image/'))) {
          return '[image omitted]';
        }
      }
      return item;
    }) ?? '';
  } catch { return '(result could not be summarized)'; }
}

function formatHistoricalImageMentions(text: string, opts: BuildHandoffOptions): string {
  if (!opts.toLabel.toLowerCase().includes('claude')
    || !/(^|\s)@(?="[^"\r\n]+\.(?:png|jpe?g|gif|webp)"|[^\s"]+\.(?:png|jpe?g|gif|webp)(?=\s|$))/iu.test(text)) {
    return text;
  }
  return 'Original text (JSON string): ' + JSON.stringify(text).replace(/@/gu, '\\u0040');
}

interface HandoffReplayRecord {
  readonly label: string;
  readonly text: string;
  readonly compactCharacters: number;
  readonly inline?: true;
}

function handoffReplayRecord(msg: HandoffSourceMessage, opts: BuildHandoffOptions): HandoffReplayRecord | undefined {
  if (msg.providerRefusal) return undefined;
  switch (msg.role) {
    case "user":
    case "assistant":
    case "ask_user":
    case "plan_review": {
      const label = { user: "[User]", assistant: "[Assistant]", ask_user: "[Answered question]", plan_review: "[Historical plan review]" }[msg.role];
      const source = typeof msg.content === "string" ? msg.content : extractPlainText(msg.content);
      const text = formatHistoricalImageMentions(source, opts);
      if (!text && (msg.role === "user" || msg.role === "assistant")) return undefined;
      return { label, text, compactCharacters: RECENT_TEXT_CAP };
    }
    case "tool_use": {
      const content = objectRecord(msg.content);
      const name = typeof content?.toolName === "string" ? content.toolName : "(unknown)";
      let input = "";
      try {
        const serialized = JSON.stringify(content?.input);
        if (serialized !== undefined) input = formatHistoricalImageMentions(serialized, opts);
      } catch { /* An incomplete input can still identify the tool. */ }
      const id = opts.includeToolResults === true ? toolUseIdOf(msg, content) : "";
      return { label: `[Tool] ${name}${id ? ` (id=${id})` : ""}${input ? ":" : ""}`,
        text: truncate(input, 600), compactCharacters: TOOL_INPUT_CAP, inline: true };
    }
    case "tool_result": {
      if (opts.includeToolResults !== true) return undefined;
      const content = objectRecord(msg.content);
      const id = toolUseIdOf(msg, content);
      const text = formatHistoricalImageMentions(
        toolResultText(content?.fullText ?? content?.output ?? content?.content ?? msg.content)
          .replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g, "[image omitted]"), opts
      );
      const status = content?.isError === true ? "failed" : "recorded; verify outcome from result";
      return { label: `[Tool result${id ? ` id=${id}` : ""}; ${status}]`, text: text || "(no text result retained)", compactCharacters: 1000 };
    }
    case "error": {
      const text = oneLine(extractPlainText(msg.content));
      return text ? { label: "[Error]", text, compactCharacters: 200, inline: true } : undefined;
    }
    default:
      return undefined;
  }
}

function renderReplayRecord(record: HandoffReplayRecord, compact: boolean): string {
  const text = compact ? truncate(record.text, record.compactCharacters) : record.text;
  return cleanHandoffText(record.label + (text ? (record.inline ? " " : "\n") + text : ""));
}

function splitTurns(messages: HandoffSourceMessage[], opts: BuildHandoffOptions): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | undefined;
  for (const msg of messages) {
    const record = handoffReplayRecord(msg, opts);
    if (msg.role === "user") {
      current = { userText: record?.text ?? "", detailLines: [], lastAssistantText: "" };
      turns.push(current);
    } else if (record !== undefined) {
      if (!current) {
        current = { userText: "", detailLines: [], lastAssistantText: "" };
        turns.push(current);
      }
      current.detailLines.push(renderReplayRecord(record, true));
      if (msg.role === "assistant") current.lastAssistantText = record.text;
    }
  }
  return turns;
}

function collapseDetailLines(lines: string[]): string[] {
  const totalChars = lines.reduce((sum, line) => sum + line.length + 1, 0);
  const normalized = totalChars > DETAIL_LINES_CHAR_BUDGET
    ? lines.map((line) => truncate(line, DETAIL_LINE_COMPACT_CAP))
    : lines;
  const kept = DETAIL_LINES_EDGE_CAP * 2;
  if (normalized.length <= kept) return normalized;
  const omitted = normalized.length - kept;
  return [
    ...normalized.slice(0, DETAIL_LINES_EDGE_CAP),
    `(${omitted} tool calls omitted)`,
    ...normalized.slice(-DETAIL_LINES_EDGE_CAP),
  ];
}

export function buildSessionHandoffText(
  messages: HandoffSourceMessage[],
  opts: BuildHandoffOptions,
): string {
  return buildSessionHandoff(messages, opts).handoff;
}

export function buildSessionHandoff(
  messages: HandoffSourceMessage[],
  opts: BuildHandoffOptions,
): { readonly handoff: string; readonly handoffMetrics: RuntimeHandoffMetrics } {
  const providerClosedTurn = messages[0]?.providerRefusal === true || opts.workStateMessages?.[0]?.providerRefusal === true;
  const budget = handoffBudget(opts);
  const footer = handoffFooter(opts.sessionId, providerClosedTurn);
  const work = extractWorkState(opts.workStateMessages ?? messages);
  const workLedgerCount = work.changedFiles.length + work.commands.length + work.failedPaths.length;
  const result = (handoff: string, handoffCoverage: RuntimeHandoffMetrics["handoffCoverage"]) => ({
    handoff, handoffMetrics: { handoffCoverage, workLedgerCount, handoffTokens: estimateSessionHandoffTokens(handoff) },
  });
  const ledgerCharacters = Math.floor(Math.min(budget.characters, budget.bytes, budget.tokenUnits / ASCII_TOKEN_UNITS) * 0.25);
  const header = cleanHandoffText(handoffHeader(opts, providerClosedTurn, work, ledgerCharacters));
  const complete = completeReplay(messages, opts, header, footer, budget);
  if (complete !== undefined) return result(complete, "complete");

  const turns = splitTurns(messages, opts);
  for (let recentCount = RECENT_TURNS; recentCount >= 1; recentCount--) {
    const body = cleanHandoffText(compactHistory(turns, opts, recentCount));
    const note = [header, body, footer].filter(Boolean).join("\n\n");
    if (fitsHandoff(note, budget)) return result(note, "condensed");
    if (recentCount === 1) return result(clipHandoff(note, footer, budget, providerClosedTurn), "condensed");
  }
  return result("", "condensed");
}

const HANDOFF_TERMINATOR = "== End of handoff note; the user's new message follows ==";
const PURE_CONTROL_SLASH_COMMAND_RE = /^\s*\/(?:compact|clear|(?:(?:skill|cindy|joko):)?learn)(?:\s|$)/iu;
const LEADING_SLASH_COMMAND_RE = /^\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/u;

/** Pure control slash commands run without consuming a pending runtime handoff note. */
export function isPureControlSlashCommand(text: string): boolean {
  return PURE_CONTROL_SLASH_COMMAND_RE.test(text);
}

/** Keep leading slash commands intact for backends that parse leading /command tokens. */
export function preservesLeadingSlashCommand(text: string, adapterKind: string, isAcpAdapter = false): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/")) return false;
  if (adapterKind === "pi") return true;
  if (isAcpAdapter || adapterKind === "acp" || adapterKind === "claude-agent-sdk-stdio" || adapterKind === "claude-code" || adapterKind === "codex") {
    return LEADING_SLASH_COMMAND_RE.test(trimmed);
  }
  return false;
}

/** A Skill invocation must stay first. Shorten only the generated footer, never historical text. */
export function trailingSessionHandoff(note: string): string {
  return note.endsWith(HANDOFF_TERMINATOR) ? note.slice(0, -HANDOFF_TERMINATOR.length) + "== End of handoff note ==" : note;
}

const CLOSED_TURN = "[Error] The provider declined an earlier turn. It is closed.";
const HANDOFF_LABEL = "[Session handoff · internal context]";

interface HandoffBudget {
  readonly characters: number;
  readonly tokenUnits: number;
  readonly bytes: number;
}

function parkedContextHeadroom(window: number | undefined, occupiedTokens: number | undefined): number | undefined {
  if (window === undefined || !Number.isSafeInteger(window) || window <= 0 ||
    occupiedTokens === undefined || !Number.isSafeInteger(occupiedTokens) || occupiedTokens <= 0) return undefined;
  return Math.floor(window * PARKED_USABLE_WINDOW_FRACTION) - occupiedTokens;
}

export function shouldReplaceParkedHandoff(window: number | undefined, occupiedTokens: number | undefined): boolean {
  const headroom = parkedContextHeadroom(window, occupiedTokens);
  return headroom !== undefined && headroom < MINIMUM_PARKED_CONTEXT_HEADROOM;
}

function handoffBudget(opts: Pick<BuildHandoffOptions, "targetContextWindow" | "crossBackend" | "maxUtf8Bytes" | "parkedContextTokens"> & {
  readonly nextInputCharacters?: number;
  readonly compactMode?: boolean;
}): HandoffBudget {
  const window = opts.targetContextWindow;
  const bytes = opts.maxUtf8Bytes ?? Infinity;
  const knownWindow = window !== undefined && Number.isSafeInteger(window) && window > 0;
  const hasByteLimit = Number.isFinite(bytes);
  let tokens = hasByteLimit ? 16_000 : Infinity;
  if (knownWindow) {
    const reserve = opts.nextInputCharacters === undefined ? Infinity
      : Math.max(0, Math.floor(window * WINDOW_AFTER_OUTPUT_RESERVE) - opts.nextInputCharacters);
    const headroom = parkedContextHeadroom(window, opts.parkedContextTokens);
    const parkedLimit = headroom === undefined ? Infinity : Math.max(0, Math.floor(headroom / 2));
    tokens = Math.min(Math.floor(window * HANDOFF_WINDOW_FRACTION), opts.crossBackend ? 32_000 : 100_000, reserve, parkedLimit);
  }
  return {
    characters: knownWindow || hasByteLimit ? MAXIMUM_RUNTIME_HANDOFF_CHARACTERS : UNKNOWN_WINDOW_CHARACTERS,
    tokenUnits: (opts.compactMode ? Math.min(tokens, SCHEDULED_HANDOFF_MAX_TOKENS) : tokens) * UNITS_PER_TOKEN,
    bytes
  };
}

function countHandoffTokenUnits(text: string): number {
  let units = text.length * ASCII_TOKEN_UNITS;
  for (const match of text.matchAll(/[^\x00-\x7f]+/gu)) units += match[0].length * (UNITS_PER_TOKEN - ASCII_TOKEN_UNITS);
  return units;
}

export function estimateSessionHandoffTokens(text: string): number {
  return Math.ceil(countHandoffTokenUnits(text) / UNITS_PER_TOKEN);
}

function fitsHandoff(text: string, budget: HandoffBudget): boolean {
  return text.length <= budget.characters && Buffer.byteLength(text, "utf8") <= budget.bytes
    && (budget.tokenUnits === Infinity || countHandoffTokenUnits(text) <= budget.tokenUnits);
}

function subtractHandoffText(budget: HandoffBudget, text: string): HandoffBudget {
  return {
    characters: budget.characters - text.length,
    tokenUnits: budget.tokenUnits - countHandoffTokenUnits(text),
    bytes: budget.bytes - Buffer.byteLength(text, "utf8")
  };
}

function cleanHandoffText(text: string): string {
  return text.replace(/[\u0000\uD800-\uDFFF]/gu, "\uFFFD");
}

function completeReplay(
  messages: readonly HandoffSourceMessage[], opts: BuildHandoffOptions, header: string, footer: string, budget: HandoffBudget
): string | undefined {
  const heading = opts.mode === "delta" ? "== Conversation while you were away ==" : "== Conversation replay ==";
  const frame = header + "\n\n" + heading;
  let remaining = subtractHandoffText(budget, frame + "\n\n" + footer);
  const records: string[] = [];
  for (const message of messages) {
    const record = handoffReplayRecord(message, opts);
    if (record === undefined) continue;
    const line = "\n\n" + renderReplayRecord(record, false);
    if (!fitsHandoff(line, remaining)) return undefined;
    remaining = subtractHandoffText(remaining, line);
    records.push(line);
  }
  if (records.length > 0) return frame + records.join("") + "\n\n" + footer;
  const empty = opts.mode === "delta" ? [header, "== No new messages while you were away ==", footer] : [header, footer];
  const note = empty.join("\n\n");
  return fitsHandoff(note, budget) ? note : undefined;
}

/** Recheck the admitted turn text after references and other authorized context were resolved. */
export function fitSessionHandoffForInput(note: string, options: {
  readonly sessionId: string;
  readonly input: string;
  readonly targetContextWindow?: number;
  readonly maxUtf8Bytes?: number;
  readonly compactMode?: boolean;
}): string {
  const budget = handoffBudget({ targetContextWindow: options.targetContextWindow, maxUtf8Bytes: options.maxUtf8Bytes,
    nextInputCharacters: options.input.length + 2, compactMode: options.compactMode });
  if (fitsHandoff(note, budget)) return note;
  const footer = handoffFooter(options.sessionId, false);
  return clipHandoff(note, note.endsWith("\n\n" + footer) ? footer : HANDOFF_TERMINATOR, budget, note.includes("\n\n" + CLOSED_TURN + "\n\n"));
}

function clipHandoff(note: string, footer: string, budget: HandoffBudget, providerClosedTurn: boolean): string {
  const closing = "\n\n" + HANDOFF_TERMINATOR;
  const body = note.endsWith("\n\n" + footer) ? note.slice(0, -footer.length - 2) : note;
  const intro = [HANDOFF_LABEL, ...(providerClosedTurn ? [CLOSED_TURN] : []), "Earlier records omitted. The following excerpt is historical."].join("\n\n");
  const remaining = subtractHandoffText(budget, intro + "\n\n" + closing);
  if (remaining.characters > 0 && remaining.bytes > 0 && remaining.tokenUnits > 0) {
    const suffix = recentHandoffExcerpt(body, remaining);
    if (suffix) return intro + "\n\n" + suffix + closing;
  }
  const minimal = (providerClosedTurn ? CLOSED_TURN : "Earlier records omitted.") + closing;
  if (fitsHandoff(minimal, budget)) return minimal;
  return fitsHandoff(HANDOFF_TERMINATOR, budget) ? HANDOFF_TERMINATOR : "";
}

function recentHandoffExcerpt(text: string, budget: HandoffBudget): string {
  const suffix = (length: number): string => {
    const start = text.length - length;
    const first = text.charCodeAt(start);
    return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
  };
  let low = 0;
  let high = Math.min(text.length, budget.characters);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fitsHandoff(suffix(middle), budget)) low = middle;
    else high = middle - 1;
  }
  return suffix(low);
}

function handoffHeader(opts: BuildHandoffOptions, providerClosedTurn: boolean, work: WorkState, ledgerCharacters: number): string {
  const sections: string[] = [];
  if (opts.mode === 'delta') {
    sections.push(
      HANDOFF_LABEL + "\n" +
        `You (${opts.toLabel}) worked on this conversation before; it was handed over to the ${opts.fromLabel} engine for a while, and now it is switching back to you. ` +
        `Your memory of the conversation from before you left should still be valid; below is a record of what happened while you were away. ` +
        `Merge it into your understanding and continue naturally in the first person. ` +
        `Do not mention this handoff note to the user, and do not mention the engine switch. ` +
        `Before making any change, check the actual workspace state (e.g. git status / git diff / reading the relevant files): ` +
        `when the record, your own memory, and the workspace disagree, the workspace always wins; ` +
        `when you are unsure about something from while you were away, read the real files and code to confirm rather than guessing from the summary.`,
    );
  } else {
    sections.push(
      HANDOFF_LABEL + "\n" +
        `This conversation was previously driven by the ${opts.fromLabel} engine; from here on you (${opts.toLabel}) continue it. ` +
        `Below is the prior record of this conversation — it is the same conversation between you and the user, ` +
        `so continue naturally in the first person. ` +
        `Do not mention this handoff note to the user, and do not say things like "according to the handoff summary/record". ` +
        `Before making any change, check the actual workspace state (e.g. git status / git diff / reading the relevant files): ` +
        `when the record conflicts with the workspace, the workspace always wins; ` +
        `when you are unsure about an earlier detail, read the real files and code to confirm rather than guessing from the summary.`,
    );
  }

  if (providerClosedTurn) {
    sections.push(CLOSED_TURN);
  }

  if (work.changedFiles.length > 0 || work.commands.length > 0 || work.failedPaths.length > 0) {
    const lines: string[] = [];
    if (work.changedFiles.length > 0) {
      lines.push('Files changed:');
      for (const f of work.changedFiles) lines.push(`- ${formatHistoricalImageMentions(f, opts)}`);
    }
    if (work.commands.length > 0) {
      lines.push('Commands (most recent):');
      for (const cmd of work.commands) {
        const command = formatHistoricalImageMentions(cmd.command, opts);
        lines.push(cmd.outcome ? `- ${command} → ${cmd.outcome}` : `- ${command}`);
      }
    }
    if (work.failedPaths.length > 0) {
      lines.push('Failed attempts:');
      for (const path of work.failedPaths) lines.push(`- ${formatHistoricalImageMentions(path, opts)}`);
    }
    const ledger = `== Work ledger (auto-extracted) ==\n${lines.join('\n')}`;
    const omitted = "\n…(ledger shortened)…\n";
    const edge = Math.floor((ledgerCharacters - omitted.length) / 2);
    if (ledger.length <= ledgerCharacters) sections.push(ledger);
    else if (edge > 0) sections.push(ledger.slice(0, edge) + omitted + ledger.slice(-edge));
  }
  return sections.join("\n\n");
}

function compactHistory(turns: Turn[], opts: BuildHandoffOptions, recentCount: number): string {
  const recent = turns.slice(-recentCount);
  const earlier = turns.slice(0, -recentCount);
  const sections: string[] = [];
  if (earlier.length > 0) {
    const lines: string[] = [];
    for (const t of earlier) {
      if (t.userText) lines.push(`- User: ${truncate(oneLine(t.userText), DIGEST_LINE_CAP)}`);
      if (t.lastAssistantText) {
        lines.push(`  Reply: ${truncate(oneLine(t.lastAssistantText), DIGEST_LINE_CAP)}`);
      }
    }
    let digest = lines.join('\n');
    if (digest.length > DIGEST_BUDGET) {
      const kept: string[] = [];
      let used = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        const cost = lines[i]!.length + 1;
        if (used + cost > DIGEST_BUDGET) break;
        kept.unshift(lines[i]!);
        used += cost;
      }
      digest = `(earlier content omitted)\n${kept.join('\n')}`;
    }
    sections.push(
      opts.mode === 'delta'
        ? `== Earlier progress while you were away ==\n${digest}`
        : `== Earlier conversation index (hints only, not a verified summary) ==\n${digest}`,
    );
  }

  if (recent.length > 0) {
    const blocks: string[] = [];
    for (const t of recent) {
      const parts: string[] = [];
      if (t.userText) parts.push(`[User]\n${truncate(t.userText, RECENT_TEXT_CAP)}`);
      parts.push(...collapseDetailLines(t.detailLines));
      if (parts.length > 0) blocks.push(parts.join('\n'));
    }
    sections.push(
      opts.mode === 'delta'
        ? `== Conversation while you were away ==\n${blocks.join('\n---\n')}`
        : `== Recent conversation ==\n${blocks.join('\n---\n')}`,
    );
  } else if (opts.mode === 'delta') {
    sections.push('== No new messages while you were away ==');
  }

  return sections.join('\n\n');
}

function handoffFooter(sessionId: string, providerClosedTurn: boolean): string {
  if (!sessionId || providerClosedTurn) return HANDOFF_TERMINATOR;
  return (
    `== Retrieving earlier verbatim history (use when needed) ==\n` +
    `Session id: ${sessionId}\n` +
    `The index above is only a hint. Retrieve earlier verbatim text only when needed (discover the task helper history tools):\n` +
    `1. First: search_chat_history, args {"query":"<keywords>","session_ids":["${sessionId}"],"limit":10}\n` +
    `2. Only if that is not enough: get_chat_history, args {"session_ids":["${sessionId}"],"roles":["user","assistant"],"limit":20}\n` +
    `Page with nextCursor only when hasMore is true and the needed detail is still missing. Never request the default 200-row page and never dump the full history.\n` +
    `Retrieved original text outranks this index; when history conflicts with the current workspace, the workspace wins.\n\n` +
    HANDOFF_TERMINATOR
  );
}

/** Project visible events in durable cursor order before applying a parked runtime's watermark. */
export function sessionHandoffMessages(events: readonly PersistedEvent[], options: HandoffMessageProjectionOptions = {}): HandoffSourceMessage[] {
  let latestRefusal: PersistedEvent | undefined;
  const refusedRuns = new Set<string>();
  for (const event of events) {
    const { payload, runId } = event;
    if (runId === undefined) continue;
    const terminalError = (payload.type === "error" && payload.terminal) || (payload.type === "run_state" && payload.state === "failed")
      ? payload.error : undefined;
    if (terminalError?.code !== "CONTENT_POLICY" || refusedRuns.has(runId)) continue;
    refusedRuns.add(runId);
    if (latestRefusal === undefined || event.globalCursor > latestRefusal.globalCursor) latestRefusal = event;
  }
  const result: HandoffSourceMessage[] = [];
  const partials = new Map<string, { text: string; at: number }>();
  const toolInputs = new Map<string, { toolName: string; input: unknown; work?: ToolWorkDetails }>();
  const openedInteractions = new Map<string, PersistedEvent>();
  for (const event of events) {
    if ((latestRefusal !== undefined && event.globalCursor <= latestRefusal.globalCursor)
      || (event.runId !== undefined && refusedRuns.has(event.runId))) continue;
    const payload = event.payload;
    const withinWindow = options.afterCursor === undefined || event.globalCursor > options.afterCursor;
    if (payload.type === "interaction_opened") {
      if (payload.interaction.kind === "question" || payload.interaction.kind === "plan_review") {
        openedInteractions.set(payload.interaction.id, event);
      }
      continue;
    }
    if (payload.type === "interaction_resolved" || payload.type === "interaction_dismissed") {
      const source = openedInteractions.get(payload.interactionId);
      if (source === undefined || source.sessionId !== event.sessionId || source.generation !== event.generation
        || source.runId !== event.runId || source.attemptId !== event.attemptId) continue;
      openedInteractions.delete(payload.interactionId);
      if (withinWindow && payload.type === "interaction_resolved") {
        const interaction = options.findInteraction?.(payload.interactionId);
        if (interaction?.status === "resolved" && interaction.sessionId === source.sessionId
          && interaction.generation === source.generation && interaction.runId === source.runId
          && interaction.attemptId === source.attemptId && interaction.operationId === source.operationId) {
          const entry = handoffInteraction(interaction, event.emittedAt);
          if (entry !== undefined) result.push(entry);
        }
      }
      continue;
    }
    if (!withinWindow) continue;
    const key = event.runId ?? "unscoped";
    const base = { createdAt: event.emittedAt };
    if (payload.type === "message_complete") {
      if (isInternalContinuation(payload)) continue;
      const text = handoffMessageText(payload.blocks, payload.role);
      if (payload.role === "assistant") partials.delete(key);
      if (text) {
        const source = payload.role === "user" ? handoffUserSource(payload) : "";
        result.push({ ...base, role: payload.role, content: source ? source + "\n" + text : text });
      }
    } else if (payload.type === "text_delta") {
      const partial = partials.get(key) ?? { text: "", at: event.emittedAt };
      partial.text += payload.delta; partials.set(key, partial);
    } else if (payload.type === "tool_start" || (payload.type === "tool_update" && payload.work !== undefined)) {
      const toolUseScope = JSON.stringify([event.generation, event.runId]);
      const toolKey = JSON.stringify([toolUseScope, payload.callId]);
      const prior = payload.type === "tool_update" ? toolInputs.get(toolKey) : undefined;
      const input = payload.input === undefined ? prior?.input ?? {} : handoffToolInput(payload.input);
      if (prior !== undefined) {
        prior.input = input;
        prior.work = payload.work;
      } else {
        const content = { toolName: payload.name, input, work: payload.work };
        toolInputs.set(toolKey, content);
        result.push({ ...base, role: "tool_use", toolUseId: payload.callId, toolUseScope, content });
      }
    } else if (payload.type === "tool_result") {
      const toolUseScope = JSON.stringify([event.generation, event.runId]);
      toolInputs.delete(JSON.stringify([toolUseScope, payload.callId]));
      result.push({ ...base, role: "tool_result", toolUseId: payload.callId, toolUseScope,
        content: { fullText: redactSecrets(payload.output), isError: payload.isError } });
    } else if (payload.type === "error") {
      result.push({ ...base, role: "error", content: redactSecrets(payload.error.message) });
    }
  }
  for (const partial of partials.values()) {
    if (partial.text) result.push({ role: "assistant", content: redactSecrets(partial.text), createdAt: partial.at });
  }
  result.sort((a, b) => a.createdAt - b.createdAt);
  if (latestRefusal !== undefined) {
    result.unshift({ role: "error", content: "", createdAt: latestRefusal.emittedAt, providerRefusal: true });
  }
  return result;
}

function handoffToolInput(value: string): unknown {
  const display = redactSecrets(value);
  try { return JSON.parse(display); } catch { return { description: display }; }
}

function historyLabel(value: string): string {
  return truncate(oneLine(redactSecrets(value).replace(/[\u0000-\u001f\u007f\[\]]/gu, " ")), HISTORY_LABEL_CAP);
}

export function handoffMessageText(blocks: readonly MessageBlock[], role: "user" | "assistant"): string {
  const lines: string[] = [];
  let attachments = 0;
  for (const block of blocks) {
    if (block.kind === "text") {
      lines.push(redactSecrets(block.text));
    } else if (block.kind === "image" || block.kind === "artifact") {
      attachments++;
      if (role === "user" && attachments > USER_ATTACHMENTS_CAP) continue;
      const type = block.kind === "image" ? "Image attachment" : "Artifact";
      const fileName = block.blob.fileName ?? (block.kind === "artifact" ? block.label : undefined);
      const label = historyLabel(
        block.kind === "artifact" && role === "assistant" ? block.label : fileName?.split(/[\\/]/u).at(-1) ?? ""
      );
      lines.push("[" + type + (label ? ": " + label : "") + "]");
    }
  }
  if (role === "user" && attachments > USER_ATTACHMENTS_CAP) {
    const remaining = attachments - USER_ATTACHMENTS_CAP;
    lines.push("[" + String(remaining) + (remaining === 1 ? " additional attachment]" : " additional attachments]"));
  }
  return lines.join("\n");
}

// The accepted Queue origin is private. Only project a known platform name, not IDs, actor details or raw input.
const HANDOFF_CHANNEL_LABELS = new Map<string, string>(Object.entries({
  telegram: "Telegram", discord: "Discord", dingtalk: "DingTalk", feishu: "Feishu", lark: "Lark",
  wecom: "WeCom", wechat: "WeChat", slack: "Slack", imessage: "iMessage"
} satisfies Record<MessagingChannel, string>));

function handoffUserSource(payload: Extract<PersistedEvent["payload"], { type: "message_complete" }>): string {
  if (payload.taskMessageOrigin !== undefined) {
    const sender = payload.taskMessageOrigin.senderPartnerName ?? payload.taskMessageOrigin.senderSessionTitle;
    return sender ? "[Message from another task: " + historyLabel(sender) + "]" : "[Message from another task]";
  }
  if (payload.automationOrigin !== undefined) {
    const name = payload.automationOrigin.scheduleName;
    return name ? "[Scheduled input: " + historyLabel(name) + "]" : "[Scheduled input]";
  }
  const origin = payload.acceptedInput?.messagingOrigin;
  if (origin) {
    const channel = HANDOFF_CHANNEL_LABELS.get(origin.channel);
    return channel ? "[External message: " + channel + "]" : "[External message]";
  }
  return "";
}

function handoffInteraction(interaction: InteractionRecord, createdAt: number): HandoffSourceMessage | undefined {
  const { payload, decision } = interaction;
  if (payload.kind === "question" && decision?.kind === "question") {
    const answers = payload.fields.flatMap(field => {
      const values = questionAnswerValues(field, decision.answers[field.id]).filter(value => value.trim() !== "");
      return values.length === 0 ? [] : [field.label + "\n" + values.join("\n")];
    });
    const content = [payload.prompt || payload.title, ...answers].map(redactSecrets).join("\n");
    return { role: "ask_user", content, createdAt };
  }
  if (payload.kind === "plan_review" && decision?.kind === "plan_review") {
    const description = { execute: "Approved for execution in the original task", refine: "Requested a revised plan", stay: "Stayed in plan mode" }[decision.decision];
    const plan = decision.decision === "stay" ? "" : decision.editedPlan ?? payload.markdown;
    const content = [description, plan, decision.feedback].filter(Boolean).map(redactSecrets).join("\n");
    return { role: "plan_review", content, createdAt };
  }
  return undefined;
}

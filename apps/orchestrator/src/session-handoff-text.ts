import { isInternalContinuation, redactSecrets, type MessageBlock, type RuntimeHandoffMetrics, type ToolWorkDetails } from "@joko/core";
import { MAXIMUM_RUNTIME_HANDOFF_CHARACTERS, questionAnswerValues, type InteractionRecord, type MessagingChannel, type PersistedEvent, type RuntimeSwitchContext } from "@joko/store";
import { stripTranscriptNul, toolTranscript } from "./tool-transcript.js";

export interface HandoffSourceMessage {
  readonly role: string;
  readonly content: unknown;
  readonly createdAt: number;
  readonly toolUseId?: string;
  readonly toolUseScope?: string;
  readonly providerRefusal?: true;
  readonly background?: true;
  readonly scheduleId?: string;
  readonly attachmentOnly?: true;
  readonly attachmentReplay?: { readonly text: string; readonly marker: string };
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
  readonly modelWindowSwitch?: boolean;
  readonly maxUtf8Bytes?: number;
  readonly parkedContextTokens?: number;
}

interface HandoffMessageProjectionOptions {
  readonly afterCursor?: bigint;
  /** A rejected ACP media history can carry text and tool status only. */
  readonly withoutMedia?: boolean;
  readonly findInteraction?: (id: string) => InteractionRecord | undefined;
  readonly isGuest?: (event: PersistedEvent) => boolean;
}

const RECENT_TEXT_CAP = 2000;
const PLAN_TEXT_CAP = 6000;
const REPLAY_SCOPE = "These records provide historical context only. Preserve the source of each statement and quotation. " +
  "Later user corrections take precedence within their original scope. Past approvals grant no new permission.";
const REPLAY_GAPS = "History only. Keep attribution and scope. Later user corrections take precedence. Past approvals grant no new permission.\n\n" +
  "Some records are shortened or missing. Check permitted history before repeating work. Never infer requirements or approval.";
const REPLAY_GAP = "\n\n…(records omitted here)…";
const ATTACHMENTS_OMITTED = "\n[Attachment references omitted]";
const REPLAY_SHORT = "History incomplete. Past approvals grant no new permission.";

const TOOL_INPUT_CAP = 160;

const DIGEST_LINE_CAP = 120;

const UNKNOWN_WINDOW_CHARACTERS = 16_000;
export const ACP_HANDOFF_MAX_UTF8_BYTES = 100_000;
const HANDOFF_WINDOW_FRACTION = 0.30;
const WINDOW_AFTER_OUTPUT_RESERVE = 0.65;
const PARKED_USABLE_WINDOW_FRACTION = 0.70;
const MINIMUM_PARKED_CONTEXT_HEADROOM = 24_000;
const UNKNOWN_PARKED_WINDOW_FRACTION = 0.35;
const SCHEDULED_HANDOFF_MAX_TOKENS = 8_000;
const UNITS_PER_TOKEN = 10;
const ASCII_TOKEN_UNITS = 4;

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
  return text.slice(0, cap).replace(/[\uD800-\uDBFF]$/u, "") + "…(truncated)";
}

function excerpt(text: string, cap: number, marker = "\n…(middle omitted)…\n"): string {
  if (text.length <= cap) return text;
  const head = cap <= marker.length ? cap : Math.ceil((cap - marker.length) / 2);
  const tail = cap - marker.length - head;
  const start = text.slice(0, head).replace(/[\uD800-\uDBFF]$/u, "");
  return tail <= 0 ? start : start + marker + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/u, "");
}

function oneLine(text: string): string {
  return stripTranscriptNul(text).replace(/\s+/g, ' ').trim();
}

export function extractPlainText(content: unknown): string {
  if (typeof content === 'string') {
    if (content.length === 0) return '';
    const first = content[0];
    if (first === '{' || first === '[') {
      try {
        return extractPlainText(JSON.parse(content));
      } catch {
        return stripTranscriptNul(content);
      }
    }
    return stripTranscriptNul(content);
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      }
    }
    return stripTranscriptNul(parts.join('\n'));
  }
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (typeof c.text === 'string') {
      return stripTranscriptNul(c.text);
    }
    if (typeof c.message === 'string') return stripTranscriptNul(c.message);
  }
  return '';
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
    ? [truncate(stripTranscriptNul(path).trim().replace(/[\u0001-\u001f\u007f]/gu, " "), FILE_PATH_CHAR_CAP)] : []);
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

function failedPathHint(line: string): string | undefined {
  const explicit = /\bFAIL\s+(\S+)/u.exec(line);
  if (explicit) return explicit[1];
  // Scan each token once. An unanchored greedy non-space prefix would
  // retry from every character of a long log line without a test path.
  for (const [token] of line.matchAll(/\S+/gu)) {
    let end = 0;
    for (const match of token.matchAll(/\.(?:test|spec)(?=\.\w)/gu)) {
      if (match.index === 0) continue;
      end = match.index + 6;
      while (end < token.length && /\w/u.test(token[end]!)) end++;
    }
    if (end) return token.slice(0, end);
  }
  return undefined;
}

function extractFailedPathHints(text: string): string[] {
  const hints: string[] = [];
  for (const line of stripTranscriptNul(text).split('\n')) {
    const hint = failedPathHint(line);
    if (!hint) continue;
    hints.push(truncate(hint, 80));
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

function extractWorkState(messages: HandoffSourceMessage[], crossBackend: boolean): WorkState {
  const files = new Set<string>();
  const commands: Array<{ command: string; outcome?: string }> = [];
  const commandByToolUseId = new Map<string, { index: number; powerShell: boolean }>();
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
        if (key !== undefined) commandByToolUseId.set(key, { index, powerShell: name.toLowerCase() === "powershell" });
      }
      continue;
    }
    if (msg.role !== 'tool_result') continue;
    const key = ledgerToolCallKey(msg, objectContent);
    const command = key === undefined ? undefined : commandByToolUseId.get(key);
    if (!command) continue;
    const { index } = command;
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
      // The adapter's failure bit is authoritative. Strip a complete native
      // wrapper only for path extraction, leaving the recorded result intact.
      const hints = extractFailedPathHints(crossBackend && command.powerShell && objectContent?.isError === true
        && rawText.startsWith("<tool_use_error>") && rawText.endsWith("</tool_use_error>")
        ? rawText.slice("<tool_use_error>".length, -"</tool_use_error>".length) : rawText);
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
  readonly marker?: string;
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
      const attachment = msg.role === "user" ? msg.attachmentReplay : undefined;
      const text = formatHistoricalImageMentions(cleanHandoffText(attachment?.text ?? source), opts);
      if (!text && !attachment && (msg.role === "user" || msg.role === "assistant")) return undefined;
      return { label, text, compactCharacters: RECENT_TEXT_CAP,
        ...(attachment ? { marker: formatHistoricalImageMentions(attachment.marker, opts) } : {}) };
    }
    case "tool_use": {
      const content = objectRecord(msg.content);
      const name = typeof content?.toolName === "string" ? content.toolName : "(unknown)";
      const input = formatHistoricalImageMentions(toolTranscript(content?.input, "input"), opts);
      const id = opts.includeToolResults === true ? toolUseIdOf(msg, content) : "";
      return { label: `[Tool] ${name}${id ? ` (id=${id})` : ""}${input ? ":" : ""}`,
        text: excerpt(input, 600), compactCharacters: TOOL_INPUT_CAP, inline: true };
    }
    case "tool_result": {
      if (opts.includeToolResults !== true) return undefined;
      const content = objectRecord(msg.content);
      const id = toolUseIdOf(msg, content);
      const text = formatHistoricalImageMentions(
        toolTranscript(content?.fullText ?? content?.output ?? content?.content ?? msg.content, "result"), opts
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

function renderReplayRecord(record: HandoffReplayRecord, cap = Infinity, includeMarker = true): string {
  const text = [excerpt(record.text, cap), includeMarker && record.marker].filter(Boolean).join("\n");
  return cleanHandoffText(record.label + (text ? (record.inline ? " " : "\n") + text : ""));
}

/** Allocate room by source and outcome, then replay only in original cursor order. */
function condensedReplay(
  messages: readonly HandoffSourceMessage[], opts: BuildHandoffOptions, header: string, footer: string,
  budget: HandoffBudget, closed: boolean
): string {
  const heading = opts.mode === "delta" ? "== Progress while you were away (condensed) ==" : "== Conversation replay (condensed) ==";
  const entries = messages.flatMap(message => {
    const record = handoffReplayRecord(message, opts);
    return record ? [{ message, record }] : [];
  });
  const direct = (msg: HandoffSourceMessage) => msg.role === "user" && !msg.background;
  const lastWords = entries.findLastIndex(({ message }) => direct(message) && !message.attachmentOnly);
  const lastDirect = entries.findLastIndex(({ message }) => direct(message));
  const request = entries[lastWords]?.record;
  const latestWords = request && request.text.length <= budget.characters
    ? "\n\n" + renderReplayRecord(request, Infinity, false) : undefined;
  const reserved = latestWords && latestWords + REPLAY_GAP.repeat(Number(lastWords > 0) + Number(lastWords + 1 < entries.length));
  let frame = [header, heading, REPLAY_GAPS,
    ...(!closed && opts.sessionId ? [
      'If permitted, recover details via scoped get_chat_history with roles ["tool_use","tool_result"].'
    ] : [])].join("\n\n");
  let closing = "\n\n" + footer;
  const room = () => subtractHandoffText(budget, frame + closing);
  const shortFrame = [HANDOFF_LABEL, ...(closed ? [CLOSED_TURN] : []), heading, REPLAY_SHORT].join("\n\n");
  const shortClosing = "\n\n" + HANDOFF_TERMINATOR;
  if (!fitsHandoff("x".repeat(240), room()) || (reserved && !fitsHandoff(reserved, room())
    && fitsHandoff(reserved, subtractHandoffText(budget, shortFrame + shortClosing)))) {
    frame = shortFrame;
    closing = shortClosing;
  }
  // Charge one marker per contiguous omission. Filling the last hole
  // releases its full character, token and UTF-8 allowance.
  let remaining = entries.length ? subtractHandoffText(room(), REPLAY_GAP) : room();
  const selected = new Map<number, string>();
  const marked = new Set<number>();
  function keep(index: number, cap: number) {
    const entry = entries[index];
    if (!entry || selected.has(index)) return;
    const markerOnly = entry.message.attachmentOnly === true;
    const line = "\n\n" + renderReplayRecord(entry.record, cap, markerOnly);
    const left = index > 0 && !selected.has(index - 1);
    const right = index + 1 < entries.length && !selected.has(index + 1);
    const available = left === right ? subtractHandoffText(remaining, REPLAY_GAP, left ? 1 : -1) : remaining;
    if (!fitsHandoff(line, available)) return;
    remaining = subtractHandoffText(available, line);
    selected.set(index, line);
    if (markerOnly) marked.add(index);
  }
  function addMarker(index: number) {
    const previous = selected.get(index);
    const marker = entries[index]?.record.marker;
    if (!previous || marked.has(index) || !marker || !fitsHandoff("\n" + marker, remaining)) return;
    remaining = subtractHandoffText(remaining, "\n" + marker);
    selected.set(index, previous + "\n" + marker);
    marked.add(index);
  }
  function expand(index: number, cap: number) {
    const previous = selected.get(index);
    if (!previous) return;
    const record = entries[index]!.record;
    const line = "\n\n" + renderReplayRecord(record, cap, marked.has(index));
    if (line.length <= previous.length) return;
    const available = {
      characters: remaining.characters + previous.length,
      bytes: remaining.bytes + Buffer.byteLength(previous),
      tokenUnits: remaining.tokenUnits + countHandoffTokenUnits(previous)
    };
    if (!fitsHandoff(line, available)) return;
    selected.set(index, line);
    remaining = subtractHandoffText(available, line);
  }

  const latest = (role: string) => entries.findLastIndex(({ message }) => message.role === role);
  const lastResult = latest("tool_result");
  const toolKey = (msg: HandoffSourceMessage) => ledgerToolCallKey(msg, objectRecord(msg.content));
  const resultKey = lastResult < 0 ? undefined : toolKey(entries[lastResult]!.message);
  const paired = resultKey === undefined ? -1 : entries.findLastIndex(({ message }, index) =>
    index < lastResult && message.role === "tool_use" && toolKey(message) === resultKey);
  const lastReport = entries.findLastIndex(({ message }) => message.background && !message.scheduleId);
  const priorities = new Set([lastWords, lastDirect, latest("ask_user"), latest("plan_review"), lastReport, latest("assistant")]);
  // Never excerpt an attachment label. Reserve the actual request separately
  // so a long file name cannot replace its last instruction.
  if (latestWords) keep(lastWords, Infinity);
  for (const index of priorities) keep(index, DIGEST_LINE_CAP);
  const previousWords = entries.findLastIndex(({ message }, index) => index < lastWords && direct(message) && !message.attachmentOnly);
  keep(previousWords, DIGEST_LINE_CAP);
  addMarker(lastDirect);
  for (const index of [paired, lastResult, latest("tool_use")]) {
    priorities.add(index);
    keep(index, DIGEST_LINE_CAP);
  }
  for (const index of priorities) if (index >= 0) expand(index, entries[index]!.record.compactCharacters);

  // Abbreviate only if the exact same schedule's full instruction is present later.
  const scheduled = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const { message, record } = entries[index]!;
    if (direct(message) || message.role === "ask_user" || message.role === "plan_review") keep(index, DIGEST_LINE_CAP);
    if (!message.scheduleId || record.marker || record.text.length <= DIGEST_LINE_CAP) continue;
    const key = JSON.stringify([message.scheduleId, record.label, record.text]);
    if (scheduled.has(key)) {
      entries[index] = { message, record: { ...record, text: "(Same scheduled instruction repeated later.)" } };
    } else if (record.text.length <= remaining.characters) {
      keep(index, Infinity);
      if (selected.has(index)) scheduled.add(key);
    }
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    if (remaining.characters < 8 || remaining.bytes < 8 || remaining.tokenUnits < 32) break;
    keep(index, DIGEST_LINE_CAP);
  }
  for (const index of [...selected.keys()].sort((a, b) => b - a)) {
    expand(index, entries[index]!.record.compactCharacters);
    addMarker(index);
  }
  if (!selected.size) return clipHandoff(frame + closing, HANDOFF_TERMINATOR, budget, closed);
  for (let index = entries.length - 1; index >= 0; index--) {
    if (!fitsHandoff(ATTACHMENTS_OMITTED, remaining)) break;
    if (!selected.has(index) || marked.has(index) || !entries[index]!.record.marker) continue;
    selected.set(index, selected.get(index)! + ATTACHMENTS_OMITTED);
    remaining = subtractHandoffText(remaining, ATTACHMENTS_OMITTED);
  }
  const lines = entries.map((_, index) => selected.get(index) ?? (index === 0 || selected.has(index - 1) ? REPLAY_GAP : "")).join("");
  return frame + lines + closing;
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
): { readonly handoff: string; readonly handoffMetrics: RuntimeHandoffMetrics; readonly switchContext?: RuntimeSwitchContext } {
  const providerClosedTurn = messages[0]?.providerRefusal === true || opts.workStateMessages?.[0]?.providerRefusal === true;
  const footer = handoffFooter(opts.sessionId, providerClosedTurn);
  const work = extractWorkState(opts.workStateMessages ?? messages, opts.crossBackend === true);
  const workLedgerCount = work.changedFiles.length + work.commands.length + work.failedPaths.length;
  const parked = opts.mode === "delta";
  const switchContext: RuntimeSwitchContext | undefined = opts.crossBackend ? {
    hasHistory: messages.length > 0 || workLedgerCount > 0,
    ...(parked ? { parkedContextTokens: opts.parkedContextTokens && opts.parkedContextTokens > 0 ? opts.parkedContextTokens : null } : {})
  } : undefined;
  const budget = handoffBudget({ ...opts, parkedContextTokens: parked ? opts.parkedContextTokens : undefined, switchContext });
  const result = (handoff: string, handoffCoverage: RuntimeHandoffMetrics["handoffCoverage"]) => ({
    handoff, handoffMetrics: { handoffCoverage, workLedgerCount, handoffTokens: estimateSessionHandoffTokens(handoff) },
    ...(switchContext ? { switchContext } : {})
  });
  if (switchContext && !parked && !switchContext.hasHistory) return result("", "complete");
  const ledgerCharacters = Math.floor(Math.min(budget.characters, budget.bytes, budget.tokenUnits / ASCII_TOKEN_UNITS) * 0.25);
  const header = cleanHandoffText(handoffHeader(opts, providerClosedTurn, work, ledgerCharacters));
  const complete = completeReplay(messages, opts, header, footer, budget);
  if (complete !== undefined) return result(complete, "complete");

  if (switchContext && !switchContext.hasHistory) return result("", "complete");
  const condensed = condensedReplay(messages, opts, header, footer, budget, providerClosedTurn);
  return result(switchContext && (!condensed || condensed === HANDOFF_TERMINATOR) ? omissionNotice(budget) : condensed, "condensed");
}

const HANDOFF_TERMINATOR = "== End of handoff note; the user's new message follows ==";
const LEADING_SLASH_COMMAND_RE = /^\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/u;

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
  readonly switchContext?: RuntimeSwitchContext;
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
    const parked = opts.switchContext?.parkedContextTokens;
    const headroom = parked === null
      ? Math.min(MINIMUM_PARKED_CONTEXT_HEADROOM, Math.floor(window * UNKNOWN_PARKED_WINDOW_FRACTION))
      : parkedContextHeadroom(window, parked ?? opts.parkedContextTokens);
    const parkedLimit = headroom === undefined ? Infinity : Math.max(0, Math.min(Math.floor(headroom / 2),
      headroom - (opts.switchContext ? opts.nextInputCharacters ?? 0 : 0)));
    tokens = Math.min(Math.floor(window * HANDOFF_WINDOW_FRACTION), opts.crossBackend || opts.switchContext ? 32_000 : 100_000, reserve, parkedLimit);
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

function subtractHandoffText(budget: HandoffBudget, text: string, copies: 1 | -1 = 1): HandoffBudget {
  return {
    characters: budget.characters - copies * text.length,
    tokenUnits: budget.tokenUnits - copies * countHandoffTokenUnits(text),
    bytes: budget.bytes - copies * Buffer.byteLength(text, "utf8")
  };
}

function cleanHandoffText(text: string): string {
  return stripTranscriptNul(text).replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function completeReplay(
  messages: readonly HandoffSourceMessage[], opts: BuildHandoffOptions, header: string, footer: string, budget: HandoffBudget
): string | undefined {
  const heading = opts.mode === "delta" ? "== Conversation while you were away ==" : "== Conversation replay ==";
  const frame = [header, heading, REPLAY_SCOPE].join("\n\n");
  let remaining = subtractHandoffText(budget, frame + "\n\n" + footer);
  const records: string[] = [];
  for (const message of messages) {
    const record = handoffReplayRecord(message, opts);
    if (record === undefined) continue;
    const line = "\n\n" + renderReplayRecord(record);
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
  readonly switchContext?: RuntimeSwitchContext;
  readonly targetContextWindow?: number;
  readonly maxUtf8Bytes?: number;
  readonly compactMode?: boolean;
}): string {
  note = cleanHandoffText(note);
  const budget = handoffBudget({ targetContextWindow: options.targetContextWindow, maxUtf8Bytes: options.maxUtf8Bytes,
    nextInputCharacters: options.input.length + 2, compactMode: options.compactMode, switchContext: options.switchContext });
  if (fitsHandoff(note, budget)) return note;
  const footer = handoffFooter(options.sessionId, false);
  if (options.switchContext?.hasHistory === false) return "";
  const clipped = clipHandoff(note, note.endsWith("\n\n" + footer) ? footer : HANDOFF_TERMINATOR, budget, note.includes("\n\n" + CLOSED_TURN + "\n\n"));
  return options.switchContext && (!clipped || clipped === HANDOFF_TERMINATOR) ? omissionNotice(budget) : clipped;
}

// For a Backend switch the first accepted turn must account for prior history
// even when the new input consumes the token allowance. The wire cap is hard.
function omissionNotice(budget: HandoffBudget): string {
  const notice = "Earlier records omitted.\n\n" + HANDOFF_TERMINATOR;
  return Buffer.byteLength(notice) <= budget.bytes ? notice : "";
}

function clipHandoff(note: string, footer: string, budget: HandoffBudget, providerClosedTurn: boolean): string {
  const closing = "\n\n" + HANDOFF_TERMINATOR;
  const body = note.endsWith("\n\n" + footer) ? note.slice(0, -footer.length - 2) : note;
  const intro = [HANDOFF_LABEL, ...(providerClosedTurn ? [CLOSED_TURN] : []), REPLAY_SHORT].join("\n\n");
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
  } else if (opts.modelWindowSwitch) {
    sections.push(HANDOFF_LABEL + "\n" +
      "The selected model needs a fresh context window in this task. Continue from the records carried into this window. " +
      "Use the history tools for missing details. Check the current workspace before changing files.");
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
    if (ledger.length <= ledgerCharacters) sections.push(ledger);
    else if (ledgerCharacters > omitted.length + 1) sections.push(excerpt(ledger, ledgerCharacters, omitted));
  }
  return sections.join("\n\n");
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
  const result: (HandoffSourceMessage | undefined)[] = [];
  const partials = new Map<string, { text: string; at: number; index: number }>();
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
      if (isInternalContinuation(payload) || payload.partnerPrivateOrigin !== undefined) continue;
      const guest = payload.role === "user" && options.isGuest?.(event) === true;
      const blocks = options.withoutMedia ? payload.blocks.filter(block => block.kind === "text") : payload.blocks;
      const projection = handoffMessageProjection(blocks, payload.role, payload.role === "user" ? handoffUserSource(payload, guest) : "");
      if (payload.role === "assistant") partials.delete(key);
      if (projection.content) {
        const external = payload.acceptedInput?.messagingOrigin;
        const background = payload.role === "user" && (guest || payload.automationOrigin !== undefined || payload.taskMessageOrigin !== undefined
          || payload.collaborationReportOrigin !== undefined || payload.partnerPackageOpening !== undefined
          || (external !== undefined && external.isOwner !== true));
        result.push({ ...base, role: payload.role, ...projection,
          ...(background ? { background: true } : {}),
          ...(payload.automationOrigin ? { scheduleId: payload.automationOrigin.scheduleId } : {}) });
      }
    } else if (payload.type === "text_delta") {
      // Leave space at the first delta's cursor. A later completion supplies its own position.
      const partial = partials.get(key);
      if (partial) partial.text += payload.delta;
      else partials.set(key, { text: payload.delta, at: event.emittedAt, index: result.push(undefined) - 1 });
    } else if (payload.type === "tool_start" || (payload.type === "tool_update" && (payload.work !== undefined || payload.input !== undefined))) {
      const toolUseScope = JSON.stringify([event.generation, event.runId]);
      const toolKey = JSON.stringify([toolUseScope, payload.callId]);
      const prior = payload.type === "tool_update" ? toolInputs.get(toolKey) : undefined;
      const input = options.withoutMedia ? {} : payload.input === undefined ? prior?.input ?? {} : handoffToolInput(payload.input);
      if (prior !== undefined) {
        prior.input = input;
        if (!options.withoutMedia && payload.work !== undefined) prior.work = payload.work;
      } else {
        const content = { toolName: payload.name, input, work: options.withoutMedia ? undefined : payload.work };
        toolInputs.set(toolKey, content);
        result.push({ ...base, role: "tool_use", toolUseId: payload.callId, toolUseScope, content });
      }
    } else if (payload.type === "tool_result") {
      const toolUseScope = JSON.stringify([event.generation, event.runId]);
      toolInputs.delete(JSON.stringify([toolUseScope, payload.callId]));
      result.push({ ...base, role: "tool_result", toolUseId: payload.callId, toolUseScope,
        content: { fullText: options.withoutMedia ? "" : redactSecrets(stripTranscriptNul(payload.output)), isError: payload.isError } });
    } else if (payload.type === "error" && !options.withoutMedia) {
      result.push({ ...base, role: "error", content: redactSecrets(payload.error.message) });
    }
  }
  for (const partial of partials.values()) {
    if (partial.text) result[partial.index] = { role: "assistant", content: redactSecrets(partial.text), createdAt: partial.at };
  }
  if (latestRefusal !== undefined) {
    result.unshift({ role: "error", content: "", createdAt: latestRefusal.emittedAt, providerRefusal: true });
  }
  const visible = result.filter(entry => entry !== undefined);
  if (!options.withoutMedia) return visible;
  return visible.map(entry => typeof entry.content !== "string" ? entry : {
    ...entry,
    content: entry.content.replace(/data:(?:image|video|audio|application)\/[^\s"'<>)]*/giu, "[media omitted]")
      .replace(/[A-Za-z0-9+/_-]{512,}={0,2}/gu, "[encoded content omitted]")
  });
}

function handoffToolInput(value: string): unknown {
  const display = redactSecrets(stripTranscriptNul(value));
  try { return JSON.parse(display); } catch { return { description: display }; }
}

function historyLabel(value: string): string {
  return truncate(oneLine(redactSecrets(value).replace(/[\u0000-\u001f\u007f\[\]]/gu, " ")), HISTORY_LABEL_CAP);
}

export function handoffMessageProjection(blocks: readonly MessageBlock[], role: "user" | "assistant", source = "") {
  const lines: string[] = [];
  const words: string[] = [];
  const markers: string[] = [];
  let attachments = 0;
  for (const block of blocks) {
    if (block.kind === "text") {
      const text = redactSecrets(stripTranscriptNul(block.text));
      lines.push(text);
      words.push(text);
    } else if (block.kind === "image" || block.kind === "artifact") {
      attachments++;
      if (role === "user" && attachments > USER_ATTACHMENTS_CAP) continue;
      const type = block.kind === "image" ? "Image attachment" : "Artifact";
      const fileName = block.blob.fileName ?? (block.kind === "artifact" ? block.label : undefined);
      const label = historyLabel(
        block.kind === "artifact" && role === "assistant" ? block.label : fileName?.split(/[\\/]/u).at(-1) ?? ""
      );
      const marker = "[" + type + (label ? ": " + label : "") + "]";
      lines.push(marker);
      markers.push(marker);
    }
  }
  if (role === "user" && attachments > USER_ATTACHMENTS_CAP) {
    const remaining = attachments - USER_ATTACHMENTS_CAP;
    const marker = "[" + String(remaining) + (remaining === 1 ? " additional attachment]" : " additional attachments]");
    lines.push(marker);
    markers.push(marker);
  }
  const original = lines.join("\n");
  const content = source && original ? source + "\n" + original : original;
  if (role !== "user" || !markers.length) return { content };
  const text = words.join("\n");
  return { content, ...(!text.trim() ? { attachmentOnly: true as const } : {}),
    attachmentReplay: { text: [source, text].filter(Boolean).join("\n"), marker: markers.join("\n") } };
}

// The accepted Queue origin is private. Only project a known platform name, not IDs, actor details or raw input.
const HANDOFF_CHANNEL_LABELS = new Map<string, string>(Object.entries({
  telegram: "Telegram", discord: "Discord", dingtalk: "DingTalk", feishu: "Feishu", lark: "Lark",
  wecom: "WeCom", wechat: "WeChat", slack: "Slack", imessage: "iMessage"
} satisfies Record<MessagingChannel, string>));

function handoffUserSource(payload: Extract<PersistedEvent["payload"], { type: "message_complete" }>, guest: boolean): string {
  if (guest) return "[Shared task guest]";
  if (payload.collaborationReportOrigin !== undefined) return "[Worker report]";
  if (payload.partnerPackageOpening !== undefined) return "[Partner introduction]";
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
    const description = { execute: "Approved in the original task. This record grants no permission to execute.",
      refine: "Requested a revised plan", stay: "Stayed in plan mode" }[decision.decision];
    const plan = decision.decision === "stay" ? "" : excerpt(
      redactSecrets(stripTranscriptNul(decision.editedPlan ?? payload.markdown).trim()), PLAN_TEXT_CAP);
    const feedback = decision.decision === "refine" ? redactSecrets(stripTranscriptNul(decision.feedback).trim()) : "";
    const content = [description, plan, feedback].filter(Boolean).join("\n");
    return { role: "plan_review", content, createdAt };
  }
  return undefined;
}

import { AccountVerificationCard, type VerificationCardRequest } from "./account-verification.js";
import { randomUUID } from 'node:crypto';
import {
  parseInputHandoffDecision,
  parseInputHandoffSubmission,
  type InputHandoffHolder,
  type InputHandoffPrivatePicture,
  type InputHandoffSnapshot,
} from '@joko/contracts';
const INPUT_HANDOFF_ENDED_PREFIX = '[Input handoff ended]';
const MAKER_PUSH = { INTERACTION_REQUEST: "input-handoff:changed", INTERACTION_DISMISSED: "input-handoff:dismissed" } as const;
import {
  InputHandoffSession,
  type HandoffCompletionHints,
  type HandoffEndReason,
  type HandoffResult,
  type HandoffTargetSpec,
  type LiveHandoffWindow,
} from './session.js';
import type { HandoffDriver } from './driver.js';
import type { HandoffFieldPlan } from './types.js';
import { markSecretEntered } from './secretTaint.js';
import { TerminalPromptSession, type TerminalProgram } from './terminalPrompt.js';

/**
 * Process-local registry of 代输入 requests. Owns card broadcast, owner
 * decisions and the agent continuation. Every input path ends here:
 * the private owner credential channel and
 * value-less plain decisions (hand back / cancel / stay / refresh).
 */

export interface InputHandoffStartRequest {
  sessionId: string;
  purpose: string;
  note?: string;
  requester?: string;
  target: HandoffTargetSpec;
  fields?: readonly HandoffFieldPlan[];
  completeWhen?: HandoffCompletionHints;
  timeoutMinutes?: number;
}

export type InputHandoffStartError = 'HANDOFF_ACTIVE' | 'UNSUPPORTED' | 'RATE_LIMITED';

/** A password prompt from a verified terminal program in the task's shell. */
export interface TerminalPromptRequest {
  sessionId: string;
  prompt: string;
  program: TerminalProgram;
  command: string;
  requester?: string;
  /** Receives the owner's answer once; null when there is none. */
  answer(value: string | null): void;
}

/** What the registry needs from a running handoff of either kind. */
interface HandoffRun {
  readonly requestId: string;
  start(): Promise<void>;
  submit: InputHandoffSession['submit'];
  decide: InputHandoffSession['decide'];
  cancel(reason?: HandoffEndReason): void;
  isActionable(revision: number): boolean;
  /** Live view of the window (screen steps only; terminal prompts have no window). */
  liveWindow?(): Promise<LiveHandoffWindow | null>;
  bringToFront?(): Promise<boolean>;
  afterLiveView?(): Promise<void>;
  /** Screenshot of the current step, when the step is answered on a picture. */
  pictureFor?(revision: number): InputHandoffPrivatePicture | null;
}

export interface InputHandoffServiceDeps {
  broadcast(channel: string, payload: unknown): void;
  createDriver(sessionId: string): HandoffDriver | null;
  hostPid: number;
  hostPidFor?(sessionId: string): number;
  remoteInputAvailable(): boolean;
  /** Whether another device may open a live view of the window (remote desktop allowed here). */
  liveViewAvailable?(): boolean;
  /** Hidden continuation to the requesting agent; metadata only. */
  continueAgent(sessionId: string, requestId: string, message: string): Promise<void>;
  /** Owner attention outside the app (mobile push, Agent Island). Never includes values. */
  notifyOwner?(sessionId: string, snapshot: InputHandoffSnapshot): void;
  /** Runs immediately when a handoff finishes or cancels, before resuming the agent. */
  onEnded?(sessionId: string, requestId: string): void | Promise<void>;
  onClosed?(sessionId: string, requestId: string): void;
  /** Display facts (name, platform) for a server-verified owner device id. */
  describeDevice?(deviceId: string): Omit<InputHandoffHolder, 'local' | 'deviceId'>;
  logger?: { info?(message: string, context?: Record<string, unknown>): void; warn(message: string, context?: Record<string, unknown>): void };
  terminalRetentionMs?: number;
  /** Test clock/sleep and countdown overrides passed through to each session. */
  sessionTiming?: { now?(): number; sleep?(ms: number): Promise<void>; finishingDelayMs?: number };
}

interface Entry {
  sessionId: string;
  session: HandoffRun;
  snapshot: InputHandoffSnapshot | null;
  /** The card has been shown. Until the first screen is read there may be nothing for the owner at all. */
  shown: boolean;
  /**
   * No continuation is sent: the task closed, or the agent is still inside the
   * command that asked (terminal prompts) and simply sees it finish.
   */
  silent: boolean;
  /** How it ended; kept for the short retention so a remote answer that finished it can report success. */
  result?: HandoffResult;
}

type StartResult =
  | { ok: true; requestId: string }
  | { ok: false; errorCode: InputHandoffStartError; message: string };

export const INPUT_HANDOFF_DEFAULT_TIMEOUT_MINUTES = 15;
export const INPUT_HANDOFF_MAX_TIMEOUT_MINUTES = 60;
/** Per-task limit so a looping agent cannot keep paging the owner. */
export const INPUT_HANDOFF_MAX_PER_TASK = 6;
export const INPUT_HANDOFF_RATE_WINDOW_MS = 60 * 60_000;

function timeoutMs(minutes: number | undefined): number {
  return Math.min(
    INPUT_HANDOFF_MAX_TIMEOUT_MINUTES,
    Math.max(1, Math.round(minutes ?? INPUT_HANDOFF_DEFAULT_TIMEOUT_MINUTES)),
  ) * 60_000;
}

export function buildInputHandoffContinuation(result: HandoffResult): string {
  const facts = [
    `status=${result.status}`,
    `ended_by=${result.reason}`,
    `steps=${result.steps}`,
    ...(result.failure ? [`failure=${result.failure}`] : []),
    ...(result.finalApp ? [`app=${JSON.stringify(result.finalApp)}`] : []),
    ...(result.finalWindow ? [`window=${JSON.stringify(result.finalWindow)}`] : []),
    ...(result.finalOrigin ? [`origin=${result.finalOrigin}`] : []),
    ...(result.answeredOn ? [`answered_on=${answeredOnFact(result.answeredOn)}`] : []),
    ...(result.status !== 'succeeded' && result.shown ? [`shown=${result.shown}`] : []),
    ...(result.fieldPlanUnmatched ? ['fields=unmatched'] : []),
    ...(result.status !== 'succeeded' && result.liveViewOpened ? ['live_view=opened'] : []),
  ].join(' ');
  const next = result.ambiguousTitles?.length
    ? `The program has several windows (${result.ambiguousTitles.map((title) => JSON.stringify(title)).join(', ')}) and the request named none, so nothing was shown to the owner. Request input handoff again with target.window_title naming the one that shows the step.`
    : result.failure === 'nothing_to_fill'
    ? 'The screen has no field for the owner to type into. Press its buttons or pick its options yourself; request input handoff again only when a field appears that needs the owner.'
    : result.status === 'succeeded'
    ? 'The owner\'s fields were typed in and confirmed. Check the current screen yourself and handle any buttons or options left; values they entered were not shared with you.'
    : result.failure === 'permission'
      ? 'Joko lacks macOS Accessibility permission for input handoff. Ask the owner to allow it on this computer, or continue another way.'
    : result.failure === 'screen_locked'
      ? 'This computer\'s screen is locked (a display going to sleep locks it too), so nothing was read or typed. Ask the owner to wake and unlock it; request input handoff again only after they say it is unlocked.'
    : result.fieldPlanUnmatched
      ? 'The fields you named did not match the window one to one (a label fit none or two fields, or a field of the same form was left out), so the owner was shown the window\'s own fields instead. The handoff did not complete. Do not retry it automatically; check the screen yourself and tell the owner what is still needed. If you ask again, fields are optional: leave them out to show the window\'s own fields.'
    : result.failure === 'timeout'
      ? `The owner did not finish before the request timed out${result.shown ? ` (the card offered: ${shownWords[result.shown]})` : ''}. Check the screen yourself before relying on it. Do not retry automatically; tell the owner what is still needed.`
      : 'The handoff did not complete. Do not retry it automatically; tell the owner what is still needed or continue another way.';
  return `${INPUT_HANDOFF_ENDED_PREFIX} ${facts}. ${next}`;
}

const shownWords: Record<NonNullable<HandoffResult['shown']>, string> = {
  form: 'a form of the fields to fill',
  picture: 'a screenshot of the window to tap and type on',
  qr: 'a QR code to scan',
  code: 'a sign-in code to use on their own device',
  nothing: 'no form fields to fill',
};

function answeredOnFact(holder: InputHandoffHolder): string {
  if (holder.local) return 'this_computer';
  const name = holder.name?.replace(/[\u0000-\u001f"]/g, '').trim().slice(0, 60);
  return name ? JSON.stringify(name) : holder.platform === 'mobile' ? 'phone' : 'another_device';
}

export class InputHandoffService {
  private readonly entries = new Map<string, Entry>();
  private readonly recentStarts = new Map<string, number[]>();

  constructor(private readonly deps: InputHandoffServiceDeps) {}

  start(request: InputHandoffStartRequest): StartResult {
    const refused = this.admit(request.sessionId);
    if (refused) return refused;
    const driver = this.deps.createDriver(request.sessionId);
    if (!driver) return { ok: false, errorCode: 'UNSUPPORTED', message: 'Input handoff is only available on macOS for now.' };
    return this.launch(request.sessionId, false, (requestId, entry) => new InputHandoffSession({
      requestId,
      purpose: request.purpose,
      ...(request.note ? { note: request.note } : {}),
      ...(request.requester ? { requester: request.requester } : {}),
      target: request.target,
      ...(request.fields?.length ? { fields: request.fields } : {}),
      ...(request.completeWhen ? { completeWhen: request.completeWhen } : {}),
      timeoutMs: timeoutMs(request.timeoutMinutes),
      hostPid: this.deps.hostPidFor?.(request.sessionId) ?? this.deps.hostPid,
      remoteInput: this.deps.remoteInputAvailable(),
      ...(this.deps.liveViewAvailable ? { liveView: this.deps.liveViewAvailable } : {}),
      driver,
      publish: (snapshot) => this.publish(entry, snapshot),
      finish: (result) => this.finish(entry, result),
      onSecretEntered: ({ url }) => markSecretEntered(url),
      onSignInPage: ({ url }) => markSecretEntered(url),
      ...this.deps.sessionTiming,
    }));
  }

  /**
   * A terminal program in the task asked for a password. The agent did not
   * call anything and gets no continuation: its command just proceeds once the
   * program has the answer (or fails without one).
   */
  startTerminalPrompt(request: TerminalPromptRequest): StartResult & { abandon?(): void } {
    const refused = this.admit(request.sessionId);
    if (refused) return refused;
    let run: TerminalPromptSession | undefined;
    const started = this.launch(request.sessionId, true, (requestId, entry) => {
      run = new TerminalPromptSession({
        requestId,
        prompt: request.prompt,
        program: request.program,
        command: request.command,
        ...(request.requester ? { requester: request.requester } : {}),
        timeoutMs: timeoutMs(undefined),
        remoteInput: this.deps.remoteInputAvailable(),
        answer: request.answer,
        publish: (snapshot) => this.publish(entry, snapshot),
        finish: (result) => this.finish(entry, result),
      });
      return run;
    });
    return started.ok ? { ...started, abandon: () => run?.abandon() } : started;
  }

  startVerification(request: VerificationCardRequest): AccountVerificationCard | undefined {
    if (this.admit(request.sessionId)) return;
    let card: AccountVerificationCard | undefined;
    this.launch(request.sessionId, true, (id, entry) => {
      card = new AccountVerificationCard(id, request.url, {
        timeoutMs: timeoutMs(undefined), check: request.check,
        publish: snapshot => this.publish(entry, snapshot),
        finish: result => { this.finish(entry, result); request.ended(); }
      });
      return card;
    });
    return card;
  }

  private admit(sessionId: string): Extract<StartResult, { ok: false }> | null {
    const now = this.now();
    const recent = (this.recentStarts.get(sessionId) ?? []).filter((at) => now - at < INPUT_HANDOFF_RATE_WINDOW_MS);
    this.recentStarts.set(sessionId, recent);
    if (recent.length >= INPUT_HANDOFF_MAX_PER_TASK)
      return { ok: false, errorCode: 'RATE_LIMITED', message: 'Too many input handoffs in this task recently. Tell the owner what is blocked instead of asking again.' };
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && !entry.snapshot?.terminal)
        return { ok: false, errorCode: 'HANDOFF_ACTIVE', message: 'An input handoff is already waiting for the owner in this task.' };
    }
    return null;
  }

  private launch(sessionId: string, silent: boolean, create: (requestId: string, entry: Entry) => HandoffRun): StartResult {
    this.recentStarts.get(sessionId)?.push(this.now());
    const requestId = randomUUID();
    const entry: Entry = { sessionId, session: null as unknown as HandoffRun, snapshot: null, shown: false, silent };
    entry.session = create(requestId, entry);
    this.entries.set(requestId, entry);
    this.deps.logger?.info?.('input handoff started', { sessionId, requestId, ...(silent ? { kind: 'terminal' } : {}) });
    void entry.session.start();
    return { ok: true, requestId };
  }

  private now(): number {
    return (this.deps.sessionTiming?.now ?? Date.now)();
  }

  /** Snapshot for the given request if it is still awaiting this exact revision. */
  actionable(requestId: string, revision: number): InputHandoffSnapshot | null {
    const entry = this.entries.get(requestId);
    if (!entry?.snapshot || !entry.session.isActionable(revision)) return null;
    // A quiet claim may have moved the revision on; the answer stays bound to the one it was typed against.
    return entry.snapshot.revision === revision ? entry.snapshot : { ...entry.snapshot, revision };
  }

  /**
   * The current step's screenshot. Callers: the executing Desktop's trusted
   * Dedicated current-owner reads only; never a snapshot, push or log.
   */
  picture(requestId: string, revision: number): InputHandoffPrivatePicture | null {
    return this.entries.get(requestId)?.session.pictureFor?.(revision) ?? null;
  }

  /**
   * The window a live view should show, raised. Caller: the remote desktop host
   * only, after its own same-account authorization; never a viewer-named window.
   */
  async liveWindow(requestId: string): Promise<LiveHandoffWindow | null> {
    const entry = this.entries.get(requestId);
    if (!entry?.snapshot?.liveView || entry.snapshot.terminal) return null;
    return (await entry.session.liveWindow?.()) ?? null;
  }

  async bringToFront(requestId: string, revision: number): Promise<boolean> {
    const entry = this.entries.get(requestId);
    if (!entry?.snapshot?.directSignIn || entry.snapshot.revision !== revision || !entry.session.isActionable(revision)) return false;
    return await entry.session.bringToFront?.() ?? false;
  }

  /** The live view closed; the card catches up with the window. */
  liveViewEnded(requestId: string): void {
    void this.entries.get(requestId)?.session.afterLiveView?.().catch(() => undefined);
  }

  isCurrent(requestId: string): boolean {
    const entry = this.entries.get(requestId);
    return !!entry?.snapshot && !entry.snapshot.terminal;
  }

  /** The handoff ended because it was done (not cancelled, timed out or failed). */
  succeeded(requestId: string): boolean {
    return this.entries.get(requestId)?.result?.status === 'succeeded';
  }

  /** Values path, called only after current-owner private credential consumption. */
  async submit(requestId: string, raw: unknown, actor: InputHandoffHolder = { local: true }): Promise<boolean> {
    const entry = this.entries.get(requestId);
    if (!entry) return false;
    let submission;
    try {
      submission = parseInputHandoffSubmission(raw);
    } catch {
      return false;
    }
    return entry.session.submit(submission, this.describe(actor));
  }

  /** Value-less decisions; safe for the plain remote interaction channel. */
  async resolve(requestId: string, raw: unknown, actor: InputHandoffHolder = { local: true }): Promise<boolean> {
    const entry = this.entries.get(requestId);
    const decision = parseInputHandoffDecision(raw);
    if (!entry || !decision) return false;
    try { return await entry.session.decide(decision, this.describe(actor)); }
    catch { this.deps.logger?.warn('input handoff decision failed', { requestId }); return false; }
  }

  pendingSnapshots(sessionId?: string): Array<{ sessionId: string; request: InputHandoffSnapshot }> {
    return [...this.entries.values()]
      .filter((entry) => entry.shown && entry.snapshot && !entry.snapshot.terminal
        && (sessionId === undefined || entry.sessionId === sessionId))
      .map((entry) => ({ sessionId: entry.sessionId, request: entry.snapshot! }));
  }

  currentSnapshots(sessionId: string): InputHandoffSnapshot[] {
    return [...this.entries.values()].filter(entry => entry.sessionId === sessionId && entry.shown && entry.snapshot)
      .map(entry => entry.snapshot!);
  }

  hasPending(sessionId: string): boolean {
    return this.pendingSnapshots(sessionId).length > 0;
  }

  cleanupForSession(sessionId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId || entry.snapshot?.terminal) continue;
      entry.silent = true;
      entry.session.cancel('session_closed');
    }
  }

  cleanupAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.snapshot?.terminal) continue;
      entry.silent = true;
      entry.session.cancel('session_closed');
    }
  }

  private describe(actor: InputHandoffHolder): InputHandoffHolder {
    if (actor.local || !actor.deviceId) return actor;
    try {
      return { ...this.deps.describeDevice?.(actor.deviceId), deviceId: actor.deviceId };
    } catch {
      return actor;
    }
  }

  private publish(entry: Entry, snapshot: InputHandoffSnapshot): void {
    entry.snapshot = snapshot;
    // Nothing reaches the owner before the first screen is read: a screen with nothing
    // to type ends unseen, leaving only the record line in the task.
    if (!entry.shown && (snapshot.phase === 'reading' || snapshot.terminal)) return;
    entry.shown = true;
    try {
      this.deps.broadcast(MAKER_PUSH.INTERACTION_REQUEST, { sessionId: entry.sessionId, request: snapshot });
    } catch (error) {
      this.deps.logger?.warn('input handoff broadcast failed', {
        requestId: snapshot.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (snapshot.phase === 'ready' && !snapshot.terminal) this.deps.notifyOwner?.(entry.sessionId, snapshot);
  }

  private finish(entry: Entry, result: HandoffResult): void {
    const requestId = entry.session.requestId;
    entry.result = result;
    this.deps.logger?.info?.('input handoff ended', {
      sessionId: entry.sessionId,
      requestId,
      status: result.status,
      reason: result.reason,
      steps: result.steps,
      ...(result.failure ? { failure: result.failure } : {}),
    });
    const retention = setTimeout(() => {
      this.entries.delete(requestId);
      try {
        this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
          sessionId: entry.sessionId,
          requestId,
          reason: result.status,
        });
      } catch { /* window gone */ }
      this.deps.onClosed?.(entry.sessionId, requestId);
    }, this.deps.terminalRetentionMs ?? 4000);
    retention.unref?.();
    const endedCleanup = Promise.resolve().then(() => this.deps.onEnded?.(entry.sessionId, requestId)).catch((error) => {
      this.deps.logger?.warn('input handoff end cleanup failed', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (entry.silent) return;
    void endedCleanup.then(() => this.deps.continueAgent(entry.sessionId, requestId, buildInputHandoffContinuation(result))).catch((error) => {
      this.deps.logger?.warn('input handoff continuation failed', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

let singleton: InputHandoffService | null = null;
export function initInputHandoffService(deps: InputHandoffServiceDeps): InputHandoffService {
  singleton = new InputHandoffService(deps);
  return singleton;
}
export function getInputHandoffService(): InputHandoffService | null {
  return singleton;
}

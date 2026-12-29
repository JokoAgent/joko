import {
  INPUT_HANDOFF_PICTURE_TEXT_ID,
  validateInputHandoffSubmissionForStep,
  type InputHandoffControl,
  type InputHandoffDecision,
  type InputHandoffFailure,
  type InputHandoffHolder,
  type InputHandoffPhase,
  type InputHandoffPicture,
  type InputHandoffQr,
  type InputHandoffSnapshot,
  type InputHandoffSource,
  type InputHandoffSubmission,
} from '@joko/contracts';
import { HumanDesktopInput } from './input-ownership.js';
import type { HandoffDriver } from './driver.js';
import { isBrowserBundle } from './originPolicy.js';
import { qrContent } from './qrCode.js';
import { applyFieldPlan, extractStep, IncompleteFormError, type ExtractedStep } from './stepExtractor.js';
import type {
  ControlBinding,
  FoundQr,
  HandoffFieldPlan,
  HandoffTarget,
  NativeActKind,
  NativeActResult,
  NativeAxSnapshot,
  NativeWindowList,
  NativeWindowRef,
  WindowCapture,
} from './types.js';

/** The current screenshot step; the JPEG is wiped as soon as the step is left. */
interface PictureStep extends WindowCapture {
  /** A text field had focus when photographed; the card shows one box for it. */
  field?: 'text' | 'password';
  /** Scan-to-sign-in: the picture is a QR code cut out of the window, and this is what it says. */
  qr?: InputHandoffQr;
}

/** How often a QR code on screen is looked at again, to follow a refresh or see that it was scanned. */
const QR_WATCH_MS = 2000;
const WINDOW_WATCH_MS = 2000;
const WINDOW_GONE_READS = 2;
const FORM_GONE_READS = 3;

/** Where the flow stood when its QR code was first shown; leaving it means the scan went through. */
interface QrBaseline {
  pid: number;
  windowIndex: number;
  windowTitle: string;
  url?: string;
}

/**
 * Something on the step the owner is asked for: a field to type into, or a
 * sign-in code to use on their own device.
 */
const actionable = (step: ExtractedStep) =>
  !!step.deviceCode || step.shown.some((control) => control.kind === 'text');

/** The window's structure can be read (it has controls), whether or not any are for the owner. */
const readable = (step: ExtractedStep) => step.controls.some((control) => control.kind !== 'note');

type HandoffStep = ExtractedStep & { exposePage?: true };

function nativeTextMayHaveReachedField(result: NativeActResult): boolean {
  return result.ok === true || result.error === 'focus_lost' || result.error === 'verify_failed';
}

function nativeWindowRef(window: NativeWindowRef): NativeWindowRef {
  return { index: window.index, title: window.title, ...(window.windowId === undefined ? {} : { windowId: window.windowId }) };
}

function sameNativeWindow(expected: NativeWindowRef, observed: NativeWindowRef): boolean {
  return expected.windowId === undefined ? expected.index === observed.index && expected.title === observed.title : expected.windowId === observed.windowId;
}

function findNativeWindow<T extends NativeWindowRef>(windows: readonly T[] | undefined, target: NativeWindowRef): T | undefined {
  const exact = windows?.find(window => sameNativeWindow(target, window));
  if (exact || target.windowId !== undefined || !target.title) return exact;
  const sameTitle = windows?.filter(window => window.title === target.title);
  return sameTitle?.length === 1 ? sameTitle[0] : undefined;
}

function matchesApprovedSurface(step: ExtractedStep, target: HandoffTarget, raw: NativeAxSnapshot): boolean {
  if (raw.pid !== target.pid || raw.window.title !== target.window.title
    || target.window.windowId !== undefined && raw.window.windowId !== target.window.windowId) return false;
  const current = extractStep(raw);
  return current.source.origin === step.source.origin && current.url === step.url;
}

export interface HandoffTargetSpec {
  app?: string;
  pid?: number;
  windowTitle?: string;
}

export interface HandoffCompletionHints {
  windowClosed?: boolean;
  textAppears?: string;
  urlContains?: string;
}

export type HandoffEndReason = 'owner' | 'detected' | 'cancelled' | 'timeout' | 'failure' | 'session_closed';

export interface HandoffResult {
  status: 'succeeded' | 'cancelled' | 'failed' | 'expired';
  reason: HandoffEndReason;
  steps: number;
  failure?: InputHandoffFailure;
  finalApp?: string;
  finalWindow?: string;
  finalOrigin?: string;
  /** Device that answered the last applied step; absent when no values were applied. */
  answeredOn?: InputHandoffHolder;
  /** Multiple candidate windows matched when windowTitle was omitted or non-unique. */
  ambiguousTitles?: string[];
  /** What the card last offered the owner while waiting, so an unfinished request explains where it stood. */
  shown?: 'form' | 'picture' | 'qr' | 'code' | 'nothing';
  /** The agent's named fields did not match the visible window one to one, so the window's own fields were shown. */
  fieldPlanUnmatched?: true;
  /** The owner opened a live view of the window from another device. */
  liveViewOpened?: true;
}

/** The window a live view shows, located by the host when the owner opens it. */
export interface LiveHandoffWindow {
  pid: number;
  app: string;
  title?: string;
  windowId: number;
  /** Screen frame in points: x, y, width, height. */
  frame: number[];
}

export interface HandoffSessionOptions {
  requestId: string;
  purpose: string;
  note?: string;
  requester?: string;
  target: HandoffTargetSpec;
  fields?: readonly HandoffFieldPlan[];
  completeWhen?: HandoffCompletionHints;
  timeoutMs: number;
  /** Joko itself; never a handoff target and never followed into. */
  hostPid: number;
  remoteInput: boolean;
  /** Whether another device may open a live view of the window right now (remote desktop allowed). */
  liveView?: () => boolean;
  driver: HandoffDriver;
  publish(snapshot: InputHandoffSnapshot): void;
  finish(result: HandoffResult): void;
  /** A secret was typed into a page the agent controls (automation browser); restrict its page reads. */
  onSecretEntered?(target: { pid: number; url?: string }): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  finishingDelayMs?: number;
  settleTimeoutMs?: number;
  windowWatchMs?: number;
  /** Cover the page before showing it, even when the owner types outside the card. */
  onSignInPage?(target: { pid: number; url?: string }): void;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function shownOf(snapshot: InputHandoffSnapshot): NonNullable<HandoffResult['shown']> {
  if (snapshot.qr) return 'qr';
  if (snapshot.picture) return 'picture';
  if (snapshot.deviceCode) return 'code';
  return snapshot.controls.some((control) => control.kind === 'text') ? 'form' : 'nothing';
}

const formFieldsKey = (step: ExtractedStep): string => JSON.stringify(
  step.shown.filter((c): c is Extract<InputHandoffControl, { kind: 'text' }> => c.kind === 'text')
    .map((c) => [c.label, c.contentType])
    .sort()
);

/** When the same form returns after an answer, surface newly appeared page text as an error note for the owner. */
function withNewMessages(step: ExtractedStep, before: ReadonlySet<string>): ExtractedStep {
  const labels = new Set(step.controls.flatMap((control) => (control.kind === 'note' ? [] : [control.label])));
  const shownErrors = new Set(step.shown.flatMap((control) => (control.kind === 'note' ? [control.text] : [])));
  const fresh = [...new Set(step.texts)].filter((text) =>
    !before.has(text) && !labels.has(text) && !shownErrors.has(text) && text.length >= 8
  ).slice(0, 2);
  if (!fresh.length) return step;
  return {
    ...step,
    shown: [...fresh.map((text, i) => ({ id: `said${i}`, kind: 'note' as const, tone: 'error' as const, text })), ...step.shown]
  };
}

/**
 * Handoffs move keyboard focus; only one may act on the desktop at a time.
 * While Joko types for the owner it holds the same lease as remote-desktop
 * input, so the agent's own Computer Use waits and must observe again after.
 */
let desktopTurn: Promise<unknown> = Promise.resolve();
function withDesktopTurn<T>(work: () => Promise<T>): Promise<T> {
  const owned = async () => {
    const lease = new HumanDesktopInput();
    const turn = lease.begin([]);
    try {
      await turn.ready;
      return await work();
    } finally {
      turn.complete();
      lease.release();
    }
  };
  const run = desktopTurn.then(owned, owned);
  desktopTurn = run.catch(() => undefined);
  return run;
}

function sameHolder(a: InputHandoffHolder, b: InputHandoffHolder): boolean {
  return a.local === true ? b.local === true : b.local !== true && a.deviceId === b.deviceId;
}

const AUTOMATION_FLAGS = /--(remote-debugging-(port|pipe)|enable-automation|headless)\b/;

export function ambiguousWindowTitles(
  list: NativeWindowList,
  spec: HandoffTargetSpec,
  resolved: HandoffTarget,
  hostPid: number,
): string[] | null {
  if (spec.pid === undefined && !spec.app && !spec.windowTitle) return null;
  const sameApp = spec.pid !== undefined
    ? list.apps.filter((app) => app.pid === resolved.pid)
    : list.apps.filter((app) => app.pid !== hostPid && (resolved.bundleId ? app.bundleId === resolved.bundleId : app.pid === resolved.pid));
  const windows = sameApp.flatMap((app) => app.windows).filter((w) => w.title);
  const title = spec.windowTitle?.toLowerCase();
  const candidates = title ? windows.filter((w) => w.title.toLowerCase().includes(title)) : windows;
  return candidates.length < 2 ? null : candidates.map((w) => w.title);
}

/**
 * One 代输入 request: a loop of read step → owner answers → act → wait for
 * the screen to settle → read the next step, until the flow ends.
 *
 * The agent never sees steps or values. It only receives the final result.
 */
export class InputHandoffSession {
  private revision = 0;
  private unheldClaimFrom: number | null = null;
  private phase: InputHandoffPhase = 'reading';
  private failure: InputHandoffFailure | undefined;
  private target: HandoffTarget | null = null;
  private initial: HandoffTarget | null = null;
  private step: HandoffStep | null = null;
  private stepNumber = 0;
  private submissions = 0;
  private finishingUntil: number | undefined;
  private finishingTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private agentControlled = false;
  private stayedOn: string | undefined;
  private holder: InputHandoffHolder | undefined;
  private answeredOn: InputHandoffHolder | undefined;
  private ended = false;
  private busy = false;
  private picture: PictureStep | null = null;
  /** The owner chose the screenshot for this flow; stays until they go back to the form. */
  private pictureChosen = false;
  /** Scan-to-sign-in: a code is on screen (`scan`), or it went away and the sign-in is finishing (`scanned`). */
  private qrState: 'scan' | 'scanned' | null = null;
  private qrBaseline: QrBaseline | null = null;
  private qrTimer: ReturnType<typeof setTimeout> | undefined;
  private qrChecking = false;
  private lastShown: HandoffResult['shown'];
  private fieldPlanUnmatched = false;
  private fieldPlanSurface?: string;
  private fieldPlanRetired = false;
  private signInMode = false;
  private guardedPage?: { pid: number; url?: string };
  private incompletePage?: IncompleteFormError['page'];
  private askedStep?: HandoffStep;
  private awaitingHint = false;
  private watchTimer?: ReturnType<typeof setTimeout>;
  private windowGoneReads = 0;
  private formGoneReads = 0;
  private liveViewOpened = false;
  private ambiguousTitles: string[] | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: HandoffSessionOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.options = { ...options, driver: this.watchLock(options.driver) };
  }

  /**
   * A screen that locks while the card is open ends the handoff as
   * screen_locked, whichever read, action or wait noticed it first.
   */
  private watchLock(driver: HandoffDriver): HandoffDriver {
    const locked = () => {
      if (!this.ended) this.end('failed', 'failure', 'screen_locked');
    };
    return new Proxy(driver, {
      get: (target, property, receiver) => {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          try {
            const result: unknown = await value.apply(target, args);
            if (result && typeof result === 'object' && (result as { error?: unknown }).error === 'locked') locked();
            return result;
          } catch (error) {
            if (error instanceof Error && error.message === 'locked') locked();
            throw error;
          }
        };
      },
    });
  }

  get requestId(): string {
    return this.options.requestId;
  }

  snapshot(): InputHandoffSnapshot {
    const step = this.step;
    const picture = this.picture && this.phase === 'ready' ? this.picture : null;
    const controls: InputHandoffControl[] = picture
      ? picture.field && !picture.qr
        ? [{ id: INPUT_HANDOFF_PICTURE_TEXT_ID, kind: 'text', label: '', contentType: picture.field }]
        : []
      : this.qrState === 'scanned'
        ? []
        : this.phase === 'ready' || this.phase === 'finishing'
          ? step?.shown ?? []
          : [];
    const qr = this.phase !== 'ready' ? null : picture?.qr ? 'scan' : this.qrState === 'scanned' ? 'scanned' : null;
    return {
      kind: 'input_handoff',
      requestId: this.options.requestId,
      revision: this.revision,
      phase: this.phase,
      purpose: this.options.purpose,
      ...(this.options.note ? { note: this.options.note } : {}),
      ...(this.holder ? { holder: { ...this.holder } } : {}),
      ...(this.options.requester ? { requester: this.options.requester } : {}),
      source: this.source(),
      stepNumber: Math.max(1, this.stepNumber),
      controls,
      ...(this.finishingUntil !== undefined && this.phase === 'finishing' ? { finishingUntil: this.finishingUntil } : {}),
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.agentControlled ? { agentControlled: true as const } : {}),
      ...(this.options.remoteInput && !this.ended ? { remoteInput: true as const } : {}),
      ...(this.ended ? { terminal: true as const } : {}),
      ...(picture ? { picture: true as const } : {}),
      ...(this.liveViewOffered() ? { liveView: true as const } : {}),
      ...(this.directSignInOffered() ? { directSignIn: true as const, preferRemoteForm: true as const } : {}),
      ...(!picture && !qr && this.phase === 'ready' && step?.deviceCode ? { deviceCode: { ...step.deviceCode } } : {}),
      ...(qr ? { qr } : {}),
    };
  }

  private directSignInOffered(): boolean {
    return !this.ended && this.phase === 'ready' && !this.picture && !this.qrState && !!this.options.driver.raise
      && this.signInMode && !!this.step?.signIn && !this.step.deviceCode;
  }

  private async raiseTarget(target: HandoffTarget, live: boolean) {
    const driver = this.options.driver, revision = this.revision;
    const valid = () => !this.ended && this.target === target && this.revision === revision && (!live || this.liveViewOffered());
    if (!driver.raise || this.busy || !valid()) return null;
    this.busy = true;
    try {
      const raised = await withDesktopTurn(async () => valid() ? driver.raise!(target) : null).catch(() => null);
      if (!valid() || !raised || 'error' in raised || raised.activated === false) return null;
      if (target.window.windowId !== undefined && raised.windowId !== target.window.windowId) return null;
      return raised;
    } finally { this.busy = false; }
  }

  async bringToFront(): Promise<boolean> {
    return !!this.target && !!await this.raiseTarget(this.target, false);
  }

  private liveViewOffered(): boolean {
    return !this.ended && !!this.target && !!this.options.driver.raise
      && (this.phase === 'ready' || this.phase === 'finishing') && this.options.liveView?.() === true;
  }

  /**
   * The owner opened a live view of the window: bring it to the front and say
   * where it is. Only while this request is waiting for the owner.
   */
  async liveWindow(): Promise<LiveHandoffWindow | null> {
    const target = this.target;
    if (!target) return null;
    const raised = await this.raiseTarget(target, true);
    if (!raised) return null;
    this.liveViewOpened = true;
    return {
      pid: target.pid,
      app: target.app,
      ...(target.window.title ? { title: target.window.title } : {}),
      windowId: raised.windowId,
      frame: raised.frame,
    };
  }

  /** The live view closed: read the window again, so the card shows where things are now. */
  async afterLiveView(): Promise<void> {
    if (this.ended || this.busy || this.phase !== 'ready') return;
    await this.decide({ kind: 'input_handoff', action: 'refresh', expectedRevision: this.revision });
  }

  /** The current screenshot for the dedicated current-owner picture channel. */
  pictureFor(revision: number): InputHandoffPicture | null {
    const picture = this.picture;
    if (!picture || !this.isActionable(revision)) return null;
    return {
      mime: 'image/jpeg',
      width: picture.width,
      height: picture.height,
      data: Buffer.from(picture.jpeg).toString('base64'),
      ...(picture.qr ? { qr: { ...picture.qr } } : {}),
    };
  }

  isActionable(revision: number): boolean {
    return !this.ended && !this.busy && this.phase === 'ready' && this.acceptsRevision(revision);
  }

  /** The current revision, or the one just before this screen was taken while nobody held it (see `decide`). */
  private acceptsRevision(revision: number): boolean {
    return revision === this.revision || (this.unheldClaimFrom !== null && revision === this.unheldClaimFrom && this.revision === revision + 1);
  }

  async start(): Promise<void> {
    this.publish('reading');
    this.expiryTimer = setTimeout(() => this.end('expired', 'timeout', 'timeout'), this.options.timeoutMs);
    this.expiryTimer.unref?.();
    try {
      const permission = await this.options.driver.permission();
      if (permission !== 'granted') {
        if (permission === 'missing') await this.options.driver.requestPermission();
        if ((await this.options.driver.permission()) !== 'granted') {
          this.end('failed', 'failure', 'permission');
          return;
        }
      }
      const { pid, app } = this.options.target;
      const windows = await this.options.driver.windows({ background: true, pid, app });
      const target = this.resolveTarget(windows);
      if (target === 'permission') {
        this.end('failed', 'failure', 'permission');
        return;
      }
      const ambiguous = target ? ambiguousWindowTitles(windows, this.options.target, target, this.options.hostPid) : null;
      if (!target || ambiguous) {
        if (ambiguous) this.ambiguousTitles = [...new Set(ambiguous)].slice(0, 8);
        this.end('failed', 'failure', 'target_gone');
        return;
      }
      await this.useTarget(target);
      this.initial = target;
      let restored = false;
      if (target.minimized && this.options.driver.raise) {
        const before = await this.readOpeningPage(false);
        if (before?.signIn) this.protectLogin(before.url);
        restored = await this.bringToFront();
      }
      const step = await this.readOpeningPage(restored);
      if (this.ended) return;
      if (this.target?.pid === target.pid) this.initial = this.target;
      this.watchWindow();
      if (step && actionable(step)) {
        if (step.signIn && !restored) {
          this.protectLogin(step.url);
          await this.bringToFront();
          if (this.ended) return;
        }
        this.present(step);
        return;
      }
      // Nothing to type, but a QR code to scan (scan-to-sign-in, in any app or page).
      this.step = step;
      if (await this.showQr()) {
        this.publish('ready');
        return;
      }
      // A readable screen without a field to type into ends at once: its buttons and options are the agent's.
      if (step && readable(step)) {
        this.present(step);
        return;
      }
      // Nothing readable in the window's structure (canvas, self-drawn UI): answer on a picture of it.
      if (await this.showPicture()) {
        this.publish('ready');
        return;
      }
      // Neither its structure nor a picture of it can reach the owner.
      this.end('failed', 'failure', 'unreadable');
    } catch (error) {
      // A locked screen is not read at all: say so, rather than blame the window.
      this.end('failed', 'failure', error instanceof Error && error.message === 'locked' ? 'screen_locked' : 'unreadable');
    }
  }

  /** Owner values. Returns false when the step is no longer the one the owner answered. */
  async submit(submission: InputHandoffSubmission, actor?: InputHandoffHolder): Promise<boolean> {
    if (!this.isActionable(submission.expectedRevision)) return false;
    // The revision before a quiet claim is good only for the device that claimed.
    if (submission.expectedRevision !== this.revision && !(actor && this.holder && sameHolder(actor, this.holder))) return false;
    if (!validateInputHandoffSubmissionForStep({ ...this.snapshot(), revision: submission.expectedRevision }, submission)) return false;
    if (this.picture) return this.submitPicture(this.picture, submission, actor);
    const current = this.step;
    if (!current) return false;
    this.busy = true;
    // Answering a step is starting to handle it: this device now holds the handoff.
    if (actor) this.holder = actor;
    this.clearFinishing();
    this.failure = undefined;
    this.publish('working');
    const before = {
      signature: current.signature,
      fields: formFieldsKey(current),
      texts: new Set(current.texts),
      windows: await this.options.driver.windows().catch(() => null),
    };
    let outcome: boolean | 'origin_changed' = false;
    try {
      outcome = await withDesktopTurn(() => this.perform(current, submission));
    } catch {
      outcome = false;
    } finally {
      for (const key of Object.keys(submission.values)) delete submission.values[key];
    }
    if (this.ended) return true;
    const ok = outcome === true;
    if (outcome !== 'origin_changed') this.submissions++;
    if (ok) this.answeredOn = actor ?? this.answeredOn;
    try {
      const next = await this.awaitSettled(before.signature, before.windows);
      if (this.ended) return true;
      if (next === 'ended') {
        this.end('succeeded', 'detected');
        return true;
      }
      if (outcome !== 'origin_changed') this.stepNumber++;
      if (!ok) this.failure = outcome === 'origin_changed' ? 'origin_changed' : 'action_failed';
      if (outcome === 'origin_changed' && !actionable(next)) {
        // The page changed under the owner and now asks for nothing: say what happened, not "nothing to fill".
        this.end('failed', 'failure', 'origin_changed');
        return true;
      }
      // After a password, the next screen may ask to scan a code (a second factor).
      if (ok && !actionable(next) && !this.hintsMet(next)) {
        this.step = next;
        if (await this.showQr()) {
          this.publish('ready');
          return true;
        }
      }
      const presentedNext = formFieldsKey(next) === before.fields && actionable(next)
        ? withNewMessages(next, before.texts)
        : next;
      this.present(presentedNext, !ok);
    } catch {
      // The next screen cannot be read as a form: show it as a picture instead.
      this.step = null;
      if (!(await this.showPicture().catch(() => false))) this.failure = 'unreadable';
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  async decide(decision: InputHandoffDecision, actor?: InputHandoffHolder): Promise<boolean> {
    if (this.ended || decision.expectedRevision !== this.revision) return false;
    if (decision.action === 'cancel') {
      this.end('cancelled', 'cancelled');
      return true;
    }
    if (decision.action === 'claim') {
      if (!actor || this.busy) return false;
      if (this.holder && sameHolder(this.holder, actor)) return true;
      // Taking over bumps the revision, so an answer already in flight from the
      // previous holder is rejected as stale instead of racing this device. Taking
      // a screen nobody held keeps the answer it was typed against valid (a
      // password manager can fill and submit before the claim comes back).
      const unheld = this.holder ? null : this.revision;
      this.holder = actor;
      this.publish(this.phase);
      this.unheldClaimFrom = unheld;
      return true;
    }
    if (this.busy) return false;
    if (decision.action === 'done') {
      this.end('succeeded', 'owner');
      return true;
    }
    if (decision.action === 'stay') {
      if (this.phase !== 'finishing') return false;
      this.clearFinishing();
      this.stayedOn = this.step?.signature;
      this.publish('ready');
      return true;
    }
    if (decision.action === 'picture') {
      // The card's form does not match what the owner needs to see (a captcha image, a slider…).
      if (this.phase !== 'ready') return false;
      if (this.picture && !this.picture.qr) return true;
      this.busy = true;
      try {
        // On a QR step this shows the whole window instead of just the code.
        this.stopQr();
        this.pictureChosen = true;
        if (await this.showPicture()) this.failure = undefined;
        else {
          this.pictureChosen = false;
          this.failure = 'picture_unavailable';
        }
        this.publish('ready');
      } finally {
        this.busy = false;
      }
      return true;
    }
    // refresh: re-read, following whatever is now in front; from a picture this is "back to the form".
    this.busy = true;
    this.pictureChosen = false;
    try {
      const windows = await this.options.driver.windows(this.target ? { pid: this.target.pid } : undefined).catch(() => null);
      const follow = windows ? this.followTarget(windows, null) : null;
      if (follow === 'ended') {
        this.end('succeeded', 'detected');
        return true;
      }
      if (follow) await this.useTarget(follow);
      const step = await this.read(true).catch(() => null);
      if (step && actionable(step)) {
        this.failure = undefined;
        this.present(step, true);
        return true;
      }
      this.step = step;
      if (await this.showQr()) {
        this.failure = undefined;
        this.publish('ready');
        return true;
      }
      if (step && !this.picture) {
        this.failure = undefined;
        this.present(step, true);
        return true;
      }
      if (await this.showPicture()) this.failure = undefined;
      else {
        this.dropPicture();
        this.failure = 'unreadable';
      }
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  cancel(reason: HandoffEndReason = 'cancelled'): void {
    this.end('cancelled', reason);
  }

  // ── internals ──────────────────────────────────────────────────────────

  private publish(phase: InputHandoffPhase): void {
    this.phase = phase;
    this.revision++;
    const snapshot = this.snapshot();
    if (phase === 'ready') this.lastShown = shownOf(snapshot);
    this.options.publish(snapshot);
  }

  private protectLogin(url?: string): void {
    if (!this.target) return;
    this.guardedPage = { pid: this.target.pid, url };
    this.options.onSignInPage?.(this.guardedPage);
  }

  private unknownPage(step: ExtractedStep): boolean {
    return !!step.pageMissing || !step.url && isBrowserBundle(this.target?.bundleId ?? '');
  }

  private hasSecret(step: ExtractedStep): boolean {
    return step.shown.some(c => c.kind === 'text' && (c.contentType === 'password' || c.contentType === 'one-time-code'));
  }

  private afterSignIn(step: ExtractedStep): boolean {
    return this.signInMode && !step.signIn && !step.deviceCode && !this.hasSecret(step) && !this.unknownPage(step);
  }

  private hintPending(step: ExtractedStep): boolean {
    const hints = this.options.completeWhen;
    return !!(hints?.textAppears || hints?.urlContains) && !this.hintsMet(step);
  }

  private present(read: HandoffStep, suppressAutoFinish = false): void {
    if (this.ended) return;
    this.stopQr();
    this.dropPicture();
    this.formGoneReads = 0;
    this.windowGoneReads = 0;
    if (read.signIn) {
      this.signInMode = true;
      this.protectLogin(read.url);
    }
    const step = this.afterSignIn(read) ? { ...read, shown: [] } : read;
    const external = !!this.askedStep && !this.submissions && !actionable(step) && !step.pageMissing;
    this.awaitingHint = external && this.hintPending(step);
    if (this.askedStep && (this.awaitingHint || this.signInMode && this.unknownPage(step) && !this.hasSecret(step))) {
      this.step = this.askedStep;
      this.publish('ready');
      return;
    }
    this.step = step;
    if (this.submissions === 0 && !actionable(step) && !external) {
      // Nothing was asked of the owner yet and there is nothing to type: hand the screen back to the agent.
      this.end('cancelled', 'detected', 'nothing_to_fill');
      return;
    }
    if (this.stepNumber === 0) this.stepNumber = 1;
    if (actionable(step)) this.askedStep = step;
    if ((!suppressAutoFinish || external) && this.shouldFinish(step)) {
      this.finishingUntil = this.now() + (this.options.finishingDelayMs ?? 3000);
      this.publish('finishing');
      this.finishingTimer = setTimeout(() => {
        if (this.phase === 'finishing') this.end('succeeded', 'detected');
      }, this.options.finishingDelayMs ?? 3000);
      this.finishingTimer.unref?.();
      return;
    }
    this.publish('ready');
  }

  /** The agent said what the end looks like, and this screen shows it. */
  private hintsMet(step: ExtractedStep): boolean {
    const hints = this.options.completeWhen;
    if (hints?.textAppears && step.texts.some((text) => text.includes(hints.textAppears!))) return true;
    return !!hints?.urlContains && !!step.url?.includes(hints.urlContains);
  }

  private shouldFinish(step: ExtractedStep): boolean {
    if (this.stayedOn !== undefined && this.stayedOn === step.signature) return false;
    if (this.hintsMet(step) || this.submissions === 0 && !!this.askedStep && !actionable(step) && !step.pageMissing) return true;
    // A sign-in code is still waiting to be used on the owner's device; they say when they are done.
    if (step.deviceCode) return false;
    // Generic end: after the owner answered, nothing is left to type. Buttons from here on are the agent's.
    return this.submissions > 0 && !actionable(step);
  }

  /** What the card says it shows: the page when it can be read, otherwise the window. */
  private source(): InputHandoffSource {
    if (this.incompletePage) return this.incompletePage.source;
    if (this.step) return this.step.source;
    const app = this.target?.app ?? this.options.target.app ?? '';
    return this.target?.window.title ? { app, window: this.target.window.title } : { app };
  }

  /** Photographs the target window for this step. False when the platform or permission does not allow it. */
  private async showPicture(): Promise<boolean> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.capture) return false;
    const shot = await withDesktopTurn(async () => this.ended || this.target !== target ? null : driver.capture!(target)).catch(() => null);
    if (!shot || 'error' in shot) return false;
    const focus = await driver.focusedField?.(target.pid).catch(() => null);
    if (this.ended || this.target !== target) { shot.jpeg.fill(0); return false; }
    this.stopQr();
    this.dropPicture();
    this.picture = { ...shot, ...(focus?.editable ? { field: focus.secure ? 'password' : 'text' } : {}) };
    if (this.stepNumber === 0) this.stepNumber = 1;
    return true;
  }

  private dropPicture(): void {
    this.picture?.jpeg.fill(0);
    this.picture = null;
  }

  /**
   * Scan-to-sign-in: looks for a QR code in the target window and, when there
   * is one, makes it this step. Works on any app or page; nothing product-specific.
   */
  private async showQr(frame: number[] | null = null, page = this.step): Promise<boolean> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.qr || this.pictureChosen) return false;
    const revision = this.revision;
    const look = async () => this.ended || this.revision !== revision || this.target !== target
      ? null : driver.qr!(target, frame);
    const found = await (frame ? look() : withDesktopTurn(look)).catch(() => null);
    if (!found || 'error' in found) return false;
    const qr = qrContent(found.text);
    if (!qr || this.ended || this.revision !== revision || this.target !== target || this.pictureChosen || frame && !this.observing()) {
      found.capture.jpeg.fill(0);
      return false;
    }
    this.dropPicture();
    this.picture = { ...found.capture, qr };
    this.qrState = 'scan';
    const current = this.target ?? target;
    this.qrBaseline = {
      pid: current.pid,
      windowIndex: current.window.index,
      windowTitle: current.window.title,
      ...(page?.url ? { url: page.url } : {}),
    };
    if (this.stepNumber === 0) this.stepNumber = 1;
    this.watchQr();
    return true;
  }

  private stopQr(): void {
    if (this.qrTimer) clearTimeout(this.qrTimer);
    this.qrTimer = undefined;
    this.qrState = null;
    this.qrBaseline = null;
  }

  private watchQr(): void {
    if (this.qrTimer) clearTimeout(this.qrTimer);
    const tick = async () => {
      this.qrTimer = undefined;
      if (this.ended || !this.qrState) return;
      await this.checkQr().catch(() => undefined);
      if (!this.ended && this.qrState && !this.qrTimer) {
        this.qrTimer = setTimeout(() => void tick(), QR_WATCH_MS);
        this.qrTimer.unref?.();
      }
    };
    this.qrTimer = setTimeout(() => void tick(), QR_WATCH_MS);
    this.qrTimer.unref?.();
  }

  /**
   * Looks at the window again while its code waits to be scanned: a new code
   * (refreshed or expired) replaces the old one; a code that went away means
   * it was scanned, and leaving the page (a new window, address or title)
   * means the sign-in went through. Anything the owner did meanwhile wins:
   * a look that raced it is dropped.
   */
  private async checkQr(): Promise<void> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.qr || this.busy || this.phase !== 'ready' || this.qrChecking) return;
    const revision = this.revision;
    const current = () => !this.ended && !this.busy && this.revision === revision && this.qrState !== null;
    this.qrChecking = true;
    try {
      const windows = await driver.windows({ pid: target.pid }).catch(() => null);
      if (!windows || !current()) return;
      const mine = windows.apps.find((entry) => entry.pid === target.pid);
      const window = findNativeWindow(mine?.windows, target.window);
      const otherFocused = windows.frontmost === target.pid && mine?.windows.some((w) => w.focused && !w.minimized && w !== window);
      if (!window || otherFocused) {
        // The window closed, changed its title, or a new one of the same app took over. Whatever
        // other app happens to be in front is not followed: it says nothing about this sign-in.
        const follow = this.followTarget({ ...windows, frontmost: target.pid }, null);
        if (follow === 'ended') {
          this.submissions++;
          this.end('succeeded', 'detected');
          return;
        }
        if (!follow) return;
        // Nothing changes until the look is known to be current: an owner tap meanwhile keeps its window.
        const agentControlled = follow.pid === target.pid
          ? this.agentControlled
          : AUTOMATION_FLAGS.test(await driver.commandLine(follow.pid).catch(() => ''));
        if (!current()) return;
        // A title that changed while the code still shows (a counter, a tab badge) is not a sign-in.
        const frame = findNativeWindow(windows.apps.find((entry) => entry.pid === follow.pid)?.windows, follow.window)?.frame;
        const still = frame && frame.length === 4 ? await driver.qr(follow, frame).catch(() => null) : null;
        if (!current()) {
          if (still && !('error' in still)) still.capture.jpeg.fill(0);
          return;
        }
        this.target = follow;
        this.agentControlled = agentControlled;
        const stillQr = still && !('error' in still) ? qrContent(still.text) : null;
        if (still && !('error' in still) && stillQr) {
          this.showFoundQr(still, stillQr);
          return;
        }
        if (still && !('error' in still)) still.capture.jpeg.fill(0);
        await this.qrLeft(true, current);
        return;
      }
      // Another app in front (or the window minimized) hides the code: no conclusion from what cannot be seen.
      if (window.minimized || windows.frontmost !== target.pid || !window.focused) return;
      // A look that failed says nothing about the code: keep waiting.
      const found = await driver.qr(target, window.frame).catch(() => ({ error: 'unavailable' as const }));
      if (!current()) {
        if (found && !('error' in found)) found.capture.jpeg.fill(0);
        return;
      }
      if (found && 'error' in found) return;
      const qr = found ? qrContent(found.text) : null;
      if (found && qr) {
        if (this.qrState === 'scan' && this.picture?.qr?.text === qr.text) {
          found.capture.jpeg.fill(0);
          return;
        }
        // A new code, or the code came back (expired, or the scan was cancelled on the phone).
        this.showFoundQr(found, qr);
        return;
      }
      found?.capture.jpeg.fill(0);
      await this.qrLeft(false, current);
    } finally {
      this.qrChecking = false;
    }
  }

  /** Shows a code found while waiting, in the window now followed. */
  private showFoundQr(found: FoundQr, qr: InputHandoffQr): void {
    this.dropPicture();
    this.picture = { ...found.capture, qr };
    this.qrState = 'scan';
    this.failure = undefined;
    const target = this.target;
    if (target && this.qrBaseline) {
      this.qrBaseline = { ...this.qrBaseline, pid: target.pid, windowIndex: target.window.index, windowTitle: target.window.title };
    }
    this.publish('ready');
  }

  /** The code is no longer on screen; `moved` when the flow went to another window. */
  private async qrLeft(moved: boolean, current: () => boolean): Promise<void> {
    const step = await this.read().catch(() => null);
    if (!current()) return;
    const baseline = this.qrBaseline;
    if (step && actionable(step)) {
      // Something to type next (for example a code sent after the scan).
      this.submissions++;
      this.stepNumber++;
      this.present(step);
      return;
    }
    const navigated = moved || (!!step && !!baseline?.url && !!step.url && step.url !== baseline.url) ||
      (!!step && this.hintsMet(step));
    if (navigated) {
      // The page moved on: the scan went through. Hand back after the usual countdown.
      this.submissions++;
      this.stepNumber++;
      if (step) {
        this.present(step);
        return;
      }
      this.end('succeeded', 'detected');
      return;
    }
    if (this.qrState === 'scanned') return;
    // Still the same page without its code: scanned, and waiting (for example a confirmation on the phone).
    this.dropPicture();
    if (step) this.step = step;
    this.qrState = 'scanned';
    this.publish('ready');
  }

  /** One tap, or typing into the focused field, on a screenshot step; then show what came next. */
  private async submitPicture(
    picture: PictureStep,
    submission: InputHandoffSubmission,
    actor?: InputHandoffHolder,
  ): Promise<boolean> {
    this.busy = true;
    if (actor) this.holder = actor;
    this.clearFinishing();
    this.failure = undefined;
    this.publish('working');
    const before = await this.options.driver.windows().catch(() => null);
    let outcome: boolean | 'origin_changed' = false;
    try {
      outcome = await withDesktopTurn(() => this.performPicture(picture, submission));
    } catch {
      outcome = false;
    } finally {
      for (const key of Object.keys(submission.values)) delete submission.values[key];
    }
    try {
      if (this.ended) return true;
      if (outcome !== 'origin_changed') this.submissions++;
      if (outcome === true) this.answeredOn = actor ?? this.answeredOn;
      const failure: InputHandoffFailure | undefined = outcome === true ? undefined
        : outcome === 'origin_changed' ? 'origin_changed' : 'action_failed';
      await this.sleep(700);
      const windows = await this.options.driver.windows().catch(() => null);
      if (windows) {
        const follow = this.followTarget(windows, before);
        if (follow === 'ended') {
          this.end('succeeded', 'detected');
          return true;
        }
        if (follow) await this.useTarget(follow);
      }
      if (this.ended) return true;
      const step = await this.read().catch(() => null);
      if (step && actionable(step) && !this.pictureChosen) {
        // The screen can be read again and asks for typing: back to the card.
        this.stepNumber++;
        this.failure = failure;
        this.present(step, failure !== undefined);
        return true;
      }
      this.step = step;
      this.failure = failure;
      // A code to scan is (still) there, for example after tapping an expired one to refresh it.
      if (await this.showQr()) {
        this.publish('ready');
        return true;
      }
      if (step && readable(step) && !this.pictureChosen) {
        // Done when nothing is left to type.
        this.stepNumber++;
        this.present(step, failure !== undefined);
        return true;
      }
      // No code any more: stop watching for one while the window is shown as a picture.
      this.stopQr();
      if (!(await this.showPicture())) {
        this.dropPicture();
        this.failure = 'picture_unavailable';
      }
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  private async performPicture(
    picture: PictureStep,
    submission: InputHandoffSubmission,
  ): Promise<boolean | 'origin_changed'> {
    const driver = this.options.driver;
    const target = this.target;
    if (this.ended || !target || !driver.pointer) return false;
    const base = { pid: target.pid, window: target.window, windowFrame: picture.windowFrame };
    const action = submission.action;
    let result: NativeActResult;
    if (action.kind === 'tap') {
      if (picture.area.length !== 4 || !picture.area.every(Number.isFinite)) return false;
      const [x, y, w, h] = picture.area as [number, number, number, number];
      result = await driver.pointer({ kind: 'tap', ...base, area: picture.area, point: [x + action.x * w, y + action.y * h] });
    } else {
      const typed = submission.values[INPUT_HANDOFF_PICTURE_TEXT_ID];
      const value = typeof typed === 'string' ? typed : '';
      if (!picture.field || (action.kind === 'fill' && !value)) return false;
      const secure = picture.field === 'password';
      const step = this.step;
      if (secure && this.incompletePage?.url) {
        const raw = await driver.snapshot(target.pid, target.window);
        if ('error' in raw || this.ended || raw.pid !== target.pid || !sameNativeWindow(target.window, raw.window)) return 'origin_changed';
        let url: string | undefined;
        try { url = extractStep(raw).url; }
        catch (error) { if (error instanceof IncompleteFormError) url = error.page.url; }
        if (url !== this.incompletePage.url) return 'origin_changed';
      } else if (secure && step?.url && !(await this.sameSurface(step))) return 'origin_changed';
      result = await driver.pointer({ kind: 'type', ...base, value, submit: action.kind === 'submit', secure });
      if (secure && value && this.agentControlled && nativeTextMayHaveReachedField(result)) {
        this.options.onSecretEntered?.({ pid: target.pid, ...(step?.url ? { url: step.url } : {}) });
      }
    }
    if ('error' in result && result.error === 'moved') return 'origin_changed';
    return 'ok' in result && result.ok === true;
  }

  private clearFinishing(): void {
    if (this.finishingTimer) clearTimeout(this.finishingTimer);
    this.finishingTimer = undefined;
    this.finishingUntil = undefined;
  }

  private end(status: HandoffResult['status'], reason: HandoffEndReason, failure?: InputHandoffFailure): void {
    if (this.ended) return;
    this.ended = true;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.clearFinishing();
    this.stopQr();
    this.dropPicture();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.failure = failure;
    const phase: InputHandoffPhase = status === 'succeeded' ? 'succeeded' : status === 'expired' ? 'expired'
      : status === 'cancelled' ? 'cancelled' : 'failed';
    this.publish(phase);
    this.options.finish({
      status,
      reason,
      steps: this.submissions,
      ...(failure ? { failure } : {}),
      ...(this.target ? { finalApp: this.target.app } : {}),
      ...(this.target?.window.title ? { finalWindow: this.target.window.title.slice(0, 200) } : {}),
      ...(this.step?.source.origin ? { finalOrigin: this.step.source.origin } : {}),
      ...(this.answeredOn ? { answeredOn: { ...this.answeredOn } } : {}),
      ...(this.ambiguousTitles ? { ambiguousTitles: this.ambiguousTitles } : {}),
      ...(this.lastShown ? { shown: this.lastShown } : {}),
      ...(this.fieldPlanUnmatched ? { fieldPlanUnmatched: true as const } : {}),
      ...(this.liveViewOpened ? { liveViewOpened: true as const } : {}),
    });
  }

  private resolveTarget(list: NativeWindowList): HandoffTarget | 'permission' | null {
    const spec = this.options.target;
    const others = list.apps.filter((app) => app.pid !== this.options.hostPid && (app.windows.length > 0 || app.controlDenied));
    const showing = (app: NativeWindowList['apps'][number]) => app.windows.some((w) => !w.minimized);
    const candidates = [...others.filter(showing), ...others.filter((app) => !showing(app))];
    let app = spec.pid !== undefined ? candidates.find((entry) => entry.pid === spec.pid) : undefined;
    if (!app && spec.app && spec.pid === undefined) {
      const wanted = spec.app.trim().toLowerCase();
      app = candidates.find((entry) => entry.app.toLowerCase() === wanted || entry.bundleId.toLowerCase() === wanted)
        ?? candidates.find((entry) => entry.app.toLowerCase().includes(wanted));
    }
    if (!app && spec.pid === undefined && !spec.app) app = candidates.find((entry) => entry.pid === list.frontmost);
    if (!app) return null;
    if (app.controlDenied) return 'permission';
    const title = spec.windowTitle?.toLowerCase();
    const named = (w: { title: string }) => !!title && w.title.toLowerCase().includes(title);
    if (title && spec.pid === undefined && !app.windows.some(named)) {
      const sameApp = candidates.filter((entry) => entry.bundleId === app!.bundleId && entry.windows.some(named));
      app = sameApp.find((entry) => entry.windows.some((w) => named(w) && !w.minimized)) ?? sameApp[0] ?? app;
    }
    if (title && !app.windows.some(named)) return null;
    const visibleWindows = app.windows.filter((window) => !window.minimized);
    const window = (title ? visibleWindows.find(named) ?? app.windows.find(named) : undefined)
      ?? visibleWindows.find((w) => w.focused)
      ?? visibleWindows[0]
      ?? app.windows[0];
    if (!window) return null;
    return { pid: app.pid, app: app.app, bundleId: app.bundleId, window: nativeWindowRef(window), ...(window.minimized ? { minimized: true } : {}) };
  }

  private async useTarget(target: HandoffTarget): Promise<void> {
    if (this.target?.pid !== target.pid) {
      this.agentControlled = AUTOMATION_FLAGS.test(await this.options.driver.commandLine(target.pid));
    }
    this.target = target;
  }

  private async readOpeningPage(restored: boolean): Promise<HandoffStep | null> {
    const until = this.now() + (restored ? 6000 : 3000);
    let previous: HandoffStep | null = null, stable: HandoffStep | undefined;
    while (!this.ended) {
      const current = await this.read(true).catch(() => null);
      if (restored && current && !current.pageMissing) {
        if (stable && (stable.url !== current.url || stable.source.window !== current.source.window)) return stable;
        if (readable(current) && previous?.signature === current.signature) stable = current;
      }
      if (this.now() >= until || (restored ? current && actionable(current) : !current?.pageMissing)) return current;
      previous = current;
      await this.sleep(350);
    }
    return null;
  }

  private watchWindow(): void {
    if (this.ended) return;
    this.watchTimer = setTimeout(() => {
      void this.observeWindow().catch(() => {
        this.formGoneReads = this.windowGoneReads = 0;
      }).finally(() => this.watchWindow());
    }, this.options.windowWatchMs ?? WINDOW_WATCH_MS);
    this.watchTimer.unref?.();
  }

  private observing(): boolean {
    if (this.ended || this.busy || this.phase !== 'ready' || this.qrState || !this.target) return false;
    if (this.holder && !this.directSignInOffered() && !this.awaitingHint) return false;
    return this.picture ? !this.pictureChosen : !!this.step && actionable(this.step) && !this.step.deviceCode;
  }

  /** Passive observation never follows the active app or an unrelated foreground window. */
  private async observeWindow(): Promise<void> {
    const target = this.target, revision = this.revision;
    if (!target || !this.observing()) {
      this.formGoneReads = this.windowGoneReads = 0;
      return;
    }
    if (this.guardedPage) this.options.onSignInPage?.(this.guardedPage);
    const current = () => this.observing() && this.revision === revision;
    const list = await this.options.driver.windows({ pid: target.pid, background: true });
    if (!current() || target !== this.target) return;
    const app = list.apps.find(row => row.pid === target.pid);
    if (app?.controlDenied) return this.end('failed', 'failure', 'permission');
    if (app && app.bundleId !== target.bundleId) return this.end('failed', 'failure', 'target_gone');
    const windows = app?.windows ?? [];
    const id = target.window.windowId;
    const matches = windows.filter(window => id !== undefined ? window.windowId === id
      : target.window.title ? window.title === target.window.title : window.index === target.window.index);
    const window = matches.length === 1 ? matches[0] : undefined;
    if (!window) {
      this.formGoneReads = 0;
      if (matches.length || id !== undefined && windows.some(row => row.windowId === undefined)
        || windows.length && list.frontmost !== target.pid) {
        this.windowGoneReads = 0;
        return;
      }
      if (++this.windowGoneReads >= WINDOW_GONE_READS) {
        if (this.options.completeWhen?.windowClosed) this.end('succeeded', 'detected');
        else this.end('failed', 'failure', 'target_gone');
      }
      return;
    }
    this.windowGoneReads = 0;
    if (window.minimized) { this.formGoneReads = 0; return; }
    const original = this.step;
    const step = await this.read(false, current, nativeWindowRef(window));
    if (!current()) return;
    if (!step || step.pageMissing || this.signInMode && this.unknownPage(step) && !this.hasSecret(step)) {
      this.formGoneReads = 0;
      return;
    }
    if (this.picture) {
      if (actionable(step)) this.present(step, true);
      return;
    }
    if (!original) return;
    if (step.deviceCode) { this.present(step, true); return; }
    if (this.signInMode ? step.signIn || this.hasSecret(step) : actionable(step)) {
      this.formGoneReads = 0;
      this.awaitingHint = false;
      if (step.signIn) this.protectLogin(step.url);
      const shape = (value: HandoffStep) => JSON.stringify([value.source, value.url, value.signIn,
        value.shown.map(c => c.kind === 'text' ? [c.id, c.label, c.contentType] : [c.id, c.text])]);
      if (shape(step) === shape(original)) {
        this.step = this.askedStep = step;
      } else if (!this.holder || !step.signIn) {
        this.present(step, true);
      }
      return;
    }
    if (step.fieldsOutOfView) { this.formGoneReads = 0; return; }
    if (++this.formGoneReads < FORM_GONE_READS) return;
    this.formGoneReads = 0;
    if (!this.hintsMet(step)) {
      const waiting = this.hintPending(step);
      // A passive QR probe must never cover another application or switch focus.
      if (list.frontmost === target.pid && window.focused && window.frame.length === 4
        && await this.showQr(window.frame, step)) {
        this.step = step;
        this.publish('ready');
        return;
      }
      if (!current()) return;
      if (waiting) { this.awaitingHint = true; return; }
    }
    this.present(step, true);
  }

  private async read(applyPlan = false, current = () => true, observed?: NativeWindowRef): Promise<HandoffStep | null> {
    const target = this.target;
    if (!target) return null;
    const snapshot = (window: NativeWindowRef, exposePage?: true) => exposePage
      ? this.options.driver.snapshot(target.pid, window, true) : this.options.driver.snapshot(target.pid, window);
    const currentSnapshot = (result: NativeAxSnapshot | { error: string }): result is NativeAxSnapshot => !this.ended && current()
      && this.target === target && !('error' in result) && result.pid === target.pid
      && (target.window.windowId === undefined || result.window.windowId === target.window.windowId);
    let raw = await snapshot(observed ?? target.window);
    if (!currentSnapshot(raw)) return null;
    const extract = (value: NativeAxSnapshot) => {
      try { return extractStep(value); }
      catch (error) {
        if (error instanceof IncompleteFormError) {
          this.incompletePage = error.page;
          if (error.page.protect) this.protectLogin(error.page.url);
        }
        throw error;
      }
    };
    this.incompletePage = undefined;
    let step: HandoffStep = extract(raw);
    if (!step.url && !raw.window.modal && isBrowserBundle(raw.bundleId)) {
      const source = nativeWindowRef(raw.window);
      const exposed = await snapshot(source, true).catch(() => null);
      if (this.ended || this.target !== target || !current()) return null;
      if (exposed && currentSnapshot(exposed) && sameNativeWindow(source, exposed.window)) {
        const page = extract(exposed);
        if (page.url) { raw = exposed; step = { ...page, exposePage: true }; }
      }
    }
    this.target = { ...target, window: nativeWindowRef(raw.window) };
    if ((applyPlan || this.fieldPlanSurface) && !this.fieldPlanRetired && this.options.fields?.length && step.shown.length) {
      const surface = JSON.stringify([target.pid, raw.window.windowId, raw.window.title, step.url]);
      this.fieldPlanSurface ??= surface;
      if (surface !== this.fieldPlanSurface) this.fieldPlanRetired = true;
      else this.fieldPlanUnmatched = !applyFieldPlan(step, this.options.fields);
    }
    return step;
  }

  private async act(binding: ControlBinding, kind: NativeActKind, value?: string, approvedSurface?: HandoffStep): Promise<NativeActResult> {
    // Checked before every fill and press: an ended request never touches the window again.
    const target = this.target;
    if (this.ended || !target) return { error: 'target_gone' };
    const exposePage = (approvedSurface ?? this.step)?.exposePage;
    const request = { pid: target.pid, window: target.window, ref: binding.ref, fp: binding.fp, kind,
      ...(exposePage ? { exposePage } : {}), ...(value !== undefined ? { value } : {}) };
    const result = await this.options.driver.act(request);
    if (result.ok !== true && result.error === 'stale') {
      // The screen re-rendered; find the same element by identity and retry once.
      const fresh = await this.options.driver.snapshot(target.pid, target.window, exposePage);
      if ('error' in fresh || this.ended || this.target !== target) return result;
      if (approvedSurface && !matchesApprovedSurface(approvedSurface, target, fresh)) return { error: 'origin_changed' };
      const matches = fresh.nodes.filter(node => node.fp === binding.fp);
      const targetField = matches.length === 1 ? matches[0] : undefined;
      if (!targetField || binding.kind === 'text' && Boolean(targetField.secure) !== binding.secure) return result;
      if (target.window.windowId !== undefined && target.window.windowId !== fresh.window.windowId) return result;
      return this.options.driver.act({ ...request, ref: targetField.ref, window: nativeWindowRef(fresh.window) });
    }
    return result;
  }

  /** Some forms enable their button only after input events settle. */
  private async pressSettled(binding: ControlBinding & { kind: 'press' }, approvedSurface?: ExtractedStep): Promise<boolean | 'origin_changed'> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (approvedSurface && !(await this.sameSurface(approvedSurface))) return 'origin_changed';
      const result = await this.act(binding, 'press', undefined, approvedSurface);
      if (result.ok === true) return true;
      if (result.error === 'origin_changed') return 'origin_changed';
      await this.sleep(300);
    }
    return false;
  }

  /** The page a secret is about to go into is still the one the owner was shown. */
  private async sameSurface(step: HandoffStep): Promise<boolean> {
    const target = this.target;
    if (this.ended || !target) return false;
    const raw = await this.options.driver.snapshot(target.pid, target.window, step.exposePage);
    return !this.ended && this.target === target && !('error' in raw) && matchesApprovedSurface(step, target, raw);
  }

  private async perform(step: ExtractedStep, submission: InputHandoffSubmission): Promise<boolean | 'origin_changed'> {
    // Waiting for the desktop may outlast the request (cancelled, timed out, task closed): then nothing is typed.
    if (this.ended) return false;
    let lastText: (ControlBinding & { kind: 'text' }) | undefined;
    let secretEntered = false;
    // Secrets are bound to the page the owner saw: re-check it before typing anything in this step.
    const carriesSecret = step.controls.some((control) => {
      const binding = step.bindings.get(control.id);
      return binding?.kind === 'text' && binding.secure && typeof submission.values[control.id] === 'string';
    });
    const approvedSurface = carriesSecret ? step : undefined;
    if (approvedSurface && !(await this.sameSurface(approvedSurface))) return 'origin_changed';
    for (const control of step.shown) {
      if (!Object.hasOwn(submission.values, control.id)) continue;
      const value = submission.values[control.id];
      const binding = step.bindings.get(control.id);
      if (binding?.kind !== 'text' || typeof value !== 'string') return false;
      if (approvedSurface && lastText !== undefined && !(await this.sameSurface(approvedSurface))) return 'origin_changed';
      if (binding.segments?.length) {
        let offset = 0;
        for (const segment of binding.segments) {
          const piece = value.slice(offset, offset + segment.length);
          offset += segment.length;
          if (!piece) break;
          const segBinding: ControlBinding & { kind: 'text' } = { kind: 'text', ref: segment.ref, fp: segment.fp, secure: segment.secure };
          const segResult = await this.act(segBinding, 'text', piece, approvedSurface);
          if ((binding.secure || segment.secure) && !secretEntered && nativeTextMayHaveReachedField(segResult)) {
            secretEntered = true;
            if (this.agentControlled && this.target) {
              this.options.onSecretEntered?.({ pid: this.target.pid, ...(step.url ? { url: step.url } : {}) });
            }
          }
          if (segResult.ok !== true) return segResult.error === 'origin_changed' ? 'origin_changed' : false;
          lastText = segBinding;
          await this.sleep(40);
        }
        continue;
      }
      const result = await this.act(binding, 'text', value, approvedSurface);
      if (binding.secure && !secretEntered && nativeTextMayHaveReachedField(result)) {
        secretEntered = true;
        if (this.agentControlled && this.target) {
          this.options.onSecretEntered?.({ pid: this.target.pid, ...(step.url ? { url: step.url } : {}) });
        }
      }
      if (result.ok !== true) return result.error === 'origin_changed' ? 'origin_changed' : false;
      lastText = binding;
      await this.sleep(60);
    }
    // The owner only typed; confirm with the page's own main button, as they would, else Return.
    const primary = step.controls.find((control) => control.kind === 'button' && control.primary);
    const button = primary && step.bindings.get(primary.id);
    if (button?.kind === 'press') return this.pressSettled(button, approvedSurface);
    const firstShown = step.shown.find((control) => control.kind === 'text');
    const shownBinding = firstShown ? step.bindings.get(firstShown.id) : undefined;
    const field = lastText ?? (shownBinding?.kind === 'text' ? shownBinding : undefined);
    if (!field) return false;
    if (approvedSurface && !(await this.sameSurface(approvedSurface))) return 'origin_changed';
    const result = await this.act(field, 'key', 'return', approvedSurface);
    if (result.ok === true) return true;
    return result.error === 'origin_changed' ? 'origin_changed' : false;
  }

  /**
   * Wait until the screen stops changing, following the flow into a new
   * window or another app (for example a browser opened for authorization).
   */
  private async awaitSettled(previous: string, before: NativeWindowList | null): Promise<ExtractedStep | 'ended'> {
    const deadline = this.now() + (this.options.settleTimeoutMs ?? 15_000);
    const start = this.now();
    let last: ExtractedStep | null = null;
    let stableReads = 0;
    await this.sleep(400);
    while (!this.ended) {
      const windows = await this.options.driver.windows().catch(() => null);
      if (windows) {
        const asks = last ? actionable(last) : !!this.step && actionable(this.step);
        const follow = this.followTarget(windows, before, asks);
        if (follow === 'ended') return 'ended';
        const previousTarget = this.target;
        if (follow && (!previousTarget || follow.pid !== previousTarget.pid || !sameNativeWindow(previousTarget.window, follow.window))) {
          await this.useTarget(follow);
          last = null;
          stableReads = 0;
        }
      }
      const step = await this.read().catch(() => null);
      if (step) {
        if (last && last.signature === step.signature) stableReads++;
        else stableReads = 0;
        last = step;
        const changed = step.signature !== previous;
        if (stableReads >= 1 && (changed || this.now() - start >= 4000)) return step;
      }
      if (this.now() >= deadline) {
        if (last) return last;
        throw new Error('INPUT_HANDOFF_UNREADABLE');
      }
      await this.sleep(350);
    }
    return last ?? 'ended';
  }

  /** Decide which window the flow now lives in. `'ended'` when nothing remains to follow. */
  private followTarget(list: NativeWindowList, before: NativeWindowList | null, currentAsks = false): HandoffTarget | 'ended' | null {
    const current = this.target;
    if (!current) return null;
    if (list.apps.find(app => app.pid === current.pid)?.controlDenied) {
      this.end('failed', 'failure', 'permission');
      return 'ended';
    }
    const hints = this.options.completeWhen;
    const app = (pid: number) => list.apps.find((entry) => entry.pid === pid);
    const toTarget = (entry: NativeWindowList['apps'][number], window: NativeWindowList['apps'][number]['windows'][number]): HandoffTarget => ({
      pid: entry.pid, app: entry.app, bundleId: entry.bundleId, window: nativeWindowRef(window),
    });
    // Another app came to the front (for example the browser for an authorization page). While the
    // form still asks the owner for something, only a window that just opened or changed counts:
    // someone switching to an app they already had open is not where the sign-in went.
    if (list.frontmost !== current.pid && list.frontmost !== this.options.hostPid) {
      const front = app(list.frontmost);
      const window = front?.windows.find((w) => w.focused && !w.minimized) ?? front?.windows.find((w) => !w.minimized);
      const unchanged = !!window && !!before?.apps.find((entry) => entry.pid === list.frontmost)?.windows
        .some((w) => sameNativeWindow(window, w) && w.title === window.title);
      if (front && window && !(currentAsks && unchanged)) return toTarget(front, window);
    }
    const mine = app(current.pid);
    const sameWindow = findNativeWindow(mine?.windows, current.window);
    if (!sameWindow && current.window.windowId !== undefined && mine?.windows.some(w => w.windowId === undefined && w.title === current.window.title)) return null;
    // A new window in the same app took focus (dialogs, popups, sign-in windows).
    const focused = mine?.windows.find((w) => w.focused && !w.minimized);
    if (focused && focused !== sameWindow) {
      const existedBefore = before?.apps.find((entry) => entry.pid === current.pid)?.windows
        .some((w) => sameNativeWindow(focused, w));
      if (!sameWindow || before && !existedBefore) return toTarget(mine!, focused);
    }
    if (sameWindow) return null;
    // The window closed.
    if (hints?.windowClosed && this.initial && current.pid === this.initial.pid &&
        (this.initial.window.windowId === undefined ? current.window.title === this.initial.window.title : current.window.windowId === this.initial.window.windowId)) return 'ended';
    if (mine) {
      const next = mine.windows.find((w) => w.focused && !w.minimized) ?? mine.windows.find((w) => !w.minimized);
      if (next) return toTarget(mine, next);
    }
    const origin = this.initial && app(this.initial.pid);
    if (origin && origin.pid !== current.pid) {
      const next = origin.windows.find((w) => w.focused && !w.minimized) ?? origin.windows.find((w) => !w.minimized);
      if (next) return toTarget(origin, next);
    }
    return 'ended';
  }
}

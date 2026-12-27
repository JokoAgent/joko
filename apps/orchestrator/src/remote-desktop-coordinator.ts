import { create, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import {
  isBoundedRemoteDesktopCursorPng,
  type DevicePeerMultiplexEvent,
  type DevicePeerResponseFrame
} from "@joko/device-peer";
import type { ConnectionRecord } from "@joko/store";

import {
  DevicePeerAuthorityError,
  type DevicePeerAuthority,
  type DevicePeerOwner,
  type DevicePeerSelectionIdentity
} from "./device-peer-owner.js";
import { publicRemoteDesktopIceConfiguration } from "./remote-desktop-ice-configuration.js";
import type { MediaUdpInput, RemoteDesktopUdpMappingProvider } from "./linkspan-media-udp.js";

const REMOTE_DESKTOP_LEASE_MS = 12_000;
const REMOTE_DESKTOP_PRESENTATION_PROBE_MS = 3_000;
const REMOTE_DESKTOP_PRESENTATION_PROBE_TIMEOUT_MS = 2_500;
const REMOTE_DESKTOP_CREDENTIAL_CHANNEL_MS = 30 * 60_000;
const MAXIMUM_IDENTIFIER_LENGTH = 256;
const MAXIMUM_DISPLAY_NAME_LENGTH = 256;
const MAXIMUM_DISPLAYS = 16;
const MAXIMUM_DISPLAY_EDGE = 16_384;
const MAXIMUM_INPUT_EVENTS = 64;
const MAXIMUM_INPUT_BYTES = 16 * 1024;
const MAXIMUM_TEXT_INPUT_LENGTH = 4_096;
const MAXIMUM_SCROLL_DELTA = 4_096;
const MAXIMUM_SDP_BYTES = 64 * 1024;
const MAXIMUM_ICE_CANDIDATES = 16;
const MAXIMUM_ICE_CURSOR = contract.REMOTE_DESKTOP_ICE_LIMITS.maxCandidates;
const MAXIMUM_ICE_CANDIDATE_LENGTH = 2_048;
const MAXIMUM_JPEG_BYTES = 180_000;
const MAXIMUM_DISPLAY_MODES = 256;
const MAXIMUM_CURSOR_EDGE = 256;
const MAXIMUM_ICE_SERVERS = 8;
const MAXIMUM_ICE_URLS = 8;
const MAXIMUM_ICE_FIELD_LENGTH = 2_048;
const MAXIMUM_CLIPBOARD_TEXT_CHARACTERS = 16_384;
const MAXIMUM_CREDENTIAL_IDENTITY_BYTES = 4_096;
const MAXIMUM_CREDENTIAL_CIPHERTEXT_BYTES = 2 * 1_024 * 1_024;
const CREDENTIAL_HANDLE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const CLIPBOARD_CHUNK_CHARACTERS = 64 * 1_024;
const CLIPBOARD_MAX_CHARACTERS = 32 * 1_024 * 1_024;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const REMOTE_DESKTOP_KEY_CODES = new Set(contract.remoteDesktopKeyCodes(true));

export type RemoteDesktopCoordinatorErrorCode =
  | "invalid_argument"
  | "not_found"
  | "failed_precondition"
  | "permission_denied"
  | "unimplemented"
  | "unavailable"
  | "aborted"
  | "cancelled"
  | "internal";

export class RemoteDesktopCoordinatorError extends Error {
  constructor(
    readonly code: RemoteDesktopCoordinatorErrorCode,
    message: string,
    readonly detail?: contract.RemoteDesktopFailure
  ) {
    super(message);
    this.name = "RemoteDesktopCoordinatorError";
  }
}

/** A Device-peer ABORTED frame proves the target did not accept the effect. */
class RemoteDesktopDispatchAbortedError extends RemoteDesktopCoordinatorError {}

/** Once accepted, even a typed failure detail cannot make an unknown outcome reusable. */
class RemoteDesktopOutcomeUnknownError extends RemoteDesktopCoordinatorError {}

export interface RemoteDesktopIceConfigurationProvider {
  getConfiguration(input: {
    readonly controllerDeviceId: string;
    readonly targetDeviceId: string;
    readonly leaseId: string;
    readonly signal: AbortSignal;
    readonly lifetimeSignal?: AbortSignal;
    /** Revalidate the original lease immediately before external effects and adoption. */
    readonly assertCurrent?: () => void;
  }): Promise<readonly contract.RemoteDesktopIceServer[]>;
  releaseConfiguration?(leaseId: string): Promise<void>;
  close?(): Promise<void>;
}

export interface RemoteDesktopCoordinatorOptions {
  readonly owner: DevicePeerOwner;
  readonly onRevoked: (connectionId: string, listener: () => void) => () => void;
  readonly now?: () => number;
  readonly iceConfiguration?: RemoteDesktopIceConfigurationProvider;
  readonly udpMapping?: RemoteDesktopUdpMappingProvider;
}

interface RemoteDesktopLeaseState {
  readonly leaseId: string;
  readonly mediaAbort: AbortController;
  mediaAttempt?: { readonly id: string; readonly hostConnectionId: string; readonly abort: AbortController };
  readonly sourceDisplayId: string;
  captureDisplayId: string;
  readonly controllerConnectionId: string;
  readonly controllerDeviceId: string;
  readonly identity: DevicePeerSelectionIdentity;
  readonly cleanupAuthority: DevicePeerAuthority;
  readonly stopCapturedLease: (leaseId: string, signal?: AbortSignal) => Promise<void>;
  connection: ConnectionRecord;
  controlling: boolean;
  controlGeneration: bigint;
  clipboardSync: boolean;
  clipboardSyncGeneration: bigint;
  clipboardSyncRevision: number;
  privacyRevision: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  routeSubscription?: { dispose(): void };
  presentation: boolean;
  presentationEpoch: number;
  presentationProofSequence: bigint;
  presentationTimer?: ReturnType<typeof setTimeout>;
  presentationAbort?: AbortController;
  displayModePending: boolean;
  displayOutcomeUnknown: boolean;
  displayStopPending: boolean;
  viewerDisplayActive: boolean;
  displayRevision: number;
}

interface RemoteDesktopStartFence {
  nextGeneration: number;
  latestAcceptedGeneration: number;
  pending: number;
}

interface RemoteDesktopCredentialOccurrence {
  readonly controllerConnectionId: string;
  readonly controllerDeviceId: string;
  readonly identity: DevicePeerSelectionIdentity;
  readonly handle: string;
  readonly cleanup: (handle: string, signal?: AbortSignal) => Promise<void>;
  readonly stopRevocation: () => void;
  readonly routeSubscription: { dispose(): void };
  readonly timer: ReturnType<typeof setTimeout>;
  readonly probe: ReturnType<typeof setInterval>;
}

interface RemoteDesktopExpiredResume {
  readonly displayId: string;
  readonly controllerConnectionId: string;
  readonly controllerDeviceId: string;
  readonly identity: DevicePeerSelectionIdentity;
}

/**
 * Process-local Remote Desktop authority. Media, SDP, ICE, input, and frames
 * pass through the call stack only; this owner retains only lease and route
 * fence identifiers and never writes them to OperationalStore.
 */
export class RemoteDesktopCoordinator {
  readonly #owner: DevicePeerOwner;
  readonly #onRevoked: RemoteDesktopCoordinatorOptions["onRevoked"];
  readonly #now: () => number;
  readonly #iceConfiguration: RemoteDesktopIceConfigurationProvider;
  readonly #udpMapping: RemoteDesktopUdpMappingProvider | undefined;
  readonly #leases = new Map<string, RemoteDesktopLeaseState>();
  readonly #startFences = new Map<string, RemoteDesktopStartFence>();
  readonly #expiredResumes = new Map<string, RemoteDesktopExpiredResume>();
  readonly #revocationSubscriptions = new Map<string, () => void>();
  readonly #exitAborts = new Set<AbortController>();
  readonly #consents = new Map<AbortController, DevicePeerAuthority>();
  readonly #credentialHandles = new Map<string, RemoteDesktopCredentialOccurrence>();
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: RemoteDesktopCoordinatorOptions) {
    this.#owner = options.owner;
    this.#onRevoked = options.onRevoked;
    this.#now = options.now ?? Date.now;
    this.#iceConfiguration = options.iceConfiguration ?? new PublicStunRemoteDesktopIceConfiguration(this.#now);
    this.#udpMapping = options.udpMapping;
  }

  get localUdpRetirementRequired(): boolean { return this.#udpMapping !== undefined; }
  reconcileLeaseAuthorities(): void {
    for (const [abort, authority] of this.#consents) {
      try { authority.assertCurrent(["remote_desktop"]); }
      catch { abort.abort(); }
    }
    for (const state of [...this.#leases.values()]) {
      try { state.cleanupAuthority.assertCurrent(["remote_desktop"]); }
      catch {
        this.#forget(state);
        void this.#bestEffortStop(state);
      }
    }
  }

  async retireLocalMedia(connection: ConnectionRecord, leaseId: string, attemptId: string): Promise<void> {
    validateIdentifier(leaseId, "lease_id"); validateAttemptId(attemptId);
    const state = this.#leases.get(leaseId);
    if (state?.identity.targetDeviceId === connection.deviceId && state.mediaAttempt?.id === attemptId
      && state.mediaAttempt.hostConnectionId === connection.id) state.mediaAttempt.abort.abort();
    await this.#udpMapping?.retireLocalCapture({ hostConnectionId: connection.id, targetDeviceId: connection.deviceId, leaseId, attemptId });
  }

  async getCapabilities(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopCapabilities> {
    return this.#readCapabilities(this.#capture(connection, identity), signal);
  }

  async #readCapabilities(authority: DevicePeerAuthority, signal: AbortSignal): Promise<contract.RemoteDesktopCapabilities> {
    const value = await this.#dispatch<contract.RemoteDesktopCapabilities>(authority, remoteDesktopCommand(
      "getRemoteDesktopCapabilities",
      create(contract.DevicePeerGetRemoteDesktopCapabilitiesActionSchema),
      "read_only"
    ), signal, "remoteDesktopCapabilities", "joko.v1.RemoteDesktopCapabilities");
    validateCapabilities(value);
    return value;
  }

  async getPermissions(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopPermissions> {
    const authority = this.#capture(connection, identity);
    const value = await this.#dispatch<contract.RemoteDesktopPermissions>(authority, remoteDesktopCommand(
      "getRemoteDesktopPermissions",
      create(contract.DevicePeerGetRemoteDesktopPermissionsActionSchema),
      "read_only"
    ), signal, "remoteDesktopPermissions", "joko.v1.RemoteDesktopPermissions");
    validatePermissions(value);
    return value;
  }

  async requestConsent(connection: ConnectionRecord, identity: DevicePeerSelectionIdentity, purpose: string,
    signal: AbortSignal): Promise<contract.RemoteDesktopConsentStatus> {
    const Status = contract.RemoteDesktopConsentStatus;
    if (!purpose.trim() || purpose.length > 500) throw invalidArgument("A purpose for Remote Desktop is required.");
    signal.throwIfAborted();
    const authority = this.#capture(connection, identity);
    for (const pending of this.#consents.values()) {
      if (pending.identity.targetDeviceId === authority.identity.targetDeviceId) return Status.BUSY;
    }
    const abort = new AbortController();
    const timeout = AbortSignal.timeout(47_000);
    const deadline = AbortSignal.any([signal, timeout, abort.signal]);
    this.#consents.set(abort, authority);
    this.#exitAborts.add(abort);
    try {
      // The capability read and the prompt belong to one original route. Never
      // reacquire a replacement route or retry an unanswered side effect.
      const capabilities = await this.#readCapabilities(authority, deadline);
      deadline.throwIfAborted();
      authority.assertCurrent(["remote_desktop"]);
      if (capabilities.enabled) return Status.ENABLED;
      if (!capabilities.consentAvailable) return Status.UNAVAILABLE;
      const result = await this.#dispatch<contract.RemoteDesktopConsentResult>(authority, remoteDesktopCommand(
        "requestRemoteDesktopConsent", create(contract.RemoteDesktopConsentRequestSchema, { purpose: purpose.trim() }), "side_effect"),
      deadline, "remoteDesktopConsent", "joko.v1.RemoteDesktopConsentResult");
      deadline.throwIfAborted();
      if (![Status.ENABLED, Status.DECLINED, Status.BUSY, Status.EXPIRED, Status.UNAVAILABLE, Status.OUTCOME_UNKNOWN].includes(result.status)) {
        throw invalidTargetResponse();
      }
      authority.assertCurrent(["remote_desktop"]);
      return result.status;
    } catch (error) {
      if (timeout.aborted || error instanceof RemoteDesktopOutcomeUnknownError) return Status.OUTCOME_UNKNOWN;
      throw error;
    } finally {
      this.#consents.delete(abort);
      this.#exitAborts.delete(abort);
    }
  }

  async getLockState(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopLockStateResult> {
    const authority = this.#capture(connection, identity);
    const value = await this.#dispatch<contract.RemoteDesktopLockStateResult>(authority, remoteDesktopCommand(
      "getRemoteDesktopLockState", create(contract.DevicePeerGetRemoteDesktopLockStateActionSchema), "read_only"
    ), signal, "remoteDesktopLockState", "joko.v1.RemoteDesktopLockStateResult");
    authority.assertCurrent(["remote_desktop"]);
    if (value.state !== contract.RemoteDesktopLockState.UNLOCKED
      && value.state !== contract.RemoteDesktopLockState.LOCKED
      && value.state !== contract.RemoteDesktopLockState.UNAVAILABLE) throw invalidTargetResponse();
    return value;
  }

  async requestCredentials(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    request: contract.RemoteDesktopCredentialRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopCredentialResult> {
    validateCredentialRequest(request);
    const authority = this.#capture(connection, identity);
    const cleanup = request.request.case === "open" ? this.#owner.captureRemoteDesktopCredentialCleanup(authority) : undefined;
    const occurrence = request.request.case === "exchange" ? this.#credentialHandles.get(request.request.value.handle) : undefined;
    if (request.request.case === "exchange" && (occurrence === undefined
      || occurrence.controllerConnectionId !== connection.id || occurrence.controllerDeviceId !== connection.deviceId
      || !sameIdentity(occurrence.identity, identity))) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.CREDENTIAL_EXPIRED);
    }
    let value: contract.RemoteDesktopCredentialResult;
    try {
      value = await this.#dispatch<contract.RemoteDesktopCredentialResult>(authority, remoteDesktopCommand(
        "requestRemoteDesktopCredentials", request, "side_effect"
      ), signal, "remoteDesktopCredentials", "joko.v1.RemoteDesktopCredentialResult");
    } catch (error) {
      if (error instanceof RemoteDesktopOutcomeUnknownError) {
        throw new RemoteDesktopOutcomeUnknownError("aborted", "Remote Desktop credential outcome is unknown.",
          create(contract.RemoteDesktopFailureSchema, { reason: contract.RemoteDesktopFailureReason.CREDENTIAL_OUTCOME_UNKNOWN, retryable: false }));
      }
      throw error;
    }
    validateCredentialResult(request, value);
    try { this.#assertOpen(); authority.assertCurrent(["remote_desktop"]); }
    catch (error) {
      if (value.result.case === "opened") void cleanup?.(value.result.value.handle, AbortSignal.timeout(2_000)).catch(() => undefined);
      throw error;
    }
    if (value.result.case === "opened" && cleanup !== undefined) {
      this.#trackCredentialHandle(connection, identity, authority, value.result.value.handle, cleanup);
    } else if (value.result.case === "closed" && occurrence !== undefined) {
      await this.#retireCredentialHandle(occurrence, false);
    }
    return value;
  }

  #trackCredentialHandle(
    connection: ConnectionRecord, identity: DevicePeerSelectionIdentity, authority: DevicePeerAuthority,
    handle: string, cleanup: RemoteDesktopCredentialOccurrence["cleanup"]
  ): void {
    const previous = this.#credentialHandles.get(handle);
    if (previous !== undefined) {
      if (previous.controllerConnectionId !== connection.id || !sameIdentity(previous.identity, identity)) throw invalidTargetResponse();
      return;
    }
    let occurrence!: RemoteDesktopCredentialOccurrence;
    const retire = (): void => { void this.#retireCredentialHandle(occurrence); };
    const routeSubscription = this.#owner.subscribe(authority, (event) => { if (event.kind === "route_closed") retire(); });
    const stopRevocation = this.#onRevoked(connection.id, retire);
    const timer = setTimeout(retire, REMOTE_DESKTOP_CREDENTIAL_CHANNEL_MS);
    const probe = setInterval(() => {
      try { authority.assertCurrent(["remote_desktop"]); }
      catch { retire(); }
    }, 1_000);
    timer.unref?.(); probe.unref?.();
    occurrence = { controllerConnectionId: connection.id, controllerDeviceId: connection.deviceId,
      identity: Object.freeze({ ...identity }), handle, cleanup, stopRevocation, routeSubscription, timer, probe };
    this.#credentialHandles.set(handle, occurrence);
  }

  async #retireCredentialHandle(occurrence: RemoteDesktopCredentialOccurrence, closeNative = true): Promise<void> {
    if (this.#credentialHandles.get(occurrence.handle) !== occurrence) return;
    this.#credentialHandles.delete(occurrence.handle);
    clearTimeout(occurrence.timer); clearInterval(occurrence.probe);
    occurrence.routeSubscription.dispose(); occurrence.stopRevocation();
    if (closeNative) {
      try { await occurrence.cleanup(occurrence.handle, AbortSignal.timeout(2_000)); }
      catch { /* Native expiry and exact target retirement independently close the captured occurrence. */ }
    }
  }

  async showPermissionGuide(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopPermissions> {
    const authority = this.#capture(connection, identity);
    await this.#dispatch<contract.DevicePeerAcknowledgement>(authority, remoteDesktopCommand(
      "showRemoteDesktopPermissionGuide",
      create(contract.DevicePeerShowRemoteDesktopPermissionGuideActionSchema),
      "side_effect"
    ), signal, "acknowledgement", "joko.v1.DevicePeerAcknowledgement");
    return this.getPermissions(connection, identity, signal);
  }

  async start(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly displayId: string; readonly mode: contract.RemoteDesktopStartMode; readonly control?: boolean; readonly inputHandoffRequestId?: string },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopLease> {
    this.#assertOpen();
    validateIdentifier(input.displayId, "display_id", true);
    if (input.inputHandoffRequestId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(input.inputHandoffRequestId)) throw invalidArgument("Input handoff request is invalid.");
    if (input.mode !== contract.RemoteDesktopStartMode.NEW
      && input.mode !== contract.RemoteDesktopStartMode.RESUME
      && input.mode !== contract.RemoteDesktopStartMode.TAKEOVER) {
      throw invalidArgument("Remote Desktop start mode is required.");
    }
    if ([...this.#leases.values()].some((state) => state.identity.targetDeviceId === identity.targetDeviceId
      && (state.displayModePending || state.displayOutcomeUnknown))) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.DISPLAY_BUSY);
    }
    const resumeState = input.mode === contract.RemoteDesktopStartMode.RESUME
      ? this.#requireResumeState(connection, identity, input.displayId)
      : undefined;
    const authority = this.#capture(connection, identity);
    const cleanupAuthority = this.#owner.captureBinding(
      connection.deviceId,
      identity.targetDeviceId,
      ["remote_desktop"]
    );
    if (!sameIdentity(cleanupAuthority.identity, identity)) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted");
    }
    const stopCapturedLease = this.#owner.captureRemoteDesktopLeaseCleanup(cleanupAuthority);
    const startFence = this.#beginStart(identity.targetDeviceId);
    try {
      let value: contract.RemoteDesktopLease;
      try {
        value = await this.#dispatch<contract.RemoteDesktopLease>(authority, remoteDesktopCommand(
          "startRemoteDesktop",
          create(contract.DevicePeerStartRemoteDesktopActionSchema, {
            displayId: input.displayId,
            mode: input.mode,
            control: input.control === true,
            inputHandoffRequestId: input.inputHandoffRequestId
          }),
          "side_effect"
        ), signal, "remoteDesktopLease", "joko.v1.RemoteDesktopLease");
      } catch (error) {
        if (resumeState !== undefined) {
          this.#revalidateLeaseCompletion(resumeState, connection, identity, authority);
        }
        throw error;
      }
      validateLease(value);
      if ((input.inputHandoffRequestId === undefined ? value.display?.displayId !== input.displayId || value.inputHandoffRequestId !== undefined
        : value.inputHandoffRequestId !== input.inputHandoffRequestId || !value.window) || (resumeState?.viewerDisplayActive
        && (value.leaseId === resumeState.leaseId || (!input.control && value.controlling) || value.controlGeneration <= resumeState.controlGeneration))) {
        void this.#bestEffortStopLease(stopCapturedLease, value.leaseId);
        throw invalidTargetResponse();
      }
      try {
        this.#assertOpen();
        if (resumeState === undefined) authority.assertCurrent(["remote_desktop"]);
        else this.#revalidateLeaseCompletion(resumeState, connection, identity, authority);
      } catch (error) {
        void this.#bestEffortStopLease(stopCapturedLease, value.leaseId);
        throw error;
      }
      if (!this.#acceptStart(startFence)) {
        void this.#bestEffortStopLease(stopCapturedLease, value.leaseId);
        throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted");
      }
      this.#expiredResumes.delete(identity.targetDeviceId);

      // The target is the final single-viewer authority. Any successful start
      // supersedes stale local knowledge for that target, including a lost-reply
      // RESUME or an explicit TAKEOVER.
      for (const state of [...this.#leases.values()]) {
        if (state.identity.targetDeviceId === identity.targetDeviceId) this.#forget(state);
      }
      if (this.#leases.has(value.leaseId)) throw invalidTargetResponse();
      const state: RemoteDesktopLeaseState = {
        leaseId: value.leaseId,
        mediaAbort: new AbortController(),
        sourceDisplayId: input.displayId,
        captureDisplayId: value.display!.displayId,
        controllerConnectionId: connection.id,
        controllerDeviceId: connection.deviceId,
        identity: Object.freeze({ ...identity }),
        cleanupAuthority,
        stopCapturedLease,
        connection,
        controlling: value.controlling,
        controlGeneration: value.controlGeneration,
        clipboardSync: false,
        clipboardSyncGeneration: 0n,
        clipboardSyncRevision: 0,
        privacyRevision: 0,
        expiresAt: this.#now() + REMOTE_DESKTOP_LEASE_MS,
        timer: setTimeout(() => undefined, REMOTE_DESKTOP_LEASE_MS),
        presentation: false,
        presentationEpoch: 0,
        presentationProofSequence: 0n,
        displayModePending: false,
        displayOutcomeUnknown: false,
        displayStopPending: false,
        viewerDisplayActive: false,
        displayRevision: 0
      };
      clearTimeout(state.timer);
      state.timer = this.#leaseTimer(state);
      this.#leases.set(state.leaseId, state);
      try {
        state.routeSubscription = this.#owner.subscribe(cleanupAuthority, (event) => {
          this.#routeClosed(state, event);
        });
        this.#ensureRevocationSubscription(connection.id);
      } catch (error) {
        this.#forget(state);
        void this.#bestEffortStop(state);
        throw error;
      }
      return value;
    } finally {
      this.#endStart(identity.targetDeviceId, startFence.fence);
    }
  }

  async heartbeat(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    leaseId: string,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopControlState> {
    const state = this.#requireLease(connection, identity, leaseId);
    const authority = this.#capture(connection, identity);
    if (state.presentation) {
      this.#revalidateLeaseCompletion(state, connection, identity, authority);
      return create(contract.RemoteDesktopControlStateSchema, {
        controlling: state.controlling,
        controlGeneration: state.controlGeneration
      });
    }
    const value = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopControlState>(authority, remoteDesktopCommand(
        "heartbeatRemoteDesktop",
        create(contract.DevicePeerHeartbeatRemoteDesktopActionSchema, { leaseId }),
        "side_effect"
      ), signal, "remoteDesktopControlState", "joko.v1.RemoteDesktopControlState"));
    const current = this.#adoptControlState(state, value);
    state.expiresAt = this.#now() + REMOTE_DESKTOP_LEASE_MS;
    clearTimeout(state.timer);
    state.timer = this.#leaseTimer(state);
    return current;
  }

  async stop(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly lockScreen: boolean; readonly controlGeneration: bigint; readonly allowPrivacyScreen?: boolean },
    signal: AbortSignal
  ): Promise<void> {
    if (typeof input.lockScreen !== "boolean" || typeof input.controlGeneration !== "bigint"
      || (input.allowPrivacyScreen !== undefined && (typeof input.allowPrivacyScreen !== "boolean" || (input.allowPrivacyScreen && !input.lockScreen)))) {
      throw invalidArgument("Remote Desktop exit options are required.");
    }
    let state: RemoteDesktopLeaseState;
    try {
      state = this.#requireLease(connection, identity, input.leaseId);
    } catch (error) {
      if (input.lockScreen && error instanceof RemoteDesktopCoordinatorError
        && (error.detail?.reason === contract.RemoteDesktopFailureReason.STOPPED
          || error.detail?.reason === contract.RemoteDesktopFailureReason.LEASE_EXPIRED)) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.LOCK_EXPIRED);
      }
      throw error;
    }
    // A view-only viewer may explicitly lock its own lease on exit. This does
    // not grant input control, and must not accept a retired control occurrence.
    if (input.lockScreen && (input.controlGeneration < 1n || state.controlGeneration !== input.controlGeneration)) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.LOCK_EXPIRED);
    }
    const authority = this.#capture(connection, identity);
    if (state.displayStopPending) throw leaseFailure(contract.RemoteDesktopFailureReason.DISPLAY_BUSY);
    const retainUntilActualStop = state.displayOutcomeUnknown;
    if (retainUntilActualStop) state.displayStopPending = true;
    const cancellation = new AbortController();
    const exitSignal = input.lockScreen ? AbortSignal.any([signal, cancellation.signal]) : signal;
    let routeSubscription: { dispose(): void } | undefined;
    let stopRevocation: (() => void) | undefined;
    try {
      if (input.lockScreen) {
        this.#exitAborts.add(cancellation);
        routeSubscription = this.#owner.subscribe(authority, (event) => {
          if (event.kind === "route_closed" && event.targetDeviceId === identity.targetDeviceId
            && event.routeGeneration === identity.routeGeneration) cancellation.abort();
        });
        stopRevocation = this.#onRevoked(connection.id, () => cancellation.abort());
      }
      // Known coordinates retire before dispatch. An unknown display write
      // keeps its cleanup occurrence until the target actually acknowledges stop.
      if (!retainUntilActualStop) this.#forget(state);
      await this.#dispatch<contract.DevicePeerAcknowledgement>(authority, remoteDesktopCommand(
        "stopRemoteDesktop",
        create(contract.DevicePeerStopRemoteDesktopActionSchema, input),
        "side_effect"
      ), exitSignal, "acknowledgement", "joko.v1.DevicePeerAcknowledgement");
      if (retainUntilActualStop) this.#forget(state);
      if (input.lockScreen) {
        if (exitSignal.aborted) throw leaseFailure(contract.RemoteDesktopFailureReason.LOCK_EXPIRED, "aborted");
        this.#assertOpen();
        authority.assertCurrent(["remote_desktop"]);
      }
    } catch (error) {
      if (retainUntilActualStop && isConfirmedDesktopRetirement(error)) {
        this.#forget(state);
        if (!input.lockScreen) return;
      }
      throw error;
    } finally {
      state.displayStopPending = false;
      routeSubscription?.dispose();
      stopRevocation?.();
      this.#exitAborts.delete(cancellation);
    }
  }

  async setControl(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly enabled: boolean },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopControlState> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    if (!input.enabled) {
      this.#resetClipboardSync(state);
      state.privacyRevision += 1;
    }
    const authority = this.#capture(connection, identity);
    const value = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopControlState>(authority, remoteDesktopCommand(
        "setRemoteDesktopControl",
        create(contract.DevicePeerSetRemoteDesktopControlActionSchema, input),
        "side_effect"
      ), signal, "remoteDesktopControlState", "joko.v1.RemoteDesktopControlState"));
    const current = this.#adoptControlState(state, value);
    if (input.enabled) this.#stopPresentationPolling(state);
    return current;
  }

  async setPresentation(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly enabled: boolean },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopControlState> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    const authority = this.#capture(connection, identity);
    const previousGeneration = state.controlGeneration;
    this.#resetClipboardSync(state);
    state.privacyRevision += 1;
    this.#stopPresentationPolling(state);
    let value: contract.RemoteDesktopControlState;
    try {
      value = await this.#runLeaseBound(state, connection, identity, authority, () =>
        this.#dispatch<contract.RemoteDesktopControlState>(authority, remoteDesktopCommand(
          "setRemoteDesktopPresentation",
          create(contract.DevicePeerSetRemoteDesktopPresentationActionSchema, input),
          "side_effect"
        ), signal, "remoteDesktopControlState", "joko.v1.RemoteDesktopControlState"));
    } catch (error) {
      this.#retireAfterPresentationFailure(state);
      throw error;
    }
    if (input.enabled && (value.controlling || value.controlGeneration <= previousGeneration)) {
      this.#retireAfterPresentationFailure(state);
      throw invalidTargetResponse();
    }
    const current = this.#adoptControlState(state, value);
    if (!input.enabled) return current;

    let proof: contract.RemoteDesktopPresentationProof;
    try {
      proof = await this.#probePresentation(state, authority, signal);
    } catch (error) {
      this.#retireAfterPresentationFailure(state);
      throw error;
    }
    state.presentation = true;
    state.presentationProofSequence = proof.proofSequence;
    this.#schedulePresentationProbe(state, state.presentationEpoch);
    return current;
  }

  async sendInput(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: {
      readonly leaseId: string;
      readonly controlGeneration: bigint;
      readonly sequence: bigint;
      readonly events: readonly contract.RemoteDesktopInputEvent[];
    },
    signal: AbortSignal
  ): Promise<void> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    if (input.controlGeneration < 1n || input.controlGeneration > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw invalidArgument("Remote Desktop input control generation is invalid.");
    }
    validateInput(input.sequence, input.events);
    const authority = this.#capture(connection, identity);
    const action = create(contract.DevicePeerSendRemoteDesktopInputActionSchema, {
      leaseId: input.leaseId,
      controlGeneration: input.controlGeneration,
      sequence: input.sequence,
      events: [...input.events]
    });
    if (toBinary(contract.DevicePeerSendRemoteDesktopInputActionSchema, action).byteLength > MAXIMUM_INPUT_BYTES) {
      throw invalidArgument("Remote Desktop input exceeds the request budget.");
    }
    await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.DevicePeerAcknowledgement>(authority, remoteDesktopCommand(
        "sendRemoteDesktopInput",
        action,
        "side_effect"
      ), signal, "acknowledgement", "joko.v1.DevicePeerAcknowledgement"));
  }

  async getIceConfiguration(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    leaseId: string,
    signal: AbortSignal
  ): Promise<readonly contract.RemoteDesktopIceServer[]> {
    const state = this.#requireLease(connection, identity, leaseId);
    const authority = this.#capture(connection, identity);
    const servers = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#iceConfiguration.getConfiguration({
        controllerDeviceId: connection.deviceId,
        targetDeviceId: identity.targetDeviceId,
        leaseId,
        signal: AbortSignal.any([signal, state.mediaAbort.signal]),
        lifetimeSignal: state.mediaAbort.signal,
        assertCurrent: () => this.#revalidateLeaseCompletion(state, connection, identity, authority)
      }));
    validateIceServers(servers, this.#now());
    return Object.freeze([...servers]);
  }

  async createOffer(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: {
      readonly leaseId: string;
      readonly attemptId: string;
      readonly offerSdp: string;
      readonly settings?: contract.RemoteDesktopVideoSettings;
      readonly cursorOverlay: boolean;
    },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopOfferResult> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    validateAttemptId(input.attemptId);
    validateSdp(input.offerSdp, "offer_sdp");
    if (input.settings !== undefined) validateVideoSettings(input.settings);
    if (typeof input.cursorOverlay !== "boolean") {
      throw invalidArgument("Remote Desktop cursor overlay selection is invalid.");
    }
    const authority = this.#capture(connection, identity);
    const mediaAttempt = this.#udpMapping === undefined ? undefined : this.#beginMediaAttempt(state, input.attemptId);
    const mediaSignal = mediaAttempt === undefined ? signal : AbortSignal.any([signal, state.mediaAbort.signal, mediaAttempt.abort.signal]);
    const iceServers = await this.getIceConfiguration(connection, identity, input.leaseId, signal);
    this.#revalidateLeaseCompletion(state, connection, identity, authority);
    signal.throwIfAborted();
    const value = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopOfferResult>(authority, remoteDesktopCommand(
        "createRemoteDesktopOffer",
        create(contract.DevicePeerCreateRemoteDesktopOfferActionSchema, { ...input, iceServers: [...iceServers] }),
        "side_effect"
      ), mediaSignal, "remoteDesktopOffer", "joko.v1.RemoteDesktopOfferResult"));
    if (value.attemptId !== input.attemptId) throw invalidTargetResponse();
    validateSdp(value.answerSdp, "answer_sdp");
    if (this.#udpMapping && mediaAttempt) {
      const context = this.#mediaUdpInput(state, connection, identity, authority, mediaAttempt, mediaSignal);
      context.assertCurrent(); mediaSignal.throwIfAborted();
      const answerSdp = await this.#udpMapping.mapAnswer(context, value.answerSdp);
      context.assertCurrent(); mediaSignal.throwIfAborted(); validateSdp(answerSdp, "answer_sdp");
      return { ...value, answerSdp };
    }
    return value;
  }

  async exchangeIce(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: {
      readonly leaseId: string;
      readonly attemptId: string;
      readonly candidates: readonly contract.RemoteDesktopIceCandidate[];
      readonly after: number;
    },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopIceExchangeResult> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    validateAttemptId(input.attemptId);
    validateIceCursor(input.after);
    validateIceCandidates(input.candidates);
    const authority = this.#capture(connection, identity);
    if (this.#udpMapping && state.mediaAttempt !== undefined && state.mediaAttempt.id !== input.attemptId) throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted");
    const dispatch = async (nativeAfter: number): Promise<contract.RemoteDesktopIceExchangeResult> => {
      const result = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopIceExchangeResult>(authority, remoteDesktopCommand(
        "exchangeRemoteDesktopIce",
        create(contract.DevicePeerExchangeRemoteDesktopIceActionSchema, {
          ...input,
          after: nativeAfter,
          candidates: [...input.candidates]
        }),
        "side_effect"
      ), signal, "remoteDesktopIce", "joko.v1.RemoteDesktopIceExchangeResult"));
      if (result.attemptId !== input.attemptId || result.next < nativeAfter) throw invalidTargetResponse();
      validateIceCursor(result.next); validateIceCandidates(result.candidates); return result;
    };
    const attempt = state.mediaAttempt;
    const value = this.#udpMapping && attempt?.id === input.attemptId
      ? await this.#udpMapping.exchangeIce(this.#mediaUdpInput(state, connection, identity, authority, attempt, signal), input.after, dispatch)
      : await dispatch(input.after);
    if (value.attemptId !== input.attemptId || value.next < input.after) throw invalidTargetResponse();
    validateIceCursor(value.next);
    validateIceCandidates(value.candidates);
    return value;
  }

  async getFrame(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly cursorOverlay: boolean },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopFrameResult> {
    const state = this.#requireLease(connection, identity, input.leaseId);
    if (typeof input.cursorOverlay !== "boolean") {
      throw invalidArgument("Remote Desktop cursor overlay selection is invalid.");
    }
    const authority = this.#capture(connection, identity);
    const value = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopFrameResult>(authority, remoteDesktopCommand(
        "getRemoteDesktopFrame",
        create(contract.DevicePeerGetRemoteDesktopFrameActionSchema, input),
        "read_only"
      ), signal, "remoteDesktopFrame", "joko.v1.RemoteDesktopFrameResult"));
    if (value.frame !== undefined
      && (value.frame.jpeg.byteLength < 1 || value.frame.jpeg.byteLength > MAXIMUM_JPEG_BYTES)) {
      throw invalidTargetResponse();
    }
    if (value.frame?.cursor !== undefined) validateCursor(value.frame.cursor);
    return value;
  }

  async listDisplayModes(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    leaseId: string,
    signal: AbortSignal
  ): Promise<readonly contract.RemoteDesktopDisplayMode[]> {
    const state = this.#requireLease(connection, identity, leaseId);
    const authority = this.#capture(connection, identity);
    const value = await this.#runLeaseBound(state, connection, identity, authority, () =>
      this.#dispatch<contract.DevicePeerRemoteDesktopDisplayModesResult>(
        authority,
        remoteDesktopCommand(
          "listRemoteDesktopDisplayModes",
          create(contract.DevicePeerListRemoteDesktopDisplayModesActionSchema, { leaseId }),
          "read_only"
        ),
        signal,
        "remoteDesktopDisplayModes",
        "joko.v1.DevicePeerRemoteDesktopDisplayModesResult"
      ));
    validateDisplayModes(value.modes);
    return Object.freeze([...value.modes]);
  }

  async setDisplayMode(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: {
      readonly leaseId: string;
      readonly controlGeneration: bigint;
      readonly modeId: string;
      readonly temporary: boolean;
      readonly control?: boolean;
    },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopDisplayModeResult> {
    const state = this.#requireControlLease(
      connection,
      identity,
      input.leaseId,
      input.controlGeneration,
      contract.RemoteDesktopFailureReason.LEASE_EXPIRED
    );
    validateDisplayModeId(input.modeId);
    if (typeof input.temporary !== "boolean") throw invalidArgument("Remote Desktop mode duration is required.");
    if (state.displayModePending) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.DISPLAY_BUSY);
    }
    const authority = this.#capture(connection, identity);
    state.displayModePending = true;
    clearTimeout(state.timer);
    state.displayRevision += 1;
    this.#stopPresentationPolling(state);
    let retainPending = false;
    try {
      const value = await this.#dispatch<contract.RemoteDesktopDisplayModeResult>(
          authority,
          remoteDesktopCommand(
            "setRemoteDesktopDisplayMode",
            create(contract.DevicePeerSetRemoteDesktopDisplayModeActionSchema, input),
            "side_effect"
          ),
          signal,
          "remoteDesktopDisplayMode",
          "joko.v1.RemoteDesktopDisplayModeResult"
      );
      this.#revalidateLeaseCompletion(state, connection, identity, authority);
      if (!state.controlling || state.controlGeneration !== input.controlGeneration) throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
      if (input.temporary) {
        if (value.lease === undefined) throw invalidTargetResponse();
        validateLease(value.lease);
        const displayId = value.lease.display!.displayId;
        if (value.lease.leaseId !== state.leaseId
          || (displayId !== state.captureDisplayId && (!state.viewerDisplayActive || displayId !== state.sourceDisplayId))
          || (!input.control && value.lease.controlling) || value.lease.controlGeneration <= input.controlGeneration) throw invalidTargetResponse();
        state.captureDisplayId = displayId;
        if (displayId === state.sourceDisplayId) state.viewerDisplayActive = false;
        this.#adoptControlState(state, create(contract.RemoteDesktopControlStateSchema, {
          controlling: value.lease.controlling,
          controlGeneration: value.lease.controlGeneration
        }));
        state.expiresAt = this.#now() + REMOTE_DESKTOP_LEASE_MS;
      } else {
        if (value.lease !== undefined) throw invalidTargetResponse();
        this.#forget(state);
      }
      return value;
    } catch (error) {
      if (displayModeFailureRequiresRetirement(error)) {
        if (state.viewerDisplayActive && this.#leases.get(state.leaseId) === state) {
          retainPending = true;
          state.displayOutcomeUnknown = true;
          this.#scheduleDisplayRetirement(state);
        } else this.#forget(state);
      }
      throw error;
    } finally {
      if (!retainPending) this.#resumeDisplayLeaseTimer(state);
    }
  }

  async setViewerDisplay(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: {
      readonly leaseId: string;
      readonly controlGeneration: bigint;
      readonly width: number;
      readonly height: number;
      readonly control?: boolean;
    },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopViewerDisplayResult> {
    if (!Number.isSafeInteger(input.width) || input.width < 320 || input.width > 2_560
      || !Number.isSafeInteger(input.height) || input.height < 320 || input.height > 2_560) {
      throw invalidArgument("Remote Desktop viewer display dimensions are invalid.");
    }
    return this.#changeViewerDisplay(connection, identity, input, signal,
      remoteDesktopCommand("setRemoteDesktopViewerDisplay",
        create(contract.DevicePeerSetRemoteDesktopViewerDisplayActionSchema, input), "side_effect"), false);
  }

  async restoreViewerDisplay(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly controlGeneration: bigint; readonly control?: boolean },
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopViewerDisplayResult> {
    return this.#changeViewerDisplay(connection, identity, input, signal,
      remoteDesktopCommand("restoreRemoteDesktopViewerDisplay",
        create(contract.DevicePeerRestoreRemoteDesktopViewerDisplayActionSchema, input), "side_effect"), true);
  }

  async #changeViewerDisplay(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: { readonly leaseId: string; readonly controlGeneration: bigint; readonly control?: boolean },
    signal: AbortSignal,
    command: contract.DevicePeerCommand,
    restore: boolean
  ): Promise<contract.RemoteDesktopViewerDisplayResult> {
    const state = this.#requireControlLease(connection, identity, input.leaseId,
      input.controlGeneration, contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
    const authority = this.#capture(connection, identity);
    state.displayModePending = true;
    clearTimeout(state.timer);
    state.displayRevision += 1;
    const revision = state.displayRevision;
    this.#stopPresentationPolling(state);
    let outcomeUnknown = false;
    try {
      const value = await this.#dispatch<contract.RemoteDesktopViewerDisplayResult>(authority,
        command, signal, "remoteDesktopViewerDisplay", "joko.v1.RemoteDesktopViewerDisplayResult");
      this.#revalidateLeaseCompletion(state, connection, identity, authority);
      if (!state.controlling || state.controlGeneration !== input.controlGeneration
        || state.displayRevision !== revision) throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
      if (value.lease === undefined) throw invalidTargetResponse();
      validateLease(value.lease);
      if (value.lease.leaseId !== state.leaseId || (!input.control && value.lease.controlling)
        || value.lease.controlGeneration <= input.controlGeneration
        || (restore && value.lease.display!.displayId !== state.sourceDisplayId)) throw invalidTargetResponse();
      state.captureDisplayId = value.lease.display!.displayId;
      state.viewerDisplayActive = !restore;
      this.#adoptControlState(state, create(contract.RemoteDesktopControlStateSchema, {
        controlling: value.lease.controlling, controlGeneration: value.lease.controlGeneration
      }));
      state.expiresAt = this.#now() + REMOTE_DESKTOP_LEASE_MS;
      return value;
    } catch (error) {
      outcomeUnknown = displayModeFailureRequiresRetirement(error);
      if (outcomeUnknown && this.#leases.get(state.leaseId) === state) {
        state.displayOutcomeUnknown = true;
        this.#scheduleDisplayRetirement(state);
      }
      this.#revalidateLeaseCompletion(state, connection, identity, authority);
      throw error;
    } finally {
      // An accepted write without an actual result cannot make old coordinates
      // reusable. Keep the same occurrence for explicit stop and target cleanup.
      if (!outcomeUnknown) this.#resumeDisplayLeaseTimer(state);
    }
  }

  async setHostMute(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopHostMuteRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopHostMuteResult> {
    if (typeof input.enabled !== "boolean") {
      throw invalidArgument("Remote Desktop host mute intent is required.");
    }
    const state = this.#requireControlLease(
      connection, identity, input.leaseId, input.controlGeneration,
      contract.RemoteDesktopFailureReason.HOST_MUTE_EXPIRED
    );
    const authority = this.#capture(connection, identity);
    const value = await this.#runControlBound(
      state, connection, identity, authority, input.controlGeneration,
      () => this.#dispatch<contract.RemoteDesktopHostMuteResult>(authority, remoteDesktopCommand(
        "setRemoteDesktopHostMute",
        create(contract.RemoteDesktopHostMuteRequestSchema, {
          leaseId: input.leaseId, controlGeneration: input.controlGeneration, enabled: input.enabled
        }),
        "side_effect"
      ), signal, "remoteDesktopHostMute", "joko.v1.RemoteDesktopHostMuteResult"),
      contract.RemoteDesktopFailureReason.HOST_MUTE_EXPIRED
    );
    if (typeof value.enabled !== "boolean" || value.enabled !== input.enabled) throw invalidTargetResponse();
    return value;
  }

  async performSystemAction(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopSystemActionRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopSystemActionResult> {
    const { leaseId, controlGeneration, action, settingsLink } = input;
    if (!contract.validRemoteDesktopSystemAction(action, settingsLink)) {
      throw invalidArgument("Remote Desktop system action is required.");
    }
    const state = this.#requireControlLease(connection, identity, leaseId, controlGeneration,
      contract.RemoteDesktopFailureReason.SYSTEM_ACTION_EXPIRED);
    const authority = this.#capture(connection, identity);
    const assertCurrent = (): void => {
      if (!state.controlling || state.controlGeneration !== controlGeneration) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.SYSTEM_ACTION_EXPIRED);
      }
    };
    try {
      if (settingsLink !== undefined) {
        const capabilities = await this.#runControlBound(state, connection, identity, authority, controlGeneration,
          () => this.#readCapabilities(authority, signal), contract.RemoteDesktopFailureReason.SYSTEM_ACTION_EXPIRED);
        if (!capabilities.settingsNodeId || capabilities.settingsNodeId !== contract.parseTaskSettingsLink(settingsLink)?.deviceId) {
          throw leaseFailure(contract.RemoteDesktopFailureReason.SYSTEM_ACTION_UNAVAILABLE);
        }
      }
      const value = await this.#runControlBound(
        state, connection, identity, authority, controlGeneration,
        () => this.#dispatch<contract.RemoteDesktopSystemActionResult>(authority, remoteDesktopCommand(
          "performRemoteDesktopSystemAction",
          create(contract.RemoteDesktopSystemActionRequestSchema, { leaseId, controlGeneration, action, settingsLink }),
          "side_effect"
        ), signal, "remoteDesktopSystemAction", "joko.v1.RemoteDesktopSystemActionResult"),
        contract.RemoteDesktopFailureReason.SYSTEM_ACTION_EXPIRED
      );
      if (value.action !== action || value.settingsLink !== settingsLink) throw invalidTargetResponse();
      return value;
    } catch (error) {
      assertCurrent();
      throw error;
    }
  }

  async setPrivacyScreen(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopPrivacyScreenRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopPrivacyScreenResult> {
    if (typeof input.enabled !== "boolean" || typeof input.lockOnExit !== "boolean") {
      throw invalidArgument("Remote Desktop privacy screen intent is required.");
    }
    const state = this.#requireControlLease(
      connection, identity, input.leaseId, input.controlGeneration,
      contract.RemoteDesktopFailureReason.PRIVACY_EXPIRED
    );
    const authority = this.#capture(connection, identity);
    const revision = ++state.privacyRevision;
    const assertCurrent = (): void => {
      if (!state.controlling || state.controlGeneration !== input.controlGeneration || state.privacyRevision !== revision) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.PRIVACY_EXPIRED);
      }
    };
    try {
      const value = await this.#runControlBound(
        state, connection, identity, authority, input.controlGeneration,
        () => this.#dispatch<contract.RemoteDesktopPrivacyScreenResult>(authority, remoteDesktopCommand(
          "setRemoteDesktopPrivacyScreen",
          create(contract.RemoteDesktopPrivacyScreenRequestSchema, {
            leaseId: input.leaseId, controlGeneration: input.controlGeneration,
            enabled: input.enabled, lockOnExit: input.lockOnExit
          }),
          "side_effect"
        ), signal, "remoteDesktopPrivacyScreen", "joko.v1.RemoteDesktopPrivacyScreenResult"),
        contract.RemoteDesktopFailureReason.PRIVACY_EXPIRED
      );
      assertCurrent();
      if (typeof value.enabled !== "boolean" || value.enabled !== input.enabled) throw invalidTargetResponse();
      return value;
    } catch (error) {
      assertCurrent();
      throw error;
    }
  }

  async setClipboardSync(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopClipboardSyncRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopClipboardSyncResult> {
    if (typeof input.enabled !== "boolean") throw invalidArgument("Remote Desktop clipboard sync selection is invalid.");
    const state = this.#requireControlLease(connection, identity, input.leaseId, input.controlGeneration);
    const authority = this.#capture(connection, identity);
    this.#resetClipboardSync(state);
    const revision = state.clipboardSyncRevision;
    const value = await this.#runControlBound(state, connection, identity, authority, input.controlGeneration, () =>
      this.#dispatch<contract.RemoteDesktopClipboardSyncResult>(authority, remoteDesktopCommand(
        "setRemoteDesktopClipboardSync", create(contract.RemoteDesktopClipboardSyncRequestSchema, {
          leaseId: input.leaseId, controlGeneration: input.controlGeneration, enabled: input.enabled
        }), "side_effect"
      ), signal, "remoteDesktopClipboardSync", "joko.v1.RemoteDesktopClipboardSyncResult"));
    if (state.clipboardSyncRevision !== revision) throw leaseFailure(contract.RemoteDesktopFailureReason.CLIPBOARD_EXPIRED);
    if (typeof value.enabled !== "boolean" || value.enabled !== input.enabled ||
      typeof value.syncGeneration !== "bigint" || value.syncGeneration < state.clipboardSyncGeneration ||
      value.syncGeneration < (input.enabled ? 1n : 0n) || value.syncGeneration > 18_446_744_073_709_551_615n) {
      throw invalidTargetResponse();
    }
    state.clipboardSync = value.enabled;
    state.clipboardSyncGeneration = value.syncGeneration;
    return value;
  }

  async getClipboardVersion(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopClipboardVersionRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopClipboardVersionResult> {
    const state = this.#requireControlLease(connection, identity, input.leaseId, input.controlGeneration);
    this.#checkClipboardSync(state, input.syncGeneration);
    const revision = state.clipboardSyncRevision, authority = this.#capture(connection, identity);
    const value = await this.#runClipboardSyncBound(state, connection, identity, authority,
      input.controlGeneration, input.syncGeneration, revision, () =>
        this.#dispatch<contract.RemoteDesktopClipboardVersionResult>(authority, remoteDesktopCommand(
          "getRemoteDesktopClipboardVersion", create(contract.RemoteDesktopClipboardVersionRequestSchema, {
            leaseId: input.leaseId, controlGeneration: input.controlGeneration, syncGeneration: input.syncGeneration
          }), "read_only"
        ), signal, "remoteDesktopClipboardVersion", "joko.v1.RemoteDesktopClipboardVersionResult"));
    if (!isClipboardVersion(value.version)) throw invalidTargetResponse();
    return value;
  }

  async transferClipboardText(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopClipboardTextRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopClipboardTextResult> {
    const state = this.#requireControlLease(
      connection,
      identity,
      input.leaseId,
      input.controlGeneration
    );
    validateClipboardTextRequest(input);
    const authority = this.#capture(connection, identity);
    const value = await this.#runControlBound(
      state,
      connection,
      identity,
      authority,
      input.controlGeneration,
      () => this.#dispatch<contract.RemoteDesktopClipboardTextResult>(authority, remoteDesktopCommand(
        "transferRemoteDesktopClipboardText",
        create(contract.RemoteDesktopClipboardTextRequestSchema, {
          leaseId: input.leaseId,
          controlGeneration: input.controlGeneration,
          action: input.action
        }),
        "side_effect"
      ), signal, "remoteDesktopClipboardText", "joko.v1.RemoteDesktopClipboardTextResult")
    );
    validateClipboardTextResult(input, value);
    return value;
  }

  async transferClipboardContent(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    input: contract.RemoteDesktopClipboardContentRequest,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopClipboardContentResult> {
    const state = this.#requireControlLease(
      connection,
      identity,
      input.leaseId,
      input.controlGeneration
    );
    validateClipboardContentRequest(input);
    if (input.sync) this.#checkClipboardSync(state, input.syncGeneration);
    const revision = state.clipboardSyncRevision;
    const authority = this.#capture(connection, identity);
    const operation = () => this.#dispatch<contract.RemoteDesktopClipboardContentResult>(authority, remoteDesktopCommand(
      "transferRemoteDesktopClipboardContent",
      create(contract.RemoteDesktopClipboardContentRequestSchema, {
        leaseId: input.leaseId, controlGeneration: input.controlGeneration, action: input.action,
        sync: input.sync, syncGeneration: input.syncGeneration, inline: input.inline,
        ...(input.version === undefined ? {} : { version: input.version })
      }), "side_effect"
    ), signal, "remoteDesktopClipboardContent", "joko.v1.RemoteDesktopClipboardContentResult");
    const value = input.sync ? await this.#runClipboardSyncBound(state, connection, identity, authority,
      input.controlGeneration, input.syncGeneration, revision, operation) : await this.#runControlBound(
      state,
      connection,
      identity,
      authority,
      input.controlGeneration,
      operation
    );
    validateClipboardContentResult(input, value);
    return value;
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#closed = true;
      for (const cancellation of this.#exitAborts) cancellation.abort();
      const states = [...this.#leases.values()];
      const credentials = [...this.#credentialHandles.values()];
      for (const state of states) this.#forget(state);
      this.#expiredResumes.clear();
      for (const stop of this.#revocationSubscriptions.values()) stop();
      this.#revocationSubscriptions.clear();
      await Promise.allSettled([...states.map((state) => this.#bestEffortStop(state)),
        ...credentials.map((state) => this.#retireCredentialHandle(state))]);
      await this.#iceConfiguration.close?.();
      await this.#udpMapping?.close();
    })();
    return this.#closePromise;
  }

  #capture(connection: ConnectionRecord, identity: DevicePeerSelectionIdentity): DevicePeerAuthority {
    this.#assertOpen();
    return this.#owner.capture(connection, identity, ["remote_desktop"]);
  }

  #requireLease(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    leaseId: string
  ): RemoteDesktopLeaseState {
    this.#assertOpen();
    validateIdentifier(leaseId, "lease_id");
    const state = this.#leases.get(leaseId);
    if (state === undefined) throw leaseFailure(contract.RemoteDesktopFailureReason.STOPPED);
    if (!state.displayModePending && state.expiresAt <= this.#now()) {
      this.#rememberExpiredResume(state);
      this.#forget(state);
      void this.#bestEffortStop(state);
      throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
    }
    if (state.controllerConnectionId !== connection.id || state.controllerDeviceId !== connection.deviceId) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "permission_denied");
    }
    if (!sameIdentity(state.identity, identity)) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted");
    }
    state.connection = connection;
    return state;
  }

  #requireControlLease(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    leaseId: string,
    controlGeneration: bigint,
    staleReason = contract.RemoteDesktopFailureReason.CLIPBOARD_EXPIRED
  ): RemoteDesktopLeaseState {
    if (controlGeneration < 1n) {
      throw invalidArgument("Remote Desktop control generation is required.");
    }
    const state = this.#requireLease(connection, identity, leaseId);
    if (state.displayModePending) throw leaseFailure(contract.RemoteDesktopFailureReason.DISPLAY_BUSY);
    if (!state.controlling) throw leaseFailure(contract.RemoteDesktopFailureReason.VIEW_ONLY);
    if (state.controlGeneration !== controlGeneration) {
      throw leaseFailure(staleReason);
    }
    return state;
  }

  #requireResumeState(
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    displayId: string
  ): RemoteDesktopLeaseState {
    const state = [...this.#leases.values()].find((candidate) =>
      candidate.controllerConnectionId === connection.id
      && candidate.controllerDeviceId === connection.deviceId
      && candidate.sourceDisplayId === displayId
      && sameIdentity(candidate.identity, identity));
    if (state === undefined) {
      const expired = this.#expiredResumes.get(identity.targetDeviceId);
      if (expired !== undefined
        && expired.controllerConnectionId === connection.id
        && expired.controllerDeviceId === connection.deviceId
        && expired.displayId === displayId
        && sameIdentity(expired.identity, identity)) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
      }
      throw leaseFailure(contract.RemoteDesktopFailureReason.STOPPED);
    }
    return this.#requireLease(connection, identity, state.leaseId);
  }

  #leaseTimer(state: RemoteDesktopLeaseState): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.#leases.get(state.leaseId) !== state) return;
      if (state.expiresAt > this.#now()) {
        state.timer = this.#leaseTimer(state);
        return;
      }
      this.#rememberExpiredResume(state);
      this.#forget(state);
      void this.#bestEffortStop(state);
    }, Math.max(1, state.expiresAt - this.#now()));
    timer.unref?.();
    return timer;
  }

  #resumeDisplayLeaseTimer(state: RemoteDesktopLeaseState): void {
    state.displayModePending = false;
    if (this.#leases.get(state.leaseId) === state) {
      clearTimeout(state.timer);
      state.timer = this.#leaseTimer(state);
    }
  }

  #scheduleDisplayRetirement(state: RemoteDesktopLeaseState): void {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { void this.#retireUncertainDisplay(state); }, REMOTE_DESKTOP_LEASE_MS);
    state.timer.unref?.();
  }

  async #retireUncertainDisplay(state: RemoteDesktopLeaseState): Promise<void> {
    if (this.#leases.get(state.leaseId) !== state) return;
    if (state.displayStopPending) { this.#scheduleDisplayRetirement(state); return; }
    state.displayStopPending = true;
    try {
      await state.stopCapturedLease(state.leaseId, AbortSignal.timeout(2_000));
      this.#forget(state);
    } catch {
      if (this.#leases.get(state.leaseId) === state) this.#scheduleDisplayRetirement(state);
    } finally { state.displayStopPending = false; }
  }

  #forget(state: RemoteDesktopLeaseState): void {
    if (this.#leases.get(state.leaseId) !== state) return;
    this.#leases.delete(state.leaseId);
    state.mediaAbort.abort();
    state.mediaAttempt?.abort.abort();
    void this.#udpMapping?.releaseLease(state.leaseId).catch(() => undefined);
    void this.#iceConfiguration.releaseConfiguration?.(state.leaseId).catch(() => undefined);
    this.#stopPresentationPolling(state);
    clearTimeout(state.timer);
    state.routeSubscription?.dispose();
    state.routeSubscription = undefined;
    if (![...this.#leases.values()].some((candidate) =>
      candidate.controllerConnectionId === state.controllerConnectionId)) {
      this.#revocationSubscriptions.get(state.controllerConnectionId)?.();
      this.#revocationSubscriptions.delete(state.controllerConnectionId);
    }
  }

  #beginMediaAttempt(state: RemoteDesktopLeaseState, id: string): NonNullable<RemoteDesktopLeaseState["mediaAttempt"]> {
    if (state.mediaAttempt?.id === id) return state.mediaAttempt;
    state.mediaAttempt?.abort.abort();
    const attempt = { id, hostConnectionId: this.#owner.localDesktopRouteConnectionId?.(state.identity) ?? "", abort: new AbortController() }; state.mediaAttempt = attempt; return attempt;
  }

  #mediaUdpInput(state: RemoteDesktopLeaseState, connection: ConnectionRecord, identity: DevicePeerSelectionIdentity,
    authority: DevicePeerAuthority, attempt: NonNullable<RemoteDesktopLeaseState["mediaAttempt"]>, signal: AbortSignal): MediaUdpInput {
    return { controllerConnectionId: connection.id, hostConnectionId: attempt.hostConnectionId, identity, leaseId: state.leaseId, attemptId: attempt.id, signal,
      lifetimeSignal: AbortSignal.any([state.mediaAbort.signal, attempt.abort.signal]),
      assertCurrent: () => { this.#revalidateLeaseCompletion(state, connection, identity, authority);
        if (state.mediaAttempt !== attempt || attempt.abort.signal.aborted) throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted"); } };
  }

  #stopPresentationPolling(state: RemoteDesktopLeaseState): void {
    state.presentation = false;
    state.presentationEpoch += 1;
    if (state.presentationTimer !== undefined) clearTimeout(state.presentationTimer);
    state.presentationTimer = undefined;
    state.presentationAbort?.abort();
    state.presentationAbort = undefined;
  }

  #schedulePresentationProbe(state: RemoteDesktopLeaseState, epoch: number): void {
    if (this.#leases.get(state.leaseId) !== state || !state.presentation
      || state.presentationEpoch !== epoch) return;
    const timer = setTimeout(() => {
      if (state.presentationTimer === timer) state.presentationTimer = undefined;
      void this.#pollPresentation(state, epoch);
    }, REMOTE_DESKTOP_PRESENTATION_PROBE_MS);
    timer.unref?.();
    state.presentationTimer = timer;
  }

  async #pollPresentation(state: RemoteDesktopLeaseState, epoch: number): Promise<void> {
    if (this.#leases.get(state.leaseId) !== state || !state.presentation
      || state.presentationEpoch !== epoch) return;
    const abort = new AbortController();
    state.presentationAbort = abort;
    try {
      const proof = await this.#probePresentation(
        state,
        state.cleanupAuthority,
        AbortSignal.any([abort.signal, AbortSignal.timeout(REMOTE_DESKTOP_PRESENTATION_PROBE_TIMEOUT_MS)])
      );
      if (this.#leases.get(state.leaseId) !== state || !state.presentation
        || state.presentationEpoch !== epoch) return;
      if (proof.proofSequence < state.presentationProofSequence) throw invalidTargetResponse();
      if (proof.proofSequence > state.presentationProofSequence) {
        state.presentationProofSequence = proof.proofSequence;
        state.expiresAt = this.#now() + REMOTE_DESKTOP_LEASE_MS;
        clearTimeout(state.timer);
        state.timer = this.#leaseTimer(state);
      }
      this.#schedulePresentationProbe(state, epoch);
    } catch (error) {
      if (this.#leases.get(state.leaseId) === state && state.presentation
        && state.presentationEpoch === epoch) {
        if (presentationProbeRequiresRetirement(error)) this.#retireAfterPresentationFailure(state);
        else this.#schedulePresentationProbe(state, epoch);
      }
    } finally {
      if (state.presentationAbort === abort) state.presentationAbort = undefined;
    }
  }

  async #probePresentation(
    state: RemoteDesktopLeaseState,
    authority: DevicePeerAuthority,
    signal: AbortSignal
  ): Promise<contract.RemoteDesktopPresentationProof> {
    const proof = await this.#runLeaseBound(state, state.connection, state.identity, authority, () =>
      this.#dispatch<contract.RemoteDesktopPresentationProof>(authority, remoteDesktopCommand(
        "probeRemoteDesktopPresentation",
        create(contract.DevicePeerProbeRemoteDesktopPresentationActionSchema, { leaseId: state.leaseId }),
        "read_only"
      ), signal, "remoteDesktopPresentationProof", "joko.v1.RemoteDesktopPresentationProof"));
    if (proof.leaseId !== state.leaseId || proof.proofSequence < 0n) throw invalidTargetResponse();
    return proof;
  }

  #retireAfterPresentationFailure(state: RemoteDesktopLeaseState): void {
    if (this.#leases.get(state.leaseId) !== state) return;
    this.#forget(state);
    void this.#bestEffortStop(state);
  }

  #ensureRevocationSubscription(connectionId: string): void {
    if (this.#revocationSubscriptions.has(connectionId)) return;
    const stop = this.#onRevoked(connectionId, () => {
      const revoked: RemoteDesktopLeaseState[] = [];
      for (const state of [...this.#leases.values()]) {
        if (state.controllerConnectionId !== connectionId) continue;
        revoked.push(state);
        this.#forget(state);
      }
      for (const state of revoked) void this.#bestEffortStop(state);
    });
    this.#revocationSubscriptions.set(connectionId, stop);
  }

  #rememberExpiredResume(state: RemoteDesktopLeaseState): void {
    this.#expiredResumes.set(state.identity.targetDeviceId, Object.freeze({
      displayId: state.sourceDisplayId,
      controllerConnectionId: state.controllerConnectionId,
      controllerDeviceId: state.controllerDeviceId,
      identity: Object.freeze({ ...state.identity })
    }));
  }

  #beginStart(targetDeviceId: string): {
    readonly fence: RemoteDesktopStartFence;
    readonly generation: number;
  } {
    let fence = this.#startFences.get(targetDeviceId);
    if (fence === undefined) {
      fence = { nextGeneration: 0, latestAcceptedGeneration: 0, pending: 0 };
      this.#startFences.set(targetDeviceId, fence);
    }
    fence.pending += 1;
    fence.nextGeneration += 1;
    return { fence, generation: fence.nextGeneration };
  }

  #acceptStart(start: { readonly fence: RemoteDesktopStartFence; readonly generation: number }): boolean {
    if (start.generation < start.fence.latestAcceptedGeneration) return false;
    start.fence.latestAcceptedGeneration = start.generation;
    return true;
  }

  #endStart(targetDeviceId: string, fence: RemoteDesktopStartFence): void {
    fence.pending -= 1;
    if (fence.pending === 0 && this.#startFences.get(targetDeviceId) === fence) {
      this.#startFences.delete(targetDeviceId);
    }
  }

  async #bestEffortStop(state: RemoteDesktopLeaseState): Promise<void> {
    await this.#bestEffortStopLease(state.stopCapturedLease, state.leaseId);
  }

  async #bestEffortStopLease(stopCapturedLease: RemoteDesktopLeaseState["stopCapturedLease"], leaseId: string): Promise<void> {
    try {
      await stopCapturedLease(leaseId, AbortSignal.timeout(2_000));
    } catch {
      // Target leases expire independently after the same bounded lifetime.
    }
  }

  async #runLeaseBound<T>(
    state: RemoteDesktopLeaseState,
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    authority: DevicePeerAuthority,
    operation: () => Promise<T>
  ): Promise<T> {
    if (state.displayModePending) throw leaseFailure(contract.RemoteDesktopFailureReason.DISPLAY_BUSY);
    const displayRevision = state.displayRevision;
    const checkGeometry = (): void => {
      if (state.displayModePending || state.displayRevision !== displayRevision) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
      }
    };
    let value: T;
    try {
      value = await operation();
    } catch (error) {
      this.#revalidateLeaseCompletion(state, connection, identity, authority);
      checkGeometry();
      throw error;
    }
    this.#revalidateLeaseCompletion(state, connection, identity, authority);
    checkGeometry();
    return value;
  }

  async #runControlBound<T>(
    state: RemoteDesktopLeaseState,
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    authority: DevicePeerAuthority,
    controlGeneration: bigint,
    operation: () => Promise<T>,
    staleReason = contract.RemoteDesktopFailureReason.CLIPBOARD_EXPIRED
  ): Promise<T> {
    const value = await this.#runLeaseBound(state, connection, identity, authority, operation);
    if (!state.controlling || state.controlGeneration !== controlGeneration) {
      throw leaseFailure(staleReason);
    }
    return value;
  }

  #adoptControlState(
    state: RemoteDesktopLeaseState,
    value: contract.RemoteDesktopControlState
  ): contract.RemoteDesktopControlState {
    validateControlState(value);
    if (value.controlGeneration === state.controlGeneration && value.controlling !== state.controlling) {
      throw invalidTargetResponse();
    }
    if (value.controlGeneration > state.controlGeneration) {
      this.#resetClipboardSync(state);
      state.privacyRevision += 1;
      state.controlling = value.controlling;
      state.controlGeneration = value.controlGeneration;
    }
    return create(contract.RemoteDesktopControlStateSchema, {
      controlling: state.controlling,
      controlGeneration: state.controlGeneration
    });
  }

  #resetClipboardSync(state: RemoteDesktopLeaseState): void {
    state.clipboardSync = false;
    state.clipboardSyncRevision += 1;
  }

  #checkClipboardSync(state: RemoteDesktopLeaseState, generation: bigint): void {
    if (typeof generation !== "bigint" || generation < 1n) {
      throw invalidArgument("Remote Desktop clipboard sync generation is required.");
    }
    if (!state.clipboardSync || state.clipboardSyncGeneration !== generation) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.CLIPBOARD_EXPIRED);
    }
  }

  async #runClipboardSyncBound<T>(
    state: RemoteDesktopLeaseState,
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    authority: DevicePeerAuthority,
    controlGeneration: bigint,
    syncGeneration: bigint,
    revision: number,
    operation: () => Promise<T>
  ): Promise<T> {
    const check = (): void => {
      if (!state.controlling || state.controlGeneration !== controlGeneration || state.clipboardSyncRevision !== revision) {
        throw leaseFailure(contract.RemoteDesktopFailureReason.CLIPBOARD_EXPIRED);
      }
      this.#checkClipboardSync(state, syncGeneration);
    };
    try {
      const value = await this.#runControlBound(state, connection, identity, authority, controlGeneration, operation);
      check(); return value;
    } catch (error) { check(); throw error; }
  }

  #revalidateLeaseCompletion(
    state: RemoteDesktopLeaseState,
    connection: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    authority: DevicePeerAuthority
  ): void {
    this.#assertOpen();
    if (!state.displayModePending && state.expiresAt <= this.#now()) {
      if (this.#leases.get(state.leaseId) === state) {
        this.#rememberExpiredResume(state);
        this.#forget(state);
        void this.#bestEffortStop(state);
      }
      throw leaseFailure(contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
    }
    if (this.#leases.get(state.leaseId) !== state) {
      throw leaseFailure(contract.RemoteDesktopFailureReason.STOPPED);
    }
    if (state.controllerConnectionId !== connection.id || state.controllerDeviceId !== connection.deviceId) {
      this.#forget(state);
      void this.#bestEffortStop(state);
      throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "permission_denied");
    }
    if (!sameIdentity(state.identity, identity)) {
      this.#forget(state);
      void this.#bestEffortStop(state);
      throw leaseFailure(contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED, "aborted");
    }
    try {
      authority.assertCurrent(["remote_desktop"]);
    } catch (error) {
      this.#forget(state);
      void this.#bestEffortStop(state);
      throw error;
    }
    state.connection = connection;
  }

  #routeClosed(state: RemoteDesktopLeaseState, event: DevicePeerMultiplexEvent): void {
    if (event.kind !== "route_closed"
      || event.targetDeviceId !== state.identity.targetDeviceId
      || event.routeGeneration !== state.identity.routeGeneration
      || this.#leases.get(state.leaseId) !== state) return;
    this.#forget(state);
    void this.#bestEffortStop(state);
  }

  async #dispatch<T>(
    authority: DevicePeerAuthority,
    command: contract.DevicePeerCommand,
    signal: AbortSignal,
    expectedCase: contract.DevicePeerAgentResult["payload"]["case"],
    expectedTypeName: string
  ): Promise<T> {
    const action = command.action.case;
    if (action === undefined) throw invalidArgument("Remote Desktop command action is required.");
    const response = await this.#owner.dispatch(authority, {
      capability: "remote_desktop",
      effectKind: command.effect === contract.DevicePeerEffectKind.READ_ONLY ? "read_only" : "side_effect",
      action,
      payload: command,
      signal
    });
    return responseValue<T>(response, expectedCase, expectedTypeName);
  }

  #assertOpen(): void {
    if (this.#closed) throw new RemoteDesktopCoordinatorError("unavailable", "Remote Desktop is shutting down.");
  }
}

class PublicStunRemoteDesktopIceConfiguration implements RemoteDesktopIceConfigurationProvider {
  constructor(private readonly now: () => number) {}

  getConfiguration(): Promise<readonly contract.RemoteDesktopIceServer[]> {
    return Promise.resolve(publicRemoteDesktopIceConfiguration(this.now()));
  }
}

type RemoteDesktopActionCase = Extract<
  contract.DevicePeerCommand["action"],
  { case: `getRemoteDesktop${string}` | `showRemoteDesktop${string}` | `startRemoteDesktop` | `heartbeatRemoteDesktop`
    | `stopRemoteDesktop` | `setRemoteDesktopControl` | `sendRemoteDesktopInput`
    | `setRemoteDesktopPresentation` | `probeRemoteDesktopPresentation`
    | `createRemoteDesktopOffer` | `exchangeRemoteDesktopIce`
    | `transferRemoteDesktopClipboardText` | `transferRemoteDesktopClipboardContent`
    | `listRemoteDesktopDisplayModes` | `setRemoteDesktopDisplayMode` | `setRemoteDesktopHostMute`
    | `setRemoteDesktopViewerDisplay` | `restoreRemoteDesktopViewerDisplay`
    | `setRemoteDesktopClipboardSync` | `setRemoteDesktopPrivacyScreen` | `requestRemoteDesktopCredentials` | `requestRemoteDesktopConsent`
    | `performRemoteDesktopSystemAction` }
>["case"];

function remoteDesktopCommand<TCase extends RemoteDesktopActionCase>(
  action: TCase,
  value: Extract<contract.DevicePeerCommand["action"], { case: TCase }>["value"],
  effect: "read_only" | "side_effect"
): contract.DevicePeerCommand {
  return create(contract.DevicePeerCommandSchema, {
    capability: contract.DevicePeerCapabilityKind.REMOTE_DESKTOP,
    effect: effect === "read_only"
      ? contract.DevicePeerEffectKind.READ_ONLY
      : contract.DevicePeerEffectKind.SIDE_EFFECT,
    action: { case: action, value } as contract.DevicePeerCommand["action"]
  });
}

function responseValue<T>(
  response: DevicePeerResponseFrame,
  expectedCase: contract.DevicePeerAgentResult["payload"]["case"],
  expectedTypeName: string
): T {
  switch (response.outcome) {
    case "completed": {
      const payload = response.value as { readonly case?: unknown; readonly value?: unknown } | undefined;
      const value = payload?.value as { readonly $typeName?: unknown } | undefined;
      if (payload?.case !== expectedCase || value?.$typeName !== expectedTypeName) throw invalidTargetResponse();
      return value as T;
    }
    case "aborted":
      throw new RemoteDesktopDispatchAbortedError("cancelled", "Remote Desktop request was cancelled.");
    case "outcome_unknown": {
      const received = remoteDesktopFailureDetail(response.failure);
      const clipboard = expectedCase === "remoteDesktopClipboardContent" || expectedCase === "remoteDesktopClipboardText";
      const detail = clipboard && (received === undefined || received.reason === contract.RemoteDesktopFailureReason.CLIPBOARD_UNAVAILABLE)
        ? create(contract.RemoteDesktopFailureSchema, {
          reason: contract.RemoteDesktopFailureReason.CLIPBOARD_UNAVAILABLE, retryable: false
        }) : received;
      throw new RemoteDesktopOutcomeUnknownError(
        "aborted",
        "Remote Desktop request outcome is unknown.",
        detail
      );
    }
    case "failed": {
      const detail = remoteDesktopFailureDetail(response.failure);
      if (detail !== undefined) throw remoteDesktopTargetFailure(detail);
      throw genericTargetFailure(response.errorCode);
    }
  }
}

function remoteDesktopFailureDetail(value: unknown): contract.RemoteDesktopFailure | undefined {
  if (typeof value !== "object" || value === null
    || (value as { readonly $typeName?: unknown }).$typeName !== "joko.v1.DevicePeerFailure") return undefined;
  const detail = (value as contract.DevicePeerFailure).remoteDesktop;
  return detail?.$typeName === "joko.v1.RemoteDesktopFailure" ? detail : undefined;
}

function remoteDesktopTargetFailure(detail: contract.RemoteDesktopFailure): RemoteDesktopCoordinatorError {
  const code: RemoteDesktopCoordinatorErrorCode = detail.reason === contract.RemoteDesktopFailureReason.DISPLAY_MISSING
    || detail.reason === contract.RemoteDesktopFailureReason.DISPLAY_MODE_MISSING
    ? "not_found"
    : detail.reason === contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED
      ? "aborted"
      : detail.reason === contract.RemoteDesktopFailureReason.UNSUPPORTED
        || detail.reason === contract.RemoteDesktopFailureReason.DISPLAY_MODES_UNAVAILABLE
        ? "unimplemented"
        : detail.reason === contract.RemoteDesktopFailureReason.VIDEO_TIMEOUT
          || detail.reason === contract.RemoteDesktopFailureReason.AUDIO_UNAVAILABLE
          || detail.reason === contract.RemoteDesktopFailureReason.HOST_MUTE_UNAVAILABLE
          || detail.reason === contract.RemoteDesktopFailureReason.LOCK_UNAVAILABLE
          || detail.reason === contract.RemoteDesktopFailureReason.SYSTEM_ACTION_UNAVAILABLE
          ? "unavailable"
          : "failed_precondition";
  return new RemoteDesktopCoordinatorError(code, "Remote Desktop host rejected the request.", detail);
}

function genericTargetFailure(errorCode: string): RemoteDesktopCoordinatorError {
  const code: RemoteDesktopCoordinatorErrorCode = errorCode === "invalid_request" ? "invalid_argument"
    : errorCode === "not_found" ? "not_found"
      : errorCode === "permission_denied" ? "permission_denied"
        : errorCode === "cancelled" ? "cancelled"
          : errorCode === "timeout" || errorCode === "unavailable" ? "unavailable"
            : errorCode === "internal" ? "internal" : "failed_precondition";
  return new RemoteDesktopCoordinatorError(code, `Remote Desktop host request failed (${errorCode}).`);
}

function validateCapabilities(value: contract.RemoteDesktopCapabilities): void {
  if (value.protocolVersion !== 1 || !/^(?:darwin|linux|win32)$/u.test(value.platform)
    || value.displays.length > MAXIMUM_DISPLAYS || value.permissions === undefined
    || typeof value.clipboardText !== "boolean" || typeof value.clipboardContent !== "boolean"
    || typeof value.videoSettings !== "boolean" || typeof value.systemAudio !== "boolean"
    || typeof value.backgroundViewing !== "boolean" || typeof value.displayModes !== "boolean"
    || typeof value.cursorOverlay !== "boolean" || typeof value.hostMute !== "boolean"
    || typeof value.lockOnExit !== "boolean" || typeof value.clipboardSync !== "boolean"
    || (value.hostIdle && !value.lockOnExit) || (value.privacyOnExit && !value.hostIdle)
    || (value.extendedKeys && !value.canControl)
    || !contract.validRemoteSettingsCapability(value)
    || typeof value.privacyScreen !== "boolean" || typeof value.nativeCredentials !== "boolean"
    || typeof value.resolutionRestore !== "boolean"
    || typeof value.viewerDisplay !== "boolean" || typeof value.viewerDisplayRestore !== "boolean"
    || typeof value.workspaceNavigation !== "boolean" || typeof value.systemMenu !== "boolean"
    || typeof value.clipboardInline !== "boolean" || (value.clipboardSync && !value.clipboardContent)
    || (value.clipboardInline && !value.clipboardSync)) {
    throw invalidTargetResponse();
  }
  if ((value.platform !== "darwin" && value.platform !== "linux" && value.displayModes)
    || (value.platform !== "linux" && (value.viewerDisplay || value.viewerDisplayRestore))
    || (value.viewerDisplayRestore && !value.viewerDisplay)
    || ((value.workspaceNavigation || value.systemMenu) && (value.platform !== "linux" || value.canControl !== true))
    || (value.systemMenu && !value.workspaceNavigation)) {
    throw invalidTargetResponse();
  }
  for (const display of value.displays) validateDisplay(display);
  validatePermissions(value.permissions);
}

function validatePermissions(value: contract.RemoteDesktopPermissions): void {
  validatePermission(value.screenRecording);
  validatePermission(value.accessibility);
}

function boundedCredentialText(value: string, maximum: number, ascii = false): boolean {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= maximum
    && (!ascii || /^[\x21-\x7e]+$/u.test(value));
}

function validateCredentialRequest(value: contract.RemoteDesktopCredentialRequest): void {
  switch (value.request.case) {
    case "prepare": return;
    case "open":
      if (boundedCredentialText(value.request.value.offer, MAXIMUM_CREDENTIAL_IDENTITY_BYTES, true)
        && (value.request.value.descriptor === undefined
          || boundedCredentialText(value.request.value.descriptor, MAXIMUM_CREDENTIAL_IDENTITY_BYTES))) return;
      break;
    case "exchange":
      if (CREDENTIAL_HANDLE_PATTERN.test(value.request.value.handle)
        && boundedCredentialText(value.request.value.ciphertext, MAXIMUM_CREDENTIAL_CIPHERTEXT_BYTES, true)) return;
      break;
  }
  throw invalidArgument("Remote Desktop credential envelope is invalid.");
}

function validateCredentialResult(
  request: contract.RemoteDesktopCredentialRequest, value: contract.RemoteDesktopCredentialResult
): void {
  switch (value.result.case) {
    case "prepared":
      if (request.request.case === "prepare"
        && boundedCredentialText(value.result.value.descriptor, MAXIMUM_CREDENTIAL_IDENTITY_BYTES)) return;
      break;
    case "opened":
      if (request.request.case === "open" && CREDENTIAL_HANDLE_PATTERN.test(value.result.value.handle)
        && boundedCredentialText(value.result.value.offer, MAXIMUM_CREDENTIAL_IDENTITY_BYTES, true)) return;
      break;
    case "exchanged":
      if (request.request.case === "exchange"
        && boundedCredentialText(value.result.value.ciphertext, MAXIMUM_CREDENTIAL_CIPHERTEXT_BYTES, true)) return;
      break;
    case "closed": if (request.request.case === "exchange") return; break;
  }
  throw invalidTargetResponse();
}

function validatePermission(value: contract.RemoteDesktopPermissionStatus): void {
  if (value !== contract.RemoteDesktopPermissionStatus.GRANTED
    && value !== contract.RemoteDesktopPermissionStatus.MISSING
    && value !== contract.RemoteDesktopPermissionStatus.UNKNOWN
    && value !== contract.RemoteDesktopPermissionStatus.NOT_REQUIRED) throw invalidTargetResponse();
}

function validateLease(value: contract.RemoteDesktopLease): void {
  validateIdentifier(value.leaseId, "lease_id");
  if (value.display === undefined || value.controlGeneration < 1n) throw invalidTargetResponse();
  validateDisplay(value.display);
}

function validateControlState(value: contract.RemoteDesktopControlState): void {
  if (typeof value.controlling !== "boolean" || value.controlGeneration < 1n) {
    throw invalidTargetResponse();
  }
}

function validateVideoSettings(value: contract.RemoteDesktopVideoSettings): void {
  if ((value.fps !== 30 && value.fps !== 60)
    || (value.quality !== contract.RemoteDesktopVideoQuality.AUTO
      && value.quality !== contract.RemoteDesktopVideoQuality.SAVER
      && value.quality !== contract.RemoteDesktopVideoQuality.HD)
    || typeof value.audio !== "boolean") {
    throw invalidArgument("Remote Desktop video settings are invalid.");
  }
}

function validateClipboardTextRequest(value: contract.RemoteDesktopClipboardTextRequest): void {
  validateIdentifier(value.leaseId, "lease_id");
  if (value.controlGeneration < 1n) throw invalidArgument("Remote Desktop control generation is required.");
  switch (value.action.case) {
    case "copy":
      return;
    case "paste":
      validateClipboardText(value.action.value.text);
      return;
    case undefined:
      throw invalidArgument("Remote Desktop clipboard text action is required.");
  }
}

function validateClipboardTextResult(
  request: contract.RemoteDesktopClipboardTextRequest,
  value: contract.RemoteDesktopClipboardTextResult
): void {
  if (request.action.case === "copy") {
    if (value.text === undefined) throw invalidTargetResponse();
    try { validateClipboardText(value.text); }
    catch { throw invalidTargetResponse(); }
    return;
  }
  if (value.text !== undefined) throw invalidTargetResponse();
}

function validateClipboardText(value: string): void {
  if (value.length < 1 || value.length > MAXIMUM_CLIPBOARD_TEXT_CHARACTERS || value.includes("\u0000")) {
    throw invalidArgument("Remote Desktop clipboard text is invalid.");
  }
}

function validateClipboardContentRequest(value: contract.RemoteDesktopClipboardContentRequest): void {
  validateIdentifier(value.leaseId, "lease_id");
  if (value.controlGeneration < 1n) throw invalidArgument("Remote Desktop control generation is required.");
  if (typeof value.sync !== "boolean" || typeof value.inline !== "boolean" || typeof value.syncGeneration !== "bigint") {
    throw invalidArgument("Remote Desktop clipboard sync request is invalid.");
  }
  if (value.sync) {
    if (value.syncGeneration < 1n) throw invalidArgument("Remote Desktop clipboard sync generation is required.");
    const versionRequired = value.action.case === "copy" || value.action.case === "begin" || value.action.case === "paste";
    if (versionRequired ? !isClipboardVersion(value.version) : value.version !== undefined) {
      throw invalidArgument("Remote Desktop clipboard expected version is invalid.");
    }
  } else if (value.syncGeneration !== 0n || value.version !== undefined || value.inline) {
    throw invalidArgument("Remote Desktop explicit clipboard request contains sync options.");
  }
  switch (value.action.case) {
    case "copy":
      return;
    case "begin":
      if (!Number.isInteger(value.action.value.length)
        || value.action.value.length < 1
        || value.action.value.length > CLIPBOARD_MAX_CHARACTERS) {
        throw invalidArgument("Remote Desktop clipboard length is invalid.");
      }
      return;
    case "read":
      validateIdentifier(value.action.value.transferId, "clipboard transfer_id");
      validateClipboardOffset(value.action.value.offset);
      return;
    case "write":
      validateIdentifier(value.action.value.transferId, "clipboard transfer_id");
      validateClipboardOffset(value.action.value.offset);
      if (value.action.value.data.length < 1
        || value.action.value.data.length > CLIPBOARD_CHUNK_CHARACTERS
        || value.action.value.data.includes("\u0000")
        || value.action.value.offset + value.action.value.data.length > CLIPBOARD_MAX_CHARACTERS) {
        throw invalidArgument("Remote Desktop clipboard chunk is invalid.");
      }
      return;
    case "commit":
    case "cancel":
      validateIdentifier(value.action.value.transferId, "clipboard transfer_id");
      return;
    case "paste":
      if (!value.sync || value.action.value.data.length < 1 || value.action.value.data.length > CLIPBOARD_CHUNK_CHARACTERS
        || value.action.value.data.includes("\u0000")) throw invalidArgument("Remote Desktop inline clipboard item is invalid.");
      return;
    case undefined:
      throw invalidArgument("Remote Desktop clipboard content action is required.");
  }
}

function validateClipboardOffset(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value >= CLIPBOARD_MAX_CHARACTERS) {
    throw invalidArgument("Remote Desktop clipboard offset is invalid.");
  }
}

function isClipboardVersion(value: unknown): value is string {
  return contract.isRemoteDesktopClipboardVersion(value);
}

function validateClipboardContentResult(
  request: contract.RemoteDesktopClipboardContentRequest,
  value: contract.RemoteDesktopClipboardContentResult
): void {
  const returnsVersion = request.sync && (request.action.case === "commit" || request.action.case === "paste");
  if (returnsVersion ? !isClipboardVersion(value.version) : value.version !== undefined) throw invalidTargetResponse();
  switch (request.action.case) {
    case "copy":
      if (value.length === undefined || !Number.isInteger(value.length)
        || value.length < 1 || value.length > CLIPBOARD_MAX_CHARACTERS) throw invalidTargetResponse();
      if (request.sync && request.inline && value.data !== undefined) {
        if (value.transferId !== undefined || value.length > CLIPBOARD_CHUNK_CHARACTERS
          || value.data.length !== value.length || value.data.includes("\u0000")) throw invalidTargetResponse();
        return;
      }
      if (value.transferId === undefined || value.data !== undefined) throw invalidTargetResponse();
      validateTargetIdentifier(value.transferId);
      return;
    case "begin":
      if (value.transferId === undefined || value.length !== undefined || value.data !== undefined) {
        throw invalidTargetResponse();
      }
      validateTargetIdentifier(value.transferId);
      return;
    case "read":
      if (value.transferId !== undefined || value.length !== undefined || value.data === undefined
        || value.data.length < 1 || value.data.length > CLIPBOARD_CHUNK_CHARACTERS
        || value.data.includes("\u0000")) throw invalidTargetResponse();
      return;
    case "write":
    case "commit":
    case "cancel":
    case "paste":
      if (value.transferId !== undefined || value.length !== undefined || value.data !== undefined) {
        throw invalidTargetResponse();
      }
      return;
    case undefined:
      throw invalidTargetResponse();
  }
}

function validateTargetIdentifier(value: string): void {
  if (value.length < 1 || value.length > MAXIMUM_IDENTIFIER_LENGTH
    || value.trim() !== value || hasControl(value)) throw invalidTargetResponse();
}

function validateDisplay(value: contract.RemoteDesktopDisplay): void {
  validateIdentifier(value.displayId, "display_id");
  validateDisplayText(value.name);
  if (!Number.isInteger(value.width) || !Number.isInteger(value.height)
    || value.width < 1 || value.height < 1
    || value.width > MAXIMUM_DISPLAY_EDGE || value.height > MAXIMUM_DISPLAY_EDGE) throw invalidTargetResponse();
}

function validateDisplayModeId(value: string): void {
  if (!/^[0-9]{1,10}$/u.test(value)) {
    throw invalidArgument("Remote Desktop display mode is invalid.");
  }
}

function validateDisplayModes(values: readonly contract.RemoteDesktopDisplayMode[]): void {
  if (values.length < 1 || values.length > MAXIMUM_DISPLAY_MODES) throw invalidTargetResponse();
  const ids = new Set<string>();
  let current = 0;
  for (const value of values) {
    if (!/^[0-9]{1,10}$/u.test(value.modeId)
      || !Number.isInteger(value.width) || value.width < 1 || value.width > MAXIMUM_DISPLAY_EDGE
      || !Number.isInteger(value.height) || value.height < 1 || value.height > MAXIMUM_DISPLAY_EDGE
      || typeof value.current !== "boolean" || typeof value.native !== "boolean"
      || ids.has(value.modeId)) throw invalidTargetResponse();
    ids.add(value.modeId);
    if (value.current) current += 1;
  }
  if (current !== 1) throw invalidTargetResponse();
}

function validateCursor(value: contract.RemoteDesktopCursor): void {
  if (typeof value.visible !== "boolean"
    || !Number.isFinite(value.x) || value.x < 0 || value.x > 1
    || !Number.isFinite(value.y) || value.y < 0 || value.y > 1
    || !Number.isFinite(value.width) || value.width <= 0 || value.width > MAXIMUM_CURSOR_EDGE
    || !Number.isFinite(value.height) || value.height <= 0 || value.height > MAXIMUM_CURSOR_EDGE
    || !Number.isFinite(value.hotX) || value.hotX < 0 || value.hotX > value.width
    || !Number.isFinite(value.hotY) || value.hotY < 0 || value.hotY > value.height
    || !isBoundedRemoteDesktopCursorPng(value.png)) {
    throw invalidTargetResponse();
  }
}

function validateInput(sequence: bigint, events: readonly contract.RemoteDesktopInputEvent[]): void {
  if (sequence < 1n || events.length < 1 || events.length > MAXIMUM_INPUT_EVENTS) {
    throw invalidArgument("Remote Desktop input sequence or event count is invalid.");
  }
  for (const input of events) {
    switch (input.event.case) {
      case "move":
        validateCoordinate(input.event.value.x);
        validateCoordinate(input.event.value.y);
        break;
      case "button":
        if (input.event.value.button !== contract.RemoteDesktopMouseButton.LEFT
          && input.event.value.button !== contract.RemoteDesktopMouseButton.MIDDLE
          && input.event.value.button !== contract.RemoteDesktopMouseButton.RIGHT) {
          throw invalidArgument("Remote Desktop mouse button is invalid.");
        }
        validateCoordinate(input.event.value.x);
        validateCoordinate(input.event.value.y);
        break;
      case "scroll":
        if (!Number.isFinite(input.event.value.deltaX) || !Number.isFinite(input.event.value.deltaY)
          || Math.abs(input.event.value.deltaX) > MAXIMUM_SCROLL_DELTA
          || Math.abs(input.event.value.deltaY) > MAXIMUM_SCROLL_DELTA) {
          throw invalidArgument("Remote Desktop scroll input is invalid.");
        }
        break;
      case "key":
        if (!REMOTE_DESKTOP_KEY_CODES.has(input.event.value.code)) {
          throw invalidArgument("Remote Desktop key input is not supported.");
        }
        break;
      case "text":
        if (input.event.value.text.length < 1 || input.event.value.text.length > MAXIMUM_TEXT_INPUT_LENGTH
          || input.event.value.text.includes("\u0000")) throw invalidArgument("Remote Desktop text input is invalid.");
        break;
      case "release":
        break;
      case undefined:
        throw invalidArgument("Remote Desktop input event is required.");
    }
  }
}

function validateCoordinate(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw invalidArgument("Remote Desktop pointer coordinate is invalid.");
  }
}

function validateAttemptId(value: string): void {
  if (!ATTEMPT_ID_PATTERN.test(value)) throw invalidArgument("Remote Desktop attempt_id is invalid.");
}

function validateSdp(value: string, field: string): void {
  if (value.length < 1 || value.includes("\u0000") || Buffer.byteLength(value, "utf8") > MAXIMUM_SDP_BYTES) {
    throw invalidArgument(`Remote Desktop ${field} is invalid.`);
  }
}

function validateIceCandidates(values: readonly contract.RemoteDesktopIceCandidate[]): void {
  if (values.length > MAXIMUM_ICE_CANDIDATES) throw invalidArgument("Remote Desktop ICE candidate batch is too large.");
  for (const value of values) {
    if (value.candidate.length < 1 || value.candidate.length > MAXIMUM_ICE_CANDIDATE_LENGTH
      || value.candidate.trim() !== value.candidate || hasControl(value.candidate)) {
      throw invalidArgument("Remote Desktop ICE candidate is invalid.");
    }
    if (value.sdpMid !== undefined) validateOptionalIceField(value.sdpMid);
    if (value.usernameFragment !== undefined) validateOptionalIceField(value.usernameFragment);
    if (value.sdpMLineIndex !== undefined
      && (!Number.isInteger(value.sdpMLineIndex) || value.sdpMLineIndex < 0 || value.sdpMLineIndex > 65_535)) {
      throw invalidArgument("Remote Desktop ICE media-line index is invalid.");
    }
  }
}

function validateOptionalIceField(value: string): void {
  if (value.length > MAXIMUM_IDENTIFIER_LENGTH || hasControl(value)) {
    throw invalidArgument("Remote Desktop ICE field is invalid.");
  }
}

function validateIceCursor(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAXIMUM_ICE_CURSOR) {
    throw invalidArgument("Remote Desktop ICE cursor is invalid.");
  }
}

function validateIceServers(values: readonly contract.RemoteDesktopIceServer[], now: number): void {
  if (values.length < 1 || values.length > MAXIMUM_ICE_SERVERS) throw invalidTargetResponse();
  for (const value of values) {
    if (value.urls.length < 1 || value.urls.length > MAXIMUM_ICE_URLS) throw invalidTargetResponse();
    for (const url of value.urls) {
      if (url.length < 1 || url.length > MAXIMUM_ICE_FIELD_LENGTH
        || !/^(?:stun|stuns|turn|turns):/u.test(url) || hasControl(url)) throw invalidTargetResponse();
    }
    if (value.username !== undefined && (value.username.length > MAXIMUM_ICE_FIELD_LENGTH || hasControl(value.username))) {
      throw invalidTargetResponse();
    }
    if (value.credential !== undefined && (value.credential.length > MAXIMUM_ICE_FIELD_LENGTH || hasControl(value.credential))) {
      throw invalidTargetResponse();
    }
    if (value.expiresAt === undefined) throw invalidTargetResponse();
    const expiresAt = Number(value.expiresAt.seconds) * 1_000 + Math.floor(value.expiresAt.nanos / 1_000_000);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now + 120_000 || expiresAt > now + 24 * 60 * 60_000) {
      throw invalidTargetResponse();
    }
  }
}

function validateIdentifier(value: string, field: string, allowEmpty = false): void {
  if (allowEmpty && value === "") return;
  if (value.length < 1 || value.length > MAXIMUM_IDENTIFIER_LENGTH
    || value.trim() !== value || hasControl(value)) throw invalidArgument(`Remote Desktop ${field} is invalid.`);
}

function validateDisplayText(value: string): void {
  if (value.length < 1 || value.length > MAXIMUM_DISPLAY_NAME_LENGTH
    || value.trim() !== value || hasControl(value)) throw invalidTargetResponse();
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function sameIdentity(left: DevicePeerSelectionIdentity, right: DevicePeerSelectionIdentity): boolean {
  return left.targetDeviceId === right.targetDeviceId
    && left.targetDeviceRevision === right.targetDeviceRevision
    && left.relationId === right.relationId
    && left.relationRevision === right.relationRevision
    && left.routeGeneration === right.routeGeneration;
}

function leaseFailure(
  reason: contract.RemoteDesktopFailureReason,
  code: RemoteDesktopCoordinatorErrorCode = "failed_precondition"
): RemoteDesktopCoordinatorError {
  return new RemoteDesktopCoordinatorError(
    code,
    "Remote Desktop lease is no longer active.",
    create(contract.RemoteDesktopFailureSchema, { reason, retryable: false })
  );
}

function invalidArgument(message: string): RemoteDesktopCoordinatorError {
  return new RemoteDesktopCoordinatorError("invalid_argument", message);
}

function invalidTargetResponse(): RemoteDesktopCoordinatorError {
  return new RemoteDesktopCoordinatorError("internal", "Remote Desktop host returned an invalid response.");
}

function presentationProbeRequiresRetirement(error: unknown): boolean {
  if (error instanceof DevicePeerAuthorityError) return true;
  if (!(error instanceof RemoteDesktopCoordinatorError)) return false;
  if (error.code === "internal" || error.code === "permission_denied" || error.code === "not_found") return true;
  return error.detail?.reason === contract.RemoteDesktopFailureReason.STOPPED
    || error.detail?.reason === contract.RemoteDesktopFailureReason.LEASE_EXPIRED
    || error.detail?.reason === contract.RemoteDesktopFailureReason.AUTHORITY_CHANGED;
}

function displayModeFailureRequiresRetirement(error: unknown): boolean {
  if (error instanceof RemoteDesktopOutcomeUnknownError) return true;
  if (error instanceof RemoteDesktopDispatchAbortedError) return false;
  if (!(error instanceof RemoteDesktopCoordinatorError)) return true;
  return error.detail?.reason !== contract.RemoteDesktopFailureReason.DISPLAY_MODES_UNAVAILABLE
    && error.detail?.reason !== contract.RemoteDesktopFailureReason.DISPLAY_MODE_MISSING
    && error.detail?.reason !== contract.RemoteDesktopFailureReason.DISPLAY_BUSY
    && error.detail?.reason !== contract.RemoteDesktopFailureReason.VIEW_ONLY;
}

function isConfirmedDesktopRetirement(error: unknown): boolean {
  return error instanceof RemoteDesktopCoordinatorError && !(error instanceof RemoteDesktopOutcomeUnknownError)
    && (error.detail?.reason === contract.RemoteDesktopFailureReason.STOPPED || error.detail?.reason === contract.RemoteDesktopFailureReason.LEASE_EXPIRED);
}

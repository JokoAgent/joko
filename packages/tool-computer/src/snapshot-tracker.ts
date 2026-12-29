export const SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1_000;
export const MAX_DESKTOP_CAPTURE_AGE_MS = 5 * 60 * 1_000;
export const MAX_DESKTOP_CAPTURES_PER_SESSION = 8;

export type ComputerSnapshotValidation =
  | { readonly ok: true; readonly carried?: boolean }
  | {
      readonly ok: false;
      readonly reason: "unknown_snapshot" | "superseded" | "window_mismatch" | "expired_snapshot";
      readonly latestSnapshotId?: string;
    };

export type SnapshotValidationResult = ComputerSnapshotValidation;

export interface ComputerScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface ComputerWindowObservationScope {
  readonly query?: string;
  readonly max_elements?: number;
  readonly max_depth?: number;
}

interface SnapshotElement {
  readonly token: string;
  readonly index?: number;
  readonly point?: ComputerScreenPoint;
  readonly secure?: boolean;
}

export interface SnapshotRecord {
  readonly snapshotId: string;
  readonly processId: number;
  readonly windowId: number;
  readonly recordedAt: number;
  readonly driverSnapshotId?: string;
  readonly carried?: boolean;
}

interface SnapshotMeta {
  readonly windowKey: string;
  readonly processId: number;
  readonly windowId: number;
  readonly recordedAt: number;
  readonly driverSnapshotId?: string;
  readonly carried?: boolean;
  readonly elements: Map<string, SnapshotElement>;
  elementPoints?: Map<number, ComputerScreenPoint | undefined>;
  secureElements?: Set<number>;
  secureFocus?: "focused" | "uncertain";
}

export interface DesktopCaptureRecord {
  readonly captureId: string;
  readonly displayId: "primary";
  readonly capturedAt: number;
  readonly captureStartedAt?: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly coordinateWidth: number;
  readonly coordinateHeight: number;
  readonly scaleFactor?: number;
  readonly driverCaptureId?: string;
}

export type DesktopCaptureValidationResult =
  | {
      readonly ok: true;
      readonly record: DesktopCaptureRecord;
    }
  | {
      readonly ok: false;
      readonly errorCode: "STALE_DESKTOP_CAPTURE";
      readonly reason: "unknown_capture" | "expired_capture" | "superseded_capture";
      readonly latestCaptureId?: string;
    };

export type DesktopCoordinateResolutionResult =
  | {
      readonly ok: true;
      readonly point: ComputerScreenPoint;
      readonly record: DesktopCaptureRecord;
    }
  | {
      readonly ok: false;
      readonly errorCode: "STALE_DESKTOP_CAPTURE" | "COORDINATE_OUT_OF_CAPTURE";
      readonly reason:
        | "unknown_capture"
        | "expired_capture"
        | "superseded_capture"
        | "coordinate_out_of_bounds";
      readonly latestCaptureId?: string;
    };

const MAXIMUM_WINDOWS = 256;
const MAXIMUM_SNAPSHOTS = 1_024;
const MAXIMUM_ELEMENTS = 2_000;

export function isReusablePostcheckState(payload: Readonly<Record<string, unknown>>): boolean {
  if (
    payload["ok"] !== true
    || payload["isError"] === true
    || payload["degraded"] === true
    || payload["frame_valid"] === false
  ) {
    return false;
  }
  if (payload["since_status"] === "no_change") return true;
  const diff = payload["diff"];
  if (
    isPlainRecord(diff)
    && diff["added"] === 0
    && diff["removed"] === 0
    && typeof diff["summary"] === "string"
    && !hasStructuralDiffLines(diff["summary"])
  ) {
    return true;
  }
  const diffCounts = payload["diff_counts"];
  if (
    isPlainRecord(diffCounts)
    && diffCounts["added"] === 0
    && diffCounts["removed"] === 0
    && typeof payload["tree_diff"] === "string"
    && !hasStructuralDiffLines(payload["tree_diff"])
  ) {
    return true;
  }
  return false;
}

function hasStructuralDiffLines(summary: string): boolean {
  return /^[ \t]*(?:reindexed:|[+-](?:[ \t]|\[|$))/mu.test(summary);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class ComputerWindowSnapshotTracker {
  readonly #latestByWindow = new Map<string, { readonly id?: string; readonly scope: ComputerWindowObservationScope }>();
  readonly #metadataById = new Map<string, SnapshotMeta>();
  readonly #aliases = new Map<string, string>();
  readonly #idFactory: () => string;
  readonly #now: () => number;
  #sequence = 0;

  constructor(
    idFactory: () => string = () => Math.random().toString(36).slice(2, 10),
    now: () => number = Date.now
  ) {
    this.#idFactory = idFactory;
    this.#now = now;
  }

  record(
    processId: number,
    windowId: number,
    driverSnapshotId?: string,
    scope: ComputerWindowObservationScope = {}
  ): string {
    const windowKey = `${processId}\0${windowId}`;
    if (!this.#latestByWindow.has(windowKey) && this.#latestByWindow.size >= MAXIMUM_WINDOWS) {
      const oldest = this.#latestByWindow.keys().next().value as string | undefined;
      if (oldest !== undefined) this.#latestByWindow.delete(oldest);
    }
    while (this.#metadataById.size >= MAXIMUM_SNAPSHOTS) {
      const oldest = this.#metadataById.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#metadataById.delete(oldest);
      for (const [alias, snapshotId] of this.#aliases) {
        if (snapshotId === oldest) this.#aliases.delete(alias);
      }
    }
    this.#sequence += 1;
    const suffix = this.#idFactory().replace(/[^a-z0-9_-]/giu, "").slice(0, 20) || "snapshot";
    const id = `ws-${this.#sequence.toString(36)}-${suffix}`;
    this.#latestByWindow.set(windowKey, { id, scope });
    this.#metadataById.set(id, {
      windowKey,
      processId,
      windowId,
      recordedAt: this.#now(),
      driverSnapshotId,
      elements: new Map()
    });
    return id;
  }

  carryForward(
    snapshotId: string,
    processId: number,
    windowId?: number,
    nextDriverSnapshotId?: string
  ): boolean {
    const canonicalId = this.#aliases.get(snapshotId) ?? snapshotId;
    const existing = this.#metadataById.get(canonicalId);
    if (existing === undefined) return false;
    if (existing.processId !== processId) return false;
    if (windowId !== undefined && existing.windowId !== windowId) return false;
    const now = this.#now();
    if (now - existing.recordedAt > SNAPSHOT_MAX_AGE_MS) return false;

    const targetWindowId = windowId ?? existing.windowId;
    const windowKey = `${processId}\0${targetWindowId}`;
    const trimmedDriverId = typeof nextDriverSnapshotId === "string" && nextDriverSnapshotId.trim() !== ""
      ? nextDriverSnapshotId.trim()
      : undefined;
    const resolvedDriverId = trimmedDriverId ?? existing.driverSnapshotId;

    let elements = existing.elements;
    if (
      trimmedDriverId !== undefined
      && existing.driverSnapshotId !== undefined
      && trimmedDriverId !== existing.driverSnapshotId
    ) {
      const oldPrefix = `${existing.driverSnapshotId}:`;
      const remapped = new Map<string, SnapshotElement>();
      for (const [key, element] of existing.elements) {
        const nextToken = element.token.startsWith(oldPrefix)
          ? `${trimmedDriverId}:${element.token.slice(oldPrefix.length)}`
          : element.token;
        remapped.set(key, { ...element, token: nextToken });
      }
      elements = remapped;
    }

    const scope = this.#latestByWindow.get(windowKey)?.scope
      ?? this.#latestByWindow.get(existing.windowKey)?.scope
      ?? {};
    this.#latestByWindow.delete(windowKey);
    this.#latestByWindow.set(windowKey, { id: canonicalId, scope });

    const carriedMeta: SnapshotMeta = {
      ...existing,
      windowKey,
      windowId: targetWindowId,
      recordedAt: now,
      ...(resolvedDriverId === undefined ? {} : { driverSnapshotId: resolvedDriverId }),
      carried: true,
      elements
    };
    this.#metadataById.delete(canonicalId);
    this.#metadataById.set(canonicalId, carriedMeta);

    if (trimmedDriverId !== undefined) {
      this.registerAlias(canonicalId, trimmedDriverId);
    }
    return true;
  }

  latestSnapshotId(processId: number, windowId: number): string | undefined {
    return this.#latestByWindow.get(`${processId}\0${windowId}`)?.id;
  }

  isCarried(snapshotId: string): boolean {
    const id = this.#aliases.get(snapshotId) ?? snapshotId;
    return this.#metadataById.get(id)?.carried === true;
  }

  registerElement(snapshotId: string, token: string, index?: number, point?: ComputerScreenPoint, secure = false): string | undefined {
    const metadata = this.#metadataById.get(snapshotId);
    if (metadata === undefined || metadata.elements.size >= MAXIMUM_ELEMENTS) return undefined;
    const key = `${snapshotId}:${metadata.elements.size}`;
    metadata.elements.set(key, {
      token,
      index,
      ...(point === undefined ? {} : { point }),
      ...(secure ? { secure: true } : {})
    });
    return key;
  }

  recordSecureElement(snapshotId: string, index: number): void {
    const metadata = this.#metadataById.get(snapshotId);
    if (metadata === undefined || !Number.isSafeInteger(index) || index < 0) return;
    const secure = metadata.secureElements ??= new Set();
    if (secure.size < MAXIMUM_ELEMENTS) secure.add(index);
  }

  isSecureElement(snapshotId: string, index: number): boolean {
    const id = this.#aliases.get(snapshotId) ?? snapshotId;
    return this.#metadataById.get(id)?.secureElements?.has(index) === true;
  }

  recordSecureFocus(snapshotId: string, risk: "focused" | "uncertain"): void {
    const meta = this.#metadataById.get(snapshotId);
    if (meta) meta.secureFocus = risk;
  }

  hasSecureFocus(processId: number, windowId: number | undefined, includeUncertain: boolean): boolean {
    // A pid-only target cannot rule out any of the process's current windows.
    for (const { id } of this.#latestByWindow.values()) {
      const meta = id === undefined ? undefined : this.#metadataById.get(id);
      if (!meta || meta.processId !== processId || (windowId !== undefined && meta.windowId !== windowId)) continue;
      if (meta.secureFocus === "focused" || (includeUncertain && meta.secureFocus === "uncertain")) return true;
    }
    return false;
  }

  recordElementPoint(snapshotId: string, index: number, point: ComputerScreenPoint | undefined): void {
    const metadata = this.#metadataById.get(snapshotId);
    if (metadata === undefined || !Number.isSafeInteger(index) || index < 0) return;
    const points = metadata.elementPoints ??= new Map();
    if (points.has(index)) points.set(index, undefined);
    else if (points.size < MAXIMUM_ELEMENTS) points.set(index, point);
  }

  hasElementIndex(snapshotId: string, index: number): boolean {
    const id = this.#aliases.get(snapshotId) ?? snapshotId;
    return this.#metadataById.get(id)?.elementPoints?.has(index) === true;
  }

  elementPoint(snapshotId: string, index: number): ComputerScreenPoint | undefined {
    const id = this.#aliases.get(snapshotId) ?? snapshotId;
    return this.#metadataById.get(id)?.elementPoints?.get(index);
  }

  reference(snapshotId: string): SnapshotRecord | undefined {
    const id = this.#aliases.get(snapshotId) ?? snapshotId;
    const meta = this.#metadataById.get(id);
    if (meta === undefined) return undefined;
    return {
      snapshotId: id,
      processId: meta.processId,
      windowId: meta.windowId,
      recordedAt: meta.recordedAt,
      ...(meta.driverSnapshotId === undefined ? {} : { driverSnapshotId: meta.driverSnapshotId }),
      ...(meta.carried === true ? { carried: true } : {})
    };
  }

  element(token: string): ({ readonly snapshotId: string } & SnapshotElement) | undefined {
    for (const [snapshotId, metadata] of this.#metadataById) {
      const element = metadata.elements.get(token);
      if (element !== undefined) return { snapshotId, ...element };
    }
    return undefined;
  }

  registerAlias(snapshotId: string, alias: string): void {
    if (!this.#metadataById.has(snapshotId) || alias === snapshotId || alias.trim() === "") return;
    if (this.#aliases.has(alias)) return;
    if (this.#aliases.size >= MAXIMUM_SNAPSHOTS) {
      const oldest = this.#aliases.keys().next().value as string | undefined;
      if (oldest !== undefined) this.#aliases.delete(oldest);
    }
    this.#aliases.set(alias, snapshotId);
  }

  invalidate(processId: number, windowId: number): void {
    // Retain old identities so a driver alias cannot later rebind to a fresh
    // observation and accidentally authorize an action from the failed view.
    const key = `${processId}\0${windowId}`;
    const previous = this.#latestByWindow.get(key);
    if (previous !== undefined) this.#latestByWindow.set(key, { scope: previous.scope });
  }

  observationScope(processId: number, windowId: number): ComputerWindowObservationScope | undefined {
    return this.#latestByWindow.get(`${processId}\0${windowId}`)?.scope;
  }

  resetTransportReferences(): void {
    this.#metadataById.clear();
    this.#aliases.clear();
    for (const [key, { scope }] of this.#latestByWindow) this.#latestByWindow.set(key, { scope });
  }

  validate(
    snapshotId: string,
    processId: number,
    windowId?: number
  ): ComputerSnapshotValidation {
    const canonicalId = this.#aliases.get(snapshotId) ?? snapshotId;
    const metadata = this.#metadataById.get(canonicalId);
    if (metadata === undefined) return { ok: false, reason: "unknown_snapshot" };
    if (metadata.processId !== processId || (windowId !== undefined && metadata.windowId !== windowId)) {
      return {
        ok: false,
        reason: "window_mismatch",
        latestSnapshotId: this.#latestByWindow.get(metadata.windowKey)?.id
      };
    }
    if (this.#now() - metadata.recordedAt > SNAPSHOT_MAX_AGE_MS) {
      return {
        ok: false,
        reason: "expired_snapshot",
        latestSnapshotId: this.#latestByWindow.get(metadata.windowKey)?.id
      };
    }
    const latest = this.#latestByWindow.get(metadata.windowKey)?.id;
    if (latest !== canonicalId) return { ok: false, reason: "superseded", latestSnapshotId: latest };
    return {
      ok: true,
      ...(metadata.carried === true ? { carried: true } : {})
    };
  }
}

export class DesktopCaptureTracker {
  readonly #records = new Map<string, DesktopCaptureRecord>();
  readonly #latestByDisplay = new Map<"primary", string>();
  readonly #idFactory: () => string;
  readonly #now: () => number;
  #sequence = 0;

  constructor(options: {
    readonly idFactory?: () => string;
    readonly now?: () => number;
  } = {}) {
    this.#idFactory = options.idFactory ?? (() => Math.random().toString(36).slice(2, 10));
    this.#now = options.now ?? Date.now;
  }

  record(input: {
    readonly captureId?: string;
    readonly driverCaptureId?: string;
    readonly displayId?: "primary";
    readonly captureStartedAt?: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly coordinateWidth: number;
    readonly coordinateHeight: number;
    readonly scaleFactor?: number;
  }): DesktopCaptureRecord {
    const displayId = input.displayId ?? "primary";
    while (this.#records.size >= MAX_DESKTOP_CAPTURES_PER_SESSION) {
      const oldest = this.#records.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#records.delete(oldest);
      for (const [display, id] of this.#latestByDisplay) {
        if (id === oldest) this.#latestByDisplay.delete(display);
      }
    }
    this.#sequence += 1;
    const explicit = typeof input.captureId === "string" && input.captureId.trim() !== ""
      ? input.captureId.trim()
      : typeof input.driverCaptureId === "string" && input.driverCaptureId.trim() !== "" && !this.#records.has(input.driverCaptureId.trim())
        ? input.driverCaptureId.trim()
        : undefined;
    const suffix = this.#idFactory().replace(/[^a-z0-9_-]/giu, "").slice(0, 20) || "capture";
    const captureId = explicit ?? `dc-${this.#sequence.toString(36)}-${suffix}`;
    const record: DesktopCaptureRecord = Object.freeze({
      captureId,
      displayId,
      capturedAt: this.#now(),
      ...(input.captureStartedAt === undefined ? {} : { captureStartedAt: input.captureStartedAt }),
      frameWidth: input.frameWidth,
      frameHeight: input.frameHeight,
      coordinateWidth: input.coordinateWidth,
      coordinateHeight: input.coordinateHeight,
      ...(input.scaleFactor === undefined ? {} : { scaleFactor: input.scaleFactor }),
      ...(typeof input.driverCaptureId === "string" && input.driverCaptureId.trim() !== ""
        ? { driverCaptureId: input.driverCaptureId.trim() }
        : {})
    });
    this.#records.delete(captureId);
    this.#records.set(captureId, record);
    this.#latestByDisplay.set(displayId, captureId);
    return record;
  }

  validate(
    captureId: string | undefined,
    displayId: "primary" = "primary"
  ): DesktopCaptureValidationResult {
    const latestCaptureId = this.#latestByDisplay.get(displayId);
    if (typeof captureId !== "string" || captureId.trim() === "") {
      return {
        ok: false,
        errorCode: "STALE_DESKTOP_CAPTURE",
        reason: "unknown_capture",
        ...(latestCaptureId === undefined ? {} : { latestCaptureId })
      };
    }
    const record = this.#records.get(captureId);
    if (record === undefined || record.displayId !== displayId) {
      return {
        ok: false,
        errorCode: "STALE_DESKTOP_CAPTURE",
        reason: "unknown_capture",
        ...(latestCaptureId === undefined ? {} : { latestCaptureId })
      };
    }
    if (this.#now() - record.capturedAt > MAX_DESKTOP_CAPTURE_AGE_MS) {
      return {
        ok: false,
        errorCode: "STALE_DESKTOP_CAPTURE",
        reason: "expired_capture",
        ...(latestCaptureId === undefined ? {} : { latestCaptureId })
      };
    }
    if (latestCaptureId !== record.captureId) {
      return {
        ok: false,
        errorCode: "STALE_DESKTOP_CAPTURE",
        reason: "superseded_capture",
        ...(latestCaptureId === undefined ? {} : { latestCaptureId })
      };
    }
    return { ok: true, record };
  }

  resolvePoint(
    captureId: string | undefined,
    x: number,
    y: number,
    displayId: "primary" = "primary"
  ): DesktopCoordinateResolutionResult {
    const validated = this.validate(captureId, displayId);
    if (!validated.ok) return validated;
    const { record } = validated;
    if (
      !Number.isFinite(x)
      || !Number.isFinite(y)
      || x < 0
      || y < 0
      || (record.coordinateWidth > 0 && x >= record.coordinateWidth)
      || (record.coordinateHeight > 0 && y >= record.coordinateHeight)
    ) {
      return {
        ok: false,
        errorCode: "COORDINATE_OUT_OF_CAPTURE",
        reason: "coordinate_out_of_bounds"
      };
    }
    return {
      ok: true,
      point: scaleDesktopCapturePoint(record, x, y),
      record
    };
  }

  invalidate(displayId?: "primary"): void {
    if (displayId === undefined) {
      this.#latestByDisplay.clear();
      return;
    }
    this.#latestByDisplay.delete(displayId);
  }

  reset(): void {
    this.#records.clear();
    this.#latestByDisplay.clear();
  }
}

export function scaleDesktopCapturePoint(
  record: Pick<DesktopCaptureRecord, "frameWidth" | "frameHeight" | "coordinateWidth" | "coordinateHeight">,
  x: number,
  y: number
): ComputerScreenPoint {
  const logicalX = record.frameWidth > 0 && record.coordinateWidth > 0 && record.frameWidth !== record.coordinateWidth
    ? Math.round((x * record.frameWidth) / record.coordinateWidth)
    : x;
  const logicalY = record.frameHeight > 0 && record.coordinateHeight > 0 && record.frameHeight !== record.coordinateHeight
    ? Math.round((y * record.frameHeight) / record.coordinateHeight)
    : y;
  return { x: logicalX, y: logicalY };
}

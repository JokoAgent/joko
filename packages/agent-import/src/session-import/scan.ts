import {
  createWorktreeResolver,
  defaultClassifyEnv,
  groupFor,
  hiddenCategoryFor,
  normalizeWorkingDirForStorage,
  type ClassifyEnv,
} from './classify.js';
import { SOURCE_ADAPTERS, adapterFor } from './sources/index.js';
import { isGenericSessionTitle, sanitizeImportedSessionTitle } from './titleRepair.js';
import type {
  ImportCandidate,
  ImportScanResult,
  ImportSourceId,
  ScanContext,
  SourceAdapter,
  SourceSession,
} from './types.js';

export const SCAN_CACHE_TTL_MS = 60_000;

export interface ExistingSessionKeys {
  readonly importedKeys?: ReadonlySet<string>;
  readonly nativeDeletedKeys?: ReadonlySet<string>;
}

export interface ScanImportableSessionsOptions extends ScanContext, ExistingSessionKeys {
  readonly appDataDir?: string | null;
  readonly classifyEnv?: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  readonly force?: boolean;
  readonly now?: number;
}

export interface ScannedCandidateRecord {
  readonly candidate: ImportCandidate;
  readonly session: SourceSession;
}

export interface DetailedImportScanResult extends ImportScanResult {
  readonly byKey: ReadonlyMap<string, ScannedCandidateRecord>;
}

let cachedScan: { readonly key: string; readonly expiresAt: number; readonly result: DetailedImportScanResult } | null =
  null;

export function invalidateSessionImportScanCache(): void {
  cachedScan = null;
}

export function sessionImportKey(source: ImportSourceId, sourceSessionId: string): string {
  return `${source}:${sourceSessionId}`;
}

export function mergeScannedSessions(input: {
  readonly rawSessions: readonly SourceSession[];
  readonly classifyEnv: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  readonly importedKeys?: ReadonlySet<string>;
  readonly nativeDeletedKeys?: ReadonlySet<string>;
  readonly initialInternalCount?: number;
  readonly sourceErrors?: ReadonlyArray<{ id: ImportSourceId; message: string }>;
  readonly now?: number;
}): DetailedImportScanResult {
  const adapters = input.adapters ?? SOURCE_ADAPTERS;
  const adapterMap = new Map<ImportSourceId, SourceAdapter>(adapters.map((a) => [a.id, a]));
  const imported = new Set<string>(input.importedKeys ?? []);
  const nativeDeleted = new Set<string>(input.nativeDeletedKeys ?? []);
  const resolveWorktree = createWorktreeResolver(input.classifyEnv);

  let hiddenJoko = 0;
  let hiddenTemp = 0;
  let hiddenImported = 0;
  const hiddenInternal = input.initialInternalCount ?? 0;

  // Bidirectional imported/deleted propagation across wrapper <-> underlyingNativeKey
  for (const session of input.rawSessions) {
    const key = sessionImportKey(session.source, session.sourceSessionId);
    const underlying = session.underlyingNativeKey;
    if (!underlying) continue;
    if (imported.has(key)) imported.add(underlying);
    else if (imported.has(underlying)) imported.add(key);
    if (nativeDeleted.has(underlying)) nativeDeleted.add(key);
  }

  const nonWrappers: SourceSession[] = [];
  const wrappers: SourceSession[] = [];
  for (const session of input.rawSessions) {
    if (session.underlyingNativeKey) wrappers.push(session);
    else nonWrappers.push(session);
  }

  const byKey = new Map<string, ScannedCandidateRecord>();
  const seenImportedKeys = new Set<string>();

  const admit = (session: SourceSession): void => {
    const key = sessionImportKey(session.source, session.sourceSessionId);
    if (byKey.has(key)) return;
    if (imported.has(key)) {
      if (!seenImportedKeys.has(key)) {
        seenImportedKeys.add(key);
        hiddenImported += 1;
      }
      return;
    }
    if (nativeDeleted.has(key) || session.ranByJoko === true) {
      hiddenJoko += 1;
      return;
    }

    const adapter = adapterMap.get(session.source) ?? adapterFor(session.source);
    const sourceLabel = adapter?.label ?? session.source;
    const storedCwd = normalizeWorkingDirForStorage(session.cwd);
    const group = groupFor(storedCwd, session.dialogue === true, input.classifyEnv, resolveWorktree);
    const hidden = hiddenCategoryFor(storedCwd, input.classifyEnv);
    if (hidden === 'joko') hiddenJoko += 1;
    else if (hidden === 'temp') hiddenTemp += 1;

    const missingDir = !group.dialogue && storedCwd !== null && !input.classifyEnv.exists(storedCwd);
    const title = sanitizeImportedSessionTitle(session.title, sourceLabel);

    const candidate: ImportCandidate = {
      key,
      source: session.source,
      sourceLabel,
      id: session.sourceSessionId,
      sourceSessionId: session.sourceSessionId,
      title,
      cwd: storedCwd,
      groupKey: group.groupKey,
      groupLabel: group.groupLabel,
      groupName: group.groupName,
      groupPath: group.groupPath,
      dialogue: group.dialogue,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      archived: session.archived,
      sizeBytes: session.sizeBytes,
      estimatedMessages: session.estimatedMessages ?? 0,
      native: Boolean(adapter?.native) && !session.unsupportedVersion,
      missingDir,
      hidden,
      unsupportedVersion: session.unsupportedVersion ?? null,
    };

    byKey.set(key, { candidate, session });
  };

  for (const session of nonWrappers) {
    admit(session);
  }

  // Reconcile wrapper sessions (T3 / Orca / Paseo) against underlying native candidates
  for (const wrapper of wrappers) {
    const wrapperKey = sessionImportKey(wrapper.source, wrapper.sourceSessionId);
    const underlyingKey = wrapper.underlyingNativeKey!;
    if (imported.has(wrapperKey) || imported.has(underlyingKey)) {
      const canonical = imported.has(underlyingKey) ? underlyingKey : wrapperKey;
      if (!seenImportedKeys.has(canonical)) {
        seenImportedKeys.add(canonical);
        hiddenImported += 1;
      }
      continue;
    }
    if (nativeDeleted.has(wrapperKey) || nativeDeleted.has(underlyingKey) || wrapper.ranByJoko === true) {
      hiddenJoko += 1;
      continue;
    }

    const underlyingEntry = byKey.get(underlyingKey);
    if (underlyingEntry !== undefined) {
      // Suppress duplicate wrapper, but upgrade generic title on the native candidate if wrapper has a real title
      const wrapperTitle = sanitizeImportedSessionTitle(wrapper.title, '');
      if (
        wrapperTitle.length > 0
        && !isGenericSessionTitle(wrapperTitle)
        && isGenericSessionTitle(underlyingEntry.candidate.title)
      ) {
        underlyingEntry.candidate.title = wrapperTitle;
      }
      continue;
    }

    // Underlying native file absent on disk: allow wrapper to stand on its own unless metadata-only
    if (wrapper.unsupportedVersion === 'metadata-only') {
      continue;
    }
    admit(wrapper);
  }

  const candidates = [...byKey.values()]
    .map((entry) => entry.candidate)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));

  const countsBySource = new Map<ImportSourceId, number>();
  for (const candidate of candidates) {
    if (candidate.hidden !== null) continue;
    countsBySource.set(candidate.source, (countsBySource.get(candidate.source) ?? 0) + 1);
  }

  const sources = adapters
    .map((adapter) => ({
      id: adapter.id,
      label: adapter.label,
      count: countsBySource.get(adapter.id) ?? 0,
    }))
    .filter((entry) => entry.count > 0);

  return {
    candidates,
    hiddenCounts: {
      joko: hiddenJoko,
      temp: hiddenTemp,
      internal: hiddenInternal,
      imported: hiddenImported,
    },
    sources,
    sourceErrors: [...(input.sourceErrors ?? [])],
    scannedAt: input.now ?? Date.now(),
    byKey,
  };
}

export async function scanImportableSessions(
  options: ScanImportableSessionsOptions,
): Promise<DetailedImportScanResult> {
  const now = options.now ?? Date.now();
  const adapters = options.adapters ?? SOURCE_ADAPTERS;
  const cacheFingerprint = JSON.stringify({
    homeDir: options.homeDir,
    appDataDir: options.appDataDir ?? null,
    adapterIds: adapters.map((a) => a.id),
    importedCount: options.importedKeys?.size ?? 0,
    deletedCount: options.nativeDeletedKeys?.size ?? 0,
  });

  if (!options.force && cachedScan && cachedScan.key === cacheFingerprint && cachedScan.expiresAt > now) {
    return cachedScan.result;
  }

  const classifyEnv =
    options.classifyEnv
    ?? defaultClassifyEnv({
      homeDir: options.homeDir,
      appDataDir: options.appDataDir ?? null,
      jokoPaths: options.jokoPaths,
      env: options.env,
      platform: options.platform,
    });

  const rawSessions: SourceSession[] = [];
  const sourceErrors: Array<{ id: ImportSourceId; message: string }> = [];
  let internalCount = 0;

  await Promise.all(
    adapters.map(async (adapter) => {
      try {
        options.signal?.throwIfAborted();
        const res = await adapter.scan(options);
        rawSessions.push(...res.sessions);
        internalCount += res.internalCount;
      } catch (error) {
        if (options.signal?.aborted) return;
        sourceErrors.push({
          id: adapter.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );

  options.signal?.throwIfAborted();

  const result = mergeScannedSessions({
    rawSessions,
    classifyEnv,
    adapters,
    importedKeys: options.importedKeys,
    nativeDeletedKeys: options.nativeDeletedKeys,
    initialInternalCount: internalCount,
    sourceErrors,
    now,
  });

  cachedScan = {
    key: cacheFingerprint,
    expiresAt: now + SCAN_CACHE_TTL_MS,
    result,
  };
  return result;
}

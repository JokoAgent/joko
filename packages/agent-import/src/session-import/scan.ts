import {
  createWorktreeResolver,
  defaultClassifyEnv,
  groupFor,
  hiddenCategoryFor,
  normalizeWorkingDirForStorage,
  type ClassifyEnv,
} from './classify.js';
import { DirectoryProbe } from './directory-probe.js';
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

/** @deprecated Detailed session scans are never cached across requests. */
export const SCAN_CACHE_TTL_MS = 0;

export interface ExistingSessionKeys {
  readonly importedKeys?: ReadonlySet<string>;
  readonly nativeDeletedKeys?: ReadonlySet<string>;
  /** Applies only to external records already returned by eligible source adapters. */
  readonly includePreviouslyRun?: boolean;
}

export interface ScanImportableSessionsOptions extends ScanContext, ExistingSessionKeys {
  readonly appDataDir?: string | null;
  readonly classifyEnv?: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  /** Recheck slow directories with an extended deadline. Scans are always fresh. */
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

/** @deprecated No process-wide scan state remains to invalidate. */
export function invalidateSessionImportScanCache(): void {
  // Kept for callers that invalidate after an import or deletion.
}

export function sessionImportKey(source: ImportSourceId, sourceSessionId: string): string {
  return `${source}:${sourceSessionId}`;
}

export function mergeScannedSessions(input: ExistingSessionKeys & {
  readonly rawSessions: readonly SourceSession[];
  readonly deferDirectoryCheck?: boolean;
  readonly classifyEnv: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  readonly initialInternalCount?: number;
  readonly sourceErrors?: ReadonlyArray<{ id: ImportSourceId; message: string }>;
  readonly now?: number;
}): DetailedImportScanResult {
  const adapters = input.adapters ?? SOURCE_ADAPTERS;
  const adapterMap = new Map<ImportSourceId, SourceAdapter>(adapters.map((a) => [a.id, a]));
  const imported = new Set<string>(input.importedKeys ?? []);
  const nativeDeleted = new Set<string>(input.nativeDeletedKeys ?? []);
  const resolveWorktree = input.deferDirectoryCheck ? () => null : createWorktreeResolver(input.classifyEnv);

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
    const previouslyRun = nativeDeleted.has(key) || session.ranByJoko === true;
    if (previouslyRun && !input.includePreviouslyRun) {
      hiddenJoko += 1;
      return;
    }

    const adapter = adapterMap.get(session.source) ?? adapterFor(session.source);
    const sourceLabel = adapter?.label ?? session.source;
    const storedCwd = normalizeWorkingDirForStorage(session.cwd);
    const group = groupFor(storedCwd, session.dialogue === true, input.classifyEnv, resolveWorktree);
    const hidden = previouslyRun ? 'joko' : hiddenCategoryFor(storedCwd, input.classifyEnv);
    if (hidden === 'joko') hiddenJoko += 1;
    else if (hidden === 'temp') hiddenTemp += 1;

    const missingDir = group.dialogue || !storedCwd ? false
      : input.deferDirectoryCheck ? null : !input.classifyEnv.exists(storedCwd);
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

  // An excluded native source is still present. A wrapper cannot stand in for it.
  const nativeKeys = new Set(nonWrappers.map(s => sessionImportKey(s.source, s.sourceSessionId)));
  const fallback = new Map<string, SourceSession>();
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
    if (!input.includePreviouslyRun && (nativeDeleted.has(wrapperKey) || nativeDeleted.has(underlyingKey) || wrapper.ranByJoko === true)) {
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
    if (nativeKeys.has(underlyingKey) || wrapper.unsupportedVersion === 'metadata-only') continue;
    const previous = fallback.get(underlyingKey);
    if (!previous || (previous.unsupportedVersion && !wrapper.unsupportedVersion)) fallback.set(underlyingKey, wrapper);
  }
  for (const wrapper of fallback.values()) admit(wrapper);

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
  options.signal?.throwIfAborted();
  // Titles, source locators and exclusions belong only to this request.
  const now = options.now ?? Date.now();
  const adapters = options.adapters ?? SOURCE_ADAPTERS;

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

  // Preserve catalog priority when several wrappers can supply the same conversation.
  const results = await Promise.all(
    adapters.map(async (adapter) => {
      try {
        options.signal?.throwIfAborted();
        return await adapter.scan(options);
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
  for (const result of results) {
    if (!result) continue;
    rawSessions.push(...result.sessions);
    internalCount += result.internalCount;
  }

  const result = mergeScannedSessions({
    rawSessions,
    deferDirectoryCheck: options.classifyEnv === undefined,
    classifyEnv,
    adapters,
    importedKeys: options.importedKeys,
    nativeDeletedKeys: options.nativeDeletedKeys,
    includePreviouslyRun: options.includePreviouslyRun,
    initialInternalCount: internalCount,
    sourceErrors,
    now,
  });
  const pending = new Map<string, ImportCandidate[]>();
  for (const candidate of result.candidates) {
    if (candidate.missingDir !== null || !candidate.cwd) continue;
    const key = classifyEnv.platform === "win32" ? candidate.cwd.toLowerCase() : candidate.cwd;
    const group = pending.get(key);
    if (group) group.push(candidate);
    else pending.set(key, [candidate]);
  }
  const queue = pending.values();
  const inspect = async () => {
    const probe = new DirectoryProbe(options.signal);
    try {
      for (const group of queue) {
        const info = await probe.inspect({ kind: "scan", value: group[0]!.cwd! }, options.force);
        for (const candidate of group) {
          candidate.missingDir = info.exists === null ? null : !info.exists;
          if (info.worktreeRoot) Object.assign(candidate, groupFor(candidate.cwd, false, classifyEnv, () => info.worktreeRoot ?? null));
        }
      }
    } finally { probe.close(); }
  };
  await Promise.all([inspect(), inspect()]);
  options.signal?.throwIfAborted();
  return result;
}

export const IMPORT_SOURCE_IDS = [
  'claude',
  'codex',
  'pi',
  'antigravity',
  'opencode',
  'gemini',
  'cursor',
  'copilot',
  'cline',
  'roocode',
  'kilocode',
  'goose',
  'amp',
  'qwen',
  'kimi',
  'factory',
  'workbuddy',
  'deepseek',
  't3',
  'orca',
  'paseo',
] as const;

export type ImportSourceId = (typeof IMPORT_SOURCE_IDS)[number];

export const SESSION_IMPORT_KEY_RE = /^[a-z0-9-]+:[^\s]{1,512}$/;

export const IMPORT_CONFIRM_COUNT = 50;
export const IMPORT_CONFIRM_BYTES = 1024 * 1024 * 1024;
export const MAX_TOOL_RESULT_DISPLAY_BYTES = 64 * 1024;

export type NativeHarness = 'claude' | 'codex' | 'pi';

export type ImportTargetHarness = NativeHarness | 'acp';

export function isImportSourceId(value: unknown): value is ImportSourceId {
  return typeof value === 'string' && (IMPORT_SOURCE_IDS as readonly string[]).includes(value);
}

export type HiddenCategory = 'joko' | 'temp';

export interface JokoPaths {
  readonly dataDirectories: readonly string[];
  readonly managedWorktreeRoots?: readonly string[];
  readonly managedRuntimeHomes?: readonly string[];
}

export interface ImportCandidate {
  key: string;
  source: ImportSourceId;
  sourceLabel: string;
  id: string;
  sourceSessionId: string;
  title: string;
  cwd: string | null;
  groupKey: string;
  groupLabel: string;
  groupName: string;
  groupPath: string | null;
  dialogue: boolean;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  sizeBytes: number;
  estimatedMessages: number;
  native: boolean;
  missingDir: boolean | null;
  hidden: HiddenCategory | null;
  unsupportedVersion: string | null;
}

export interface ImportScanResult {
  candidates: ImportCandidate[];
  hiddenCounts: { joko: number; temp: number; internal: number; imported: number };
  sources: Array<{ id: ImportSourceId; label: string; count: number }>;
  sourceErrors: Array<{ id: ImportSourceId; message: string }>;
  scannedAt: number;
}

export type ImportItemStatus = 'queued' | 'running' | 'ready' | 'action' | 'failed' | 'cancelled';

export type ImportItemIssue =
  | 'missing-dir'
  | 'directory-unconfirmed'
  | 'read-failed'
  | 'native-unloadable'
  | 'unsupported-version'
  | 'empty'
  | 'not-found'
  | 'disk-full';

export type ImportItemStep = 'copy' | 'messages' | 'verify';

export interface ImportItemView {
  key: string;
  source: ImportSourceId;
  title: string;
  status: ImportItemStatus;
  step: ImportItemStep | null;
  messagesWritten: number;
  mode: 'native' | 'handoff' | null;
  harness: ImportTargetHarness | null;
  harnessLabel?: string | null;
  issue: ImportItemIssue | null;
  sessionId: string | null;
}

export interface ImportJobView {
  requestId: string;
  status: 'running' | 'done' | 'cancelled';
  items: ImportItemView[];
  startedAt: number;
  finishedAt: number | null;
}

export interface SourceSession {
  source: ImportSourceId;
  sourceSessionId: string;
  title: string;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  sizeBytes: number;
  estimatedMessages?: number;
  locator: string;
  nativeTranscript?: {
    readonly profileRoot: string;
    readonly path: string;
    readonly size: number;
    readonly modifiedAt: number;
  };
  dialogue?: boolean;
  unsupportedVersion?: string;
  ranByJoko?: boolean;
  underlyingNativeKey?: string;
}

export interface ScanContext {
  readonly homeDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly jokoPaths?: JokoPaths;
  readonly signal?: AbortSignal;
}

export interface SourceListResult {
  sessions: SourceSession[];
  internalCount: number;
  unreadableCount: number;
}

export interface NormalizedImage {
  mimeType: string;
  base64Data?: string;
  filePath?: string;
}

export type NormalizedRole = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'thinking';

export interface NormalizedMessage {
  key: string;
  role: NormalizedRole;
  content: unknown;
  images?: NormalizedImage[];
  toolUseId?: string | null;
  agentMeta?: Record<string, unknown> | null;
  createdAt: number;
}

export interface ParseContext {
  jokoSessionId?: string;
  nativeSessionId?: string;
  signal?: AbortSignal;
  onBytes?: (bytes: number) => void;
  maxToolResultBytes?: number;
}

export type ReadContext = ParseContext;

export interface SourceAdapter {
  readonly id: ImportSourceId;
  readonly label: string;
  readonly native?: NativeHarness;
  readonly preferredPluginEngine?: 'antigravity' | 'deepseek';
  scan(ctx: ScanContext): Promise<SourceListResult>;
  parse(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage>;
}

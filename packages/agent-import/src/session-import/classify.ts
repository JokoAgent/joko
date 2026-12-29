import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { HiddenCategory, JokoPaths } from './types.js';

export interface ClassifyEnv {
  homeDir: string;
  appDataDir: string | null;
  jokoPaths: JokoPaths;
  tempRoots: string[];
  platform: NodeJS.Platform;
  exists: (p: string) => boolean;
  readFile: (p: string) => string | null;
}

export function stripWindowsLongPathPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice('\\\\?\\UNC\\'.length)}`;
  if (p.startsWith('\\\\?\\')) return p.slice('\\\\?\\'.length);
  return p;
}

export function isWindowsPathLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('//');
}

export function normalizeWorkingDirForStorage(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const str = String(raw);
  if (str.trim() === '') return null;
  const withoutLongPrefix = stripWindowsLongPathPrefix(isWindowsPathLike(str) ? str.trim() : str);
  const needsWindowsSlash = isWindowsPathLike(str) || isWindowsPathLike(withoutLongPrefix);
  let out = needsWindowsSlash ? withoutLongPrefix.replace(/\\/g, '/') : withoutLongPrefix;
  while (out.length > 1 && out.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

export function collapseWorktreeDirForGrouping(normalizedPath: string): string {
  const slash = isWindowsPathLike(normalizedPath) ? normalizedPath.replace(/\\/g, '/') : normalizedPath;
  const segments = slash.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]?.toLowerCase();
    if (seg === '.worktrees' && segments[i + 1]) {
      return segments.slice(0, i).join('/') || '/';
    }
    if (seg === '.claude' && segments[i + 1]?.toLowerCase() === 'worktrees' && segments[i + 2]) {
      return segments.slice(0, i).join('/') || '/';
    }
  }
  return normalizedPath;
}

export function normalizeWorkingDirForGrouping(raw: string | null | undefined): string | null {
  const stored = normalizeWorkingDirForStorage(raw);
  if (stored === null) return null;
  return collapseWorktreeDirForGrouping(stored);
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

export function defaultClassifyEnv(params: {
  homeDir?: string;
  appDataDir?: string | null;
  jokoPaths?: JokoPaths;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): ClassifyEnv {
  const procEnv = params.env ?? process.env;
  const platform = params.platform ?? process.platform;
  const homeDir = params.homeDir ?? os.homedir();
  const sysTmp = os.tmpdir();
  const realTmp = safeRealpath(sysTmp);
  const tempRoots = [
    sysTmp,
    realTmp,
    procEnv.TMPDIR,
    procEnv.TEMP,
    procEnv.TMP,
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

  return {
    homeDir,
    appDataDir: params.appDataDir ?? null,
    jokoPaths: params.jokoPaths ?? { dataDirectories: [] },
    tempRoots: [...new Set(tempRoots)],
    platform,
    exists: (p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    readFile: (p) => {
      try {
        return fs.readFileSync(p, 'utf-8');
      } catch {
        return null;
      }
    },
  };
}

function pathKey(p: string, platform: NodeJS.Platform): string {
  const stored = normalizeWorkingDirForStorage(p) ?? p;
  const n = platform === 'win32' || isWindowsPathLike(p) ? stored.replace(/\\/g, '/') : stored;
  return platform === 'win32' || platform === 'darwin' || isWindowsPathLike(p) ? n.toLowerCase() : n;
}

export function isPathInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = pathKey(child, platform);
  const p = pathKey(parent, platform).replace(/\/+$/, '');
  if (!p) return false;
  return c === p || c.startsWith(`${p}/`);
}

export function isJokoOwnedPath(cwd: string, env: ClassifyEnv): boolean {
  const roots = [
    ...env.jokoPaths.dataDirectories,
    ...(env.jokoPaths.managedWorktreeRoots ?? []),
    ...(env.jokoPaths.managedRuntimeHomes ?? []),
  ];
  for (const root of roots) {
    if (root && isPathInside(cwd, root, env.platform)) return true;
  }
  if (!env.appDataDir) return false;
  if (!isPathInside(cwd, env.appDataDir, env.platform)) return false;
  const baseKey = pathKey(env.appDataDir, env.platform).replace(/\/+$/, '');
  const rel = pathKey(cwd, env.platform).slice(baseKey.length + 1);
  const top = rel.split('/')[0] ?? '';
  return top === 'joko' || top.startsWith('joko-') || top.startsWith('@joko');
}

export function isTempPath(cwd: string, env: ClassifyEnv): boolean {
  return env.tempRoots.some((root) => isPathInside(cwd, root, env.platform));
}

export function hiddenCategoryFor(cwd: string | null, env: ClassifyEnv): HiddenCategory | null {
  if (!cwd) return null;
  if (isJokoOwnedPath(cwd, env)) return 'joko';
  if (isTempPath(cwd, env)) return 'temp';
  return null;
}

export function isCodexDatedChatDir(cwd: string, env: ClassifyEnv): boolean {
  const root = path.join(env.homeDir, 'Documents', 'Codex');
  if (!isPathInside(cwd, root, env.platform)) return false;
  const rel = pathKey(cwd, env.platform).slice(pathKey(root, env.platform).replace(/\/+$/, '').length + 1);
  return /^\d{4}-\d{2}-\d{2}(\/|$)/.test(rel);
}

export function createWorktreeResolver(env: ClassifyEnv): (cwd: string) => string | null {
  const cache = new Map<string, string | null>();
  return (cwd: string) => {
    const k = pathKey(cwd, env.platform);
    if (cache.has(k)) return cache.get(k) ?? null;
    let found: string | null = null;
    let dir = cwd;
    for (let i = 0; i < 12; i += 1) {
      const gitPath = path.join(dir, '.git');
      const gitFile = env.readFile(gitPath);
      if (gitFile !== null) {
        const m = gitFile.match(/^gitdir:\s*(.+)$/m);
        const gitdir = m?.[1]?.trim();
        if (gitdir) {
          const abs = path.isAbsolute(gitdir) || isWindowsPathLike(gitdir) ? gitdir : path.resolve(dir, gitdir);
          const wt = normalizeWorkingDirForStorage(abs)?.match(/^(.*)\/\.git\/worktrees\/[^/]+\/?$/);
          if (wt?.[1]) found = wt[1];
        }
        break;
      }
      if (env.exists(gitPath)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    cache.set(k, found);
    return found;
  };
}

export function displayPath(p: string, homeDir: string): string {
  const groupedPath = normalizeWorkingDirForGrouping(p) ?? p;
  const groupedHome = normalizeWorkingDirForGrouping(homeDir) ?? homeDir;
  const n = isWindowsPathLike(groupedPath) ? groupedPath.replace(/\\/g, '/') : groupedPath;
  const h = (isWindowsPathLike(groupedHome) ? groupedHome.replace(/\\/g, '/') : groupedHome).replace(/\/+$/, '');
  if (h && n === h) return '~';
  if (h && n.startsWith(`${h}/`)) return `~${n.slice(h.length)}`;
  return n;
}

export interface GroupInfo {
  groupKey: string;
  groupLabel: string;
  groupName: string;
  groupPath: string | null;
  dialogue: boolean;
}

export function groupFor(
  cwd: string | null,
  sourceDialogue: boolean,
  env: ClassifyEnv,
  resolveWorktree: (cwd: string) => string | null,
): GroupInfo {
  if (!cwd || sourceDialogue || isCodexDatedChatDir(cwd, env)
    || env.jokoPaths.dataDirectories.some(root => root && isPathInside(cwd, path.join(root, 'managed-workspaces'), env.platform))) {
    return { groupKey: 'dialogue', groupLabel: '', groupName: '', groupPath: null, dialogue: true };
  }
  const root = resolveWorktree(cwd) ?? cwd;
  const normalized = normalizeWorkingDirForGrouping(root) ?? root;
  const shown = displayPath(normalized, env.homeDir);
  const label = shown === '~' ? '~' : path.posix.basename(normalized) || shown;
  return {
    groupKey: pathKey(normalized, env.platform),
    groupLabel: label,
    groupName: label,
    groupPath: shown,
    dialogue: false,
  };
}

const JOKO_UI_LANGUAGE_NOTE = /\[UI language\] System note appended each turn\.[\s\S]*?Only user-facing error reports must use the interface language\.[ \t]*\n*/g;
const JOKO_HOST_BLOCK = /<(joko-[a-z0-9-]+|partner_persona|joko-skills)>[\s\S]*?<\/\1>\s*/g;
const JOKO_TAGGED_PARAGRAPH = /^\[(?:消息来源|客户端说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context|Session handoff · internal context|Session context rebuild · internal context)\][^\n]*(?:\n(?!\n)[^\n]*)*\n*/gm;

const JOKO_MARKER = new RegExp(
  [
    String.raw`\[UI language\] System note appended each turn`,
    String.raw`<(?:joko-[a-z0-9-]+|partner_persona|joko-skills)>`,
    String.raw`(?:^|\n)\[(?:(?:消息来源|客户端说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context|Session handoff · internal context|Session context rebuild · internal context)\]|From Joko Collaborator |From Joko Worker |From Joko Lead\b|From Joko Partner\b)`,
    String.raw`(?:^|\n)# Joko Memory\b`,
    String.raw`\bmcp__(?:joko_[a-z0-9_]+|partner_import|partner_connections)__`,
  ].join('|'),
);

const JOKO_TOOL_NAME = /^(?:mcp_+)?(?:joko_[a-z0-9_]+|partner_import|partner_connections)(?:_+|$)/i;

export function hasJokoInjection(text: string): boolean {
  return !!text && JOKO_MARKER.test(text);
}

export function isJokoToolName(name: string): boolean {
  return !!name && JOKO_TOOL_NAME.test(name.trim());
}

export function hasJokoToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    const rec = block as Record<string, unknown>;
    const bt = typeof rec.type === 'string' ? rec.type : '';
    const name = typeof rec.name === 'string' ? rec.name : '';
    if ((bt === 'tool_use' || bt === 'toolCall' || bt === 'function_call') && isJokoToolName(name)) {
      return true;
    }
  }
  return false;
}

export function stripJokoInjection(text: string): string {
  if (!text.includes('[') && !text.includes('<')) return text;
  return text
    .replace(JOKO_UI_LANGUAGE_NOTE, '')
    .replace(JOKO_HOST_BLOCK, '')
    .replace(JOKO_TAGGED_PARAGRAPH, '')
    .trim();
}

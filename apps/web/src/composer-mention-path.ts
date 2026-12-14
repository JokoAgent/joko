/** Serialize one selected path without treating backslashes as escape syntax. */
export function serializeComposerMentionPath(path: string, directory = false, literalBackslashes = false): string {
  const value = directory ? withDirectorySlash(path, literalBackslashes) : path;
  return needsMentionQuotes(value)
    ? `@"${value.replace(/"/gu, '\\"')}"`
    : `@${value}`;
}

/** Directory selection stays an open query so the next level can be selected. */
export function composerDirectoryQueryToken(path: string, literalBackslashes = false): string {
  const value = withDirectorySlash(path, literalBackslashes);
  return needsMentionQuotes(value)
    ? `@"${value.replace(/"/gu, '\\"')}`
    : `@${value}`;
}

function needsMentionQuotes(path: string): boolean {
  return /\s/u.test(path) || path.includes('"');
}

export function withDirectorySlash(path: string, literalBackslashes = false): string {
  return path.replace(literalBackslashes ? /\/+$/u : /[\\/]+$/u, "") + "/";
}

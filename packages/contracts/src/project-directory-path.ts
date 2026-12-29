/** Keep padded and whitespace-only directory names distinct in pickers and review. */
export function projectDirectoryLabel(value: string): string {
  return value.trim() === value ? value : JSON.stringify(value);
}

/** The suffix of the selected host's home path alias, including an empty home selection. */
export function projectHomeDirectorySuffix(path: string, windows = false): string | undefined {
  if (path === "~") return "";
  if (!path.startsWith("~/") && !(windows && path.startsWith("~\\"))) return undefined;
  const suffix = path.slice(2);
  if (/[\u0000-\u001f\u007f]/u.test(suffix) || suffix.startsWith("/")
    || windows && (suffix.startsWith("\\") || /^[A-Za-z]:/u.test(suffix))) return undefined;
  return suffix;
}

/** A service node or paired Device accepts either home marker. Only its OS interprets the suffix. */
export function nodeProjectHomeDirectorySuffix(path: string, windows: boolean): string | undefined {
  const alias = path.startsWith("~\\") ? "~/" + path.slice(2) : path;
  return projectHomeDirectorySuffix(alias, windows);
}

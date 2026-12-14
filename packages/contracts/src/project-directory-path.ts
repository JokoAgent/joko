/** The suffix of the selected host's home path alias, including an empty home selection. */
export function projectHomeDirectorySuffix(path: string, windows = false): string | undefined {
  if (path === "~") return "";
  if (!path.startsWith("~/") && !(windows && path.startsWith("~\\"))) return undefined;
  const suffix = path.slice(2);
  if (/[\u0000-\u001f\u007f]/u.test(suffix) || suffix.startsWith("/")
    || windows && (suffix.startsWith("\\") || /^[A-Za-z]:/u.test(suffix))) return undefined;
  return suffix;
}

/** Native histories may contain paths from a different host. Only a drive
 * letter or network prefix makes a backslash a directory separator. */
export function nativeCatalogDirectory(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 32_768 || /[\u0000-\u001f\u007f]/u.test(value)) return;
  let path = value;
  if (/^\\\\\?\\UNC\\/iu.test(path)) path = "//" + path.slice(8);
  else if (path.startsWith("\\\\?\\")) path = path.slice(4);
  const network = path.startsWith("\\\\") || path.startsWith("//");
  const windows = network || /^[a-z]:[\\/]/iu.test(path);
  if (!windows && !path.startsWith("/")) return;
  if (windows) path = path.replaceAll("\\", "/").trimEnd();
  path = path.replace(/\/{2,}/gu, "/");
  if (network) path = "/" + path;
  if (path.length > 1 && path.endsWith("/") && !/^[a-z]:\/$/iu.test(path)) path = path.slice(0, -1);
  if (path.split("/").some(part => part === ".." || part === ".")) return;
  return path;
}

/** Keep the execution directory intact when grouping native worktrees. */
export function nativeCatalogProjectDirectory(workingDirectory: string | undefined): string | undefined {
  if (!workingDirectory) return;
  const segments = workingDirectory.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const name = segments[index]?.toLowerCase();
    if (name === ".worktrees" && segments[index + 1]
      || name === ".claude" && segments[index + 1]?.toLowerCase() === "worktrees" && segments[index + 2]) {
      const project = segments.slice(0, index).join("/");
      return /^[a-z]:$/iu.test(project) ? project + "/" : project || "/";
    }
  }
  return workingDirectory;
}

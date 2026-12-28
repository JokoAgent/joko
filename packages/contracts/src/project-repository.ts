export interface ProjectRepository {
  readonly url: string;
  readonly name: string;
}

/** Normalize a repository pasted into a creation form. Never pass an opaque
 * remote helper, a local path, a password or a query string through to Git. */
export function parseProjectRepository(input: string): ProjectRepository | undefined {
  const raw = input.trim();
  if (!raw || raw.length > 4096 || /[\p{C}\s\\]/u.test(raw)) return;
  let address = raw;
  const scp = /^([a-z0-9_][\w.-]*)@([a-z0-9_][\w.-]*):([^/].*)$/iu.exec(raw);
  if (scp) address = "ssh://" + scp[1] + "@" + scp[2] + "/" + scp[3];
  else if (/^[\w.-]+\/[\w.-]+$/u.test(raw)) address = "https://github.com/" + raw;
  else if (/^[\w-][\w.-]*\.[\w-]+\/.+/u.test(raw)) address = "https://" + raw;
  if (!/^(?:https?|ssh):\/\/[^/]/iu.test(address)) return;
  try {
    const initial = address.split(/[?#]/u, 1)[0]!;
    if (/(?:^|\/)\.{1,2}(?:\/|$)|[\\\p{C}]/u.test(decodeURIComponent(initial))) return;
    const url = new URL(address);
    const ssh = url.protocol === "ssh:";
    if (!url.hostname || url.hostname.startsWith("-") || url.password
      || !ssh && (url.username || initial.split("/")[2]!.includes("@"))
      || ssh && (url.username && !/^[a-z0-9_][\w.-]*$/iu.test(url.username)
        || !/^(?:[a-z0-9_][\w.-]*|\[[\da-f:.]+\])$/iu.test(url.hostname))) return;
    const parts = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    const github = url.hostname.toLowerCase() === "github.com";
    if (github) parts.length = Math.min(2, parts.length);
    else if (parts.includes("-")) parts.splice(parts.indexOf("-"));
    if (parts.length < (github ? 2 : 1) || parts.some(segment => segment === "." || segment === ".."
      || segment.trim() !== segment || /[\\\p{C}\p{Zl}\p{Zp}]/u.test(segment))) return;
    const name = parts.at(-1)!.replace(/\.git$/iu, "");
    if (!name || name === "." || name === "..") return;
    parts[parts.length - 1] = name + ".git";
    url.pathname = "/" + parts.map(encodeURIComponent).join("/");
    url.search = ""; url.hash = "";
    const normalized = url.toString();
    if (normalized.length <= 4096) return { url: normalized, name };
  } catch { /* Invalid escaping or address. */ }
}

export function projectCreationFolder(input: string) {
  const clean = input.replace(/[<>:"/\\|?*\p{C}\p{Zl}\p{Zp}]/gu, "-").trim().slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/u, "").replace(/[. ]+$/u, "");
  return clean && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(clean) ? clean : "Project";
}

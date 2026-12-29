import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { DESKTOP_INPUT_DENIAL } from "@joko/core";

// Native execpolicy sees argv, not the original script. Keep these rules in
// the private runtime profile, never in the user's existing Codex installation.
const driverCommands = [
  "call", "mcp", "run_steps", "end_session", "start_session", "run_script", "kill_app", "clipboard_read", "clipboard_write",
  "agent_display", "page", "get_browser_state", "browser_prepare", "browser_cdp", "parse_visual_regions", "set_config",
  "install_extension", "cursor", "connect", "test", "set_agent_cursor", "set_agent_cursor_enabled", "set_agent_cursor_motion",
  "set_agent_cursor_style", "set_agent_cursor_theme", "set_agent_cursor_badge", "get_accessibility_tree", "launch_app",
  "list_apps", "list_windows", "get_window_state", "get_desktop_state", "verify_state", "click", "double_click", "right_click",
  "drag", "type_text", "set_value", "press_key", "hotkey", "scroll", "invoke_menu", "bring_to_front", "set_window_frame",
  "zoom", "get_screen_size", "get_cursor_position", "move_cursor", "get_agent_cursor_state", "start_recording", "stop_recording",
  "replay_trajectory"
];
const actions = [...new Set(driverCommands.flatMap(action => [action, action.replaceAll("_", "-")]))];
function forbid(...args: (string | string[])[]): string {
  return `prefix_rule(pattern=${JSON.stringify(args)}, decision="forbidden", justification=${JSON.stringify(DESKTOP_INPUT_DENIAL)})\n`;
}

export const CODEX_INPUT_RULE_FILE = "joko-computer.rules";
export const CODEX_INPUT_RULE_HEADER = "# Managed by Joko for Computer tools.\n";
export const CODEX_INPUT_RULES = CODEX_INPUT_RULE_HEADER + [
  ...["cua-driver", "cua-driver.exe"].flatMap(driver => [
    forbid(driver, actions), forbid(driver, "permissions", ["grant", "vnc"]), forbid(driver, "skills", ["install", "update"]),
    forbid(driver, "config", ["set", "reset"]), forbid(driver, "recording", ["start"]), forbid(driver, "update", ["--apply"])
  ]),
  ...["cliclick", "wtype", "dotool", "dotoolc", "xvkbd", "nircmd", "nircmd.exe", "nircmdc", "nircmdc.exe"].map(name => forbid(name)),
  ...["xdotool", "ydotool", "xte"].map(name => forbid(name, ["key", "type", "click", "mousemove", "mousedown", "mouseup"]))
].join("");

/** Shared with the audited Node executable on a paired device. No module captures. */
async function publishRules(io: typeof fs, paths: typeof path, root: string, components: readonly string[],
  filename: string, header: string, body: string, nonce: string): Promise<void> {
  const unsafe = new Error("The managed Codex rule directory or file is unsafe or already in use.");
  let directory = paths.resolve(root);
  if (paths.relative(directory, await io.realpath(directory)) || !(await io.lstat(directory)).isDirectory()) throw unsafe;
  for (const component of [...components, "rules"]) {
    directory = paths.join(directory, component);
    try { await io.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await io.lstat(directory);
    if (!info.isDirectory() || paths.relative(directory, await io.realpath(directory))
      || (process.platform !== "win32" && ((info.mode & 0o022) || info.uid !== process.getuid!()))) throw unsafe;
  }
  const file = paths.join(directory, filename);
  const existing = await io.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) {
    if (!existing.isFile() || existing.nlink !== 1n || existing.size > 65536n
      || (process.platform !== "win32" && ((existing.mode & 0o022n) || existing.uid !== BigInt(process.getuid!())))) throw unsafe;
    const previous = await io.readFile(file, "utf8");
    if (previous === body) return;
    if (!previous.startsWith(header)) throw unsafe;
  }
  const temporary = paths.join(directory, "." + nonce + ".tmp");
  const handle = await io.open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(body); }
    finally { await handle.close(); }
    if (paths.relative(directory, await io.realpath(directory))) throw unsafe;
    if (existing) {
      const current = await io.lstat(file, { bigint: true });
      if (current.dev !== existing.dev || current.ino !== existing.ino || current.ctimeNs !== existing.ctimeNs) throw unsafe;
      await io.rename(temporary, file);
    } else {
      try { await io.link(temporary, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const current = await io.lstat(file);
        if (!current.isFile() || current.nlink !== 1 || current.size !== Buffer.byteLength(body) || await io.readFile(file, "utf8") !== body) throw unsafe;
      }
    }
  } finally {
    await io.unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function preparePrivateCodexRules(home: string): Promise<void> {
  const resolved = await fs.realpath(home);
  for (const native of new Set([process.env.CODEX_HOME, path.join(homedir(), ".codex"), path.join(userInfo().homedir, ".codex")])) {
    if (!native) continue;
    const external = await fs.realpath(native).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (external && !path.relative(external, resolved)) throw new Error("The native Codex profile is not a private task directory.");
  }
  await publishRules(fs, path, home, [], CODEX_INPUT_RULE_FILE, CODEX_INPUT_RULE_HEADER, CODEX_INPUT_RULES, randomUUID());
}

export function pairedCodexRulesProgram(): string {
  return `(${publishRules.toString()})(require("node:fs/promises"), require("node:path"), process.cwd(),
    [".joko", "runtime", "v1", "codex-home"], ${JSON.stringify(CODEX_INPUT_RULE_FILE)}, ${JSON.stringify(CODEX_INPUT_RULE_HEADER)},
    ${JSON.stringify(CODEX_INPUT_RULES)}, require("node:crypto").randomUUID()).catch(() => { process.exitCode = 1; });`;
}

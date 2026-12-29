import { execFileSync } from "node:child_process";
import { link, lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeTestDirectory } from "./test-paths.js";
import {
  CODEX_INPUT_RULE_FILE, CODEX_INPUT_RULE_HEADER, CODEX_INPUT_RULES, pairedCodexRulesProgram, preparePrivateCodexRules
} from "./codex-desktop-input.js";
import {
  REMOTE_CODEX_EXPECTED_VERSION, REMOTE_CODEX_PROFILE_SUFFIX, REMOTE_CODEX_RULES_SCRIPT, REMOTE_CODEX_SENTINEL_SUFFIX
} from "./remote-codex-installation.js";

const scratch = async () => realpath(await makeTestDirectory(join(tmpdir(), "joko-input-rules-")));
const file = (home: string) => join(home, "rules", CODEX_INPUT_RULE_FILE);

it("preserves other rules and only replaces an owned stale rule once", async () => {
  const home = await scratch();
  await mkdir(join(home, "rules"), { mode: 0o700 });
  const unrelated = join(home, "rules", "project.rules");
  await writeFile(unrelated, "# user");
  await writeFile(file(home), CODEX_INPUT_RULE_HEADER + "old", { mode: 0o600 });
  await preparePrivateCodexRules(home);
  expect(await readFile(file(home), "utf8")).toBe(CODEX_INPUT_RULES);
  const identity = await lstat(file(home), { bigint: true });
  await preparePrivateCodexRules(home);
  expect(await lstat(file(home), { bigint: true })).toMatchObject({ ino: identity.ino, mtimeNs: identity.mtimeNs, nlink: 1n });
  expect(await readFile(unrelated, "utf8")).toBe("# user");
  expect(await readdir(join(home, "rules"))).toHaveLength(2);
});

it.each(["native", "directory link", "hard link", "foreign rule"])("refuses a %s without changing its target", async kind => {
  const home = await scratch(), other = await scratch();
  const marker = join(other, "marker");
  await writeFile(marker, CODEX_INPUT_RULE_HEADER + "keep", { mode: 0o600 });
  if (kind === "directory link") await symlink(other, join(home, "rules"), "junction");
  else if (kind === "native") vi.stubEnv("CODEX_HOME", home);
  else {
    await mkdir(join(home, "rules"), { mode: 0o700 });
    if (kind === "hard link") await link(marker, file(home));
    else await writeFile(file(home), "# user", { mode: 0o600 });
  }
  try {
    await expect(preparePrivateCodexRules(home)).rejects.toThrow();
    expect(await readFile(marker, "utf8")).toBe(CODEX_INPUT_RULE_HEADER + "keep");
    expect(await readdir(other)).toEqual(["marker"]);
    if (kind === "foreign rule") expect(await readFile(file(home), "utf8")).toBe("# user");
    if (kind === "native") expect(await readdir(home)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

it("provisions the serialized peer policy only under the captured workspace and rejects a redirected ancestor", async () => {
  const root = await scratch(), other = await scratch();
  const publish = (cwd: string) => execFileSync(process.execPath, ["-e", pairedCodexRulesProgram()], { cwd, stdio: "pipe" });
  publish(root);
  expect(await readFile(file(join(root, REMOTE_CODEX_PROFILE_SUFFIX)), "utf8")).toBe(CODEX_INPUT_RULES);
  await symlink(root, join(other, ".joko"), "junction");
  expect(() => publish(other)).toThrow();
  expect(await readdir(root)).toEqual([".joko"]);
});

it.runIf(process.platform !== "win32")("publishes the same SSH policy only for the exact admitted home", async () => {
  const root = await scratch(), profile = join(root, REMOTE_CODEX_PROFILE_SUFFIX);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const publish = (expected = profile) => execFileSync("/bin/sh", ["-c", REMOTE_CODEX_RULES_SCRIPT, "joko-rules", expected],
    { cwd: root, env: { ...process.env, HOME: root }, stdio: "pipe" });
  expect(() => publish()).toThrow();
  await writeFile(join(root, REMOTE_CODEX_SENTINEL_SUFFIX), "joko-codex-runtime-v1:" + REMOTE_CODEX_EXPECTED_VERSION, { mode: 0o600 });
  expect(() => publish(root)).toThrow();
  await expect(lstat(file(profile))).rejects.toMatchObject({ code: "ENOENT" });
  publish();
  expect(await readFile(file(profile), "utf8")).toBe(CODEX_INPUT_RULES);
  await writeFile(file(profile), "# user");
  expect(() => publish()).toThrow();
  expect(await readFile(file(profile), "utf8")).toBe("# user");
});

const binary = process.env.JOKO_CODEX_HOSTED_TEST_BINARY;
it.runIf(binary)("checks desktop commands with the installed native Codex execpolicy parser", async () => {
  const home = await scratch();
  await preparePrivateCodexRules(home);
  const check = (args: string[]) => JSON.parse(execFileSync(binary!,
    ["execpolicy", "check", "--rules", file(home), "--resolve-host-executables", "--", ...args],
    { env: { ...process.env, CODEX_HOME: home }, cwd: home, encoding: "utf8" }));
  for (const args of [
    ["cua-driver", "call", "run_steps"], [join(home, "cua-driver"), "type-text"], ["cua-driver.exe", "press_key"],
    ["cua-driver", "permissions", "vnc"], ["cua-driver", "skills", "install"], ["cua-driver", "update", "--apply"],
    ["cua-driver", "clipboard_read"], ["cliclick", "c:5,5"], ["xdotool", "key", "X"], ["nircmd.exe", "sendkeypress"]
  ]) expect(check(args).decision, args.join(" ")).toBe("forbidden");
  for (const args of [
    ["cua-driver", "status"], ["cua-driver", "check_permissions"], ["cua-driver", "permissions", "status"],
    ["cua-driver", "--version"], ["xdotool", "getactivewindow"], ["rg", "cua-driver click"]
  ]) expect(check(args).matchedRules, args.join(" ")).toEqual([]);
}, 45_000);

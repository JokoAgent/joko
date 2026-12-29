import { posix as remotePath } from "node:path";
import { TextDecoder } from "node:util";
import { CODEX_INPUT_RULE_FILE, CODEX_INPUT_RULE_HEADER, CODEX_INPUT_RULES } from "./codex-desktop-input.js";

import type { RemoteProcessHandle, RemoteProcessTransportPort } from "@joko/remote-ssh";
import { LOCAL_CODEX_RUNTIME_ASSETS, LOCAL_CODEX_RUNTIME_VERSION, codexPackageDownloadUrl } from "./local-codex-runtime.js";

export const REMOTE_CODEX_EXPECTED_VERSION = LOCAL_CODEX_RUNTIME_VERSION;
export const REMOTE_CODEX_EXPECTED_VERSION_OUTPUT = `codex-cli ${REMOTE_CODEX_EXPECTED_VERSION}`;
export const REMOTE_CODEX_PROFILE_SUFFIX = ".joko/runtime/v1/codex-home";
const PACKAGE_PATH = "packages/standalone/current";
export const REMOTE_CODEX_BINARY_SUFFIX = `${REMOTE_CODEX_PROFILE_SUFFIX}/${PACKAGE_PATH}/bin/codex`;
export const REMOTE_CODEX_SENTINEL_SUFFIX = `${REMOTE_CODEX_PROFILE_SUFFIX}/.joko-runtime-ready-v1`;

const PROBE_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const UNINSTALL_TIMEOUT_MS = 10_000;
const MAXIMUM_COMMAND_OUTPUT_BYTES = 64 * 1_024;
const SENTINEL_VALUE = `joko-codex-runtime-v1:${REMOTE_CODEX_EXPECTED_VERSION}`;
const PACKAGE_SELECTION = Object.entries({
  "Linux:x86_64": "linux-x64", "Linux:aarch64": "linux-arm64", "Linux:arm64": "linux-arm64",
  "Darwin:x86_64": "darwin-x64", "Darwin:arm64": "darwin-arm64"
}).map(([machine, platform]) => {
  const asset = LOCAL_CODEX_RUNTIME_ASSETS[platform]!;
  return `  ${machine}) url='${codexPackageDownloadUrl(asset)}'; size=${asset.size}; digest='${asset.sha256}' ;;`;
}).join("\n");

const PROFILE_CHECK = `home=\${HOME-}
case "$home" in /*) ;; *) exit 20 ;; esac
home=$(cd "$home" 2>/dev/null && pwd -P) || exit 20
joko="\${home%/}/.joko"
profile="$joko/runtime/v1/codex-home"
binary="$profile/${PACKAGE_PATH}/bin/codex"
sentinel="$profile/.joko-runtime-ready-v1"
owner_uid=$(id -u)
owner_mode() { stat -c '%u %a' "$1" 2>/dev/null || stat -f '%u %Lp' "$1" 2>/dev/null; }
owned_path() {
  [ ! -L "$1" ] || return 1
  path_mode=$(owner_mode "$1") || return 1
  case "$path_mode" in "$owner_uid "[0-7][0145][0145]) return 0 ;; esac
  return 1
}
owned_directory() {
  [ -d "$1" ] && owned_path "$1" && [ "$(cd "$1" 2>/dev/null && pwd -P)" = "$1" ]
}
owned_file() { [ -f "$1" ] && owned_path "$1"; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
check_profile() {
  profile_exists=1
  for directory in "$joko" "$joko/runtime" "$joko/runtime/v1" "$profile"; do
    if ! exists "$directory"; then
      if [ "$1" != create ]; then profile_exists=0; return; fi
      mkdir "$directory" 2>/dev/null || true
    fi
    owned_directory "$directory" || exit 20
  done
  if exists "$sentinel"; then owned_file "$sentinel" || exit 20; fi
}`;

const PACKAGE_LAYOUT_CHECK = `has_complete_package() {
  for directory in "$1" "$1/bin" "$1/codex-path" "$1/codex-resources"; do
    owned_directory "$directory" || return 1
  done
  for entry in bin/codex bin/codex-code-mode-host codex-path/rg; do
    owned_file "$1/$entry" && [ -x "$1/$entry" ] || return 1
  done
  owned_file "$1/codex-package.json" && [ -s "$1/codex-package.json" ]
}`;

const PROFILE_LOCK = `lock="$profile/.joko-install-lock"
guard="$profile/.joko-runtime-operation"
owner_tmp=""
owner_claim=""
legacy_owned=0
busy() { printf '%s\\n' JOKO_BUSY; exit 73; }
process_birth() {
  if [ -r "/proc/$1/stat" ] && [ -r /proc/sys/kernel/random/boot_id ]; then
    started=$(sed 's/^.*) //' "/proc/$1/stat" 2>/dev/null | awk '$20 ~ /^[0-9]+$/ {print $20}')
    [ -n "$started" ] || return 1
    printf 'linux:%s:%s\\n' "$(cat /proc/sys/kernel/random/boot_id)" "$started"
  else
    LC_ALL=C ps -p "$1" -o lstart= -o comm= 2>/dev/null | sed 's/^[[:space:]]*/posix:/'
  fi
}
process_retired() {
  case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
  [ "\${#1}" -le 10 ] || return 1
  live_pid=$(LC_ALL=C ps -p "$1" -o pid= 2>/dev/null || true)
  [ -n "$live_pid" ] || return 0
  current_birth=$(process_birth "$1") || return 1
  [ -n "$2" ] && [ -n "$current_birth" ] && [ "$current_birth" != "$2" ]
}
acquire_profile_lock() {
  command -v ps >/dev/null 2>&1 || exit 20
  self_birth=$(process_birth "$$") || exit 20
  [ -n "$self_birth" ] || exit 20
  owner_tmp=$(mktemp "$profile/.joko-writer.XXXXXX") || exit 20
  printf '%s\\n%s\\n' "$$" "$self_birth" > "$owner_tmp"
  if ! mkdir "$guard" 2>/dev/null; then
    owned_directory "$guard" && [ "$(owner_mode "$guard")" = "$owner_uid 700" ] || exit 20
    for holder in "$guard"/owner-*; do
      exists "$holder" || continue
      owned_file "$holder" || exit 20
      holder_pid=$(sed -n '1p' "$holder" 2>/dev/null) || busy
      holder_birth=$(sed -n '2p' "$holder" 2>/dev/null) || busy
      [ -n "$holder_birth" ] && process_retired "$holder_pid" "$holder_birth" || busy
      rm -f "$holder"
    done
    rmdir "$guard" 2>/dev/null || busy
    mkdir "$guard" 2>/dev/null || busy
  fi
  claim="$guard/owner-\${owner_tmp##*.}"
  ln "$owner_tmp" "$claim" 2>/dev/null || busy
  owner_claim="$claim"
  rm -f "$owner_tmp"
  owner_tmp=""
  for holder in "$guard"/owner-*; do
    [ "$holder" = "$owner_claim" ] || busy
  done
  if exists "$lock"; then
    owned_directory "$lock" && [ "$(owner_mode "$lock")" = "$owner_uid 700" ] || exit 20
    owned_file "$lock/pid" || busy
    old_pid=$(cat "$lock/pid") || busy
    old_birth=""
    if exists "$lock/birth"; then owned_file "$lock/birth" || exit 20; old_birth=$(cat "$lock/birth") || busy; fi
    process_retired "$old_pid" "$old_birth" || busy
    for entry in "$lock"/* "$lock"/.[!.]* "$lock"/..?*; do
      exists "$entry" || continue
      case "$entry" in "$lock/pid"|"$lock/birth") ;; *) busy ;; esac
    done
    rm -f "$lock/pid" "$lock/birth"
    rmdir "$lock" 2>/dev/null || busy
  fi
  mkdir "$lock" 2>/dev/null || busy
  legacy_owned=1
  printf '%s\\n' "$$" > "$lock/pid"
  printf '%s\\n' "$self_birth" > "$lock/birth"
}
release_profile_lock() {
  if [ "$legacy_owned" -eq 1 ]; then
    rm -f "$lock/pid" "$lock/birth"
    rmdir "$lock" 2>/dev/null || true
  fi
  if [ -n "$owner_claim" ]; then
    rm -f "$owner_claim"
    rmdir "$guard" 2>/dev/null || true
  fi
  if [ -n "$owner_tmp" ]; then rm -f "$owner_tmp"; fi
}`;

// A probe does not install or change runtime files. Validate the same home
// again at launch before publishing a policy into the admitted profile.
export const REMOTE_CODEX_RULES_SCRIPT = `set -eu
umask 077
${PROFILE_CHECK}
check_profile read
[ "$profile_exists" -eq 1 ] && [ "$profile" = "$1" ] && [ "$(owner_mode "$profile")" = "$owner_uid 700" ] || exit 20
[ -f "$sentinel" ] && [ "$(cat "$sentinel")" = "${SENTINEL_VALUE}" ] || exit 20
directory="$profile/rules"
if ! exists "$directory"; then mkdir "$directory" 2>/dev/null || true; fi
owned_directory "$directory" || exit 20
file="$directory/${CODEX_INPUT_RULE_FILE}"
policy() {
  cat <<'JOKO_RULES'
${CODEX_INPUT_RULES}JOKO_RULES
}
valid_rule() {
  owned_file "$file" && [ "$(stat -c '%h' "$file" 2>/dev/null || stat -f '%l' "$file")" = 1 ] &&
    [ "$(head -c 128 "$file" | head -n 1)" = '${CODEX_INPUT_RULE_HEADER.trimEnd()}' ]
}
if exists "$file"; then
  valid_rule || exit 20
  if policy | cmp -s - "$file"; then exit 0; fi
fi
stage=$(mktemp "$directory/.joko-rules.XXXXXX")
trap 'rm -f "$stage"' EXIT
policy > "$stage"
owned_directory "$directory" || exit 20
if exists "$file"; then
  valid_rule || exit 20
  mv -f "$stage" "$file"
else
  ln "$stage" "$file"
fi`;

const RUNTIME_PROBE_SCRIPT = `set -eu
${PROFILE_CHECK}
${PACKAGE_LAYOUT_CHECK}
workspace=$(pwd -P)
check_profile read
version=""
if [ "$profile_exists" -eq 1 ] && [ "$(owner_mode "$profile")" = "$owner_uid 700" ] && has_complete_package "$profile/${PACKAGE_PATH}"; then
  version=$("$binary" --version 2>/dev/null || true)
fi
state=not_installed
if [ -f "$sentinel" ] && [ "$(cat "$sentinel" 2>/dev/null || true)" = "${SENTINEL_VALUE}" ] && [ "$version" = "${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}" ]; then
  state=ready
fi
printf '%s\\0%s\\0%s\\0%s\\0%s\\0' "$workspace" "$profile" "$binary" "$version" "$state"`;

const INSTALL_SCRIPT = `set -eu
umask 077
${PROFILE_CHECK}
${PACKAGE_LAYOUT_CHECK}
${PROFILE_LOCK}
stage="$profile/.joko-install-stage"
next="$profile/.joko-next-packages"
previous="$profile/.joko-previous-packages"
reinstall=\${1-0}
old_moved=0
new_moved=0
success=0
cleanup_package=0
sentinel_tmp=""
cleanup() {
  if [ "$cleanup_package" -eq 1 ]; then
    if [ "$success" -ne 1 ]; then
      if [ "$new_moved" -eq 1 ]; then rm -rf "$profile/packages"; fi
      if [ "$old_moved" -eq 1 ] && [ -e "$previous" ]; then mv "$previous" "$profile/packages" 2>/dev/null || true; fi
    fi
    rm -rf "$stage" "$next"
    if [ "$success" -eq 1 ]; then rm -rf "$previous"; fi
    if [ -n "$sentinel_tmp" ]; then rm -f "$sentinel_tmp"; fi
  fi
  release_profile_lock
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
check_profile create
acquire_profile_lock
chmod 700 "$profile"
for path in "$stage" "$next" "$previous" "$profile/packages"; do
  if exists "$path"; then owned_directory "$path" || exit 20; fi
done
cleanup_package=1
printf '%s\\n' 'JOKO_PHASE probing'
current_version=""
if has_complete_package "$profile/${PACKAGE_PATH}"; then current_version=$("$binary" --version 2>/dev/null || true); fi
if [ "$reinstall" != "1" ] && [ -f "$sentinel" ] && [ "$(cat "$sentinel" 2>/dev/null || true)" = "${SENTINEL_VALUE}" ] && [ "$current_version" = "${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}" ]; then
  printf '%s\\n' 'JOKO_PHASE validating'
  printf '%s\\n' 'JOKO_PHASE complete'
  success=1
  exit 0
fi
if [ ! -e "$profile/packages" ] && [ -e "$previous" ]; then mv "$previous" "$profile/packages"; fi
rm -rf "$stage" "$next"
if [ -e "$profile/packages" ]; then rm -rf "$previous"; fi
case "$(uname -s):$(uname -m)" in
${PACKAGE_SELECTION}
  *) exit 40 ;;
esac
staged_package="$stage/${PACKAGE_PATH}"
archive="$stage/runtime.tar.gz"
mkdir -p "$staged_package"
printf '%s\\n' 'JOKO_PHASE downloading'
if ! curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 30 --max-time 480 --max-filesize "$size" -o "$archive" "$url" >/dev/null 2>&1; then
  exit 41
fi
[ "$(wc -c < "$archive")" -eq "$size" ] || exit 42
if command -v sha256sum >/dev/null 2>&1; then
  checksum=$(sha256sum "$archive")
elif command -v shasum >/dev/null 2>&1; then
  checksum=$(shasum -a 256 "$archive")
else
  exit 42
fi
case "$checksum" in "$digest"[[:space:]]*) ;; *) exit 42 ;; esac
printf '%s\\n' 'JOKO_PHASE installing'
if ! tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$staged_package" >/dev/null 2>&1; then
  exit 43
fi
staged_binary="$staged_package/bin/codex"
has_complete_package "$staged_package" || exit 44
[ "$("$staged_binary" --version 2>/dev/null || true)" = "${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}" ] || exit 45
mv "$stage/packages" "$next"
if [ -e "$profile/packages" ]; then
  mv "$profile/packages" "$previous"
  old_moved=1
fi
mv "$next" "$profile/packages"
new_moved=1
printf '%s\\n' 'JOKO_PHASE validating'
has_complete_package "$profile/${PACKAGE_PATH}" || exit 46
[ "$("$binary" --version 2>/dev/null || true)" = "${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}" ] || exit 47
sentinel_tmp=$(mktemp "$profile/.joko-runtime-ready-v1.tmp.XXXXXX")
printf '%s\\n' '${SENTINEL_VALUE}' > "$sentinel_tmp"
mv "$sentinel_tmp" "$sentinel"
sentinel_tmp=""
success=1
printf '%s\\n' 'JOKO_PHASE complete'`;

const UNINSTALL_SCRIPT = `set -eu
umask 077
${PROFILE_CHECK}
${PROFILE_LOCK}
check_profile read
[ "$profile_exists" -eq 1 ] || exit 0
trap release_profile_lock EXIT
trap 'exit 130' HUP INT TERM
acquire_profile_lock
rm -f "$sentinel"`;

export type RemoteCodexInstallPhase = "probing" | "downloading" | "installing" | "validating" | "complete";

export interface RemoteCodexInstallationProbe {
  readonly state: "ready" | "not_installed";
  readonly workspaceRoot: string;
  readonly profileRoot: string;
  readonly executable: string;
  readonly installedVersion?: string;
}

export class RemoteCodexInstallationError extends Error {
  readonly code: "busy" | "command_failed" | "cancelled";
  readonly stateMayHaveChanged: boolean;

  constructor(
    code: RemoteCodexInstallationError["code"],
    message: string,
    options?: { readonly stateMayHaveChanged?: boolean }
  ) {
    super(message);
    this.name = "RemoteCodexInstallationError";
    this.code = code;
    this.stateMayHaveChanged = options?.stateMayHaveChanged === true;
  }
}

export async function probeRemoteCodexInstallation(
  processes: RemoteProcessTransportPort,
  workspaceRoot: string,
  assertCurrent: () => void,
  signal?: AbortSignal
): Promise<RemoteCodexInstallationProbe> {
  if (!normalizedAbsoluteRemotePath(workspaceRoot)) throw installationFault("The remote Codex workspace path is invalid.");
  assertCurrent();
  const result = await runRemoteCommand(processes, {
    executable: "/bin/sh",
    args: ["-c", RUNTIME_PROBE_SCRIPT],
    cwd: workspaceRoot,
    timeoutMs: PROBE_TIMEOUT_MS,
    signal
  });
  assertCurrent();
  if (result.exitCode !== 0) throw installationFault("The fixed remote Codex runtime probe failed.");
  const fields = nulFields(result.stdout, 5);
  const canonicalWorkspace = fields[0]!;
  const profileRoot = fields[1]!;
  const executable = fields[2]!;
  const installedVersion = fields[3]!;
  const state = fields[4]!;
  if (!normalizedAbsoluteRemotePath(canonicalWorkspace)
    || !normalizedAbsoluteRemotePath(profileRoot)
    || !normalizedAbsoluteRemotePath(executable)
    || executable !== remotePath.join(profileRoot, PACKAGE_PATH, "bin", "codex")
    || (state !== "ready" && state !== "not_installed")
    || (state === "ready" && installedVersion !== REMOTE_CODEX_EXPECTED_VERSION_OUTPUT)) {
    throw installationFault("The fixed remote Codex runtime probe returned invalid metadata.");
  }
  return Object.freeze({
    state,
    workspaceRoot: canonicalWorkspace,
    profileRoot,
    executable,
    ...(installedVersion === "" ? {} : { installedVersion: versionValue(installedVersion) })
  });
}

export async function installRemoteCodex(
  processes: RemoteProcessTransportPort,
  options: {
    readonly reinstall: boolean;
    readonly assertCurrent: () => void;
    readonly beginEffect?: () => void;
    readonly signal?: AbortSignal;
    readonly onPhase?: (phase: RemoteCodexInstallPhase) => void;
  }
): Promise<RemoteCodexInstallationProbe> {
  options.assertCurrent();
  let lineBuffer = "";
  const seen = new Set<RemoteCodexInstallPhase>();
  const acceptOutput = (chunk: Buffer): void => {
    lineBuffer += chunk.toString("utf8");
    if (lineBuffer.length > 1_024) throw installationFault("The remote Codex installer emitted invalid progress.", true);
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const match = /^JOKO_PHASE (probing|downloading|installing|validating|complete)$/u.exec(line.trim());
      if (match?.[1] === undefined) continue;
      const phase = match[1] as RemoteCodexInstallPhase;
      if (!seen.has(phase)) {
        seen.add(phase);
        options.onPhase?.(phase);
      }
    }
  };
  const result = await runRemoteCommand(processes, {
    executable: "/bin/sh",
    args: ["-s", "--", options.reinstall ? "1" : "0"],
    cwd: "/",
    input: INSTALL_SCRIPT,
    beforeInput: options.beginEffect ?? options.assertCurrent,
    timeoutMs: INSTALL_TIMEOUT_MS,
    signal: options.signal,
    onStdout: acceptOutput
  });
  options.assertCurrent();
  if (result.exitCode === 73 || result.stdout.includes(Buffer.from("JOKO_BUSY", "utf8"))) {
    throw new RemoteCodexInstallationError("busy", "The remote Codex runtime installer is already active.");
  }
  if (result.exitCode !== 0) throw installationFault("The fixed remote Codex runtime installation failed.", true);
  const installed = await probeRemoteCodexInstallation(processes, "/", options.assertCurrent, options.signal);
  if (installed.state !== "ready") throw installationFault("The fixed remote Codex runtime did not validate after installation.", true);
  return installed;
}

export async function uninstallRemoteCodex(
  processes: RemoteProcessTransportPort,
  assertCurrent: () => void,
  signal?: AbortSignal
): Promise<RemoteCodexInstallationProbe> {
  assertCurrent();
  const result = await runRemoteCommand(processes, {
    executable: "/bin/sh",
    args: ["-c", UNINSTALL_SCRIPT],
    cwd: "/",
    timeoutMs: UNINSTALL_TIMEOUT_MS,
    signal
  });
  assertCurrent();
  if (result.exitCode === 73) throw new RemoteCodexInstallationError("busy", "The remote Codex runtime installer is already active.");
  if (result.exitCode !== 0) throw installationFault("The fixed remote Codex runtime uninstall marker could not be removed.", true);
  const probe = await probeRemoteCodexInstallation(processes, "/", assertCurrent, signal);
  if (probe.state !== "not_installed") throw installationFault("The fixed remote Codex runtime remained admitted after uninstall.", true);
  return probe;
}

interface RemoteCommandInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly input?: string | Buffer;
  readonly beforeInput?: () => void;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onStdout?: (chunk: Buffer) => void;
}

async function runRemoteCommand(
  processes: RemoteProcessTransportPort,
  input: RemoteCommandInput
): Promise<{ readonly stdout: Buffer; readonly exitCode: number | null }> {
  if (input.signal?.aborted) throw cancelledFault(false);
  const lifetime = new AbortController();
  const onOpenAbort = (): void => lifetime.abort();
  input.signal?.addEventListener("abort", onOpenAbort, { once: true });
  let handle: RemoteProcessHandle;
  try {
    handle = await processes.open({
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      signal: lifetime.signal
    });
  } catch {
    input.signal?.removeEventListener("abort", onOpenAbort);
    if (input.signal?.aborted) throw cancelledFault(false);
    throw installationFault("The remote Codex command could not be started.");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let exited = handle.exitCode !== null || handle.signalCode !== null;
    let exitCode = handle.exitCode;
    const timer = setTimeout(() => fail(installationFault("The remote Codex command timed out.", true)), input.timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      input.signal?.removeEventListener("abort", onOpenAbort);
      handle.stdout.removeListener("data", onData);
      handle.stdout.removeListener("end", complete);
      handle.stderr.removeListener("end", complete);
      handle.stdout.removeListener("error", onStreamError);
      handle.stderr.removeListener("error", onStreamError);
      handle.stdin.removeListener("error", onStreamError);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      lifetime.abort();
      try { handle.kill("SIGTERM"); } catch { /* The channel may already be closed. */ }
      reject(error);
    };
    const abort = (): void => fail(cancelledFault(true));
    const onStreamError = (): void => fail(installationFault("The remote Codex command stream failed.", true));
    const complete = (): void => {
      if (settled || !exited || !handle.stdout.readableEnded || !handle.stderr.readableEnded) return;
      settled = true;
      cleanup();
      resolve(Object.freeze({ stdout: Buffer.concat(chunks, bytes), exitCode }));
    };
    const onData = (chunk: Buffer | string): void => {
      const value = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += value.byteLength;
      if (bytes > MAXIMUM_COMMAND_OUTPUT_BYTES) {
        fail(installationFault("The remote Codex command exceeded its output limit.", true));
        return;
      }
      chunks.push(Buffer.from(value));
      try {
        input.onStdout?.(value);
      } catch {
        fail(installationFault("The remote Codex installer emitted invalid progress.", true));
      }
    };
    input.signal?.addEventListener("abort", abort, { once: true });
    handle.stdout.on("data", onData);
    handle.stdout.once("end", complete);
    handle.stderr.once("end", complete);
    handle.stdout.once("error", onStreamError);
    handle.stderr.once("error", onStreamError);
    handle.stdin.once("error", onStreamError);
    handle.stderr.resume();
    handle.once("error", onStreamError);
    handle.once("exit", (code) => {
      exited = true;
      exitCode = code;
      complete();
    });
    if (input.signal?.aborted) { abort(); return; }
    try { input.beforeInput?.(); }
    catch (error) { fail(error); return; }
    try {
      handle.stdin.end(input.input);
    } catch {
      fail(installationFault("The remote Codex command stream failed.", true));
    }
    if (input.signal?.aborted) abort();
    else complete();
  });
}

function normalizedAbsoluteRemotePath(value: string): boolean {
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f\\]/u.test(value)
    && remotePath.isAbsolute(value)
    && remotePath.normalize(value) === value;
}

function nulFields(value: Buffer, count: number): string[] {
  const fields: string[] = [];
  let offset = 0;
  for (let index = 0; index < value.byteLength; index += 1) {
    if (value[index] !== 0) continue;
    fields.push(decodeUtf8(value.subarray(offset, index)));
    offset = index + 1;
  }
  if (fields.length !== count || offset !== value.byteLength) {
    throw installationFault("The remote Codex runtime probe returned invalid metadata.");
  }
  return fields;
}

function decodeUtf8(value: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw installationFault("The remote Codex runtime probe returned invalid metadata.");
  }
}

function versionValue(output: string): string {
  const match = /^codex-cli ([0-9A-Za-z][0-9A-Za-z.+-]{0,63})$/u.exec(output);
  if (match?.[1] === undefined) throw installationFault("The fixed remote Codex runtime reported an invalid version.");
  return match[1];
}

function installationFault(message: string, stateMayHaveChanged = false): RemoteCodexInstallationError {
  return new RemoteCodexInstallationError("command_failed", message, { stateMayHaveChanged });
}

function cancelledFault(stateMayHaveChanged: boolean): RemoteCodexInstallationError {
  return new RemoteCodexInstallationError("cancelled", "The remote Codex command was cancelled.", { stateMayHaveChanged });
}

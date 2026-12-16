import type { ComputerCommandRunner } from "./process-runner.js";
import type { ComputerWindowsFallbackTool } from "./windows-fallback.js";

export const LINUX_X11_EWMH_FALLBACK_SOURCE = "linux_x11_ewmh_fallback";
export const LINUX_X11_EWMH_PYTHON_PATH = "/usr/bin/python3";
export const LINUX_X11_EWMH_TIMEOUT_MS = 4_000;

export interface LinuxX11ProcessSnapshotEntry {
  readonly pid: number;
  readonly parent_pid?: number;
  readonly name?: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly executable?: string;
}

export interface LinuxX11FallbackWindow {
  readonly window_id: number;
  readonly pid?: number;
  readonly app_name: string;
  readonly title: string;
  readonly wm_class?: string;
  readonly remote_client?: boolean;
  readonly client_machine?: string;
  readonly z_index: number | null;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly is_visible: boolean;
  readonly is_minimized: boolean;
  readonly is_on_screen: boolean;
  readonly source: typeof LINUX_X11_EWMH_FALLBACK_SOURCE;
  readonly accessibility_unavailable: true;
  readonly process?: LinuxX11ProcessSnapshotEntry;
}

export interface LinuxX11EwmhFallbackSnapshot {
  readonly windows: readonly LinuxX11FallbackWindow[];
  readonly processes: ReadonlyMap<number, LinuxX11ProcessSnapshotEntry>;
  readonly truncated: boolean;
  readonly totalWindowCount?: number;
}

const LOCAL_X11_DISPLAY_RE = /^:([0-9]{1,5})(?:\.[0-9]{1,2})?$/u;

export function isLinuxX11EwmhSession(
  platform: NodeJS.Platform | string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (platform !== "linux") return false;
  if (env["WAYLAND_DISPLAY"] || env["XDG_SESSION_TYPE"] === "wayland") return false;
  return LOCAL_X11_DISPLAY_RE.test(env["DISPLAY"] ?? "");
}

export const LINUX_X11_EWMH_SNAPSHOT_SCRIPT = String.raw`
import ctypes
import json
import locale
import os
import re
import socket
import stat
import sys

MAX_WINDOWS = 256
MAX_CLIENT_LIST_READ = 4096
MAX_TITLE_CHARS = 512
MAX_CMDLINE_CHARS = 2048
XA_STRING = 31
LOCAL_DISPLAY_RE = re.compile(r"^:([0-9]{1,5})(?:\.[0-9]{1,2})?$")


def select_client_window_ids(client_ids, has_stacking, max_windows=MAX_WINDOWS):
    total = len(client_ids)
    if total <= max_windows:
        return list(client_ids), 0, False, total
    start_idx = total - max_windows
    return list(client_ids[start_idx:]), start_idx, True, total


def decode_x11_text_property(raw_bytes, actual_type, utf8_atom, string_atom=XA_STRING, compound_text_atom=0, converter=None):
    if not isinstance(raw_bytes, (bytes, bytearray)) or not raw_bytes:
        return ""
    data = bytes(raw_bytes).rstrip(b"\x00")
    if not data:
        return ""
    if utf8_atom and actual_type == utf8_atom:
        return data.decode("utf-8", "replace")
    if string_atom and actual_type == string_atom:
        return data.decode("latin-1")
    if compound_text_atom and actual_type == compound_text_atom:
        if converter is not None:
            try:
                converted = converter(data)
                if isinstance(converted, str) and converted:
                    return converted
            except Exception:
                pass
        return data.decode("latin-1")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def parse_proc_stat_ppid(stat_text):
    end = stat_text.rfind(")")
    if end < 0:
        return None
    fields = stat_text[end + 1 :].strip().split()
    if len(fields) < 2:
        return None
    try:
        ppid = int(fields[1])
        return ppid if ppid > 0 else None
    except ValueError:
        return None


def parse_wm_class(raw_bytes):
    if not raw_bytes:
        return None
    parts = [p.decode("utf-8", "replace").strip() for p in raw_bytes.split(b"\x00") if p]
    if not parts:
        return None
    return ".".join(parts[:2])[:256]


def get_local_hostnames():
    names = []
    try:
        nodename = os.uname().nodename
        if nodename:
            names.append(nodename)
    except AttributeError:
        pass
    try:
        hostname = socket.gethostname()
        if hostname:
            names.append(hostname)
    except OSError:
        pass
    return names


def is_local_client_machine(client_machine, local_hostnames=None):
    if not isinstance(client_machine, str):
        return False
    candidate = client_machine.strip().rstrip(".").lower()
    if not candidate:
        return False
    if candidate in ("localhost", "localhost.localdomain", "127.0.0.1", "::1"):
        return True
    if local_hostnames is None:
        local_hostnames = get_local_hostnames()
    normalized_locals = set()
    short_locals = set()
    for host in local_hostnames:
        if not isinstance(host, str):
            continue
        h = host.strip().rstrip(".").lower()
        if not h:
            continue
        normalized_locals.add(h)
        if "." in h:
            short_locals.add(h.split(".", 1)[0])
        else:
            normalized_locals.add(f"{h}.localdomain")
    if candidate in normalized_locals:
        return True
    if "." not in candidate and candidate in short_locals:
        return True
    return False


def resolve_local_pid(raw_pid, client_machine, local_hostnames=None):
    has_machine = isinstance(client_machine, str) and bool(client_machine.strip())
    if has_machine and is_local_client_machine(client_machine, local_hostnames):
        if isinstance(raw_pid, int) and raw_pid > 0:
            return raw_pid, False
        return None, False
    if has_machine:
        return None, True
    return None, False


def read_proc_info(pid):
    base = f"/proc/{pid}"
    info = {"ProcessId": pid, "ParentProcessId": None, "Name": None, "CommandLine": None, "ExecutablePath": None, "Cwd": None}
    try:
        with open(f"{base}/comm", "r", encoding="utf-8", errors="replace") as fh:
            name = fh.read().strip()
            if name:
                info["Name"] = name[:256]
    except OSError:
        pass
    try:
        with open(f"{base}/cmdline", "rb") as fh:
            raw = fh.read(MAX_CMDLINE_CHARS * 2)
        parts = [p.decode("utf-8", "replace") for p in raw.split(b"\x00") if p]
        if parts:
            info["CommandLine"] = " ".join(parts)[:MAX_CMDLINE_CHARS]
    except OSError:
        pass
    try:
        info["ExecutablePath"] = os.readlink(f"{base}/exe")[:1024]
    except OSError:
        pass
    try:
        info["Cwd"] = os.readlink(f"{base}/cwd")[:1024]
    except OSError:
        pass
    try:
        with open(f"{base}/stat", "r", encoding="utf-8", errors="replace") as fh:
            info["ParentProcessId"] = parse_proc_stat_ppid(fh.read())
    except OSError:
        pass
    return info


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int), ("y", ctypes.c_int), ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("border_width", ctypes.c_int), ("depth", ctypes.c_int), ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong), ("c_class", ctypes.c_int), ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int), ("backing_store", ctypes.c_int), ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong), ("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int), ("map_state", ctypes.c_int), ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long), ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int), ("screen", ctypes.c_void_p),
    ]


class XTextProperty(ctypes.Structure):
    _fields_ = [
        ("value", ctypes.c_void_p), ("encoding", ctypes.c_ulong),
        ("format", ctypes.c_int), ("nitems", ctypes.c_ulong),
    ]


def collect_snapshot():
    if os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        raise RuntimeError("Wayland session rejected for X11 EWMH fallback")
    display_env = os.environ.get("DISPLAY", "")
    match = LOCAL_DISPLAY_RE.match(display_env)
    if not match:
        raise RuntimeError("Local X11 DISPLAY required")
    socket_path = f"/tmp/.X11-unix/X{int(match.group(1))}"
    st = os.stat(socket_path)
    if not stat.S_ISSOCK(st.st_mode):
        raise RuntimeError("X11 socket missing")
    try:
        locale.setlocale(locale.LC_CTYPE, "")
    except locale.Error:
        pass

    x11 = ctypes.CDLL("libX11.so.6")
    XErrorHandler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    _handler = XErrorHandler(lambda _d, _e: 0)
    x11.XSetErrorHandler.argtypes = [XErrorHandler]
    x11.XSetErrorHandler.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.restype = ctypes.c_ulong
    x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x11.XInternAtom.restype = ctypes.c_ulong
    x11.XGetWindowProperty.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p),
    ]
    x11.XGetWindowProperty.restype = ctypes.c_int
    x11.XFree.argtypes = [ctypes.c_void_p]
    x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XWindowAttributes)]
    x11.XGetWindowAttributes.restype = ctypes.c_int
    x11.XTranslateCoordinates.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
        ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
    ]
    x11.XTranslateCoordinates.restype = ctypes.c_int

    has_ct = hasattr(x11, "Xutf8TextPropertyToTextList") and hasattr(x11, "XFreeStringList")
    if has_ct:
        x11.Xutf8TextPropertyToTextList.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(XTextProperty),
            ctypes.POINTER(ctypes.POINTER(ctypes.c_char_p)), ctypes.POINTER(ctypes.c_int),
        ]
        x11.Xutf8TextPropertyToTextList.restype = ctypes.c_int
        x11.XFreeStringList.argtypes = [ctypes.POINTER(ctypes.c_char_p)]

    x11.XSetErrorHandler(_handler)
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("Failed to open X11 display")

    try:
        root = x11.XDefaultRootWindow(display)
        atom = lambda name: x11.XInternAtom(display, name.encode("ascii"), 0)
        a_stacking = atom("_NET_CLIENT_LIST_STACKING")
        a_clients = atom("_NET_CLIENT_LIST")
        a_pid = atom("_NET_WM_PID")
        a_net_name = atom("_NET_WM_NAME")
        a_wm_name = atom("WM_NAME")
        a_wm_class = atom("WM_CLASS")
        a_client_machine = atom("WM_CLIENT_MACHINE")
        a_wm_state = atom("_NET_WM_STATE")
        a_state_hidden = atom("_NET_WM_STATE_HIDDEN")
        a_utf8 = atom("UTF8_STRING")
        a_compound_text = atom("COMPOUND_TEXT")

        def convert_ct(data):
            if not has_ct:
                return None
            buf = ctypes.create_string_buffer(data, len(data))
            tp = XTextProperty(ctypes.cast(buf, ctypes.c_void_p), a_compound_text, 8, len(data))
            list_ptr = ctypes.POINTER(ctypes.c_char_p)()
            count = ctypes.c_int(0)
            rc = x11.Xutf8TextPropertyToTextList(display, ctypes.byref(tp), ctypes.byref(list_ptr), ctypes.byref(count))
            if rc < 0 or not bool(list_ptr):
                return None
            try:
                parts = [list_ptr[i].decode("utf-8", "replace") for i in range(max(0, count.value)) if list_ptr[i]]
                return "".join(parts) if parts else None
            finally:
                x11.XFreeStringList(list_ptr)

        def get_prop_raw(win, prop_atom, max_longs=4096, long_offset=0):
            actual_type = ctypes.c_ulong(0)
            actual_format = ctypes.c_int(0)
            nitems = ctypes.c_ulong(0)
            bytes_after = ctypes.c_ulong(0)
            prop_ptr = ctypes.c_void_p(0)
            status = x11.XGetWindowProperty(
                display, win, prop_atom, long_offset, max_longs, 0, 0,
                ctypes.byref(actual_type), ctypes.byref(actual_format), ctypes.byref(nitems),
                ctypes.byref(bytes_after), ctypes.byref(prop_ptr),
            )
            if status != 0 or not prop_ptr.value:
                if prop_ptr.value:
                    x11.XFree(prop_ptr)
                return None, 0, 0, 0
            try:
                fmt = actual_format.value
                count = nitems.value
                atype = int(actual_type.value)
                rem = int(bytes_after.value)
                if fmt == 32:
                    arr = (ctypes.c_ulong * count).from_address(prop_ptr.value)
                    return [int(arr[i]) for i in range(count)], 32, atype, rem
                if fmt == 8:
                    return ctypes.string_at(prop_ptr.value, count), 8, atype, rem
                return None, fmt, atype, rem
            finally:
                x11.XFree(prop_ptr)

        def read_client_window_ids(prop_atom, stacking):
            ids, fmt, _, rem = get_prop_raw(root, prop_atom, MAX_CLIENT_LIST_READ, 0)
            if fmt != 32 or not ids:
                return [], 0, False, 0
            if rem > 0:
                total = len(ids) + (rem // 4)
                tail_offset = max(0, total - MAX_WINDOWS)
                tail_ids, tail_fmt, _, _ = get_prop_raw(root, prop_atom, MAX_WINDOWS, tail_offset)
                if tail_fmt == 32 and tail_ids:
                    selected = tail_ids[-MAX_WINDOWS:]
                    return selected, max(0, total - len(selected)), True, total
                selected = ids[-MAX_WINDOWS:]
                return selected, max(0, len(ids) - len(selected)), True, total
            return select_client_window_ids(ids, stacking, MAX_WINDOWS)

        client_ids, start_idx, truncated, total_windows = read_client_window_ids(a_stacking, True)
        has_stacking = bool(client_ids)
        if not client_ids:
            client_ids, start_idx, truncated, total_windows = read_client_window_ids(a_clients, False)
        if not client_ids:
            return {"Processes": [], "Windows": [], "Truncated": False, "TotalWindowCount": 0}

        local_hostnames = get_local_hostnames()
        windows = []
        processes = {}
        for offset, wid in enumerate(client_ids):
            pid_vals, _, _, _ = get_prop_raw(wid, a_pid, 4)
            raw_pid = int(pid_vals[0]) if (pid_vals and pid_vals[0] > 0) else None
            cm_bytes, _, cm_type, _ = get_prop_raw(wid, a_client_machine, 256)
            client_machine = decode_x11_text_property(cm_bytes, cm_type, a_utf8, XA_STRING, a_compound_text, convert_ct).strip()[:256] or None
            local_pid, is_remote = resolve_local_pid(raw_pid, client_machine, local_hostnames)
            if local_pid is None and not is_remote:
                continue
            attrs = XWindowAttributes()
            if not x11.XGetWindowAttributes(display, wid, ctypes.byref(attrs)):
                continue
            rx = ctypes.c_int(0)
            ry = ctypes.c_int(0)
            child = ctypes.c_ulong(0)
            if not x11.XTranslateCoordinates(display, wid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child)):
                continue
            title_bytes, _, title_type, _ = get_prop_raw(wid, a_net_name, 1024)
            if not isinstance(title_bytes, (bytes, bytearray)) or not title_bytes:
                title_bytes, _, title_type, _ = get_prop_raw(wid, a_wm_name, 1024)
            title = decode_x11_text_property(title_bytes, title_type, a_utf8, XA_STRING, a_compound_text, convert_ct)[:MAX_TITLE_CHARS]
            cls_bytes, _, _, _ = get_prop_raw(wid, a_wm_class, 256)
            wm_class = parse_wm_class(cls_bytes) if isinstance(cls_bytes, (bytes, bytearray)) else None
            states, _, _, _ = get_prop_raw(wid, a_wm_state, 64)
            is_iconic = bool(states and a_state_hidden in states)
            is_visible = attrs.map_state == 2
            is_on_screen = bool(is_visible and not is_iconic and attrs.width > 0 and attrs.height > 0)
            if local_pid is not None and local_pid not in processes:
                processes[local_pid] = read_proc_info(local_pid)
            windows.append({
                "WindowId": int(wid), "ProcessId": local_pid, "ClientMachine": client_machine, "RemoteClient": is_remote,
                "Title": title, "WmClass": wm_class, "Left": int(rx.value), "Top": int(ry.value),
                "Width": int(attrs.width), "Height": int(attrs.height),
                "ZIndex": (start_idx + offset) if has_stacking else None,
                "IsVisible": is_visible, "IsIconic": is_iconic, "IsOnScreen": is_on_screen,
            })
        return {"Processes": list(processes.values()), "Windows": windows, "Truncated": truncated, "TotalWindowCount": total_windows}
    finally:
        x11.XCloseDisplay(display)


print(json.dumps(collect_snapshot(), ensure_ascii=True))
`;

export function parseLinuxX11EwmhSnapshot(stdout: string): LinuxX11EwmhFallbackSnapshot {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Linux X11 EWMH fallback returned no output.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Linux X11 EWMH fallback returned invalid JSON.");
  }
  if (!isRecord(parsed)) throw new Error("Linux X11 EWMH fallback returned an invalid payload.");

  const rawProcesses = Array.isArray(parsed["Processes"])
    ? parsed["Processes"]
    : parsed["Processes"] !== undefined && parsed["Processes"] !== null
      ? [parsed["Processes"]]
      : [];
  const processes = new Map<number, LinuxX11ProcessSnapshotEntry>();
  for (const row of rawProcesses) {
    if (!isRecord(row)) continue;
    const pid = Number(row["ProcessId"]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const parentPid = Number(row["ParentProcessId"]);
    processes.set(pid, {
      pid,
      ...(Number.isInteger(parentPid) && parentPid > 0 ? { parent_pid: parentPid } : {}),
      ...(typeof row["Name"] === "string" && row["Name"].length > 0 ? { name: row["Name"] } : {}),
      ...(typeof row["CommandLine"] === "string" && row["CommandLine"].length > 0 ? { command: row["CommandLine"] } : {}),
      ...(typeof row["ExecutablePath"] === "string" && row["ExecutablePath"].length > 0 ? { executable: row["ExecutablePath"] } : {}),
      ...(typeof row["Cwd"] === "string" && row["Cwd"].length > 0 ? { cwd: row["Cwd"] } : {})
    });
  }

  const rawWindows = Array.isArray(parsed["Windows"])
    ? parsed["Windows"]
    : parsed["Windows"] !== undefined && parsed["Windows"] !== null
      ? [parsed["Windows"]]
      : [];
  const windows: LinuxX11FallbackWindow[] = [];
  for (const row of rawWindows) {
    if (!isRecord(row)) continue;
    const windowId = Number(row["WindowId"]);
    const isRemote = row["RemoteClient"] === true;
    const clientMachine = typeof row["ClientMachine"] === "string" && row["ClientMachine"].trim().length > 0
      ? row["ClientMachine"].trim()
      : undefined;
    const rawPid = row["ProcessId"] === null || row["ProcessId"] === undefined ? NaN : Number(row["ProcessId"]);
    const localPid = !isRemote && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
    const left = Number(row["Left"]);
    const top = Number(row["Top"]);
    const width = Number(row["Width"]);
    const height = Number(row["Height"]);
    if (
      !Number.isSafeInteger(windowId)
      || windowId < 0
      || (localPid === undefined && !isRemote)
      || !Number.isFinite(left)
      || !Number.isFinite(top)
      || !Number.isFinite(width)
      || !Number.isFinite(height)
    ) {
      continue;
    }
    const processInfo = localPid === undefined ? undefined : processes.get(localPid);
    const wmClass = typeof row["WmClass"] === "string" && row["WmClass"].length > 0 ? row["WmClass"] : undefined;
    const fallbackClassApp = wmClass?.split(".").at(-1) || wmClass;
    const zIndex = typeof row["ZIndex"] === "number" && Number.isInteger(row["ZIndex"]) ? row["ZIndex"] : null;
    windows.push({
      window_id: windowId,
      ...(localPid === undefined ? {} : { pid: localPid }),
      app_name: processInfo?.name
        ?? fallbackClassApp
        ?? (isRemote ? (clientMachine ? `remote:${clientMachine}` : "remote-x11") : `pid:${localPid}`),
      title: typeof row["Title"] === "string" ? row["Title"] : "",
      ...(wmClass === undefined ? {} : { wm_class: wmClass }),
      ...(isRemote ? { remote_client: true } : {}),
      ...(isRemote && clientMachine !== undefined ? { client_machine: clientMachine } : {}),
      z_index: zIndex,
      bounds: { x: left, y: top, width, height },
      is_visible: row["IsVisible"] === true,
      is_minimized: row["IsIconic"] === true,
      is_on_screen: row["IsOnScreen"] === true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      accessibility_unavailable: true,
      ...(processInfo === undefined ? {} : { process: processInfo })
    });
  }

  const totalWindowCount = typeof parsed["TotalWindowCount"] === "number"
    && Number.isInteger(parsed["TotalWindowCount"])
    && parsed["TotalWindowCount"] >= 0
    ? parsed["TotalWindowCount"]
    : undefined;

  return {
    windows,
    processes,
    truncated: parsed["Truncated"] === true,
    ...(totalWindowCount === undefined ? {} : { totalWindowCount })
  };
}

/** Parse `wmctrl -lpGx` stdout when Python ctypes X11 inspection is unavailable. */
export function parseWmctrlWindowsOutput(stdout: string): LinuxX11EwmhFallbackSnapshot {
  const windows: LinuxX11FallbackWindow[] = [];
  const processes = new Map<number, LinuxX11ProcessSnapshotEntry>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Format: 0x04000003  0 12345  100  200  800  600  navigator.Firefox hostname Window Title
    const match = /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/iu.exec(line);
    if (!match) continue;
    const windowId = Number.parseInt(match[1]!, 16);
    const pid = Number.parseInt(match[3]!, 10);
    const x = Number.parseInt(match[4]!, 10);
    const y = Number.parseInt(match[5]!, 10);
    const width = Number.parseInt(match[6]!, 10);
    const height = Number.parseInt(match[7]!, 10);
    const wmClass = match[8]!;
    const title = (match[10] ?? "").trim();
    if (!Number.isSafeInteger(windowId) || windowId < 0 || !Number.isInteger(pid) || pid <= 0) continue;
    const appName = wmClass.split(".").at(-1) || wmClass;
    const proc: LinuxX11ProcessSnapshotEntry = processes.get(pid) ?? { pid, name: appName };
    processes.set(pid, proc);
    const isOnScreen = width > 0 && height > 0;
    windows.push({
      window_id: windowId,
      pid,
      app_name: appName,
      title,
      wm_class: wmClass,
      z_index: null,
      bounds: { x, y, width, height },
      is_visible: isOnScreen,
      is_minimized: false,
      is_on_screen: isOnScreen,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      accessibility_unavailable: true,
      process: proc
    });
    if (windows.length >= 256) break;
  }
  return { windows, processes, truncated: false, totalWindowCount: windows.length };
}

export async function callLinuxX11ComputerFallback(
  runner: ComputerCommandRunner,
  name: ComputerWindowsFallbackTool,
  arguments_: Readonly<Record<string, unknown>>,
  options: { readonly signal?: AbortSignal; readonly platform?: NodeJS.Platform | string; readonly environment?: NodeJS.ProcessEnv } = {}
): Promise<Readonly<Record<string, unknown>>> {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  if (!isLinuxX11EwmhSession(platform, environment)) {
    throw new Error("Linux X11 EWMH fallback is only available on local X11 sessions.");
  }

  let snapshot: LinuxX11EwmhFallbackSnapshot | undefined;
  let lastError: unknown;
  try {
    const pyResult = await runner.run({
      command: LINUX_X11_EWMH_PYTHON_PATH,
      arguments: ["-I", "-B", "-c", LINUX_X11_EWMH_SNAPSHOT_SCRIPT],
      timeoutMs: LINUX_X11_EWMH_TIMEOUT_MS,
      signal: options.signal,
      maximumStdoutBytes: 2 * 1024 * 1024,
      maximumStderrBytes: 32 * 1024
    });
    if (pyResult.exitCode === 0 && !pyResult.stdoutTruncated) {
      snapshot = parseLinuxX11EwmhSnapshot(pyResult.stdout);
    } else {
      lastError = new Error(pyResult.stderr.trim() || `Python X11 EWMH fallback exited ${pyResult.exitCode}`);
    }
  } catch (error) {
    lastError = error;
  }

  if (snapshot === undefined) {
    const wmctrlResult = await runner.run({
      command: "wmctrl",
      arguments: ["-lpGx"],
      timeoutMs: LINUX_X11_EWMH_TIMEOUT_MS,
      signal: options.signal,
      maximumStdoutBytes: 2 * 1024 * 1024,
      maximumStderrBytes: 32 * 1024
    });
    if (wmctrlResult.exitCode !== 0 || wmctrlResult.stdoutTruncated) {
      throw lastError instanceof Error
        ? lastError
        : new Error(wmctrlResult.stderr.trim() || "Linux X11 EWMH/wmctrl fallback failed.");
    }
    snapshot = parseWmctrlWindowsOutput(wmctrlResult.stdout);
  }

  if (name === "list_apps") {
    const apps = [...snapshot.processes.values()].flatMap((proc) => {
      const owned = snapshot.windows.filter((win) => win.pid === proc.pid);
      if (owned.length === 0) return [];
      const appName = proc.name ?? `pid:${proc.pid}`;
      return [{
        pid: proc.pid,
        name: appName,
        app_name: appName,
        process_name: proc.name,
        ...(proc.executable === undefined ? {} : { executable: proc.executable }),
        is_running: true,
        running_windows_only: true,
        installed_app_metadata_unavailable: true,
        source: LINUX_X11_EWMH_FALLBACK_SOURCE,
        accessibility_unavailable: true,
        window_count: owned.length,
        windows: owned.map((win) => ({
          window_id: win.window_id,
          title: win.title,
          bounds: win.bounds,
          z_index: win.z_index,
          is_on_screen: win.is_on_screen,
          source: LINUX_X11_EWMH_FALLBACK_SOURCE,
          accessibility_unavailable: true
        }))
      }];
    });
    return {
      ok: true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      degraded: true,
      running_apps_only: true,
      installed_app_metadata_unavailable: true,
      accessibility_unavailable: true,
      ...(snapshot.truncated ? { truncated: true } : {}),
      ...(snapshot.truncated && snapshot.totalWindowCount !== undefined ? { total_window_count: snapshot.totalWindowCount } : {}),
      apps
    };
  }

  return {
    ok: true,
    source: LINUX_X11_EWMH_FALLBACK_SOURCE,
    degraded: true,
    accessibility_unavailable: true,
    ...(snapshot.truncated ? { truncated: true } : {}),
    ...(snapshot.truncated && snapshot.totalWindowCount !== undefined ? { total_window_count: snapshot.totalWindowCount } : {}),
    windows: filterLinuxX11Windows(snapshot.windows, arguments_)
  };
}

function filterLinuxX11Windows(
  windows: readonly LinuxX11FallbackWindow[],
  arguments_: Readonly<Record<string, unknown>>
): readonly LinuxX11FallbackWindow[] {
  const pid = typeof arguments_["pid"] === "number" && Number.isInteger(arguments_["pid"]) && arguments_["pid"] > 0
    ? arguments_["pid"]
    : undefined;
  const onScreenOnly = arguments_["on_screen_only"] === true;
  const query = typeof arguments_["query"] === "string" ? arguments_["query"].trim().toLowerCase() : "";
  const processName = typeof arguments_["process_name"] === "string" ? arguments_["process_name"].trim().toLowerCase() : "";
  const workspaceRoot = typeof arguments_["workspace_root"] === "string" ? arguments_["workspace_root"].trim() : "";

  return windows.filter((window) => {
    if (pid !== undefined && window.pid !== pid) return false;
    if (onScreenOnly && !window.is_on_screen) return false;
    if (query) {
      const haystack = [
        window.title,
        window.app_name,
        window.wm_class,
        window.process?.name,
        window.process?.command,
        window.process?.cwd,
        window.process?.executable
      ].filter((value): value is string => typeof value === "string").join(" ").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (processName) {
      const names = [
        window.app_name,
        window.wm_class,
        window.process?.name,
        window.process?.executable?.split("/").at(-1)
      ].filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase());
      if (!names.some((value) => value.includes(processName))) return false;
    }
    if (workspaceRoot) {
      const normRoot = workspaceRoot.replace(/\/+$/u, "");
      const paths = [window.process?.cwd, window.process?.executable]
        .filter((value): value is string => typeof value === "string" && value.length > 0);
      const command = window.process?.command ?? "";
      const matchedPath = paths.some((candidate) => candidate === normRoot || candidate.startsWith(`${normRoot}/`));
      const matchedCmd = command.includes(normRoot);
      if (!matchedPath && !matchedCmd) return false;
    }
    return true;
  });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

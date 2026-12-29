import { windowInputAdvice } from "./process-snapshot.js";

export type ComputerUnavailableReason =
  | "screen_locked"
  | "app_control_not_allowed"
  | "window_not_on_screen"
  | "window_gone"
  | "driver_error";

export interface ComputerRediscoveryWindowSummary {
  readonly pid?: number;
  readonly window_id?: number;
  readonly title?: string;
  readonly app_name?: string;
  readonly bundle_id?: string;
  readonly is_on_screen?: boolean;
  readonly identity?: { readonly kind: string; readonly hints?: readonly string[] };
}

export interface ComputerRecoveryDiscovery {
  readonly tool: "list_windows";
  readonly ok: boolean;
  readonly data?: { readonly windows: readonly ComputerRediscoveryWindowSummary[] };
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ComputerWindowRediscovery {
  readonly requested_target: {
    readonly pid?: number;
    readonly window_id?: number;
    readonly bundle_id?: string;
    readonly title?: string;
  };
  readonly discovery: ComputerRecoveryDiscovery;
  readonly candidates: readonly ComputerRediscoveryWindowSummary[];
  readonly target_selected: false;
  readonly next_step: "get_window_state";
}

const AX_API_DISABLED_RE = /\bkAXErrorAPIDisabled\b|\bAXError -25211\b/u;
const WINDOW_IDENTITY_FAILURE_RE = /\b(?:window_id_not_found|ax_window_unresolved(?::[^\s,;)]*)?)\b|^(?:No window with window_id \d+ exists|window_id \d+ belongs to pid \d+, not pid \d+)\./u;

export const APP_CONTROL_DENIED_HINT =
  "macOS refused CuaDriver accessibility access to this app (kAXErrorAPIDisabled). Call check_permissions once. " +
  "If accessibility is missing, ask the owner to enable it in Joko's Computer Use settings. " +
  "If it is granted, the owner has likely allowed CuaDriver to control only selected apps " +
  "(macOS 27.3 and later: System Settings > Privacy & Security > System & App Protection Override > CuaDriver). " +
  "If this app is set to Ask First, macOS has shown its own prompt on this Mac; once the owner allows it, the same read works. " +
  "Otherwise tell them which app needs permission, or continue in an app that is already allowed. " +
  "Do not retry the same call in a loop, and do not work around it with shell input or by silently switching to another app.";

export const SCREEN_LOCKED_HINT =
  "The screen is locked, so no window can be observed or operated. Do not retry in a loop: tell the owner this step needs the screen unlocked, then call get_window_state again after they unlock.";

export function isWindowIdentityFailure(value: unknown): boolean {
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    if (isWindowIdentityCode(code)) return true;
    return WINDOW_IDENTITY_FAILURE_RE.test(value.message);
  }
  if (!isRecord(value)) return false;
  return [
    value["code"],
    value["errorCode"],
    value["reason"],
    value["degraded_reason"]
  ].some(isWindowIdentityCode)
    || [value["message"], value["error"]].some(
      (text) => typeof text === "string" && WINDOW_IDENTITY_FAILURE_RE.test(text)
    );
}

function isWindowIdentityCode(code: unknown): boolean {
  return code === "window_id_not_found"
    || code === "ax_window_unresolved"
    || (typeof code === "string" && code.startsWith("ax_window_unresolved:"));
}

export function isAppControlDenied(value: unknown): boolean {
  if (value instanceof Error) return AX_API_DISABLED_RE.test(value.message);
  if (!isRecord(value)) return false;
  return [
    value["degraded_reason"],
    value["message"],
    value["error"],
    value["reason"]
  ].some((text) => typeof text === "string" && AX_API_DISABLED_RE.test(text));
}

export function isAppNameResolutionFailure(
  args: Readonly<Record<string, unknown>>,
  failure: Readonly<Record<string, unknown>> | undefined
): args is Record<string, unknown> & { name: string } {
  if (!failure || args["bundle_id"] !== undefined || typeof args["name"] !== "string" || !args["name"].trim()) return false;
  const code = failure["errorCode"] ?? failure["code"];
  return code === "APP_NOT_INSTALLED" || ((code === undefined || code === "COMPUTER_DRIVER_ERROR")
    && typeof failure["message"] === "string" && /^No installed macOS app found (?:for |with )?name\b/iu.test(failure["message"]));
}

export function canLocateRunningApp(args: Readonly<Record<string, unknown>>): boolean {
  return args["creates_new_application_instance"] !== true
    && args["electron_debugging_port"] === undefined && args["webkit_inspector_port"] === undefined
    && ["urls", "additional_arguments"].every(key => !Array.isArray(args[key]) || args[key].length === 0);
}

export function uniqueInstalledBundle(name: string, apps: unknown): string | undefined {
  if (!Array.isArray(apps)) return;
  const normalized = name.trim().toLowerCase();
  const matches = apps.filter(app => isRecord(app) && typeof app["name"] === "string" && app["name"].trim().toLowerCase() === normalized);
  const bundle = matches.length === 1 ? matches[0]["bundle_id"] : undefined;
  return typeof bundle === "string" && bundle.trim() ? bundle : undefined;
}

export function matchingAppWindows(name: string, windows: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(windows)) return [];
  const normalized = name.trim().toLowerCase();
  return windows.filter(window => {
    if (!isRecord(window)) return false;
    const pid = window["pid"];
    const processName = isRecord(window["process"]) ? window["process"]["name"] : undefined;
    const label = processName ?? window["app_name"];
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
      && typeof label === "string" && label.trim().toLowerCase() === normalized;
  });
}

export function compactWindowDiscovery(
  discovery: {
    readonly ok: boolean;
    readonly data?: unknown;
    readonly error?: { readonly code: string; readonly message: string };
  }
): ComputerRecoveryDiscovery {
  if (!discovery.ok) {
    return {
      tool: "list_windows",
      ok: false,
      ...(discovery.error === undefined ? {} : { error: discovery.error })
    };
  }
  const rawWindows = isRecord(discovery.data) && Array.isArray(discovery.data["windows"])
    ? discovery.data["windows"]
    : [];
  const windows: ComputerRediscoveryWindowSummary[] = [];
  for (const item of rawWindows.slice(0, 64)) {
    if (!isRecord(item)) continue;
    const pid = typeof item["pid"] === "number" ? item["pid"] : undefined;
    const windowId = typeof item["window_id"] === "number" ? item["window_id"] : undefined;
    const title = typeof item["title"] === "string" ? item["title"].slice(0, 160) : undefined;
    const appName = typeof item["app_name"] === "string"
      ? item["app_name"].slice(0, 120)
      : typeof item["process_name"] === "string"
        ? item["process_name"].slice(0, 120)
        : undefined;
    const bundleId = typeof item["bundle_id"] === "string" ? item["bundle_id"].slice(0, 160) : undefined;
    const isOnScreen = typeof item["is_on_screen"] === "boolean"
      ? item["is_on_screen"]
      : typeof item["on_screen"] === "boolean"
        ? item["on_screen"]
        : undefined;
    const kind = isRecord(item["identity"]) ? item["identity"]["kind"] : undefined;
    windows.push({
      ...(typeof kind === "string" ? { identity: { kind: kind.slice(0, 64), ...windowInputAdvice(kind) } } : {}),
      ...(pid === undefined ? {} : { pid }),
      ...(windowId === undefined ? {} : { window_id: windowId }),
      ...(title === undefined ? {} : { title }),
      ...(appName === undefined ? {} : { app_name: appName }),
      ...(bundleId === undefined ? {} : { bundle_id: bundleId }),
      ...(isOnScreen === undefined ? {} : { is_on_screen: isOnScreen })
    });
  }
  return {
    tool: "list_windows",
    ok: true,
    data: { windows }
  };
}

export function matchRediscoveryCandidates(
  windows: readonly ComputerRediscoveryWindowSummary[],
  requested: ComputerWindowRediscovery["requested_target"]
): readonly ComputerRediscoveryWindowSummary[] {
  const normalizedBundle = requested.bundle_id?.trim().toLowerCase();
  const normalizedTitle = requested.title?.trim().toLowerCase();
  return windows.filter((candidate) => {
    if (requested.pid !== undefined && candidate.pid === requested.pid) return true;
    if (normalizedBundle && candidate.bundle_id?.trim().toLowerCase() === normalizedBundle) return true;
    if (normalizedTitle && candidate.title?.trim().toLowerCase().includes(normalizedTitle)) return true;
    return false;
  }).slice(0, 8);
}

export function classifyUnavailableObservation(input: {
  readonly data?: unknown;
  readonly recovery?: ComputerWindowRediscovery;
  readonly screenLocked: boolean;
  readonly appControlDenied: boolean;
}): { readonly reason: ComputerUnavailableReason; readonly hint: string } {
  if (input.screenLocked) {
    return { reason: "screen_locked", hint: SCREEN_LOCKED_HINT };
  }
  if (input.appControlDenied) {
    return { reason: "app_control_not_allowed", hint: APP_CONTROL_DENIED_HINT };
  }
  const windows = input.recovery?.discovery.ok ? input.recovery.discovery.data?.windows : undefined;
  if (Array.isArray(windows) && input.recovery !== undefined) {
    const { window_id: requestedWindowId, pid } = input.recovery.requested_target;
    const target = requestedWindowId === undefined
      ? undefined
      : windows.find((win) => win.window_id === requestedWindowId && (pid === undefined || win.pid === pid));
    if (target === undefined) {
      return {
        reason: "window_gone",
        hint: "The requested window no longer exists (closed, or the app restarted with new IDs). Do not reuse earlier snapshot IDs, element indices, or coordinates. Pick the target again from recovery.discovery and read it fresh; do not silently switch to a similar window."
      };
    }
    if (target.is_on_screen === false) {
      return {
        reason: "window_not_on_screen",
        hint: "The window exists but is not on screen (minimized, on another Space, or an unredrawn background window). Reading it will keep failing until it is shown; call bring_to_front or ask the owner to bring it up. Do not reuse earlier snapshot IDs or coordinates."
      };
    }
  }
  const degraded = isRecord(input.data) ? input.data : undefined;
  const detail = [degraded?.["degraded_reason"], degraded?.["screenshot_error"]]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("; ");
  return {
    reason: "driver_error",
    hint: `The window observation failed${detail ? ` (${detail})` : ""}. Do not reuse earlier snapshot IDs, element indices, or coordinates. Check status/check_permissions and refresh list_windows for the target; after the window or capture state recovers, call get_window_state again.`
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

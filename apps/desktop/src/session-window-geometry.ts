import type { BrowserWindow } from "electron";
import { ordinaryWindowBounds, type MainInspectorGeometry } from "./main-inspector-geometry.js";
import type { DesktopRectangle } from "./session-window-drop.js";
import type { WindowGeometryDefaults } from "./window-layout-reset.js";

export interface SessionWindowInitialBounds extends WindowGeometryDefaults {
  readonly x?: number;
  readonly y?: number;
}

/** Use only the initiating window's own projection; partner windows keep their live geometry. */
export function conversationWindowInitialBounds(
  source: BrowserWindow,
  kind: "session" | "partner",
  inspectors: Pick<WeakMap<BrowserWindow, MainInspectorGeometry>, "get">,
  defaults: WindowGeometryDefaults
): SessionWindowInitialBounds {
  if (source.isDestroyed()) return sessionWindowInitialBounds(undefined, defaults);
  if (kind === "partner") return sessionWindowInitialBounds(source.getBounds(), defaults);
  const owner = inspectors.get(source);
  return sessionWindowInitialBounds(owner ? owner.standaloneBounds() : ordinaryWindowBounds(source), defaults);
}

/** Each new Task window derives its geometry from its live initiating window. */
export function sessionWindowInitialBounds(
  sourceBounds: DesktopRectangle | undefined,
  defaults: WindowGeometryDefaults
): SessionWindowInitialBounds {
  const size = sourceBounds ?? defaults;
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0
    || sourceBounds !== undefined && (!Number.isFinite(sourceBounds.x) || !Number.isFinite(sourceBounds.y))) {
    throw new TypeError("Task window initial geometry is invalid.");
  }
  return sourceBounds === undefined
    ? { width: defaults.width, height: defaults.height }
    : { x: sourceBounds.x + 30, y: sourceBounds.y + 30, width: sourceBounds.width, height: sourceBounds.height };
}

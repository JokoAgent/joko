export interface LiveWebContentsLike {
  readonly isDestroyed: () => boolean;
}

export interface BrowserWindowWithWebContentsLike<TContents extends LiveWebContentsLike> {
  readonly isDestroyed: () => boolean;
  readonly webContents: TContents | null | undefined;
}

/**
 * Safely read a BrowserWindow's WebContents across teardown boundaries.
 * During forceQuit or synchronous win.destroy() on Windows, window.webContents
 * can be null or throw "Object has been destroyed" while window.isDestroyed()
 * is still false.
 */
export function getLiveWebContents<TContents extends LiveWebContentsLike>(
  window: BrowserWindowWithWebContentsLike<TContents> | null | undefined
): TContents | null {
  if (!window || window.isDestroyed()) return null;
  try {
    const contents = window.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
  } catch {
    return null;
  }
}

import type { WallpaperPlaylist, WallpaperPlaylistAction, WallpaperPlaylistItem } from "@joko/contracts";
import type { DesktopWallpaperStore } from "./wallpaper-store.js";

export function nextWallpaper({ entries, current, order }: WallpaperPlaylist): string | null {
  if (entries.length < 2) return entries[0]?.key ?? null;
  if (order === "sequence") return entries[(entries.findIndex(item => item.key === current) + 1) % entries.length]!.key;
  const pool = entries.filter(item => item.key !== current);
  return pool[Math.floor(Math.random() * pool.length)]!.key;
}

export function changePlaylist(list: WallpaperPlaylist, action: WallpaperPlaylistAction,
  imported: readonly WallpaperPlaylistItem[]): WallpaperPlaylist {
  switch (action.type) {
    case "add": return list.entries.some(item => item.key === action.id) ? list
      : { ...list, entries: [...list.entries, { key: action.id, name: action.id }] };
    case "import": {
      const byId = new Map(list.entries.map(entry => [entry.key, entry]));
      for (const entry of imported) byId.set(entry.key, entry);
      return { ...list, entries: [...byId.values()] };
    }
    case "remove": {
      const entries = list.entries.filter(item => item.key !== action.key);
      return { ...list, entries, current: action.key === list.current ? entries[0]?.key ?? null : list.current };
    }
    case "next": return { ...list, current: nextWallpaper(list) };
    case "stop": return { ...list, current: null, trigger: "manual" };
    case "trigger": return { ...list, current: list.current ?? nextWallpaper(list), trigger: action.value };
    case "minutes": return { ...list, minutes: action.value };
    case "order": return { ...list, order: action.value };
  }
}

/** One timer per application. Non-playlist writes must not restart it.
 * Retiring a timer also invalidates a tick already waiting on disk. */
export function startWallpaperPlayback(store: Pick<DesktopWallpaperStore, "get" | "playlist" | "onChanged">) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  let generation = 0;
  let retired = false;
  const schedule = (startup: boolean, retry = false) => {
    if (retired) return;
    const list = store.get().playlist;
    const key = JSON.stringify(list);
    if (!retry && key === previous) return;
    previous = key;
    clearTimeout(timer);
    const epoch = ++generation;
    if (!list?.current || list.entries.length < 2) return;
    const advance = () => {
      if (retired || epoch !== generation) return;
      void store.playlist(store.get().revision, { type: "next" }, [], () => {
        if (retired || epoch !== generation) throw new Error("Wallpaper playback changed.");
      }).catch(() => {
        if (!retired && epoch === generation) schedule(false, true);
      });
    };
    if (startup && list.trigger === "startup") advance();
    if (list.trigger === "interval") {
      timer = setTimeout(advance, list.minutes * 60_000);
      timer.unref();
    }
  };
  const dispose = store.onChanged(() => schedule(false));
  schedule(true);
  return () => { retired = true; clearTimeout(timer); dispose(); };
}

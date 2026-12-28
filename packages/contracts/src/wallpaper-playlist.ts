/** Device-local Desktop IPC. Only the native file chooser supplies paths. */
export const animatedWallpaperPresets = ["ember", "aurora", "tide", "eclipse", "prism"] as const;
export const wallpaperPresets = [...animatedWallpaperPresets, "launch", "orbits", "dunes", "horizon",
  "folds", "sphere", "clouds", "quartz"] as const;
export type WallpaperPreset = typeof wallpaperPresets[number];
export function isWallpaperPreset(value: unknown): value is WallpaperPreset {
  return wallpaperPresets.some(item => item === value);
}
export function isWallpaperMode(value: unknown): value is WallpaperPreset | "none" | "custom" {
  return value === "none" || value === "custom" || isWallpaperPreset(value);
}

/** Bytes travel only on the trusted renderer-to-main channel. Persisted
 * ownership contains opaque identifiers, never the package path or payload. */
export interface PluginWallpaperInput {
  readonly source: string;
  readonly bytes: Uint8Array;
  readonly poster?: Uint8Array;
}
export interface PluginWallpaperOwner {
  readonly source: string;
  readonly posterId?: string;
}

function assetDigest(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new TypeError("Invalid wallpaper identity.");
  return value;
}

function wallpaperBytes(value: unknown, limit: number): Uint8Array {
  if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength > limit || !(value.buffer instanceof ArrayBuffer)) {
    throw new TypeError("Invalid wallpaper bytes.");
  }
  return value;
}

export function parsePluginWallpaperInput(value: unknown): PluginWallpaperInput | null {
  if (value === null) return null;
  const item = record(value);
  const poster = Object.hasOwn(item, "poster");
  keys(item, poster ? "bytes,poster,source" : "bytes,source");
  return { source: assetDigest(item.source), bytes: wallpaperBytes(item.bytes, 100 * 1024 * 1024),
    ...(poster && { poster: wallpaperBytes(item.poster, 20 * 1024 * 1024) }) };
}

export function parsePluginWallpaperOwner(value: unknown): PluginWallpaperOwner {
  const item = record(value);
  const poster = Object.hasOwn(item, "posterId");
  keys(item, poster ? "posterId,source" : "source");
  return { source: assetDigest(item.source), ...(poster && { posterId: assetDigest(item.posterId) }) };
}

export interface WallpaperPlaylistItem {
  readonly key: string;
  readonly name: string;
  readonly video?: true;
}
export interface WallpaperPlaylist {
  readonly entries: readonly WallpaperPlaylistItem[];
  readonly current: string | null;
  readonly trigger: "manual" | "interval" | "startup";
  readonly order: "sequence" | "random";
  readonly minutes: number;
}
export type WallpaperPlaylistAction =
  | { readonly type: "next" | "stop" | "import" }
  | { readonly type: "add"; readonly id: WallpaperPreset }
  | { readonly type: "remove"; readonly key: string }
  | { readonly type: "trigger"; readonly value: WallpaperPlaylist["trigger"] }
  | { readonly type: "order"; readonly value: WallpaperPlaylist["order"] }
  | { readonly type: "minutes"; readonly value: number };

export const emptyWallpaperPlaylist: WallpaperPlaylist = Object.freeze({
  entries: Object.freeze([]), current: null, trigger: "manual", order: "random", minutes: 10
});

function invalid(): never { throw new TypeError("Invalid wallpaper playlist."); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function keys(value: object, fields: string): void {
  if (Object.keys(value).sort().join(",") !== fields) invalid();
}
function mediaKey(key: unknown): string {
  if (isWallpaperPreset(key)) return key;
  return typeof key === "string" && /^[a-f0-9]{64}$/u.test(key) ? key : invalid();
}
function trigger(value: unknown): WallpaperPlaylist["trigger"] {
  return value === "manual" || value === "interval" || value === "startup" ? value : invalid();
}
function order(value: unknown): WallpaperPlaylist["order"] {
  return value === "random" || value === "sequence" ? value : invalid();
}
function minutes(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10080 ? value : invalid();
}

export function parseWallpaperPlaylistAction(input: unknown): WallpaperPlaylistAction {
  const action = record(input);
  const { type, value } = action;
  switch (type) {
    case "stop": case "next": case "import": keys(action, "type"); return { type };
    case "add": keys(action, "id,type"); return isWallpaperPreset(action.id) ? { type, id: action.id } : invalid();
    case "remove": keys(action, "key,type"); return { type, key: mediaKey(action.key) };
    case "trigger": keys(action, "type,value"); return { type, value: trigger(value) };
    case "order": keys(action, "type,value"); return { type, value: order(value) };
    case "minutes": keys(action, "type,value"); return { type, value: minutes(value) };
    default: return invalid();
  }
}

export function parseWallpaperPlaylist(input: unknown): WallpaperPlaylist {
  const list = record(input);
  keys(list, "current,entries,minutes,order,trigger");
  if (!Array.isArray(list.entries)) invalid();
  const seen = new Set<string>();
  const entries = Array.from(list.entries, (item: unknown) => {
    const row = record(item);
    keys(row, row.video === true ? "key,name,video" : "key,name");
    const key = mediaKey(row.key), name = row.name;
    if (seen.has(key) || typeof name !== "string" || !name.trim() || name.length > 255
      || /[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) invalid();
    if (isWallpaperPreset(key) && (key !== name || row.video !== undefined)) invalid();
    seen.add(key);
    return Object.freeze({ key, name, ...(row.video === true && { video: true as const }) });
  });
  const current = list.current === null ? null : mediaKey(list.current);
  if (current !== null && !seen.has(current)) invalid();
  return Object.freeze({ entries: Object.freeze(entries), current, trigger: trigger(list.trigger),
    order: order(list.order), minutes: minutes(list.minutes) });
}

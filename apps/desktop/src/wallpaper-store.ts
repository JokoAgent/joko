import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync } from "node:fs";
import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { emptyWallpaperPlaylist, isWallpaperMode, parsePluginWallpaperOwner, parseWallpaperPlaylist, parseWallpaperPlaylistAction,
  type WallpaperPlaylist, type WallpaperPlaylistAction, type WallpaperPlaylistItem } from "@joko/contracts";
import { changePlaylist } from "./wallpaper-playlist.js";
import { parseDesktopWallpaperSettingsChange, wallpaperEffects, type DesktopWallpaperSettings, type DesktopWallpaperSettingsChange } from "./channels.js";
import { ensurePrivateDirectory, readPrivateFile, readRegularFileSnapshot } from "@joko/device-peer/private-files";
import { WALLPAPER_VIDEO_MAXIMUM_BYTES, wallpaperVideoSize } from "./wallpaper-video.js";
import { DesktopWallpaperError, WALLPAPER_MAXIMUM_BYTES, assertStoredWallpaperImage, desktopWallpaperImageUrl, prepareWallpaperImage, validDimension, validWallpaperImageId } from "./wallpaper-image.js";

type Image = NonNullable<DesktopWallpaperSettings["customImage"]>;
interface PersistedSettings { readonly version: 1; readonly revision: number; readonly mode: DesktopWallpaperSettings["mode"];
  readonly plugin?: import("@joko/contracts").PluginWallpaperOwner;
  readonly playlist?: WallpaperPlaylist;
  readonly appIcon?: DesktopWallpaperSettings["appIcon"];
  readonly visibility?: number | null; readonly blur?: number | null; readonly motion?: "static" | "dynamic";
  readonly maskOpacity: number; readonly customImage: Omit<Image, "url"> | null }
export interface DesktopWallpaperStoreOptions {
  readonly directory: string;
  readonly dockAvailable?: boolean;
  /** Private file port: the writer must execute beforeCommit immediately before atomic rename. */
  readonly writeSettings?: (path: string, bytes: Uint8Array, beforeCommit: () => void) => Promise<void>;
}

/** One device-local writer; media and source paths never enter its public projection. */
export class DesktopWallpaperStore {
  readonly #directory: string;
  readonly #dockAvailable: boolean;
  readonly #mediaDirectory: string;
  readonly #settingsPath: string;
  readonly #writer: NonNullable<DesktopWallpaperStoreOptions["writeSettings"]>;
  readonly #listeners = new Set<(settings: DesktopWallpaperSettings) => void>();
  #tail = Promise.resolve();
  #value: DesktopWallpaperSettings = projection({ version: 1, revision: 1, mode: "none", maskOpacity: 0.2, customImage: null });
  #initialized = false;
  #directoryIdentity: string | undefined;
  #mediaIdentity: string | undefined;

  constructor(options: DesktopWallpaperStoreOptions) {
    if (!isAbsolute(options.directory) || resolve(options.directory) !== options.directory) throw new DesktopWallpaperError("UNAVAILABLE");
    this.#dockAvailable = options.dockAvailable === true;
    this.#directory = options.directory; this.#mediaDirectory = join(options.directory, "images");
    this.#settingsPath = join(options.directory, "settings.json"); this.#writer = options.writeSettings ?? writeWallpaperSettings;
  }
  initialize(): Promise<DesktopWallpaperSettings> { return this.#enqueue(async () => { await this.#load(); return this.get(); }); }
  get(): DesktopWallpaperSettings {
    const { appIcon = "default", ...settings } = this.#value;
    return Object.freeze(this.#dockAvailable ? { ...settings, appIcon } : settings);
  }
  onChanged(listener: (settings: DesktopWallpaperSettings) => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  set(change: DesktopWallpaperSettingsChange, assertCurrent: () => void = () => undefined): Promise<DesktopWallpaperSettings> {
    return this.#enqueue(async () => {
      await this.#admit(change.expectedRevision, assertCurrent);
      let parsed: DesktopWallpaperSettingsChange;
      try { parsed = parseDesktopWallpaperSettingsChange(change); }
      catch { throw new DesktopWallpaperError("UNAVAILABLE"); }
      if (parsed.appIcon !== undefined && !this.#dockAvailable) throw new DesktopWallpaperError("UNAVAILABLE");
      const { expectedRevision: _, pluginMedia, ...patch } = parsed;
      const base = persisted(this.#value, patch.mode !== undefined);
      if (pluginMedia === null) {
        if (!base.plugin || Object.keys(patch).length) throw new DesktopWallpaperError("UNAVAILABLE");
        return this.#commit(withoutPlugin(base), assertCurrent);
      }
      if (pluginMedia) {
        if (patch.mode !== "custom" || patch.appIcon !== undefined) throw new DesktopWallpaperError("UNAVAILABLE");
        try {
          const customImage = await this.#ingestBytes(pluginMedia.bytes, assertCurrent);
          const poster = pluginMedia.poster && await this.#ingestBytes(pluginMedia.poster, assertCurrent, false);
          return await this.#commit({ ...base, ...patch, customImage, plugin: {
            source: pluginMedia.source, ...(poster && { posterId: poster.id })
          } }, assertCurrent);
        } catch (error) {
          await this.#collectUnusedImages().catch(() => undefined);
          throw error;
        }
      }
      if (patch.mode === "custom" && !base.customImage) throw new DesktopWallpaperError("UNAVAILABLE");
      const next = patch.mode !== undefined && patch.mode !== "custom" ? withoutPlugin(base) : base;
      return this.#commit({ ...next, ...patch }, assertCurrent);
    });
  }
  importFromSelectedFile(path: string, expectedRevision: number, assertCurrent: () => void = () => undefined): Promise<DesktopWallpaperSettings> {
    return this.#enqueue(async () => {
      await this.#admit(expectedRevision, assertCurrent);
      const customImage = await this.#ingest(path, assertCurrent);
      return this.#commit({ ...withoutPlugin(persisted(this.#value, true)), mode: "custom", customImage }, assertCurrent);
    });
  }
  async #ingest(path: string, assertCurrent: () => void): Promise<NonNullable<PersistedSettings["customImage"]>> {
    let selected: Uint8Array;
    try { selected = await readRegularFileSnapshot(path, WALLPAPER_VIDEO_MAXIMUM_BYTES); }
    catch { throw new DesktopWallpaperError("INVALID_IMAGE"); }
    return this.#ingestBytes(selected, assertCurrent);
  }
  async #ingestBytes(selected: Uint8Array, assertCurrent: () => void, allowVideo = true): Promise<NonNullable<PersistedSettings["customImage"]>> {
    assertCurrent();
    const video = allowVideo && wallpaperVideoSize(selected);
    const image = video ? { ...video, bytes: selected } : await prepareWallpaperImage(selected);
    assertCurrent(); await this.#assertDirectories(); assertCurrent();
    const id = hash(image.bytes), destination = join(this.#mediaDirectory, id + (video ? ".mp4" : ".webp"));
    const existing = await lstat(destination).catch(missing);
    if (existing === undefined) await writeWallpaperSettings(destination, image.bytes, () => { this.#assertDirectoriesSync(); assertCurrent(); });
    else if (!existing.isFile() || existing.isSymbolicLink() || hash(await readRegularFileSnapshot(destination, image.bytes.length)) !== id) {
      throw new DesktopWallpaperError("UNAVAILABLE");
    }
    await this.#assertDirectories(); assertCurrent();
    return { id, width: image.width, height: image.height, ...(video && { video: true as const }) };
  }
  playlist(expectedRevision: number, input: WallpaperPlaylistAction, paths: readonly string[], assertCurrent: () => void): Promise<DesktopWallpaperSettings> {
    return this.#enqueue(async () => {
      await this.#admit(expectedRevision, assertCurrent);
      const action = parseWallpaperPlaylistAction(input);
      if ((action.type === "import") !== (paths.length > 0)) throw new DesktopWallpaperError("UNAVAILABLE");
      const imported: WallpaperPlaylistItem[] = [];
      try {
        for (const path of paths) {
          const image = await this.#ingest(path, assertCurrent);
          const name = basename(path).replace(/[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "").slice(0, 255).trim();
          imported.push({ key: image.id, name: name || (image.video ? "MP4" : "WebP"), ...(image.video && { video: true }) });
        }
      } catch (error) {
        if (paths.length) await this.#collectUnusedImages().catch(() => undefined);
        throw error;
      }
      const playlist = changePlaylist(this.#value.playlist ?? emptyWallpaperPlaylist, action, imported);
      return this.#commit({ ...persisted(this.#value), playlist }, assertCurrent);
    });
  }
  remove(expectedRevision: number, assertCurrent: () => void = () => undefined): Promise<DesktopWallpaperSettings> {
    return this.#enqueue(async () => { await this.#admit(expectedRevision, assertCurrent);
      return this.#commit({ ...withoutPlugin(persisted(this.#value, true)), mode: "none", customImage: null }, assertCurrent); });
  }
  reset(expectedRevision: number, assertCurrent: () => void = () => undefined): Promise<DesktopWallpaperSettings> {
    return this.#enqueue(async () => { await this.#admit(expectedRevision, assertCurrent);
      return this.#commit({ ...withoutPlugin(persisted(this.#value, true)), mode: "none", maskOpacity: 0.2, visibility: null, blur: null,
        ...(this.#value.motion && { motion: "static" as const }) }, assertCurrent); });
  }
  #canRead(id: string, video: boolean): boolean {
    const { customImage, playlist } = this.#value;
    return this.#initialized && (customImage?.id === id && !!customImage.video === video
      || !video && this.#value.plugin?.posterId === id
      || playlist?.current === id && playlist.entries.some(item => item.key === id && !!item.video === video));
  }
  async readImage(id: string): Promise<Uint8Array> {
    if (!validWallpaperImageId(id) || !this.#canRead(id, false)) {
      throw new DesktopWallpaperError("UNAVAILABLE");
    }
    await this.#assertDirectories();
    const bytes = await readRegularFileSnapshot(join(this.#mediaDirectory, `${id}.webp`), WALLPAPER_MAXIMUM_BYTES);
    await this.#assertDirectories();
    if (!this.#canRead(id, false) || hash(bytes) !== id || !isWebp(bytes)) throw new DesktopWallpaperError("UNAVAILABLE");
    return bytes;
  }
  async readVideo(id: string): Promise<Uint8Array> {
    const current = () => this.#canRead(id, true);
    if (!validWallpaperImageId(id) || !current()) throw new DesktopWallpaperError("UNAVAILABLE");
    await this.#assertDirectories();
    const bytes = await readRegularFileSnapshot(join(this.#mediaDirectory, `${id}.mp4`), WALLPAPER_VIDEO_MAXIMUM_BYTES);
    await this.#assertDirectories();
    if (!current() || hash(bytes) !== id || !wallpaperVideoSize(bytes)) throw new DesktopWallpaperError("UNAVAILABLE");
    return bytes;
  }
  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation).catch((error: unknown) => {
      if (error instanceof DesktopWallpaperError) throw error;
      throw new DesktopWallpaperError("UNAVAILABLE");
    });
    this.#tail = result.then(() => undefined, () => undefined); return result;
  }
  async #load(): Promise<void> {
    if (!this.#initialized) {
      await ensurePrivateDirectory(this.#directory); await ensurePrivateDirectory(this.#mediaDirectory);
      this.#directoryIdentity = await directoryIdentity(this.#directory); this.#mediaIdentity = await directoryIdentity(this.#mediaDirectory);
    }
    await this.#assertDirectories();
    const bytes = await readPrivateFile(this.#settingsPath); await this.#assertDirectories();
    if (bytes !== undefined) {
      const parsed = parseSettings(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (parsed.plugin?.posterId) {
        const id = parsed.plugin.posterId;
        const poster = await readRegularFileSnapshot(join(this.#mediaDirectory, id + ".webp"), WALLPAPER_MAXIMUM_BYTES);
        if (hash(poster) !== id || !isWebp(poster)) throw new DesktopWallpaperError("UNAVAILABLE");
      }
      if (parsed.customImage?.video) {
        const { id, width, height } = parsed.customImage;
        const bytes = await readRegularFileSnapshot(join(this.#mediaDirectory, `${id}.mp4`), WALLPAPER_VIDEO_MAXIMUM_BYTES);
        const size = wallpaperVideoSize(bytes);
        if (hash(bytes) !== id || size?.width !== width || size.height !== height) throw new DesktopWallpaperError("UNAVAILABLE");
      } else if (parsed.customImage !== null) {
        const media = await readRegularFileSnapshot(join(this.#mediaDirectory, `${parsed.customImage.id}.webp`), WALLPAPER_MAXIMUM_BYTES);
        if (hash(media) !== parsed.customImage.id || !isWebp(media)) throw new DesktopWallpaperError("UNAVAILABLE");
        await assertStoredWallpaperImage(media, parsed.customImage.width, parsed.customImage.height);
      }
      await this.#assertDirectories();
      if (this.#initialized && (parsed.revision < this.#value.revision
        || parsed.revision === this.#value.revision && JSON.stringify(parsed) !== JSON.stringify(persisted(this.#value)))) throw new DesktopWallpaperError("UNAVAILABLE");
      this.#value = projection(parsed);
    } else if (this.#initialized && this.#value.revision !== 1) throw new DesktopWallpaperError("UNAVAILABLE");
    this.#initialized = true;
  }
  async #assertDirectories(): Promise<void> {
    if (this.#directoryIdentity !== await directoryIdentity(this.#directory)
      || this.#mediaIdentity !== await directoryIdentity(this.#mediaDirectory)) throw new DesktopWallpaperError("UNAVAILABLE");
  }
  #assertDirectoriesSync(): void {
    if (this.#directoryIdentity !== directoryIdentitySync(this.#directory)
      || this.#mediaIdentity !== directoryIdentitySync(this.#mediaDirectory)) throw new DesktopWallpaperError("UNAVAILABLE");
  }
  async #admit(expectedRevision: number, assertCurrent: () => void): Promise<void> {
    assertCurrent(); await this.#load(); assertCurrent();
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedRevision !== this.#value.revision) {
      throw new DesktopWallpaperError("REVISION_CONFLICT");
    }
  }
  async #commit(next: PersistedSettings, assertCurrent: () => void): Promise<DesktopWallpaperSettings> {
    if (this.#value.revision >= Number.MAX_SAFE_INTEGER) throw new DesktopWallpaperError("UNAVAILABLE");
    const updated = parseSettings({ ...next, revision: this.#value.revision + 1 });
    const bytes = Buffer.from(`${JSON.stringify(updated)}\n`);
    if (bytes.length > 1024 * 1024) throw new DesktopWallpaperError("UNAVAILABLE");
    await this.#assertDirectories(); assertCurrent();
    try {
      await this.#writer(this.#settingsPath, bytes, () => { this.#assertDirectoriesSync(); assertCurrent(); });
    } catch (error) {
      // A post-rename failure cannot silently restore an old in-memory record.
      // Readback may prove publication, while the operation still reports failure.
      const observed = await readPrivateFile(this.#settingsPath).catch(() => undefined);
      if (observed !== undefined && Buffer.from(observed).equals(bytes)) {
        await this.#assertDirectories(); this.#publish(updated);
      }
      throw error;
    }
    const observed = await readPrivateFile(this.#settingsPath); await this.#assertDirectories();
    if (observed === undefined || !Buffer.from(observed).equals(bytes)) throw new DesktopWallpaperError("UNAVAILABLE");
    this.#publish(updated);
    // Cleanup failure cannot reverse the confirmed preference or delete the source.
    await this.#collectUnusedImages().catch(() => undefined);
    return this.get();
  }
  #publish(settings: PersistedSettings): void {
    this.#value = projection(settings);
    const published = this.get();
    for (const listener of this.#listeners) { try { listener(published); } catch { /* Other current observers still receive the committed value. */ } }
  }
  async #collectUnusedImages(): Promise<void> {
    await this.#assertDirectories();
    const playlist = new Set(this.#value.playlist?.entries.map(item => item.key));
    for (const name of await readdir(this.#mediaDirectory)) {
      const match = /^([a-f0-9]{64})\.(webp|mp4)$/u.exec(name);
      if (!match || match[1] === this.#value.customImage?.id || match[1] === this.#value.plugin?.posterId || playlist.has(match[1]!)) continue;
      const path = join(this.#mediaDirectory, name);
      const before = await lstat(path);
      if (!before.isFile() || before.isSymbolicLink()) continue;
      const video = match[2] === "mp4";
      const bytes = await readRegularFileSnapshot(path, video ? WALLPAPER_VIDEO_MAXIMUM_BYTES : WALLPAPER_MAXIMUM_BYTES);
      if (hash(bytes) !== match[1] || !(video ? wallpaperVideoSize(bytes) : isWebp(bytes))) continue;
      await this.#assertDirectories();
      const after = await lstat(path);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.isSymbolicLink()) continue;
      await unlink(path);
    }
  }
}

export async function writeWallpaperSettings(path: string, bytes: Uint8Array, beforeCommit: () => void): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const previous = await lstat(path).catch(missing);
    if (previous !== undefined && (!previous.isFile() || previous.isSymbolicLink())) throw new DesktopWallpaperError("UNAVAILABLE");
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = undefined;
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (current !== undefined && (!current.isFile() || current.isSymbolicLink())) throw new DesktopWallpaperError("UNAVAILABLE");
    // The owner proof and rename share one synchronous boundary with no queued await.
    beforeCommit(); renameSync(temporary, path);
    await syncDirectory(dirname(path));
  } finally { await handle?.close(); await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }); }
}
function parseSettings(value: unknown): PersistedSettings {
  if (!exactKeys(value, ["version", "revision", "mode", "maskOpacity", "customImage"], ["visibility", "blur", "motion", "appIcon", "playlist", "plugin"])) throw new DesktopWallpaperError("UNAVAILABLE");
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1 || !Number.isSafeInteger(record["revision"]) || (record["revision"] as number) < 1
    || !isWallpaperMode(record["mode"]) || !validOpacity(record["maskOpacity"])) throw new DesktopWallpaperError("UNAVAILABLE");
  const image = record["customImage"] as Image | null;
  const validSize = (value: number) => image?.video === true ? Number.isSafeInteger(value) && value >= 1 && value <= 8192 : validDimension(value);
  if (image !== null && (!exactKeys(image, ["id", "width", "height"], ["video"]) || !validWallpaperImageId(image.id)
    || Object.hasOwn(image, "video") && image.video !== true || !validSize(image.width) || !validSize(image.height))) throw new DesktopWallpaperError("UNAVAILABLE");
  if (Object.hasOwn(record, "plugin") && record["mode"] !== "custom") throw new DesktopWallpaperError("UNAVAILABLE");
  if (record["mode"] === "custom" && image === null) throw new DesktopWallpaperError("UNAVAILABLE");
  return { version: 1, revision: record["revision"] as number, mode: record["mode"], ...wallpaperEffects(record),
    ...(Object.hasOwn(record, "plugin") && { plugin: parsePluginWallpaperOwner(record["plugin"]) }),
    ...(Object.hasOwn(record, "playlist") && { playlist: parseWallpaperPlaylist(record["playlist"]) }),
    maskOpacity: record["maskOpacity"] as number, customImage: image === null ? null : {
      id: image.id, width: image.width, height: image.height, ...(image.video && { video: true as const })
    } };
}
function withoutPlugin(settings: PersistedSettings): PersistedSettings {
  const { plugin, ...rest } = settings;
  return plugin ? { ...rest, mode: "none", customImage: null } : settings;
}
function projection(record: PersistedSettings): DesktopWallpaperSettings {
  return Object.freeze({ ...record, customImage: record.customImage === null ? null
    : Object.freeze({ ...record.customImage, url: record.customImage.video
      ? `joko-wallpaper://video/${record.customImage.id}.mp4` : desktopWallpaperImageUrl(record.customImage.id) }) });
}
function persisted(settings: DesktopWallpaperSettings, stop = false): PersistedSettings {
  return { ...settings,
    ...(stop && settings.playlist?.current && { playlist: changePlaylist(settings.playlist, { type: "stop" }, []) }), customImage: settings.customImage === null ? null
    : { id: settings.customImage.id, width: settings.customImage.width, height: settings.customImage.height,
      ...(settings.customImage.video && { video: true as const }) } };
}
function validOpacity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 && Math.abs(value * 20 - Math.round(value * 20)) <= 1e-7;
}
function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
async function directoryIdentity(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(path), path)) throw new DesktopWallpaperError("UNAVAILABLE");
  return `${stat.dev}:${stat.ino}`;
}
function directoryIdentitySync(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync(path), path)) throw new DesktopWallpaperError("UNAVAILABLE");
  return `${stat.dev}:${stat.ino}`;
}
async function syncDirectory(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try { handle = await open(path, constants.O_RDONLY); await handle.sync(); }
  catch (error) {
    if (process.platform !== "win32" || !["EACCES", "EBADF", "EINVAL", "ENOTSUP", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally { await handle?.close(); }
}
function samePath(left: string, right: string): boolean { return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right; }
function hash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function isWebp(bytes: Uint8Array): boolean { const b = Buffer.from(bytes); return b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP"; }
function missing(error: unknown): undefined { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }

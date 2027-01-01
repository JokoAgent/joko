import { partnerGroupAvatarPhoto } from "@joko/contracts";
import { desktopJpegSize } from "./desktop-jpeg.js";
import type { DesktopNotification } from "./channels.js";

export const MAXIMUM_DESKTOP_NOTIFICATION_TITLE_CHARACTERS = 160;
export const MAXIMUM_DESKTOP_NOTIFICATION_BODY_CHARACTERS = 2_000;
export const MAXIMUM_DESKTOP_NOTIFICATION_IDENTITY_CHARACTERS = 256;

export interface NativeDesktopNotification {
  once(event: "click" | "close" | "failed", listener: () => void): this;
  removeListener(event: "click" | "close" | "failed", listener: () => void): this;
  show(): void;
  close(): void;
}

export interface DesktopNotificationCoordinatorOptions<TOwner> {
  readonly isSupported: () => boolean;
  readonly createNotification: (value: Pick<DesktopNotification, "title" | "body" | "iconJpeg">) => NativeDesktopNotification;
  readonly isApplicationForeground: () => boolean;
  readonly isPrivateScreen: () => boolean;
  readonly isCurrentOwner: (owner: TOwner, documentOccurrence: string) => boolean;
  readonly activateOwner: (owner: TOwner) => boolean;
  readonly navigate: (navigation: NonNullable<DesktopNotification["navigation"]>) => void;
}

interface ActiveDesktopNotification<TOwner> {
  readonly owner: TOwner;
  readonly documentOccurrence: string;
  readonly notification: NativeDesktopNotification;
  readonly release: () => void;
  readonly close: () => void;
}

/**
 * Owns native notifications for one exact renderer document. A document reload,
 * crash, or replacement closes its outstanding notifications and removes their
 * click authority before a replacement document can become current.
 */
export class DesktopNotificationCoordinator<TOwner> {
  readonly #options: DesktopNotificationCoordinatorOptions<TOwner>;
  readonly #active = new Set<ActiveDesktopNotification<TOwner>>();

  constructor(options: DesktopNotificationCoordinatorOptions<TOwner>) {
    this.#options = options;
  }

  get size(): number {
    return this.#active.size;
  }

  show(owner: TOwner, documentOccurrence: string, value: DesktopNotification): boolean {
    if (!this.#options.isCurrentOwner(owner, documentOccurrence)
      || (value.navigation?.kind === "groupMessage" ? this.#options.isPrivateScreen() : this.#options.isApplicationForeground())
      || !this.#options.isSupported()) return false;

    const notification = this.#options.createNotification({ title: value.title, body: value.body,
      ...(value.iconJpeg ? { iconJpeg: value.iconJpeg } : {}) });
    let released = false;
    let entry: ActiveDesktopNotification<TOwner>;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#active.delete(entry);
      notification.removeListener("click", onClick);
      notification.removeListener("close", release);
      notification.removeListener("failed", release);
    };
    const close = (): void => {
      release();
      try {
        notification.close();
      } catch {
        // Native close is best-effort. Click authority is already retired, and
        // one failed host notification must not block the rest of the owner.
      }
    };
    const onClick = (): void => {
      release();
      if (!this.#options.isCurrentOwner(owner, documentOccurrence)
        || !this.#options.activateOwner(owner)
        || !this.#options.isCurrentOwner(owner, documentOccurrence)) return;
      if (value.navigation !== undefined) this.#options.navigate(value.navigation);
    };
    entry = Object.freeze({ owner, documentOccurrence, notification, release, close });
    notification.once("click", onClick);
    notification.once("close", release);
    notification.once("failed", release);
    this.#active.add(entry);
    try {
      notification.show();
      return true;
    } catch (error) {
      release();
      throw error;
    }
  }

  retireOwner(owner: TOwner, documentOccurrence: string): void {
    for (const entry of [...this.#active]) {
      if (entry.owner === owner && entry.documentOccurrence === documentOccurrence) entry.close();
    }
  }

  dispose(): void {
    for (const entry of [...this.#active]) entry.close();
    this.#active.clear();
  }
}

export function parseDesktopNotification(value: unknown): DesktopNotification {
  if (!exactRecord(value)) throw new TypeError("Desktop notification must be an exact object.");
  const keys = Object.keys(value).sort().join(",");
  const hasIcon = keys === "body,iconJpeg,navigation,title";
  if (keys !== "body,title" && keys !== "body,navigation,title" && !hasIcon) {
    throw new TypeError("Desktop notification must contain only title, body, optional navigation and a group sender photo.");
  }
  if (!notificationText(value["title"], 1, MAXIMUM_DESKTOP_NOTIFICATION_TITLE_CHARACTERS, true)
    || !notificationText(value["body"], 0, MAXIMUM_DESKTOP_NOTIFICATION_BODY_CHARACTERS, false)) {
    throw new TypeError("Desktop notification text is invalid.");
  }
  const navigation = hasIcon || keys === "body,navigation,title"
    ? parseDesktopNotificationNavigation(value["navigation"])
    : undefined;
  let iconJpeg: Buffer | undefined;
  if (hasIcon) {
    const input = value["iconJpeg"];
    if (navigation?.kind !== "groupMessage" || !(input instanceof Uint8Array) || input.length > partnerGroupAvatarPhoto.maxBytes) {
      throw new TypeError("Invalid group sender photo.");
    }
    iconJpeg = Buffer.from(input);
    const size = desktopJpegSize(iconJpeg, partnerGroupAvatarPhoto.maxBytes);
    if (!size || size.width !== size.height || size.width > partnerGroupAvatarPhoto.edge) throw new TypeError("Invalid group sender photo.");
  }
  return Object.freeze({
    title: value["title"],
    ...(iconJpeg ? { iconJpeg } : {}),
    body: value["body"],
    ...(navigation === undefined ? {} : { navigation })
  });
}

function parseDesktopNotificationNavigation(value: unknown): NonNullable<DesktopNotification["navigation"]> {
  if (exactRecord(value) && value["kind"] === "groupMessage") {
    const { profileId, serverId, deviceId, connectionGeneration, groupId, messageId, threadRootId, sequence } = value;
    if (Object.keys(value).sort().join(",") !== "connectionGeneration,deviceId,groupId,kind,messageId,profileId,sequence,serverId,threadRootId"
      || !notificationIdentity(profileId) || !notificationIdentity(serverId) || !notificationIdentity(deviceId)
      || typeof connectionGeneration !== "number" || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 0
      || !notificationIdentity(groupId) || !/^network:[A-Za-z0-9-]+:[A-Za-z0-9-]+$/u.test(groupId)
      || !notificationIdentity(messageId) || (threadRootId !== "" && !notificationIdentity(threadRootId))
      || typeof sequence !== "string" || !/^[1-9][0-9]{0,15}$/u.test(sequence) || !Number.isSafeInteger(Number(sequence))) {
      throw new TypeError("Invalid group message notification destination.");
    }
    return Object.freeze({ kind: "groupMessage", profileId, serverId, deviceId, connectionGeneration, groupId, messageId, threadRootId, sequence });
  }
  if (exactRecord(value) && Object.keys(value).sort().join(",") === "driver,kind,section"
    && value["kind"] === "settings" && value["section"] === "automation") {
    const driver = value["driver"];
    if (exactRecord(driver) && Object.keys(driver).sort().join(",") === "at,connectionGeneration,deviceId,profileId,serverId,serviceGeneration,version"
      && notificationIdentity(driver["profileId"]) && notificationIdentity(driver["serverId"]) && notificationIdentity(driver["deviceId"])
      && typeof driver["connectionGeneration"] === "number" && Number.isSafeInteger(driver["connectionGeneration"]) && driver["connectionGeneration"] >= 0
      && typeof driver["serviceGeneration"] === "string" && /^\d{1,20}$/u.test(driver["serviceGeneration"])
      && typeof driver["version"] === "string" && /^\d{1,10}\.\d{1,10}\.\d{1,10}$/u.test(driver["version"])
      && typeof driver["at"] === "number" && Number.isSafeInteger(driver["at"]) && driver["at"] > 0) {
      return Object.freeze({ kind: "settings", section: "automation", driver: Object.freeze({
        profileId: driver["profileId"], deviceId: driver["deviceId"], serverId: driver["serverId"], connectionGeneration: driver["connectionGeneration"],
        serviceGeneration: driver["serviceGeneration"], version: driver["version"], at: driver["at"]
      }) });
    }
    throw new TypeError("Invalid driver notification receipt.");
  }
  if (exactRecord(value) && Object.keys(value).sort().join(",") === "entryToken,kind,sessionId" && value["kind"] === "nativeTask"
    && typeof value["sessionId"] === "string" && value["sessionId"].length > 0 && value["sessionId"].length <= 1024
    && typeof value["entryToken"] === "string" && value["entryToken"].length > 0 && value["entryToken"].length <= 2048
    && !/[\u0000-\u001f\u007f]/u.test(value["sessionId"] + value["entryToken"])) {
    return Object.freeze({ kind: "nativeTask", sessionId: value["sessionId"], entryToken: value["entryToken"] });
  }
  if (!exactRecord(value) || Object.keys(value).sort().join(",") !== "kind,profileId,sessionId"
    || value["kind"] !== "session"
    || !notificationIdentity(value["profileId"])
    || !notificationIdentity(value["sessionId"])) {
    throw new TypeError("Desktop notification navigation must identify one exact machine task.");
  }
  return Object.freeze({ kind: "session", profileId: value["profileId"], sessionId: value["sessionId"] });
}

function exactRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function notificationText(
  value: unknown,
  minimumCharacters: number,
  maximumCharacters: number,
  requireNonWhitespace: boolean
): value is string {
  return typeof value === "string" && value.length >= minimumCharacters && value.length <= maximumCharacters
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && (!requireNonWhitespace || value.trim().length > 0);
}

function notificationIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1
    && value.length <= MAXIMUM_DESKTOP_NOTIFICATION_IDENTITY_CHARACTERS
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

import { EventEmitter } from "node:events";
import { materializeDesktopDeepLinkNavigation } from "../src/portable-deep-link-materialization.js";
import { describe, expect, it, vi } from "vitest";

import {
  DesktopNotificationCoordinator,
  parseDesktopNotification,
  type NativeDesktopNotification
} from "../src/desktop-notification.js";

class FakeNotification extends EventEmitter implements NativeDesktopNotification {
  readonly show = vi.fn<() => void>();
  readonly close = vi.fn(() => { this.emit("close"); });

  click(): void {
    this.emit("click");
  }
}

describe("Desktop notifications", () => {
  it("accepts only a bounded driver receipt for the computer permission settings route", () => {
    const driver = { profileId: "home", deviceId: "device", serverId: "main", serviceGeneration: "4", connectionGeneration: 2, version: "1.3.0", at: 123 };
    const navigation = { kind: "settings", section: "automation", driver };
    const parsed = parseDesktopNotification({ title: "Driver", body: "Permissions", navigation });
    expect(parsed.navigation).toEqual(navigation);
    driver.version = "1.4.0";
    expect(parsed.navigation).toMatchObject({ driver: { version: "1.3.0" } });
    for (const invalid of [{ ...navigation, section: "providers" }, { ...navigation, sessionId: "session" },
      ...[{ version: "1.4.0\nInjected" }, { at: 0 }, { connectionGeneration: -1 }, { deviceId: "" }, { profileId: "" },
        { serverId: "a".repeat(257) }, { serviceGeneration: "4.5" }, { token: "secret" }]
        .map(patch => ({ ...navigation, driver: { ...driver, ...patch } }))]) {
      expect(() => parseDesktopNotification({ title: "Driver", body: "Permissions", navigation: invalid })).toThrow();
    }
  });

  it("carries a bounded current native entry token for remote notification focus", () => {
    const navigation = { kind: "nativeTask", sessionId: "node/session", entryToken: "exact-source-run-phase" };
    expect(parseDesktopNotification({ title: "Task · Computer", body: "Done", navigation }).navigation).toEqual(navigation);
    expect(() => parseDesktopNotification({ title: "Task", body: "", navigation: { ...navigation, entryToken: "x".repeat(2049) } })).toThrow();
  });
  it("accepts only bounded text and an exact machine-owned task route", () => {
    const parsed = parseDesktopNotification({
      title: "Joko · Task",
      body: "Needs attention",
      navigation: { kind: "session", profileId: "machine-a", sessionId: "task-a" }
    });
    expect(parsed).toEqual({
      title: "Joko · Task",
      body: "Needs attention",
      navigation: { kind: "session", profileId: "machine-a", sessionId: "task-a" }
    });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.navigation)).toBe(true);
    expect(() => parseDesktopNotification({ title: "Task", body: "Done", sessionId: "task-a" }))
      .toThrow(/optional navigation/u);
    expect(() => parseDesktopNotification({
      title: "Task",
      body: "Done",
      navigation: { kind: "session", profileId: "machine-a", sessionId: "task-a", owner: "extra" }
    })).toThrow(/exact machine task/u);
    expect(() => parseDesktopNotification({
      title: "Task",
      body: "Done",
      navigation: { kind: "session", profileId: "machine-a", sessionId: "x".repeat(257) }
    })).toThrow(/exact machine task/u);
  });

  it("accepts only a bounded square group sender photo and copies the validated bytes before showing it", () => {
    const f = coordinatorFixture();
    const navigation = { kind: "groupMessage", groupId: "network:host:room", profileId: "home", deviceId: "desktop",
      serverId: "server", connectionGeneration: 3, messageId: "answer", threadRootId: "", sequence: "521" };
    const value = { title: "Joko · Group", body: "Peer", navigation };
    const jpeg = (w: number, h: number) => new Uint8Array([255, 216, 255, 192, 0, 11, 8, h >> 8, h, w >> 8, w, 1, 1, 17, 0, 255, 217]);
    for (const iconJpeg of ["file:///tmp/icon", "https://example.org/icon", new Uint8Array(512 * 1024 + 1),
      jpeg(513, 513), jpeg(1, 2), jpeg(0, 0), jpeg(4, 4).subarray(0, 14), undefined]) {
      expect(() => parseDesktopNotification({ ...value, iconJpeg })).toThrow();
    }
    const input = jpeg(512, 512);
    expect(() => parseDesktopNotification({ ...value, iconJpeg: input, navigation: {
      kind: "session", sessionId: "task", profileId: "home"
    } })).toThrow();
    const parsed = parseDesktopNotification({ ...value, iconJpeg: input });
    input.fill(0);
    expect(f.coordinator.show(f.owner, "document-one", parsed)).toBe(true);
    expect(f.createNotification).toHaveBeenCalledExactlyOnceWith({ title: value.title, body: value.body, iconJpeg: Buffer.from(jpeg(512, 512)) });
  });

  it("binds a foreground group click to the original message and suppresses it behind the privacy screen", async () => {
    const f = coordinatorFixture();
    f.setForeground(true);
    const navigation = { kind: "groupMessage", groupId: "network:host:room", profileId: "home", deviceId: "desktop",
      serverId: "server", connectionGeneration: 3, messageId: "answer", threadRootId: "root", sequence: "521" };
    const value = { title: "Joko · Group", body: "Peer", navigation };
    for (const bad of [{ sequence: "0" }, { sequence: "2.5" }, { deviceId: "" }, { messageId: "\n" }, { extra: true },
      { groupId: "network:host:room?other" }, { connectionGeneration: -1 }, { threadRootId: null }]) {
      expect(() => parseDesktopNotification({ ...value, navigation: { ...navigation, ...bad } })).toThrow();
    }
    const parsed = parseDesktopNotification(value);
    f.setPrivate(true);
    expect(f.coordinator.show(f.owner, "document-one", parsed)).toBe(false);
    f.setPrivate(false);
    expect(f.coordinator.show(f.owner, "document-one", parsed)).toBe(true);
    f.created[0]!.click(); f.created[0]!.click();
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(navigation);
    const read = vi.fn();
    expect(await materializeDesktopDeepLinkNavigation(f.navigate.mock.calls[0]![0], read)).toEqual(navigation);
    expect(read).not.toHaveBeenCalled();
  });

  it("suppresses native notifications while any application window is foreground", () => {
    const fixture = coordinatorFixture();
    fixture.setForeground(true);
    expect(fixture.coordinator.show(fixture.owner, "document-one", notification())).toBe(false);
    expect(fixture.createNotification).not.toHaveBeenCalled();
  });

  it("activates the same current document and delivers its exact route once on click", () => {
    const fixture = coordinatorFixture();
    expect(fixture.coordinator.show(fixture.owner, "document-one", notification())).toBe(true);
    expect(fixture.createNotification).toHaveBeenCalledWith({ title: "Joko · Task", body: "Done" });
    expect(fixture.coordinator.size).toBe(1);
    fixture.created[0]!.click();
    expect(fixture.activateOwner).toHaveBeenCalledWith(fixture.owner);
    expect(fixture.navigate).toHaveBeenCalledWith({
      kind: "session",
      profileId: "machine-a",
      sessionId: "task-a"
    });
    expect(fixture.coordinator.size).toBe(0);
    fixture.created[0]!.click();
    expect(fixture.navigate).toHaveBeenCalledOnce();
  });

  it("retires old-document click authority without closing a replacement document notification", () => {
    const fixture = coordinatorFixture();
    fixture.coordinator.show(fixture.owner, "document-one", notification());
    fixture.setDocument("document-two");
    fixture.coordinator.show(fixture.owner, "document-two", notification());
    fixture.coordinator.retireOwner(fixture.owner, "document-one");
    expect(fixture.created[0]!.close).toHaveBeenCalledOnce();
    expect(fixture.created[1]!.close).not.toHaveBeenCalled();
    fixture.created[0]!.click();
    expect(fixture.navigate).not.toHaveBeenCalled();
    fixture.created[1]!.click();
    expect(fixture.navigate).toHaveBeenCalledOnce();
  });

  it("retires every old notification when one native close throws", () => {
    const fixture = coordinatorFixture();
    fixture.coordinator.show(fixture.owner, "document-one", notification());
    fixture.coordinator.show(fixture.owner, "document-one", notification());
    fixture.created[0]!.close.mockImplementationOnce(() => {
      fixture.created[0]!.click();
      throw new Error("native close failed");
    });

    expect(() => fixture.coordinator.retireOwner(fixture.owner, "document-one")).not.toThrow();
    expect(fixture.created[0]!.close).toHaveBeenCalledOnce();
    expect(fixture.created[1]!.close).toHaveBeenCalledOnce();
    expect(fixture.coordinator.size).toBe(0);
    fixture.created[0]!.click();
    fixture.created[1]!.click();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("does not navigate when activation is fenced and does not retry a native show failure", () => {
    const fixture = coordinatorFixture();
    fixture.activateOwner.mockReturnValueOnce(false);
    fixture.coordinator.show(fixture.owner, "document-one", notification());
    fixture.created[0]!.click();
    expect(fixture.navigate).not.toHaveBeenCalled();

    const failure = coordinatorFixture();
    failure.createNotification.mockImplementationOnce(() => {
      const native = new FakeNotification();
      native.show.mockImplementationOnce(() => { throw new Error("native failed"); });
      failure.created.push(native);
      return native;
    });
    expect(() => failure.coordinator.show(failure.owner, "document-one", notification()))
      .toThrow("native failed");
    expect(failure.coordinator.size).toBe(0);
    expect(failure.createNotification).toHaveBeenCalledOnce();
  });
});

function notification() {
  return parseDesktopNotification({
    title: "Joko · Task",
    body: "Done",
    navigation: { kind: "session", profileId: "machine-a", sessionId: "task-a" }
  });
}

function coordinatorFixture() {
  const owner = Object.freeze({ id: 1 });
  let documentOccurrence = "document-one";
  let foreground = false, privateScreen = false;
  const created: FakeNotification[] = [];
  const createNotification = vi.fn(() => {
    const notification = new FakeNotification();
    created.push(notification);
    return notification;
  });
  const activateOwner = vi.fn(() => true);
  const navigate = vi.fn();
  const coordinator = new DesktopNotificationCoordinator({
    isSupported: () => true,
    createNotification,
    isApplicationForeground: () => foreground,
    isPrivateScreen: () => privateScreen,
    isCurrentOwner: (candidate, candidateDocument) =>
      candidate === owner && candidateDocument === documentOccurrence,
    activateOwner,
    navigate
  });
  return {
    owner,
    coordinator,
    created,
    createNotification,
    activateOwner,
    navigate,
    setPrivate: (value: boolean) => { privateScreen = value; },
    setForeground: (value: boolean) => { foreground = value; },
    setDocument: (value: string) => { documentOccurrence = value; }
  };
}

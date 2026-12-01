import { randomUUID } from "node:crypto";
import type { DesktopAppearanceRequest } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { DesktopSetupAppearanceHost } from "../src/setup-appearance-host.js";
import { DESKTOP_CHANNELS } from "../src/channels.js";

it("fences each request to the current registered Main document, its approved device route and renderer database", async () => {
  const contents = { isDestroyed: () => false, send: vi.fn<(channel: string, value: unknown) => void>() };
  const foreign = { ...contents }, id = randomUUID();
  let document = { contents, occurrence: "document-one" };
  const host = new DesktopSetupAppearanceHost(() => document);
  const packet = () => (contents.send.mock.lastCall![1] as { request: DesktopAppearanceRequest }).request;
  expect(await host.read(() => {})).toBeUndefined();
  expect(() => host.ready(foreign, document.occurrence, id)).toThrow("retired");
  host.ready(contents, document.occurrence, id);
  let approved = true;
  const check = () => { if (!approved) throw new Error("revoked"); };
  const read = host.read(check), originalRead = packet().requestId;
  expect(contents.send.mock.lastCall![0]).toBe(DESKTOP_CHANNELS.setupAppearanceRequest);
  expect(host.authorize(foreign, document.occurrence, originalRead)).toBe(false);
  expect(() => host.reply(contents, "old-document", originalRead, { kind: "read", values: { uiSize: 13 } })).toThrow("retired");
  expect(host.authorize(contents, document.occurrence, originalRead)).toBe(true);
  host.reply(contents, document.occurrence, originalRead, { kind: "read", values: { uiSize: 13 } });
  expect(await read).toEqual({ clientStoreId: id, values: { uiSize: 13 } });
  const action = { kind: "apply" as const, operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { uiSize: 18 } };
  await expect(host.apply(randomUUID(), action, check)).rejects.toThrow("original appearance database");
  const denied = host.apply(id, action, check), deniedRequest = packet().requestId;
  approved = false;
  expect(host.authorize(contents, document.occurrence, deniedRequest)).toBe(false);
  await expect(denied).rejects.toThrow("not confirmed");
  approved = true;
  const retired = host.apply(id, action, check), previous = document.occurrence, previousRequest = packet().requestId;
  document = { contents, occurrence: "document-two" };
  host.ready(contents, document.occurrence, id);
  await expect(retired).rejects.toThrow("not confirmed");
  expect(host.authorize(contents, previous, previousRequest)).toBe(false);
  expect(() => host.reply(contents, document.occurrence, previousRequest, { kind: "applied", appliedFields: 1, retainedFields: 0 })).toThrow("retired");
  const confirmed = host.apply(id, action, check);
  host.reply(contents, document.occurrence, packet().requestId, { kind: "applied", appliedFields: 0, retainedFields: 1 });
  expect(await confirmed).toEqual({ appliedFields: 0, retainedFields: 1 });
});

it("rejects extra renderer-owned information, invalid counted receipts and timed-out read attempts", async () => {
  vi.useFakeTimers();
  try {
    let requestId = "";
    const contents = { isDestroyed: () => false, send: (_: string, packet: unknown) => { requestId = (packet as { request: DesktopAppearanceRequest }).request.requestId; } };
    const occurrence = "active-document", id = randomUUID(), host = new DesktopSetupAppearanceHost(() => ({ contents, occurrence }));
    host.ready(contents, occurrence, id);
    const invalid = host.read(() => {});
    expect(() => host.reply(contents, occurrence, requestId, { kind: "read", values: { uiSize: 14, customWallpaperUrl: "file:///private" } })).toThrow("Invalid appearance receipt");
    expect(await invalid).toBeUndefined();
    const invalidCount = host.apply(id, { kind: "apply", operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { uiSize: 18 } }, () => {});
    expect(() => host.reply(contents, occurrence, requestId, { kind: "applied", appliedFields: 1, retainedFields: 1 })).toThrow("Invalid appearance receipt");
    await expect(invalidCount).rejects.toThrow("not confirmed");
    const expired = host.read(() => {});
    await vi.advanceTimersByTimeAsync(4_001);
    expect(await expired).toBeUndefined();
    expect(host.authorize(contents, occurrence, requestId)).toBe(false);
  } finally { vi.useRealTimers(); }
});

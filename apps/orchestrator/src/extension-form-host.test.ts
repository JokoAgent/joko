import { create } from "@bufbuild/protobuf";
import { AnswerDesktopExtensionFormRequestSchema, encodeExtensionFormValues, parseExtensionForm, type WatchDesktopExtensionFormsResponse } from "@joko/contracts";
import { expect, it } from "vitest";
import { ExtensionFormHost } from "./extension-form-host.js";

it("closes a private form on timeout, loss of the original authority, or plugin replacement", async () => {
  let now = 1000;
  const host = new ExtensionFormHost(20, () => now), signal = new AbortController().signal;
  const spec = parseExtensionForm({ title: "Configure", fields: [{ type: "text", key: "path", label: "Path", required: true }] });
  const allowed = () => undefined;
  expect(await host.request("ext", "Installed", spec, signal, allowed)).toMatchObject({ errorCode: "UNAVAILABLE" });
  now += 1000;
  const events: WatchDesktopExtensionFormsResponse[] = [];
  const original = host.watch({ documentId: "one", connectionId: "host", send: event => events.push(event), assertCurrent: allowed });
  let active = true;
  const request = host.request("ext", "Installed", spec, signal, () => { if (!active) throw new Error("disabled"); });
  expect(await host.request("another", "Other", spec, signal, allowed)).toMatchObject({ errorCode: "BUSY" });
  active = false;
  const reply = create(AnswerDesktopExtensionFormRequestSchema, { documentId: "one", requestId: events[0]!.requestId, outcome: "action" });
  expect(host.answer("host", reply)).toBe(false);
  expect(await request).toMatchObject({ outcome: "cancel" });
  now += 1000;
  expect(await host.request("ext", "Installed", spec, signal, allowed)).toMatchObject({ outcome: "cancel" });
  now += 1000;
  const opened = new AbortController(), last = host.request("ext", "Installed", spec, opened.signal, allowed);
  opened.abort(); expect(await last).toMatchObject({ outcome: "cancel" });
  now += 1000;
  const retiring = host.request("ext", "Installed", spec, signal, allowed);
  const second = host.watch({ connectionId: "host", documentId: "two", send: event => events.push(event), assertCurrent: allowed });
  original();
  expect(await retiring).toMatchObject({ outcome: "cancel" });
  now += 1000;
  const next = host.request("ext", "Installed", spec, signal, allowed);
  expect(events.at(-1)?.spec?.title).toBe("Configure");
  second(); expect(await next).toMatchObject({ outcome: "cancel" });
});

it("routes new forms to the focused document and keeps a started form with its original window", async () => {
  const host = new ExtensionFormHost(), signal = new AbortController().signal;
  const spec = parseExtensionForm({ title: "Configure", fields: [{ type: "text", key: "path", label: "Path" }] });
  const first: WatchDesktopExtensionFormsResponse[] = [], second: WatchDesktopExtensionFormsResponse[] = [];
  const owner = { connectionId: "host", assertCurrent: () => undefined };
  const stopFirst = host.watch({ ...owner, documentId: "task", send: item => first.push(item) });
  const pending = host.request("ext", "Installed", spec, signal, owner.assertCurrent);
  const stopSecond = host.watch({ ...owner, documentId: "main", send: item => second.push(item) });
  try {
    const answer = { requestId: first[0]!.requestId, outcome: "submit", values: encodeExtensionFormValues({ path: "work" }) };
    expect(await host.request("another", "Other", spec, signal, owner.assertCurrent)).toMatchObject({ errorCode: "BUSY" });
    expect(second).toEqual([]);
    expect(host.answer("host", create(AnswerDesktopExtensionFormRequestSchema, { ...answer, documentId: "main" }))).toBe(false);
    expect(host.answer("host", create(AnswerDesktopExtensionFormRequestSchema, { ...answer, documentId: "task" }))).toBe(true);
    expect(await pending).toMatchObject({ outcome: "submit" });
    stopFirst();
    const next = host.request("third", "New form", spec, signal, owner.assertCurrent);
    expect(second[0]?.extensionName).toBe("New form");
    stopSecond();
    expect(await next).toMatchObject({ outcome: "cancel" });
  } finally { stopFirst(); stopSecond(); }
});

it("falls back to the remaining Desktop window and throttles only an admitted unanswered form", async () => {
  let now = 0;
  const host = new ExtensionFormHost(60_000, () => now);
  const spec = parseExtensionForm({ title: "Configure", fields: [{ type: "text", key: "path", label: "Path" }] });
  const allowed = () => undefined, request = (signal = new AbortController().signal) => host.request("ext", "Installed", spec, signal, allowed);
  const first: WatchDesktopExtensionFormsResponse[] = [];
  expect(await request()).toMatchObject({ errorCode: "UNAVAILABLE" });
  const stopFirst = host.watch({ connectionId: "host", documentId: "first", assertCurrent: allowed, send: item => first.push(item) });
  const stopSecond = host.watch({ connectionId: "host", documentId: "second", assertCurrent: allowed, send: () => undefined });
  stopSecond();
  try {
    const cancelled = new AbortController(), admitted = request(cancelled.signal);
    expect(await request()).toMatchObject({ errorCode: "BUSY" });
    cancelled.abort();
    expect(await admitted).toMatchObject({ outcome: "cancel" });
    now = 900;
    expect(await request()).toMatchObject({ errorCode: "RATE_LIMITED" });
    now = 1000;
    const opened = request();
    const answer = create(AnswerDesktopExtensionFormRequestSchema, { documentId: "first", requestId: first.at(-1)!.requestId,
      outcome: "submit", values: encodeExtensionFormValues({ path: "work" }) });
    expect(host.answer("host", answer)).toBe(true);
    expect(await opened).toMatchObject({ outcome: "submit" });
    const reopened = request();
    expect(first.at(-1)?.spec?.title).toBe("Configure");
    stopFirst();
    expect(await reopened).toMatchObject({ outcome: "cancel" });
  } finally { stopFirst(); }
});

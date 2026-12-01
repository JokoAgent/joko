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

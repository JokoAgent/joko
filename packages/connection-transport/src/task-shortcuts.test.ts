import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { extensionCardPendingToProto, ExtensionCardTaskShortcutSchema } from "@joko/contracts";
import { expect, it, vi, afterEach } from "vitest";
import { TaskShortcutFeed, type TaskShortcutAccess, type TaskShortcutItem, type TaskShortcutState, createTaskShortcutAccess } from "./task-shortcuts.js";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const item: TaskShortcutItem = { cardId: "card", actionId: "act", revision: "a".repeat(64), label: "Play", icon: "gamepad", pending: false };
const hint = create(ExtensionCardTaskShortcutSchema, item);
function mount(owner = new AbortController().signal, report?: (failure: string) => void) {
  const list = vi.fn<TaskShortcutAccess["list"]>().mockResolvedValue([hint]);
  const dispatch = vi.fn<TaskShortcutAccess["dispatch"]>().mockResolvedValue({ accepted: true, clickId: "click-id" });
  let snapshot: TaskShortcutState = { items: [] };
  const feed = new TaskShortcutFeed({ list, dispatch, owner, sessionId: "task" }, state => { snapshot = state; }, report);
  return { feed, list, dispatch, get: () => snapshot };
}
afterEach(() => { vi.useRealTimers(); });

it("delivers a private preview only to an opted-in owner and retires a late or replaced document", async () => {
  const owner = new AbortController(), current = vi.fn(), late = deferred<unknown>();
  const dispatchTaskShortcut = vi.fn().mockResolvedValue({ accepted: true, clickId: "click-id", previewToken: "private" });
  const pollShortcutPreview = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue({ active: false });
  const file = { path: "scripts/main.js", sha256: "f".repeat(64), revision: "a".repeat(64), offset: 0 };
  const readShortcutResource = vi.fn().mockResolvedValueOnce({ ...file, offset: 1 }).mockReturnValue(late.promise);
  const client = { listTaskShortcuts: vi.fn().mockResolvedValue({ shortcuts: [hint] }), dispatchTaskShortcut, pollShortcutPreview, readShortcutResource };
  const desktop = createTaskShortcutAccess(client, "task", owner.signal, current)!;
  expect((await desktop.dispatch(item, owner.signal)).preview).toBeUndefined();
  expect(dispatchTaskShortcut.mock.calls[0]![0]).not.toHaveProperty("supportsPreview");
  const mobile = createTaskShortcutAccess(client, "task", owner.signal, current, () => !owner.signal.aborted)!;
  const data = await mobile.dispatch(item, owner.signal);
  expect(dispatchTaskShortcut.mock.calls[1]![0]).toMatchObject({ supportsPreview: true });
  const read = data.preview!.poll("", owner.signal);
  const chunk = () => data.preview!.resource(file.revision, file.path, file.sha256, 0, owner.signal);
  await expect(chunk()).rejects.toThrow("resource changed");
  const reading = chunk();
  expect(readShortcutResource.mock.calls[1]![0]).toEqual({ sessionId: "task", cardId: "card", clickId: "click-id",
    previewToken: "private", ...file });
  data.preview!.close(); data.preview!.close();
  expect(readShortcutResource.mock.calls[1]![1].signal.aborted).toBe(true);
  expect(pollShortcutPreview).toHaveBeenCalledTimes(2);
  expect(pollShortcutPreview.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(pollShortcutPreview.mock.calls[1]![0]).toEqual({ sessionId: "task", cardId: "card", clickId: "click-id",
    previewToken: "private", close: true });
  late.resolve({ active: true, html: "stale" });
  await expect(read).rejects.toThrow();
  await expect(reading).rejects.toThrow();
  const original = await mobile.dispatch(item, owner.signal);
  owner.abort();
  await expect(original.preview!.poll("original", new AbortController().signal)).rejects.toThrow();
  expect(pollShortcutPreview).toHaveBeenCalledTimes(2);
});

it("keeps the approved shortcut title separate from the header label even when both contain separators", async () => {
  vi.useFakeTimers();
  const f = mount();
  f.list.mockResolvedValueOnce([{ ...hint, title: "Night · Map", label: "Open · Here · Night · Map" },
    { ...hint, cardId: "other", label: "Open · Here" }]);
  f.feed.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.get().items).toEqual([{ ...item, title: "Night · Map", label: "Open · Here · Night · Map" },
    { ...item, cardId: "other", label: "Open · Here" }]);
  f.feed.dispose();
});

it("merges event bursts, retires old reads and ignores malformed or duplicate shortcuts", async () => {
  vi.useFakeTimers();
  const f = mount(), delayed = deferred<[typeof hint]>();
  f.list.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce([hint, hint, { ...hint, cardId: "two", icon: "script" },
    { ...hint, cardId: "three", revision: "" }, { ...hint, cardId: "four", label: " " }]);
  f.feed.start();
  f.feed.changed();
  f.feed.changed();
  await vi.advanceTimersByTimeAsync(199);
  expect(f.list).toHaveBeenCalledTimes(1);
  expect(f.list.mock.calls[0]![0].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.list).toHaveBeenCalledTimes(2);
  delayed.resolve([{ ...hint, cardId: "stale" }]);
  await delayed.promise;
  expect(f.get().items.map(row => row.cardId)).toEqual(["card"]);
  const previous = f.get().items[0]!;
  f.feed.changed();
  expect(f.get().refreshing).toBe(true);
  await f.feed.send(previous);
  expect(f.dispatch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(f.get().refreshing).toBe(false);
  await f.feed.send(previous);
  expect(f.dispatch).not.toHaveBeenCalled();
  f.feed.dispose();
});

it("cools only an explicitly unimplemented method for the current transport and five minutes", async () => {
  vi.useFakeTimers();
  const owner = new AbortController();
  const f = mount(owner.signal);
  f.list.mockRejectedValueOnce(new ConnectError("temporary", Code.Unavailable))
    .mockRejectedValueOnce(new ConnectError("not found", Code.NotFound))
    .mockRejectedValueOnce(new ConnectError("old server", Code.Unimplemented));
  f.feed.start();
  for (let i = 0; i < 3; i++) { await vi.advanceTimersByTimeAsync(201); f.feed.changed(); }
  await vi.advanceTimersByTimeAsync(201);
  expect(f.list).toHaveBeenCalledTimes(3);
  const same = mount(owner.signal), other = mount();
  same.feed.start(); other.feed.start();
  expect(same.list).not.toHaveBeenCalled();
  expect(other.list).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(300_000);
  f.feed.changed(); await vi.advanceTimersByTimeAsync(200);
  expect(f.get().items).toHaveLength(1);
  owner.abort();
  expect(f.get().items).toEqual([]);
  other.feed.dispose();
});

it("never lets an older capability failure supersede a later confirmed response", async () => {
  vi.useFakeTimers();
  const owner = new AbortController(), first = mount(owner.signal), second = mount(owner.signal);
  const late = deferred<never>();
  first.list.mockReturnValueOnce(late.promise);
  first.feed.start(); second.feed.start();
  await vi.advanceTimersByTimeAsync(1);
  late.reject(new ConnectError("no rpc", Code.Unimplemented));
  await vi.advanceTimersByTimeAsync(1);
  second.feed.changed(); await vi.advanceTimersByTimeAsync(201);
  expect(second.list).toHaveBeenCalledTimes(2);
  owner.abort();
});

it("keeps other headers from sending twice, follows host pending, and never retries unknown delivery", async () => {
  vi.useFakeTimers();
  const owner = new AbortController(), a = mount(owner.signal), b = mount(owner.signal);
  a.feed.start(); b.feed.start(); await vi.advanceTimersByTimeAsync(1);
  const outcome = deferred<{ accepted: boolean; clickId: string }>();
  a.dispatch.mockReturnValueOnce(outcome.promise);
  const flight = a.feed.send(a.get().items[0]!);
  expect(a.get().busy).toBe("card");
  await b.feed.send(b.get().items[0]!);
  expect(b.dispatch).not.toHaveBeenCalled();
  a.list.mockResolvedValueOnce([{ ...hint, pending: true }]);
  outcome.reject(new Error("lost reply"));
  expect(await flight).toBe("unconfirmed");
  await a.feed.send(a.get().items[0]!);
  expect(a.dispatch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(a.get().items[0]?.pending).toBe(false);
  expect(a.dispatch).toHaveBeenCalledOnce();
  a.dispatch.mockResolvedValueOnce({ accepted: false, clickId: "" });
  expect(await a.feed.send(a.get().items[0]!)).toBe("rejected");
  owner.abort();
});

it("reports only a matching click's terminal failure, once, and stops watching after acknowledgement", async () => {
  vi.useFakeTimers();
  const report = vi.fn(), f = mount(undefined, report);
  const state = (clickId: string, phase: "pending" | "rejected") => extensionCardPendingToProto({ clickId, actionId: hint.actionId, phase, label: "Checking" });
  f.feed.start();
  await vi.advanceTimersByTimeAsync(1);
  f.list.mockResolvedValueOnce([{ ...hint, actionState: state("someone-else", "rejected") }]);
  await f.feed.send(f.get().items[0]!);
  expect(report).not.toHaveBeenCalled();
  f.list.mockResolvedValueOnce([{ ...hint, actionState: state("click-id", "pending"), pending: true }])
    .mockResolvedValueOnce([{ ...hint, actionState: state("click-id", "rejected") }]);
  await f.feed.send(f.get().items[0]!);
  await vi.advanceTimersByTimeAsync(6000);
  expect(report).toHaveBeenCalledExactlyOnceWith("rejected");
  expect(f.list).toHaveBeenCalledTimes(4);
  f.feed.dispose();
});

it("sends only the original session, occurrence and revision and fences both sides of the RPC", async () => {
  const owner = new AbortController(), caller = new AbortController(), current = vi.fn();
  const listTaskShortcuts = vi.fn(), dispatchTaskShortcut = vi.fn().mockResolvedValue({ accepted: true });
  const api = createTaskShortcutAccess({ listTaskShortcuts, dispatchTaskShortcut }, "original", owner.signal, current)!;
  await api.dispatch({ ...hint, icon: "gamepad" }, caller.signal);
  expect(dispatchTaskShortcut.mock.calls[0]![0]).toEqual({ sessionId: "original", cardId: "card", actionId: "act", revision: hint.revision });
  expect(current).toHaveBeenCalledTimes(2);
  listTaskShortcuts.mockImplementation(async () => { owner.abort(); return { shortcuts: [hint] }; });
  await expect(api.list(caller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(listTaskShortcuts.mock.calls[0]![1].signal.aborted).toBe(true);
  await expect(api.dispatch({ ...hint, icon: "gamepad" }, caller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(dispatchTaskShortcut).toHaveBeenCalledOnce();
});

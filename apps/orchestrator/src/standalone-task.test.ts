import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { EventSchema, MessageRole, SessionService, type Event } from "@joko/contracts";
import { expect, it } from "vitest";
import { exportStandaloneTimeline, standaloneTimeout } from "./standalone-task.js";
import { defaultInputPolicy } from "./standalone-deployment.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneProjectContext } from "./standalone-input.js";
import { WorkspaceService } from "./workspace-service.js";
import { mkdtemp } from "./test-paths.js";

it("preserves the headless per-turn deadline and gives external deadlines to the caller", () => {
  expect(standaloneTimeout()).toEqual({ timeoutOwner: "headless", timeoutMs: 1_800_000 });
  expect(standaloneTimeout("headless", "1750")).toEqual({ timeoutOwner: "headless", timeoutMs: 1750 });
  expect(standaloneTimeout("external")).toEqual({ timeoutOwner: "external", timeoutMs: null });
  expect(() => standaloneTimeout("external", "1000")).toThrow("--timeout-ms");
  expect(() => standaloneTimeout("headless", "0")).toThrow("per-turn");
  expect(() => standaloneTimeout("unknown")).toThrow("--timeout-owner");
});

it("fences standalone attachments to the selected workspace, policy and declared image model before dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-input-"));
  const workspaces = new WorkspaceService();
  const workspace = { id: "work", root: join(root, "work"), trusted: true, displayName: "work" };
  const signal = new AbortController().signal;
  const policy = { ...defaultInputPolicy, attachments: true, maxFiles: 1, maxFileBytes: 16 };
  const inspect = (path: string, type = "file", mimeType?: string) => inspectStandaloneTurns(workspaces, workspace.id,
    readStandaloneTurns(JSON.stringify([{ text: "read", attachments: [{ type, path, mimeType }] }]), policy), policy.maxFileBytes, false, signal);
  try {
    await mkdir(workspace.root);
    await workspaces.register(workspace);
    await writeFile(join(workspace.root, "note.txt"), "first");
    const observed = (await inspect("note.txt"))[0]!.attachments[0]!;
    await writeFile(join(workspace.root, "note.txt"), "other");
    await expect(workspaces.materializeFile(workspace.id, observed.path, observed.revision, async (handle, options) => {
      const current = await handle.readFile();
      await options.beforeFinalize({ sha256: createHash("sha256").update(current).digest("hex"), byteLength: current.byteLength });
    })).rejects.toMatchObject({ kind: "stale" });
    await expect(inspect("note.txt", "file", "application/pdf")).rejects.toThrow("MIME");
    await writeFile(join(workspace.root, "image.png"), Buffer.alloc(8));
    await expect(inspect("image.png", "image")).rejects.toThrow("model");
    await writeFile(join(workspace.root, "large.bin"), Buffer.alloc(17));
    await expect(inspect("large.bin")).rejects.toThrow("budget");
    await expect(inspect("../other/note.txt")).rejects.toThrow("canonical");
    await mkdir(join(root, "other"));
    await writeFile(join(root, "other", "private.txt"), "private");
    await symlink(join(root, "other"), join(workspace.root, "linked"), "junction");
    await expect(inspect("linked/private.txt")).rejects.toThrow("symbolic links");
    const files = Array.from({ length: 2 }, () => ({ type: "file", path: "note.txt" }));
    expect(() => readStandaloneTurns(JSON.stringify([{ text: "read", attachments: files }]), policy)).toThrow("count limit");
    expect(() => readStandaloneTurns(JSON.stringify([{ text: "read", attachments: files }]), defaultInputPolicy)).toThrow("Enable attachments");
    expect(await standaloneProjectContext(workspaces, workspace, true, signal)).toEqual({ status: "missing" });
    await mkdir(join(workspace.root, ".joko", "project-knowledge"), { recursive: true });
    await writeFile(join(workspace.root, ".joko", "project-knowledge", "TOC.md"), "  ");
    expect(await standaloneProjectContext(workspaces, workspace, true, signal)).toMatchObject({ status: "empty" });
    expect(await standaloneProjectContext(workspaces, workspace, false, signal)).toEqual({ status: "disabled" });
  } finally { await workspaces.close(); await rm(root, { recursive: true, force: true }); }
});

function reply(runId: string, text: string): Event {
  return create(EventSchema, { eventId: text, identity: { runId, sessionId: "session" },
    payload: { kind: { case: "messageCompleted", value: { role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: text } }] } } } });
}

async function exportTimeline(events: Event[], runIds: string[]) {
  let pages = 0;
  const client = createClient(SessionService, createRouterTransport(router => router.service(SessionService, {
    listSessionTimeline(request) {
      pages++;
      expect(request.sessionId).toBe("session");
      const end = Number(request.beforeCursor?.sequence ?? events.length);
      const start = Math.max(0, end - request.limit);
      return { events: events.slice(start, end), nextBeforeCursor: start ? { sequence: BigInt(start) } : undefined };
    }
  })));
  const outcomes = runIds.map(runId => ({ runId, state: "completed" }));
  const output = await exportStandaloneTimeline(outcomes,
    beforeCursor => client.listSessionTimeline({ sessionId: "session", limit: 64, beforeCursor }), JSON.stringify);
  return { ...output, pages };
}

it.each([2048, 2049])("exports both final answers with %i events in the standalone session", async count => {
  const events = Array.from({ length: count }, (_, i) => create(EventSchema, {
    eventId: String(i), identity: { sessionId: "session", runId: "second" },
    payload: { kind: { case: "textDelta", value: { delta: "." } } }
  }));
  events[0] = reply("first", "First answer");
  events[1] = reply("second", "Before the tool");
  events[count - 1] = reply("second", "Final answer");
  const output = await exportTimeline(events, ["first", "second"]);
  expect(output.turns.map(turn => turn.text)).toEqual(["First answer", "Final answer"]);
  expect(output.traceTruncated).toBe(count > 2048);
  expect(output.trace.trimEnd().split("\n").map(line => JSON.parse(line).eventId)).toEqual(
    count === 2048 ? ["First answer", "Before the tool", "Final answer"] : ["Before the tool", "Final answer"]);
  expect(output.pages).toBe(Math.ceil(count / 64));
});

it("keeps a final answer outside the trace line and total byte budgets", async () => {
  const answer = "界".repeat(11_000);
  const first = reply("first", answer);
  first.eventId = "oversized";
  const text = "界".repeat(10_000);
  const following = Array.from({ length: 300 }, (_, i) => {
    const event = reply("second", text);
    event.eventId = `trace-${String(i).padStart(3, "0")}`;
    return event;
  });
  const lineBytes = (event: Event) => Buffer.byteLength(JSON.stringify(toJson(EventSchema, event))) + 1;
  const bytes = lineBytes(following[0]!);
  expect(lineBytes(first)).toBeGreaterThan(32_768);
  expect(bytes).toBeLessThanOrEqual(32_768);
  const count = Math.floor(8 * 1024 * 1024 / bytes);
  expect(count).toBeLessThan(following.length);
  const output = await exportTimeline([first, ...following], ["first", "second"]);
  expect(output.turns.map(turn => turn.text)).toEqual([answer, text]);
  expect(output.traceTruncated).toBe(true);
  expect(Buffer.byteLength(output.trace)).toBe(count * bytes);
  expect(output.trace.trimEnd().split("\n").map(line => JSON.parse(line).eventId)).toEqual(
    following.slice(0, count).map(event => event.eventId));
});

it("keeps the complete reply when an emoji crosses the former 60,000-unit cutoff", async () => {
  const answer = "x".repeat(59_999) + "😀END";
  const output = await exportTimeline([reply("long", answer)], ["long"]);
  expect(output.turns).toEqual([{ runId: "long", state: "completed", text: answer }]);
  expect(output.trace).toBe("");
  expect(output.traceTruncated).toBe(true);
});

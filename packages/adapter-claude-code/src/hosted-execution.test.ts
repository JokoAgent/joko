import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HostedExecution } from "@joko/core";
import { expect, it } from "vitest";
import { assertClaudeHostedModel, claudeHostedSettings } from "./hosted-execution.js";
import { createClaudeHostedTools } from "./hosted-tools.js";

it("adopts only Source-owned native permission lists and retains the isolated host settings", () => {
  const root = join(tmpdir(), "joko-source-native-permissions"), hosted: HostedExecution = {
    workspace: { root, additionalRoots: [], platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false,
      contextFiles: [{ path: join(root, ".claude", "settings.json"), content: JSON.stringify({ permissions: { allow: ["Read(src/**)"], deny: ["Agent"] }, env: { API_KEY: "never-adopt" }, hooks: {} }) },
        { path: join(root, ".claude", "settings.local.json"), content: JSON.stringify({ permissions: { allow: ["Read(src/**)", "WebSearch"], deny: ["WebFetch"], ask: ["Write"] }, autoMemoryEnabled: true }) },
        { path: join(root, "other", ".claude", "settings.local.json"), content: JSON.stringify({ permissions: { allow: ["WRONG_SCOPE"] } }) }] },
    channel: { endpoint: "http://127.0.0.1:1234/source", bearer: "a".repeat(64) }, source: { sessionId: "task", targetId: "project", generation: 2 },
    trust: "owner", assertCurrent: () => {}
  };
  const settings = claudeHostedSettings(hosted);
  const guest: HostedExecution = { ...hosted, trust: "guest", guestHome: root, providerId: "shared", modelIds: ["selected", "other"],
    assertModelBudget: model => { if (model === "selected") throw new Error("Model paused"); } };
  expect(() => assertClaudeHostedModel(guest, "shared", "selected")).toThrow("Model paused");
  expect(() => assertClaudeHostedModel(guest, "shared", "other")).not.toThrow();
  expect(() => assertClaudeHostedModel(guest, "foreign", "other")).toThrow("does not allow");
  expect(settings).toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false, autoDreamEnabled: false,
    permissions: { allow: ["Read(src/**)", "WebSearch"], deny: ["Agent", "WebFetch"], ask: ["Write"] } });
  expect(JSON.stringify(settings)).not.toMatch(/never-adopt|WRONG_SCOPE/u);
  expect(() => claudeHostedSettings({ ...hosted, assertCurrent: () => { throw new Error("Source revoked."); } })).toThrow(/revoked/u);
  expect(() => claudeHostedSettings({ ...hosted, workspace: { ...hosted.workspace, contextFiles: [{ path: join(root, ".claude", "settings.json"),
    content: JSON.stringify({ permissions: { deny: [42] } }) }] } })).toThrow(/permission snapshot/u);
});

it("releases the original Claude tool scope after its request is cancelled", async () => {
  const hosted: HostedExecution = {
    workspace: { root: join(tmpdir(), "joko-hosted-tool"), additionalRoots: [], platform: process.platform as "win32" | "darwin" | "linux",
      shell: "bash", isGitRepository: false },
    channel: { endpoint: "http://127.0.0.1:1234/source", bearer: "a".repeat(64) },
    source: { sessionId: "task", targetId: "project", generation: 1 }, trust: "owner", assertCurrent: () => {}
  };
  const original = new AbortController();
  const requests: { callId: string; operation: string }[] = [];
  const read = createClaudeHostedTools(hosted, async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as typeof requests[number];
    requests.push(request);
    if (request.operation === "claude.call") original.abort();
    init?.signal?.throwIfAborted();
    return Response.json({ format: 1, ok: true, value: {} });
  }).find(tool => tool.name === "Read")!;
  await expect(read.call({ file_path: "test.txt" }, { toolUseId: "original-tool", signal: original.signal }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(requests.map(request => request.operation)).toEqual(["tool.begin", "claude.call", "tool.end"]);
  expect(new Set(requests.map(request => request.callId)).size).toBe(1);
});

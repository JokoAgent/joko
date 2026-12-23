import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { OperationalStore, ScheduleRecord } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpCallResult } from "./mcp-router.js";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import { ScheduleScriptJira, type ScheduleScriptJiraServerCandidate } from "./schedule-script-jira.js";
import type { ScheduleScriptCapability } from "./schedule-script-runner.js";
import { ScheduleScriptSettings } from "./schedule-script-settings.js";
import type { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeWorkspace(capabilities: readonly ScheduleScriptCapability[]) {
  const root = mkdtempSync(join(tmpdir(), "joko-script-cap-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const schedule = {
    id: "schedule-1",
    name: "Automation",
    backendId: "backend-pi",
    targetId: "target-1",
    sessionMode: "fresh",
    sessionId: undefined,
    createdAt: 1_000,
    revision: 1,
    executionSnapshot: {
      scheduler: {
        format: 1,
        silentWhenIdle: false,
        notify: { desktop: false },
        executionMode: "script",
        scriptConfig: { command: "node task.mjs", capabilities: [...capabilities] }
      }
    }
  } as unknown as ScheduleRecord;
  let liveSchedule = schedule;
  const target = {
    descriptor: {
      id: "target-1",
      backendId: "backend-pi",
      displayName: "Workspace",
      workspaceRoot: root,
      trusted: true,
      managed: true
    }
  };
  const store = {
    findSchedule: (id: string) => (id === schedule.id ? liveSchedule : undefined),
    getSchedule: (id: string) => {
      if (id !== schedule.id) throw new Error("missing");
      return liveSchedule;
    },
    getTarget: (id: string) => {
      if (id !== "target-1") throw new Error("missing target");
      return target;
    }
  } as unknown as OperationalStore;
  const setLiveCapabilities = (next: readonly ScheduleScriptCapability[]) => {
    liveSchedule = {
      ...schedule,
      executionSnapshot: {
        scheduler: {
          format: 1,
          silentWhenIdle: false,
          notify: { desktop: false },
          executionMode: "script",
          scriptConfig: { command: "node task.mjs", capabilities: [...next] }
        }
      }
    } as unknown as ScheduleRecord;
  };
  const context = {
    schedule,
    runId: "run-1",
    signal: new AbortController().signal,
    assertCurrent: () => {}
  };
  return { root, schedule, store, context, setLiveCapabilities };
}

describe("ScheduleScriptSettings (settings.read)", () => {
  it("lists scoped local Provider share members and model access while fencing remote devices and ungranted calls", async () => {
    const { store, context, setLiveCapabilities } = makeWorkspace(["settings.read"]);
    const ownedShares = [
      create(contract.ProviderSharingOwnedSchema, {
        shareId: "share-pi",
        generation: 1n,
        backendId: "backend-pi",
        providerId: "openai",
        providerName: "OpenAI",
        revision: 3n,
        members: [
          {
            memberId: "member-alice",
            generation: 1n,
            person: { name: "Alice" },
            status: "active",
            joinedAtMs: 1_000n,
            homeServerId: "home-a",
            modelAccess: contract.toRemoteModelAccess(["gpt-5.4", "gpt-5.4-mini"])
          },
          {
            memberId: "member-bob",
            generation: 1n,
            person: { name: "Bob" },
            status: "paused",
            joinedAtMs: 2_000n,
            homeServerId: "home-b",
            modelAccess: contract.toRemoteModelAccess(undefined)
          }
        ],
        providerModelAccess: contract.toRemoteModelAccess(["gpt-5.4", "gpt-5.4-mini", "o3"]),
        availableModels: [
          { key: { providerId: "openai", modelId: "gpt-5.4" }, displayName: "GPT-5.4" },
          { key: { providerId: "openai", modelId: "gpt-5.4-mini" }, displayName: "GPT-5.4 Mini" },
          { key: { providerId: "openai", modelId: "o3" }, displayName: "o3" }
        ]
      }),
      create(contract.ProviderSharingOwnedSchema, {
        shareId: "share-other-backend",
        generation: 1n,
        backendId: "backend-codex",
        providerId: "openai",
        providerName: "OpenAI",
        revision: 1n,
        members: [
          {
            memberId: "member-other",
            generation: 1n,
            person: { name: "Other" },
            status: "active",
            joinedAtMs: 3_000n,
            homeServerId: "home-c",
            modelAccess: contract.toRemoteModelAccess(["gpt-5.4"])
          }
        ],
        availableModels: [{ key: { providerId: "openai", modelId: "gpt-5.4" }, displayName: "GPT-5.4" }]
      })
    ];
    const settings = new ScheduleScriptSettings({ nodeId: "owner-node", listOwnedShares: () => ownedShares });
    const broker = new HostScheduleScriptCapabilityBroker(store, {} as SessionHost, undefined, undefined, undefined, settings);

    const caps = await broker.call(
      { id: "c0", method: "host.capabilities", params: {} },
      new Set(["settings.read"]),
      context
    ) as { methods: Array<{ method: string; available: boolean }> };
    expect(caps.methods.find((m) => m.method === "settings.list_provider_share_members")?.available).toBe(true);
    expect(caps.methods.find((m) => m.method === "settings.get_provider_share_model_access")?.available).toBe(true);

    const listed = await broker.call(
      { id: "c1", method: "settings.list_provider_share_members", params: {} },
      new Set(["settings.read"]),
      context
    );
    expect(listed).toEqual({
      scope: "local",
      deviceId: "local",
      members: [
        { shareId: "share-pi", providerId: "openai", memberId: "member-alice", name: "Alice", status: "active" },
        { shareId: "share-pi", providerId: "openai", memberId: "member-bob", name: "Bob", status: "paused" }
      ]
    });

    const access = await broker.call(
      { id: "c2", method: "settings.get_provider_share_model_access", params: { providerId: "openai", memberId: "member-alice" } },
      new Set(["settings.read"]),
      context
    );
    expect(access).toEqual({
      scope: "local",
      deviceId: "local",
      shareId: "share-pi",
      providerId: "openai",
      memberId: "member-alice",
      models: ["gpt-5.4", "gpt-5.4-mini"],
      providerModels: ["gpt-5.4", "gpt-5.4-mini", "o3"],
      availableModels: ["gpt-5.4", "gpt-5.4-mini", "o3"]
    });

    await expect(broker.call({ id: "same", method: "settings.list_provider_share_members", params: { device: "owner-node" } },
      new Set(["settings.read"]), context)).resolves.toEqual(listed);
    await expect(broker.call({ id: "same-access", method: "settings.get_provider_share_model_access",
      params: { device: "owner-node", providerId: "openai", memberId: "member-alice" } },
      new Set(["settings.read"]), context)).resolves.toEqual(access);
    for (const device of ["remote-1", "Owner-node", "owner-node ", "", null]) {
      await expect(broker.call({ id: "c3", method: "settings.list_provider_share_members", params: { device } },
        new Set(["settings.read"]), context)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    await expect(
      broker.call({ id: "c4", method: "settings.get_provider_share_model_access", params: { providerId: "openai", memberId: "member-other" } }, new Set(["settings.read"]), context)
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      broker.call({ id: "c5", method: "settings.list_provider_share_members", params: {} }, new Set(), context)
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });

    setLiveCapabilities([]);
    await expect(
      broker.call({ id: "c6", method: "settings.list_provider_share_members", params: {} }, new Set(["settings.read"]), context)
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  });
});

describe("ScheduleScriptJira (jira.read / jira.comment)", () => {
  it("dispatches authorized workspace Jira plugin calls, validates args, enforces safe out_file writes, and fences revocation", async () => {
    const { root, store, context } = makeWorkspace(["jira.read", "jira.comment"]);
    let candidates: ScheduleScriptJiraServerCandidate[] = [
      { extensionId: "ext-jira", serverId: "mcp-jira", generation: 7, tools: ["jira_issues"] }
    ];
    const callTool = vi.fn(async (input: { serverId: string; toolName: string; arguments: Readonly<Record<string, unknown>>; expectedGeneration: number }): Promise<McpCallResult> => {
      if (input.arguments["action"] === "get") {
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ key: input.arguments["issue_key"], summary: "Fix parity" }) }]
        };
      }
      if (input.arguments["action"] === "search_jql") {
        return {
          isError: false,
          structuredContent: { issues: [{ key: "JOKO-1" }], nextPageToken: "tok-2" },
          content: []
        };
      }
      return {
        isError: false,
        structuredContent: { id: "comment-99", ok: true },
        content: []
      };
    });
    const jira = new ScheduleScriptJira({ store, listCandidates: () => candidates, callTool });
    const broker = new HostScheduleScriptCapabilityBroker(store, {} as SessionHost, undefined, undefined, undefined, undefined, jira);
    const granted = new Set<ScheduleScriptCapability>(["jira.read", "jira.comment"]);

    const caps = await broker.call({ id: "j0", method: "host.capabilities", params: {} }, granted, context) as {
      methods: Array<{ method: string; available: boolean }>;
    };
    expect(caps.methods.find((m) => m.method === "jira.get")?.available).toBe(true);
    expect(caps.methods.find((m) => m.method === "jira.search_jql")?.available).toBe(true);
    expect(caps.methods.find((m) => m.method === "jira.add_comment")?.available).toBe(true);

    const issue = await broker.call(
      { id: "j1", method: "jira.get", params: { issue_key: "JOKO-42", fields: ["summary", "status"] } },
      granted,
      context
    );
    expect(issue).toEqual({ key: "JOKO-42", summary: "Fix parity" });
    expect(callTool).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "mcp-jira",
      toolName: "jira_issues",
      expectedGeneration: 7,
      arguments: { action: "get", issue_key: "JOKO-42", fields: ["summary", "status"] }
    }));

    const outResult = await broker.call(
      { id: "j2", method: "jira.search_jql", params: { jql: "project = JOKO", max_results: 25, out_file: "reports/jira.json" } },
      granted,
      context
    ) as { out_file: string; bytes: number; ok: boolean };
    expect(outResult).toMatchObject({ out_file: "reports/jira.json", ok: true });
    expect(JSON.parse(readFileSync(join(root, "reports", "jira.json"), "utf8"))).toEqual({
      issues: [{ key: "JOKO-1" }],
      nextPageToken: "tok-2"
    });

    const commented = await broker.call(
      { id: "j3", method: "jira.add_comment", params: { issue_key: "JOKO-42", body_text: "Shipped fix." } },
      granted,
      context
    );
    expect(commented).toEqual({ id: "comment-99", ok: true });

    const commentedAdf = await broker.call(
      { id: "j4", method: "jira.add_comment", params: { issue_key: "JOKO-42", body_adf: { type: "doc", version: 1, content: [] } } },
      granted,
      context
    );
    expect(commentedAdf).toEqual({ id: "comment-99", ok: true });

    // Argument validation: XOR body_text/body_adf, max_results bounds, traversal out_file.
    await expect(
      broker.call({ id: "j5", method: "jira.add_comment", params: { issue_key: "JOKO-42", body_text: "a", body_adf: { type: "doc" } } }, granted, context)
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(
      broker.call({ id: "j6", method: "jira.add_comment", params: { issue_key: "JOKO-42" } }, granted, context)
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(
      broker.call({ id: "j7", method: "jira.search_jql", params: { jql: "project = JOKO", max_results: 101 } }, granted, context)
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(
      broker.call({ id: "j8", method: "jira.get", params: { issue_key: "JOKO-42", out_file: "../escape.json" } }, granted, context)
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(
      broker.call({ id: "j9", method: "jira.get", params: { issue_key: "JOKO-42", out_file: path.join(root, "abs.json") } }, granted, context)
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });

    // Reject symlink traversal on out_file when platform allows symlink creation.
    const outside = mkdtempSync(join(tmpdir(), "joko-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const linkDir = join(root, "escape-link");
    let linkCreated = false;
    try {
      symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
      linkCreated = lstatSync(linkDir).isSymbolicLink();
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      await expect(
        broker.call({ id: "j10", method: "jira.get", params: { issue_key: "JOKO-42", out_file: "escape-link/leak.json" } }, granted, context)
      ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }

    // Separate capability gates: jira.read does not authorize jira.add_comment.
    await expect(
      broker.call({ id: "j11", method: "jira.add_comment", params: { issue_key: "JOKO-42", body_text: "Denied" } }, new Set(["jira.read"]), context)
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });

    // Ambiguous multiple plugins rejected.
    candidates = [
      { extensionId: "ext-jira-1", serverId: "mcp-jira-1", generation: 1, tools: ["jira_issues"] },
      { extensionId: "ext-jira-2", serverId: "mcp-jira-2", generation: 1, tools: ["jira_issues"] }
    ];
    await expect(
      broker.call({ id: "j12", method: "jira.get", params: { issue_key: "JOKO-42" } }, granted, context)
    ).rejects.toMatchObject({ code: "PLUGIN_AMBIGUOUS" });

    // Mid-flight plugin revocation / disablement blocks returning result or writing out_file.
    candidates = [{ extensionId: "ext-jira", serverId: "mcp-jira", generation: 7, tools: ["jira_issues"] }];
    callTool.mockImplementationOnce(async () => {
      candidates = [];
      return { isError: false, structuredContent: { key: "JOKO-42" }, content: [] };
    });
    const stagedTarget = join(root, "revoked.json");
    writeFileSync(stagedTarget, "original", "utf8");
    await expect(
      broker.call({ id: "j13", method: "jira.get", params: { issue_key: "JOKO-42", out_file: "revoked.json" } }, granted, context)
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(readFileSync(stagedTarget, "utf8")).toBe("original");

    // Default-deny when no plugin is enabled.
    const unavailableCaps = await broker.call({ id: "j14", method: "host.capabilities", params: {} }, granted, context) as {
      methods: Array<{ method: string; available: boolean }>;
    };
    expect(unavailableCaps.methods.find((m) => m.method === "jira.get")?.available).toBe(false);
    await expect(
      broker.call({ id: "j15", method: "jira.get", params: { issue_key: "JOKO-42" } }, granted, context)
    ).rejects.toMatchObject({ code: "PLUGIN_UNAVAILABLE" });
  });
});

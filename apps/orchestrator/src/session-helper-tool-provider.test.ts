import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { TaskControlPeerDeleteSchema, TaskControlPeerFailure, TaskControlPeerMessageSchema, TaskControlPeerRewindSchema,
  TaskControlPeerCreateSchema, TaskControlPeerNewTaskSchema, TaskControlPeerModelQuerySchema,
  TaskControlPeerProjectActionSchema, type TaskControlPeerProjectAction, type TaskControlPeerMessage, type TaskControlPeerRewind } from "@joko/contracts";
import { requiresNativeRootCall, type Capability, type PartnerPrivateMessageOrigin, type SessionDescriptor, type TaskMessageOrigin } from "@joko/core";
import { OperationalStore, type OperationExecution, type ProviderGroupSnapshot } from "@joko/store";
import { serveProjectGit } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BridgeToolCallContext, McpCallResult } from "./mcp-router.js";
import { incomingScope, sessionBindingKey } from "./paired-worker-binding.js";
import { HELP_KNOWLEDGE } from "./help-knowledge.js";
import { pairedHelperLocations, pairedHelperModels } from "./session-helper-models.js";
import { TaskModelComputers } from "./task-model-computers.js";
import { HelperProjectChanges } from "./session-helper-project-changes.js";
import { ExtraDirectoryManager } from "./extra-directory-manager.js";
import { SshProjectDirectories } from "./ssh-project-directories.js";
import type { RemoteFileAuthority } from "./remote-execution-router.js";
import { peerModelPage, remoteModelDirectory, validModelPage } from "./task-control-models.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { SCHEDULER_TOOL_PROVIDER_ID, SCHEDULER_TOOLS } from "./scheduler-tool-provider.js";
import {
  SESSION_HELPER_NESTED_TOOL_NAMES,
  SESSION_HELPER_NESTED_TOOLS,
  SessionHelperToolBridgeProvider
} from "./session-helper-tool-provider.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD } from "./native-history.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";
import { historyScopeDigest, PeerDeletionAuthority, PeerHistoryAuthority } from "./history-operation-authority.js";
import { peerCreationIdentity } from "./session-helper-peer-create.js";
import { consumePeerMessage } from "./session-helper-peer-message.js";
import { WorkspaceService } from "./workspace-service.js";
import { TaskControlError, type PeerTaskOrigin } from "./task-control-peer.js";
import { runtimeCommand, type RuntimeCommand } from "./task-control-runtime.js";
import type { HelperRewindServices } from "./session-helper-rewind.js";
import type { HelperDeletionServices } from "./session-helper-deletion.js";
import { serviceSessionIdForOperation, SessionHost, type EnqueueServiceInput } from "./session-host.js";
import { finishDispatchReturns } from "./task-dispatch-receipt.js";
import { isSilentTaskRun } from "./session-task-activity.js";
import { HELPER_PROVIDER_TOOLS, SessionHelperProviderAccess } from "./session-helper-provider-access.js";
import { ScheduleScriptUsage } from "./schedule-script-usage.js";
import { ScheduleScriptDevices } from "./schedule-script-device.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ProviderSettingsManager } from "./provider-settings-management.js";

const NOW = Date.UTC(2026, 7, 25, 8, 0, 0);
const openStores: OperationalStore[] = [];
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SessionHelperToolBridgeProvider", () => {
  it("uses the original owner's native Provider tools without exporting account or task identities", async () => {
    const { store, hostState } = fixture();
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = (key = "1") => ({ ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn(),
      requestIdentity: key.repeat(64), effectIdentity: "f".repeat(64) });
    let active = true, planMode = false;
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, planMode, assertCurrent: () => {
      if (!active) throw new Error("owner retired");
    } }) };
    const account = { observedAt: Date.now(), providerId: "provider-a", primaryWindow: { usedPercent: 12 }, planType: "plus",
      buckets: [{ id: "model-a", primaryWindow: { usedPercent: 25 } }, { id: "other", primaryWindow: { usedPercent: 75 } }],
      account: "private-name", credentials: "private-credential" };
    const source: ProviderGroupDirectorySource = { key: "key", kind: "local", nodeId: "home", backendId: "backend-a",
      nativeBackendId: "backend-a", nativeBackendInstanceGeneration: 1, providerId: "provider-a", displayName: "private-device",
      agentKind: "native", providerName: "private-provider", models: [], accessKind: "subscription", available: true, remotelyEnabled: true,
      subscriptionSourceKey: "private-source", assertCurrent() {} };
    let current = source;
    const ownerTaskQuota = vi.fn(async () => account);
    let snapshot: ProviderGroupSnapshot = { backendId: source.backendId, providerId: source.providerId, revision: 0n, cleanup: [] };
    const peer = { ...source, nodeId: "office", kind: "device" as const, key: "office-key", nativeBackendId: "office-a" };
    const sources = () => [current, peer];
    const save = vi.fn<ConstructorParameters<typeof ProviderSettingsManager>[0]["service"]["update"]>(
      async (key, config, revision, signal, guard) => {
        signal.throwIfAborted(); guard?.();
        return snapshot = { ...key, ...(config && { config }), revision: revision + 1n, cleanup: [] };
      });
    const visibility = vi.fn((request: contract.SetProviderShareVisibilityRequest) => {
      share.visibility = request.visibility;
      share.revision++;
      return share;
    });
    const groups = {
      providerSettings: new ProviderSettingsManager({ nodeId: "home", sources, ownerGeneration: () => "original", store,
        assertRemoteAllowed() { throw new Error("local only"); },
        service: { snapshot: () => snapshot, candidates: async () => sources(), update: save, supportsFastPolicy: () => true },
        sharing: { list: () => [share], setVisibility: visibility } }),
      sources: () => [current], taskMember: () => undefined, ownerTaskQuota,
      scriptUsage: new ScheduleScriptUsage({ nodeId: "home", ownerGeneration: () => "original", sources: () => [current],
        readAccountUsage: async () => account, group: (backendId, providerId) => ({ backendId, providerId, revision: 1n, cleanup: [] }),
        history: () => ({ self: [], members: [], direct: [], grouped: [], relays: [], recipients: [] }),
        groupState: () => ({ running: 0, cooling: [] }) }),
      scriptDevices: new ScheduleScriptDevices({ groupCatalog: () => [], captureProviderScriptReader: () => { throw new Error("no paired fallback"); } })
    };
    const share = create(contract.ProviderSharingOwnedSchema, { shareId: "share-1", providerId: "provider-a", backendId: "backend-a", revision: 1n,
      members: [{ memberId: "member-1", status: "active", generation: 1n, homeServerId: "private-home", person: { name: "A" } }],
      availableModels: [{ key: { modelId: "model-a" } }], invitations: [{ linkId: "private-link" }] });
    const member = vi.fn((request: contract.SetProviderShareMemberRequest) => {
      share.members[0]!.status = request.action === "pause" ? "paused" : "active";
      share.members[0]!.generation++;
      share.revision++;
      return share;
    });
    const setModelAccess = vi.fn((request: contract.SetProviderShareModelAccessRequest) => {
      share.members[0]!.modelAccess = request.access; share.revision++; return share;
    });
    const insights = vi.fn(async () => create(contract.ProviderSharingInsightsSchema, { visibility: { quota: true },
      quotaStatus: "ready", accounts: [{ state: "ready", usage: { providerId: "private-share", observedAt: { seconds: BigInt(Math.floor(Date.now() / 1000)) },
        credits: { balance: "4.5" } } }] }));
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const service = new SessionHelperProviderAccess({ store, groups, sharing: { host: { list: () => [share], member, setModelAccess },
      home: { insights } }, locale: "en", approve });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, providerAccess: () => service });
    const tool = provider.tools.find(candidate => candidate.name === "call_tool")!;
    const call = (name: string, args: Record<string, unknown>, key = "1") => callNested(provider, name, args, input(key));
    for (const { name } of HELPER_PROVIDER_TOOLS) {
      expect(requiresNativeRootCall(tool, { name, args: {} }), name).toBe(true);
      expect(errorData(await callNested(provider, name, {}))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    }
    const providerId = "provider-a", memberId = "member-1", target = { providerId, memberId };
    const views = [
      resultData(await call("get_subscription_usage", {})),
      resultData(await call("get_provider_usage_history", { providerId })),
      resultData(await call("get_provider_group", { providerId })),
      resultData(await call("list_provider_share_members", {})),
      resultData(await call("get_provider_share_model_access", target))
    ];
    expect(views).toMatchObject([{ accounts: [{ providerId, planType: "plus" }] }, { self: { days: [] } }, { config: null },
      { members: [{ memberId, status: "active" }] }, { models: null, availableModels: ["model-a"] }]);
    expect(JSON.stringify(views)).not.toContain("private");
    expect(errorData(await call("get_subscription_usage", { device: "peer" }))).toMatchObject({ errorCode: "PROVIDER_UNAVAILABLE" });
    const readQuota = async () => resultData(await call("get_session_quota", { sessionId: "session-a" }));
    const local = await readQuota();
    expect(local).toMatchObject({ status: "available", source: "local", windows: [{ usedPercent: 25 }] });
    expect(JSON.stringify(local)).not.toMatch(/provider-a|private-|model-a|session-a/u);
    ownerTaskQuota.mockImplementationOnce(async () => { current = { ...source, subscriptionSourceKey: "rotated" }; return account; });
    expect(await readQuota()).toEqual({ status: "unavailable" });
    current = { ...source, kind: "share", received: { joinId: "join", shareId: "share", hostServerId: "host", memberId,
      generation: 1, nativeBackendId: "backend-a", providerId } };
    expect(await readQuota()).toMatchObject({ status: "available", source: "shared", balance: { remaining: 4.5 } });
    insights.mockResolvedValueOnce(create(contract.ProviderSharingInsightsSchema, { visibility: { quota: false }, quotaStatus: "disabled" }));
    expect(await readQuota()).toEqual({ status: "unavailable" });
    const shared = current;
    current = { ...shared, remoteGroup: true };
    expect(await readQuota()).toEqual({ status: "unavailable" });
    expect(insights).toHaveBeenCalledTimes(2);
    current = shared;
    insights.mockImplementationOnce(async () => {
      current = { ...shared, remoteGroup: true };
      return create(contract.ProviderSharingInsightsSchema, { visibility: { quota: true },
        quotaStatus: "ready", accounts: [{ state: "unlimited" }] });
    });
    expect(await readQuota()).toEqual({ status: "unavailable" });
    expect(await readQuota()).toEqual({ status: "unavailable" });
    expect(insights).toHaveBeenCalledTimes(3);
    expect(ownerTaskQuota).toHaveBeenCalledTimes(2);
    current = shared;
    expect(await readQuota()).toMatchObject({ status: "available", source: "shared", balance: { remaining: 4.5 } });
    current = { ...shared, agentKind: "plugin-acp" };
    expect(await readQuota()).toEqual({ status: "unavailable" });
    expect(insights).toHaveBeenCalledTimes(4);
    current = { ...source, agentKind: "plugin-acp" };
    expect(await readQuota()).toEqual({ status: "unavailable" });
    expect(ownerTaskQuota).toHaveBeenCalledTimes(2);
    current = source;
    const pause = { memberId, status: "pause" };
    expect(errorData(await callNested(provider, "set_provider_share_member_status", pause, { ...input(), ...context() })))
      .toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await call("set_provider_share_member_status", { ...pause, status: "remove" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(approve).not.toHaveBeenCalled();
    const paused = resultData(await call("set_provider_share_member_status", pause));
    expect(paused).toMatchObject({ status: "paused", shutdown: "requested" });
    expect(resultData(await call("set_provider_share_member_status", pause))).toEqual(paused);
    expect(approve).toHaveBeenCalledTimes(1); expect(member).toHaveBeenCalledTimes(1);
    expect(resultData(await call("set_provider_share_model_access", { ...target, models: [] }, "2"))).toMatchObject({ models: [] });
    expect(setModelAccess.mock.calls[0]![0]).not.toHaveProperty("budget");
    approve.mockResolvedValueOnce(false);
    expect(errorData(await call("set_provider_share_model_access", { ...target, models: null }, "3"))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    approve.mockImplementationOnce(async () => { active = false; return true; });
    expect(errorData(await call("set_provider_share_model_access", { ...target, models: null }, "4"))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(setModelAccess).toHaveBeenCalledTimes(1);
    active = true;
    share.members.length = 0;
    expect(errorData(await call("set_provider_share_member_status", pause))).toMatchObject({ errorCode: "DELIVERY_UNKNOWN" });
    expect(member).toHaveBeenCalledTimes(1);
    approve.mockClear();
    const group = (change: object, key = "5") => call("configure_provider_group", { providerId, change }, key);
    const policy = (change: object, key = "6") => call("configure_provider_policy", { providerId, change }, key);
    planMode = true;
    expect(resultData(await group({ action: "get" }))).toMatchObject({ group: { config: null } });
    expect(errorData(await group({ action: "delete" }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await policy({ action: "set", setting: "allowFast", value: false }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    planMode = false;
    const candidates = resultData(await group({ action: "candidates" }));
    expect(candidates).toMatchObject({ scope: "local", candidates: [{ key: "key" }, { key: "office-key", blocked: false }] });
    expect(JSON.stringify(candidates)).not.toContain("private");
    const change = { action: "save", strategy: "order", autoSwitch: false, add: [peer.key], allowFast: false,
      update: [{ key: "key", limit: null }, { key: peer.key, limit: 3, paused: true }], order: ["key", peer.key] };
    for (const invalid of [{ ...change, add: [peer.key, peer.key] }, { ...change, unknown: true },
      { ...change, update: [{ key: peer.key, limit: 17 }] }, { action: "save" }]) {
      expect(errorData(await group(invalid))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await call("configure_provider_group", { device: "peer", providerId, change })))
      .toMatchObject({ errorCode: "PROVIDER_UNAVAILABLE" });
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    expect(errorData(await group(change))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(save).not.toHaveBeenCalled();
    expect(approve.mock.calls[0]![0]).toMatchObject({ risk: "high", queueId: "owner-input", summary: expect.stringContaining(peer.key) });
    const result = resultData(await group(change));
    expect(result).toMatchObject({ saved: true, group: { revision: "1", config: { strategy: "order", autoSwitch: false, allowFast: false,
      members: [{ limit: null }, { key: peer.key, paused: true, limit: 3 }] } } });
    expect(JSON.stringify(result)).not.toMatch(/private|reviewId|operationId/u);
    expect(resultData(await group(change))).toEqual(result);
    expect(save).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(resultData(await group({ action: "delete" }, "7"))).toMatchObject({ deleted: true, group: { config: null } });
    expect(errorData(await group(change))).toMatchObject({ errorCode: "DELIVERY_UNKNOWN" });
    expect(save).toHaveBeenCalledTimes(2);
    const set = { action: "set", setting: "shareVisibility", value: { usage: true } };
    expect(resultData(await policy({ action: "get" }))).toMatchObject({ shareVisibility: { quota: false, usage: false } });
    const changed = resultData(await policy(set));
    expect(changed).toMatchObject({ setting: set.setting, shareVisibility: { quota: false, usage: true } });
    expect(resultData(await policy(set))).toEqual(changed);
    expect(visibility).toHaveBeenCalledTimes(1);
    approve.mockImplementationOnce(async () => { share.revision++; return true; });
    expect(errorData(await policy({ ...set, value: { quota: true } }, "8"))).toMatchObject({ errorCode: "DELIVERY_UNKNOWN" });
    expect(visibility).toHaveBeenCalledTimes(1);
  });

  it("requests a native parent proof for the actual paired queue, local execution control and workspace handoff", () => {
    const { provider } = fixture();
    const tool = provider.tools.find(candidate => candidate.name === "call_tool")!;
    const needsParent = (name: string, args: unknown) => requiresNativeRootCall(tool, { name, args });
    for (const name of ["list_session_queue", "update_session_queued_message", "cancel_session_queued_message",
      "move_session_queued_message", "hold_session_queued_message", "steer_session_queued_message", "steer_session", "stop_session_turn"]) {
      expect(needsParent(name, { session_id: "peer::task" }), name).toBe(true);
      expect(needsParent(" " + name + " ", JSON.stringify({ session_id: "peer::task" })), name).toBe(true);
      expect(needsParent(name, { session_id: "local::task" }), name).toBe(false);
      expect(needsParent(name, { session_id: "task" }), name).toBe(false);
    }
    for (const session_id of ["peer::task", "local::task", "task"]) {
      expect(needsParent("control_session", { session_id, action: "pause" })).toBe(true);
      expect(needsParent("release_session_queue_hold", { session_id })).toBe(false);
    }
    const plain = { target_session_id: "local::task", message: "Local update" };
    expect(needsParent("send_to_session", plain)).toBe(false);
    expect(needsParent("send_to_session", { ...plain, file_paths: [join(tmpdir(), "report.txt")] })).toBe(true);
  });

  it("exposes two public bridge tools and the complete categorized helper catalog", async () => {
    const { provider } = fixture();
    expect(provider.tools.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);
    expect(provider.tools.map((tool) => tool.requiresPermission)).toEqual([false, true]);
    expect(SESSION_HELPER_NESTED_TOOL_NAMES).toHaveLength(91);
    expect(new Set(SESSION_HELPER_NESTED_TOOL_NAMES).size).toBe(91);
    expect(SESSION_HELPER_NESTED_TOOLS.filter(tool => tool.category === "settings").map(tool => tool.name))
      .toEqual(["get_settings_link", "list_app_settings", "get_app_settings", "update_app_settings", "reset_app_settings",
        "list_provider_share_members", "set_provider_share_member_status", "get_provider_share_model_access", "set_provider_share_model_access",
        "configure_provider_group", "configure_provider_policy"]);
    expect(SESSION_HELPER_NESTED_TOOLS.filter(tool => tool.category === "usage").map(tool => tool.name))
      .toEqual(["get_subscription_usage", "get_provider_usage_history", "get_provider_group", "get_session_quota"]);
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "product")).toHaveLength(3);
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "control")).toHaveLength(47);
    expect(SESSION_HELPER_NESTED_TOOL_NAMES).toContain("request_phone_diagnostic_logs");
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "history")).toHaveLength(15);
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "handoff")).toHaveLength(1);
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "github")).toHaveLength(3);
    expect(SESSION_HELPER_NESTED_TOOLS.filter((tool) => tool.category === "terminal")).toHaveLength(7);
    expect(SESSION_HELPER_NESTED_TOOL_NAMES).not.toContain("submit_github_issue");
    expect(SESSION_HELPER_NESTED_TOOL_NAMES).not.toContain("create_worker");

    const overview = resultData(await provider.callTool("list_tools", {}, undefined, context()));
    expect(overview).toEqual({
      categories: [
        { name: "product", tool_count: 3 },
        { name: "control", tool_count: 47 },
        { name: "history", tool_count: 15 },
        { name: "handoff", tool_count: 1 },
        { name: "github", tool_count: 3 },
        { name: "terminal", tool_count: 7 },
        { name: "settings", tool_count: 11 },
        { name: "usage", tool_count: 4 }
      ],
      hint: expect.stringMatching(/pin_sessions.*unpin_sessions.*snooze_sessions.*deviceId::sessionId/u)
    });
    const control = resultData(await provider.callTool(
      "list_tools",
      { category: "control" },
      undefined,
      context()
    )) as { tools: readonly Record<string, unknown>[] };
    expect(control.tools.map((tool) => tool["name"])).toEqual([
      "wake_machine",
      "request_remote_control",
      "scan_importable_sessions",
      "import_sessions",
      "get_session_import_status",
      "get_shared_task_state",
      "create_shared_task_invitation",
      "request_phone_diagnostic_logs",
      "set_current_session_title",
      "rename_sessions",
      "create_task_tag",
      "update_task_tag",
      "add_task_tags",
      "remove_task_tags",
      "reorder_task_tags",
      "delete_task_tag",
      "hibernate_task_worktree",
      "silence_current_turn",
      "notify_current_turn",
      "complete_sessions",
      "archive_sessions",
      "unarchive_sessions",
      "delete_session",
      "pin_sessions",
      "unpin_sessions",
      "snooze_sessions",
      "fork_session",
      "rewind_session",
      "update_session_queued_message",
      "cancel_session_queued_message",
      "move_session_queued_message",
      "steer_session_queued_message",
      "hold_session_queued_message",
      "release_session_queue_hold",
      "control_session",
      "steer_session",
      "stop_session_turn",
      "list_projects",
      "get_project_info",
      "get_project_icon",
      "update_project_info",
      "rename_project",
      "remove_project",
      "create_project",
      "list_available_models",
      "get_session_runtime",
      "set_session_runtime"
    ]);
    expect(control.tools.every((tool) => typeof tool["input_schema"] === "object")).toBe(true);
  });

  it("discloses the 47 second wait and no automatic retry at the remote control discovery entry", async () => {
    const { provider } = fixture();
    expect(resultData(await provider.callTool("list_tools", { name: "request_remote_control" }, undefined, context())))
      .toMatchObject({ tool: { name: "request_remote_control", read_only: false,
        description: expect.stringMatching(/47 seconds.*unknown response grants no permission.*Do not retry/u) } });
  });

  it("scans, starts, and reports external session imports only for ordinary local owner tasks", async () => {
    const { store, hostState } = fixture();
    const scan = vi.fn(async () => ({
      candidates: [{
        key: "cursor:cur-1",
        source: "cursor" as const,
        sourceLabel: "Cursor",
        id: "cur-1",
        sourceSessionId: "cur-1",
        title: "Investigate timeout",
        cwd: "/work/repo",
        groupKey: "/work/repo",
        groupLabel: "repo",
        groupName: "repo",
        groupPath: "/work/repo",
        dialogue: false,
        createdAt: 1000,
        updatedAt: 2000,
        archived: false,
        sizeBytes: 512,
        estimatedMessages: 4,
        native: false,
        missingDir: false,
        hidden: null,
        unsupportedVersion: null
      }],
      hiddenCounts: { joko: 0, temp: 0, internal: 0, imported: 0 },
      sources: [{ id: "cursor" as const, label: "Cursor", count: 1 }],
      sourceErrors: [],
      scannedAt: 2000
    }));
    const job = {
      requestId: "req-1",
      status: "running" as const,
      startedAt: 2000,
      finishedAt: null,
      items: [{
        key: "cursor:cur-1",
        source: "cursor" as const,
        title: "Investigate timeout",
        status: "ready" as const,
        step: null,
        messagesWritten: 4,
        mode: "handoff" as const,
        harness: "pi" as const,
        harnessLabel: "Pi",
        issue: null,
        sessionId: "imp-cursor-1"
      }]
    };
    const start = vi.fn(async () => job);
    const getJob = vi.fn((id?: string | null) => (!id || id === "req-1" ? job : null));
    const provider = new SessionHelperToolBridgeProvider({
      store,
      host: () => hostState as unknown as Pick<
        SessionHost,
        "abort" | "createServiceSession" | "enqueueServiceInput" | "getSessionRuntimeControl" |
        "isSessionActive" | "resume" | "sessionRuntimeFallbackEnabled" | "setSessionRuntimeControl"
      >,
      externalSessionImport: () => ({ scan, start, getJob }),
      isPartnerCanonicalTask: id => id === "session-b"
    });

    const owner = { ...context(), localProductScope: true as const };
    const tools = [
      ["scan_importable_sessions", { source: "cursor" }],
      ["import_sessions", { keys: ["cursor:cur-1"] }],
      ["get_session_import_status", { request_id: "req-1" }]
    ] as const;
    const guest = vi.spyOn(store, "hasAdmittedTaskGuestInput");
    for (const [name, args] of tools) {
      expect(errorData(await callNested(provider, name, args))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      guest.mockReturnValueOnce(true);
      expect(errorData(await callNested(provider, name, args, owner))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    }
    expect(scan).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(getJob).not.toHaveBeenCalled();
    const scanned = resultData(await callNested(provider, "scan_importable_sessions", { source: "cursor" }, owner)) as Record<string, unknown>;
    expect(scanned).toMatchObject({ scope: "local", total: 1, truncated: false });
    expect(scan).toHaveBeenCalledOnce();

    const started = resultData(await callNested(provider, "import_sessions", { keys: ["cursor:cur-1"] }, owner)) as Record<string, unknown>;
    expect(started).toMatchObject({ scope: "local", request_id: "req-1", counts: { total: 1, ready: 1 } });
    expect(start).toHaveBeenCalledWith(["cursor:cur-1"], expect.objectContaining({ assertCurrent: expect.any(Function) }));

    const status = resultData(await callNested(provider, "get_session_import_status", { request_id: "req-1" }, owner)) as Record<string, unknown>;
    expect(status).toMatchObject({ scope: "local", request_id: "req-1", status: "running" });

    // Partner canonical sessions cannot invoke local external session import.
    const denied = await callNested(provider, "scan_importable_sessions", {}, { ...owner, ...context("session-b", "target-b") });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({ text: expect.stringContaining("PERMISSION_DENIED") });
    guest.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const retired = await callNested(provider, "scan_importable_sessions", {}, owner);
    expect(errorData(retired)).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(JSON.stringify(retired)).not.toContain("Investigate timeout");
  });

  it("manages the owner task-tag catalog, archived associations, ordering, and caller-bound deletion previews", async () => {
    const { store, provider } = fixture();
    const initial = resultData(await callNested(provider, "list_task_tags", {})) as {
      catalog_revision: string;
      tags: Array<Record<string, unknown>>;
    };
    expect(initial.tags).toHaveLength(12);
    expect(initial.tags.map((tag) => tag["preset_key"])).toEqual([
      "red", "orange", "yellow", "green", "blue", "purple",
      "important", "follow-up", "work", "life", "ideas", "reference"
    ]);

    const created = resultData(await callNested(provider, "create_task_tag", {
      name: "Release",
      color: "teal"
    })) as { tag: Record<string, unknown> };
    const tagId = String(created.tag["tag_id"]);
    const revision = Number(created.tag["revision"]);
    expect(created.tag).toMatchObject({ name: "Release", color: "teal", sort_order: 12 });

    const updated = resultData(await callNested(provider, "update_task_tag", {
      tag_id: tagId,
      revision,
      name: "Launch",
      color: "indigo"
    })) as { tag: Record<string, unknown> };
    expect(updated.tag).toMatchObject({ tag_id: tagId, name: "Launch", color: "indigo" });

    const sessionC = store.getSession("session-c");
    store.updateSession("session-c", { archived: true }, sessionC.revision, NOW + 20_000);
    const attached = resultData(await callNested(provider, "add_task_tags", {
      tag_ids: [tagId],
      session_ids: ["session-b", "session-c"]
    })) as { sessions: Array<{ session_id: string; tags: Array<Record<string, unknown>> }> };
    expect(attached.sessions.map((entry) => entry.session_id)).toEqual(["session-b", "session-c"]);
    expect(attached.sessions.every((entry) => entry.tags.some((tag) => tag["tag_id"] === tagId))).toBe(true);

    const current = resultData(await callNested(provider, "get_task_tags", {
      session_ids: ["session-b", "session-c"]
    })) as { sessions: Array<{ session_id: string; tags: Array<Record<string, unknown>> }> };
    expect(current.sessions).toEqual(attached.sessions);
    const matches = resultData(await callNested(provider, "find_tasks_by_tag", {
      tag_id: tagId,
      limit: 1
    })) as { sessions: Array<{ session_id: string }>; has_more: boolean; total_size: number; next_offset: number };
    expect(matches).toMatchObject({ has_more: true, total_size: 2, next_offset: 1 });
    const secondPage = resultData(await callNested(provider, "find_tasks_by_tag", {
      tag_id: tagId,
      offset: matches.next_offset,
      limit: 1
    })) as { sessions: Array<{ session_id: string }>; has_more: boolean; total_size: number; next_offset: null };
    expect(new Set([...matches.sessions, ...secondPage.sessions].map((entry) => entry.session_id)))
      .toEqual(new Set(["session-b", "session-c"]));
    expect(secondPage).toMatchObject({ has_more: false, total_size: 2, next_offset: null });

    const beforeReorder = resultData(await callNested(provider, "list_task_tags", {})) as {
      tags: Array<Record<string, unknown>>;
    };
    const order = beforeReorder.tags.map((tag) => String(tag["tag_id"]));
    expect(errorData(await callNested(provider, "reorder_task_tags", {
      tag_ids: [...order].reverse(),
      expected_order: [...order].slice(1)
    }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    const reordered = resultData(await callNested(provider, "reorder_task_tags", {
      tag_ids: [...order].reverse(),
      expected_order: order
    })) as { tags: Array<Record<string, unknown>> };
    expect(reordered.tags[0]?.["tag_id"]).toBe(tagId);

    const deletion = resultData(await callNested(provider, "delete_task_tag", { tag_id: tagId })) as {
      preview: { affected_session_count: number };
      confirmation_token: string;
    };
    expect(deletion.preview.affected_session_count).toBe(2);
    expect(errorData(await callNested(
      provider,
      "delete_task_tag",
      { tag_id: tagId, confirmation_token: deletion.confirmation_token },
      context("session-b", "target-b")
    ))).toMatchObject({ errorCode: "INVALID_CONFIRMATION" });

    resultData(await callNested(provider, "remove_task_tags", {
      tag_ids: [tagId],
      session_ids: ["session-b"]
    }));
    expect((await callNested(provider, "delete_task_tag", {
      tag_id: tagId,
      confirmation_token: deletion.confirmation_token
    })).isError).toBe(true);

    const refreshed = resultData(await callNested(provider, "delete_task_tag", { tag_id: tagId })) as {
      preview: { affected_session_count: number };
      confirmation_token: string;
    };
    expect(refreshed.preview.affected_session_count).toBe(1);
    expect(resultData(await callNested(provider, "delete_task_tag", {
      tag_id: tagId,
      confirmation_token: refreshed.confirmation_token
    }))).toMatchObject({ deleted_tag_id: tagId, tags: expect.not.arrayContaining([expect.objectContaining({ tag_id: tagId })]) });
  });

  it("fences every call to the authenticated trusted task, Target, and generation", async () => {
    const { provider } = fixture();
    expect(provider.includeForTarget("target-a")).toBe(true);
    expect(provider.includeForTarget("target-u")).toBe(false);
    expect(provider.includeForTarget("missing")).toBe(false);

    expect(errorData(await callNested(provider, "get_current_session_id", {}, {
      sessionId: "session-a",
      targetId: "target-a",
      generation: 6
    }))).toMatchObject({ errorCode: "STALE_SCOPE" });
    expect(errorData(await callNested(provider, "get_current_session_id", {}, {
      sessionId: "session-u",
      targetId: "target-u",
      generation: 7
    }))).toMatchObject({ errorCode: "UNTRUSTED_TARGET" });
    expect(errorData(await callNested(provider, "get_current_session_id", {}, {
      sessionId: "session-a",
      targetId: "target-b",
      generation: 7
    }))).toMatchObject({ errorCode: "STALE_SCOPE" });
  });

  it("reports current identity and live capability detail without caller-controlled routing", async () => {
    const { provider, roots } = fixture();
    expect(resultData(await callNested(provider, "get_current_session_id", {}))).toEqual({
      session_id: "session-a",
      agent_kind: "backend-a",
      target_id: "target-a",
      working_dir: roots.a
    });
    const index = resultData(await callNested(provider, "get_capabilities", {})) as {
      capabilities: readonly { key: string }[];
    };
    expect(index.capabilities.slice(0, 4).map((entry) => entry.key)).toEqual([
      "backend-capabilities",
      "session-helper",
      "workspace",
      "history-search"
    ]);
    const backend = resultData(await callNested(provider, "get_capabilities", {
      key: "backend-capabilities"
    })) as { capability: { detail: readonly { key: string; supported: boolean }[] } };
    expect(backend.capability.detail).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "turn.abort", capabilityId: "turn.abort", supported: true }),
      expect.objectContaining({ key: "turn.steer", capabilityId: "turn.steer", supported: true })
    ]));
    expect(resultData(await callNested(provider, "get_capabilities", { capabilityId: "backend-capabilities" }))).toEqual(backend);
    expect(errorData(await callNested(provider, "get_capabilities", { capabilityId: "workspace", key: "backend-capabilities" })))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await callNested(provider, "get_capabilities", { key: "missing" })))
      .toMatchObject({ errorCode: "UNKNOWN_KEY", data: { available: expect.any(Array) } });
  });

  it("lists product topics separately from live tools and resolves each public detail without exposing task data", async () => {
    const { provider, store, roots } = fixture();
    const runtimeCatalog = vi.fn(() => { throw new Error("Product descriptions must not discover runtime tools"); });
    const caller = { ...context(), localProductScope: true as const, runtimeCatalog };
    const read = (input: Record<string, unknown> = {}) => callNested(provider, "get_capabilities", input, caller);
    const page = resultData(await read()) as { capabilities: { key: string; title: string; oneLiner: string }[] };
    expect(resultData(await read({ scope: "product" }))).toEqual(page);
    const keys = page.capabilities.map(item => item.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([
      "backend-capabilities", "session-helper", "workspace", "history-search",
      "about-joko", "rich-answers", "grok-login", "computer-use", "settings-control", "self-management", "ai-chat",
      "agent-switching", "collab-mode", "session-handoff", "session-control", "session-management", "workdir-browser",
      "issue-tracker", "skillhub", "scheduler", "chat-history-query", "memory-system", "model-effort-switching",
      "feishu-integration", "slack-integration", "mobile-takeover", "auto-update", "plugins", "jira", "google",
      "file-delivery", "ai-art", "im-channels", "remote-and-mobile"
    ]);
    for (const item of page.capabilities) {
      expect(item).toEqual({ key: item.key, capabilityId: item.key, title: expect.any(String), oneLiner: expect.any(String) });
      if (["backend-capabilities", "session-helper", "workspace", "history-search"].includes(item.key)) continue;
      const byId = resultData(await read({ scope: "product", capabilityId: item.key }));
      expect(byId).toEqual({ capability: { ...item, detail: expect.stringMatching(/\S/u) } });
      expect(resultData(await read({ key: item.key }))).toEqual(byId);
      expect(JSON.stringify(byId)).not.toContain(roots.a);
      expect(JSON.stringify(byId)).not.toMatch(/session-a|target-a|backend-a|inputSchema/u);
    }
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(true);
    expect(resultData(await read({ key: "about-joko" }))).toMatchObject({
      capability: { detail: expect.stringMatching(/Joko.*Settings > About/u) }
    });
    expect(errorData(await read({ scope: "help", key: "about-joko" }))).toMatchObject({ errorCode: "UNKNOWN_KEY" });
    expect(errorData(await read({ scope: "product", key: "unknown" }))).toMatchObject({
      errorCode: "UNKNOWN_KEY", data: { available: keys }
    });
    expect(runtimeCatalog).not.toHaveBeenCalled();
  });

  it("returns the public help index and one exact help article without invoking a model or reading task content", async () => {
    const { provider } = fixture();
    const read = (input: Record<string, unknown> = {}) => callNested(provider, "get_capabilities", { scope: "help", ...input });
    expect(resultData(await read())).toEqual({ docs: HELP_KNOWLEDGE.map(({ id, title, summary }) =>
      ({ key: id, capabilityId: id, title, summary })), hint: expect.any(String) });
    for (const { id, title, content } of HELP_KNOWLEDGE) {
      expect(resultData(await read({ capabilityId: id }))).toEqual({
        doc: { key: id, capabilityId: id, title, content }, hint: expect.any(String)
      });
    }
    expect(resultData(await read({ key: "general" }))).toEqual(resultData(await read({ capabilityId: "general" })));
    expect(errorData(await read({ key: "workspace" }))).toMatchObject({ errorCode: "UNKNOWN_KEY",
      data: { requested: "workspace", available: HELP_KNOWLEDGE.map(doc => doc.id) } });
    for (const input of [{ key: "general", capabilityId: "about" }, { toolName: "read" }, { server: "other" }, { category: "settings" }]) {
      expect(errorData(await read(input))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
  });

  it("keeps unavailable schemas, guest inputs and retired runtime grants out of capability lookup", async () => {
    const { provider, store } = fixture();
    const unavailable = { server: "gone", source: "custom" as const, status: "unavailable" as const,
      tools: [{ name: "gone", description: "private runtime", inputSchema: { type: "object" } }] };
    const runtimeCatalog = vi.fn(() => [unavailable]);
    const assertCurrent = vi.fn();
    const owner = { ...context(), localProductScope: true as const, assertCurrent };
    const read = (caller: BridgeToolCallContext, args: Record<string, unknown> = {}) =>
      callNested(provider, "get_capabilities", { scope: "runtime", ...args }, caller);
    expect(errorData(await read(owner))).toMatchObject({ errorCode: "RUNTIME_CATALOG_UNAVAILABLE" });
    expect(errorData(await read({ ...context(), runtimeCatalog }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValueOnce(true);
    const bound = { ...owner, runtimeCatalog };
    expect(errorData(await read(bound))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(runtimeCatalog).not.toHaveBeenCalled();
    const failure = errorData(await read(bound, { server: "gone", toolName: "gone" }));
    expect(failure).toMatchObject({ errorCode: "HARNESS_MCP_NOT_READY", data: {
      capability: { server: "gone", status: "unavailable" } } });
    expect(JSON.stringify(failure)).not.toContain("private runtime");
    const retired = vi.fn().mockImplementationOnce(() => undefined).mockImplementation(() => { throw new Error("retired"); });
    expect((await read({ ...bound, assertCurrent: retired })).isError).toBe(true);
    expect(retired).toHaveBeenCalledTimes(2);
  });

  it("finds controls by intent, distinguishes inbox from dispatch and exposes only the selected operation schema", async () => {
    const { provider, store } = fixture();
    const original = store.getSession("session-b");
    const list = (args: Record<string, unknown>) => provider.callTool("list_tools", args, undefined, context());
    const read = (input: Record<string, unknown>) => callNested(provider, "get_capabilities", { scope: "control", ...input });
    expect(resultData(await read({}))).toMatchObject({ domains: expect.arrayContaining([expect.objectContaining({ id: "tasks" })]) });
    for (const [query, key] of [
      ["请帮我新建任务！", "native.send_to_session"], ["Please create a task.", "native.send_to_session"],
      ["派出去的任务怎么样了", "native.list_dispatched_tasks"], ["tasks I created", "native.list_dispatched_tasks"],
      ["我有哪些待处理问题", "tasks.inbox"], ["pending tasks", "tasks.inbox"],
      ["tasks.history", "tasks.history"], ["search_chat_history", "tasks.history"],
      ["帮我把任务置顶", "tasks.organization"], ["snooze a task", "tasks.organization"]
    ] as const) {
      const data = resultData(await list({ query })) as { items: unknown[] };
      expect(data.items[0], query).toMatchObject({ key, capabilityId: key, availability: "available",
        next: { tool: "list_tools", args: { capabilityId: key } } });
      expect(resultData(await read({ toolQuery: query }))).toEqual(data);
    }
    const control = (resultData(await list({ key: "tasks.organization" })) as {
      control: { operations: Array<{ name: string; describe: { args: { name: string; args: Record<string, unknown> } } }> };
    }).control;
    expect(control.operations.map(op => op.name)).toEqual(["archive_sessions", "unarchive_sessions", "pin_sessions", "unpin_sessions", "snooze_sessions"]);
    expect(resultData(await list({ capabilityId: "tasks.organization" }))).toEqual({ control });
    expect(errorData(await list({ key: "tasks.organization", capabilityId: "tasks.organization" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await read({ key: "tasks.history", capabilityId: "tasks.organization" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    for (const op of control.operations) {
      expect(op).not.toHaveProperty("inputSchema");
      const next = op.describe.args;
      const data = resultData(await callNested(provider, next.name, next.args));
      expect(data).toMatchObject({ control: { operations: [{
        name: op.name, call: { tool: "call_tool", args: { name: op.name } }, schemaComplete: true,
        inputSchema: SESSION_HELPER_NESTED_TOOLS.find(tool => tool.name === op.name)!.inputSchema
      }] } });
    }
    expect(store.getSession("session-b")).toEqual(original);
    expect(resultData(await list({ query: "unmatchableword" }))).toMatchObject({ items: [], complete: true, nextCursor: null });
    for (const args of [{ query: "x", name: "list_tasks" }, { key: "tasks.runtime", category: "history" },
      { query: "  " }, { query: "a".repeat(201) }]) {
      expect(errorData(await list(args))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    for (const [args, code] of [
      [{ operation: "list_tasks" }, "INVALID_ARGS"], [{ key: "tasks.inbox", toolQuery: "inbox" }, "INVALID_ARGS"],
      [{ category: "tasks", key: "devices.wol" }, "UNKNOWN_CONTROL"], [{ category: "__proto__" }, "UNKNOWN_DOMAIN"],
      [{ key: "tasks.history", operation: "archive_sessions" }, "UNKNOWN_OPERATION"],
      [{ key: "tasks.inbox", cursor: "1" }, "INVALID_ARGS"]
    ] as const) expect(errorData(await read(args))).toMatchObject({ errorCode: code });
  });

  it("finds independent settings and offers only actually granted product operations, never an MCP namesake", async () => {
    const { provider, store } = fixture();
    const schedule = SCHEDULER_TOOLS.find(tool => tool.name === "schedule_list")!;
    const runtimeCatalog = vi.fn<NonNullable<BridgeToolCallContext["runtimeCatalog"]>>(() => [{
      server: SCHEDULER_TOOL_PROVIDER_ID, source: "builtin", status: "registered", tools: [schedule]
    }]);
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn(), runtimeCatalog };
    const list = (query: string) => provider.callTool("list_tools", { query }, undefined, owner);
    const read = (input: Record<string, unknown>, caller: BridgeToolCallContext = owner) =>
      callNested(provider, "get_capabilities", { scope: "control", ...input }, caller);
    expect(resultData(await read({}))).toMatchObject({ domains: expect.arrayContaining([
      "appearance", "automations", "media-and-input", "accounts-and-mobile"
    ].map(id => expect.objectContaining({ id }))) });
    for (const [query, capabilityId] of [["语音", "input.voice"], ["手机设置", "mobile.preferences"],
      ["提示推荐", "application.prompt-recommendations"], ["智能发送", "application.preferences"], ["首页用量", "application.preferences"],
      ["壁纸", "appearance.wallpaper"], ["进程优先级", "runtimes.resources"], ["定时任务", "automations.schedule"]]) {
      expect(resultData(await list(query!)), query).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ capabilityId })]) });
    }
    expect(resultData(await read({ capabilityId: "mobile.preferences" }))).toMatchObject({
      control: { availability: "not_exposed", operations: [], location: "Mobile > Settings" } });
    const scope = { capabilityId: "automations.schedule" };
    const call = { server: SCHEDULER_TOOL_PROVIDER_ID, tool: "schedule_list", args: {} };
    expect(resultData(await read(scope))).toMatchObject({ control: { availability: "available", operations: [{
      name: schedule.name, call, describe: { args: { name: "get_capabilities", args: { ...scope, operation: schedule.name } } }
    }], missingOperations: expect.arrayContaining(["schedule_delete"]) } });
    const exact = { ...scope, operation: schedule.name };
    expect(resultData(await read(exact))).toMatchObject({ control: { operations: [{
      call, schemaComplete: true, inputSchema: schedule.inputSchema, requiresPermission: schedule.requiresPermission
    }] } });
    expect(resultData(await read({ ...scope, operation: "schedule_delete" }))).toMatchObject({
      control: { availability: "unavailable_in_context", operations: [] } });
    expect(resultData(await read(exact, context()))).toMatchObject({ control: { availability: "runtime_discovery_unavailable", operations: [] } });
    expect((resultData(await read({})) as { domains: unknown[] }).domains).toHaveLength(13);
    const page = (resultData(await read({ cursor: undefined, toolQuery: "settings" })) as { nextCursor: string });
    expect(page.nextCursor).toBeTruthy();
    runtimeCatalog.mockReturnValueOnce([]);
    expect(errorData(await read({ cursor: page.nextCursor, toolQuery: "settings" }))).toMatchObject({ errorCode: "INVALID_CURSOR" });
    runtimeCatalog.mockReturnValueOnce([{ server: SCHEDULER_TOOL_PROVIDER_ID, source: "custom", status: "registered", tools: [schedule] }]);
    expect(resultData(await read(exact))).toMatchObject({ control: { availability: "unavailable_in_context", operations: [] } });
    runtimeCatalog.mockClear();
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(true);
    expect(resultData(await read(exact))).toMatchObject({ control: { operations: [] } });
    expect(runtimeCatalog).not.toHaveBeenCalled();
  });

  it("discards a control schema if the runtime grant retires while discovering the original server", async () => {
    const { provider } = fixture();
    const schedule = SCHEDULER_TOOLS.find(tool => tool.name === "schedule_list")!;
    let active = true;
    const owner = { ...context(), localProductScope: true as const, assertCurrent: () => {
      if (!active) throw new Error("Retired grant");
    }, runtimeCatalog: () => {
      active = false;
      return [{ server: SCHEDULER_TOOL_PROVIDER_ID, source: "builtin" as const, status: "registered" as const, tools: [schedule] }];
    } };
    const args = { capabilityId: "automations.schedule" };
    const detail = await callNested(provider, "get_capabilities", { scope: "control", ...args, operation: "schedule_list" }, owner);
    expect(active).toBe(false);
    expect(detail.isError).toBe(true);
    expect(JSON.stringify(detail.structuredContent)).not.toContain("inputSchema");
    active = true;
    const listed = await provider.callTool("list_tools", args, undefined, owner);
    expect(active).toBe(false);
    expect(listed.isError).toBe(true);
    expect(JSON.stringify(listed.structuredContent)).not.toContain("schedule_list");
  });

  it("binds five-result pages to the caller, filters and current authority without leaking denied schemas", async () => {
    const { provider, store } = fixture();
    const read = (args: Record<string, unknown>, caller = context()) =>
      callNested(provider, "get_capabilities", { scope: "control", category: "tasks", ...args }, caller);
    type Page = { items: { key: string }[]; total: number; nextCursor: string | null; complete: boolean };
    const first = resultData(await read({})) as Page;
    expect(first.items).toHaveLength(5);
    expect(first.complete).toBe(false);
    const cursor = first.nextCursor!;
    const keys: string[] = [];
    for (let page = first; ; page = resultData(await read({ cursor: page.nextCursor })) as Page) {
      keys.push(...page.items.map(row => row.key));
      expect(keys.length).toBeLessThanOrEqual(first.total);
      if (page.complete) { expect(page.nextCursor).toBeNull(); break; }
      expect(page.items).toHaveLength(5);
    }
    expect(new Set(keys).size).toBe(first.total);
    for (const attempt of [
      read({ cursor: cursor + "x" }), read({ cursor, toolQuery: "task" }), read({ cursor, category: "application" }),
      read({ cursor }, context("session-b", "target-b")), read({ cursor }, { ...context(), providerGeneration: 2 })
    ]) expect(errorData(await attempt)).toMatchObject({ errorCode: "INVALID_CURSOR" });
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(true);
    expect(errorData(await read({ cursor }))).toMatchObject({ errorCode: "INVALID_CURSOR" });
    expect(resultData(await read({ key: "tasks.history", operation: "get_chat_history" }))).toMatchObject({
      control: { availability: "unavailable_in_context", operations: [], missingOperations: ["get_chat_history"] }
    });
  });

  it("forks only the selected visible boundary and reads the original device receipt without sending a turn", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const sessions = new SessionHost(store, new ArtifactStore({ rootDirectory: join(roots.base, "artifacts"),
      repository: new OperationalArtifactRepository(store), ingestRoots: [] }), []);
    const conn = (id: string) => store.createConnection({ id, name: "My device", deviceId: "device-" + id, authKeyDigest: "digest-" + id, pairedAt: NOW });
    const connection = conn("owner"), second = conn("second");
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const authority = vi.fn();
    const captureOwnerInputConnection = vi.fn<SessionHost["captureOwnerInputConnection"]>(() => ({ connection, assertCurrent: authority }));
    const create = (operationId: string) => store.runAuthorizedOperation(connection.id, connection.authKeyDigest,
      { id: operationId, kind: "fork_session", body: { operationId } }, () => {
        const sessionId = serviceSessionIdForOperation(operationId);
        createSession(store, { ...store.getSession("session-a").descriptor, id: sessionId });
        return { sessionId };
      });
    const deriveSession = vi.fn(async (request: Parameters<SessionHost["deriveSession"]>[0]) => create(request.operationId));
    const forkVisibleHistory = vi.fn(async (request: Parameters<SessionHost["forkVisibleHistory"]>[0]) => create(request.operationId));
    const host = { ...hostState, captureOwnerInputConnection, mutate: sessions.mutate.bind(sessions), deriveSession, forkVisibleHistory };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost });
    const args = { session_id: "local::session-a", message_client_id: "question", request_id: "9b906fa8-c111-403f-9fda-65102a9fe0c8" };
    const call = (overrides = {}, caller: BridgeToolCallContext = input) => callNested(provider, "fork_session", { ...args, ...overrides }, caller);
    try {
      for (const [i, role] of (["user", "assistant"] as const).entries()) {
        store.appendEvent({ id: i ? "reply" : "question", sessionId: "session-a", backendId: "backend-a", targetId: "target-a",
          generation: 7, emittedAt: NOW + 100 + i, traceId: "trace-" + i, metadata: { namespace: "test",
            fields: { [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: nativeBindingFingerprint(store.getSession("session-a").descriptor.binding.opaqueRef) } },
          payload: { type: "message_complete", role, blocks: [{ kind: "text", text: "Visible" }],
            nativeHistory: { identity: { entryId: "native-" + role, parentEntryId: i ? "native-user" : "before-user" } } } });
      }
      const history = resultData(await callNested(provider, "get_chat_history", { session_ids: ["session-a"], order: "asc" }, input));
      expect(history).toMatchObject({ messages: [{ id: "question", role: "user" }, { id: "reply", role: "assistant" }] });
      expect(errorData(await call({ check_result: true }))).toMatchObject({ errorCode: "NOT_FOUND" });
      expect(errorData(await call({}, { ...input, assertNativeRoot: undefined }))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
      captureOwnerInputConnection.mockReturnValueOnce({ connection, assertCurrent: authority, planMode: true });
      expect(errorData(await call())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      for (const bad of [{ request_id: "reuse" }, { request_id: undefined, check_result: true }, { session_id: "local::other::session-a" },
        { message_client_id: "" }, { session_id: "" }, { native_entry_id: "guessed" }]) {
        expect(errorData(await call(bad))).toMatchObject({ errorCode: "INVALID_ARGS" });
      }
      expect(errorData(await call({ session_id: "session-c" }))).toMatchObject({ errorCode: "NOT_FOUND" });
      expect(deriveSession).not.toHaveBeenCalled();
      const receipt = resultData(await call());
      expect(receipt).toMatchObject({ session_id: expect.stringMatching(/^session-/u), request_id: args.request_id, fork_outcome: "native" });
      expect(deriveSession).toHaveBeenCalledWith(expect.objectContaining({ sourceSessionId: "session-a", sourceMessage: expect.objectContaining({ eventId: "question" }),
        kind: "fork", entryId: "before-user", messageFork: true, connection, expectedGeneration: 7 }));
      expect(resultData(await call({ check_result: true }))).toEqual(receipt);
      expect(resultData(await call({ session_id: "session-a" }))).toEqual(receipt);
      expect(errorData(await call({ message_client_id: "reply" }))).toMatchObject({ errorCode: "REQUEST_CONFLICT" });
      captureOwnerInputConnection.mockReturnValueOnce({ connection: second, assertCurrent: authority });
      expect(errorData(await call({ check_result: true }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      expect(deriveSession).toHaveBeenCalledTimes(1);
      const other = resultData(await call({ request_id: undefined, message_client_id: "reply" }));
      expect(other).toMatchObject({ request_id: expect.stringMatching(/^[0-9a-f-]{36}$/u), fork_outcome: "native" });
      expect(deriveSession).toHaveBeenLastCalledWith(expect.objectContaining({ entryId: "native-assistant" }));
      const handoff = { request_id: "6235ce65-c954-4cb0-8842-b74894b640c5", target: {
        agentKind: "pi", model: "selected", providerId: "provider", agentDeviceId: null, effort: "high", fastMode: true } };
      expect(errorData(await call({ ...handoff, request_id: undefined }))).toMatchObject({ errorCode: "INVALID_ARGS" });
      expect(errorData(await call(handoff))).toMatchObject({ errorCode: "MODEL_UNAVAILABLE" });
      const backend = store.getBackend("backend-a").descriptor;
      store.upsertBackend({ ...backend, models: [{ providerId: "provider", modelId: "selected", displayName: "Selected", thinkingLevels: ["high"],
        api: "openai-responses", contextWindow: 8192, maxOutputTokens: 4096, supportsImages: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
      expect(resultData(await call(handoff))).toMatchObject({ request_id: handoff.request_id, fork_outcome: "history-handoff" });
      expect(forkVisibleHistory).toHaveBeenCalledWith(expect.objectContaining({ backendId: "backend-a", modelId: "selected",
        providerId: "provider", effort: "high", fastMode: true, source: expect.objectContaining({ sessionId: "session-a", eventId: "question", generation: 7 }) }));
      expect(errorData(await call({ ...handoff, check_result: true, target: { ...handoff.target, fastMode: false } }))).toMatchObject({ errorCode: "REQUEST_CONFLICT" });
      expect(forkVisibleHistory).toHaveBeenCalledTimes(1);
      expect(hostState.enqueueServiceInput).not.toHaveBeenCalled();
      expect(input.assertNativeRoot).toHaveBeenCalled();
      expect(authority).toHaveBeenCalled();
    } finally { await sessions.dispose(); }
  });

  it("requires a fresh root owner approval for one explicit, unchanged task and never deletes the caller", async () => {
    const { store, hostState } = fixture();
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const authorize = vi.fn();
    const approve = vi.fn<HelperDeletionServices["approve"]>(async () => false);
    const execute = vi.fn<HelperDeletionServices["execute"]>(async request => request.assertCurrent());
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: authorize }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, taskDeletion: () => ({ approve, execute }) });
    const remove = (args = {}, owner: BridgeToolCallContext = input) =>
      callNested(provider, "delete_session", { session_id: "local::session-a", ...args }, owner);
    for (const bad of [{ session_id: "session-b" }, { session_id: "local::session-b" }, { session_id: "local::peer::session-a" },
      { session_id: ["session-a"] }, { delete_artifacts: true }, { confirmed: true }]) {
      expect(errorData(await remove(bad))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await remove({}, { ...input, assertNativeRoot: undefined }))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(errorData(await remove({}, { ...input, inputQueueItem: undefined }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).not.toHaveBeenCalled();
    expect(errorData(await remove())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "session-a", title: "Session A",
      dependentSideChats: 0, releaseWorktree: false, generation: 7, queueId: "owner-input", connectionId: connection.id }), undefined);
    approve.mockImplementationOnce(async () => {
      store.updateSession("session-a", { title: "Changed after approval" }, store.getSession("session-a").revision);
      return true;
    });
    expect(errorData(await remove())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    approve.mockImplementationOnce(async () => { authorize.mockImplementationOnce(() => { throw new Error("owner revoked"); }); return true; });
    expect(errorData(await remove())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(execute).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(true);
    expect(resultData(await remove())).toEqual({ session_id: "session-a", status: "deleted" });
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "session-a", connection }));
    expect(approve).toHaveBeenCalledTimes(4);
  });

  it("binds a one-use deletion preview to the original route, controller, task and work without borrowing a local credential", async () => {
    const { store, hostState } = fixture();
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    const execute = vi.fn<HelperDeletionServices["execute"]>(async request => request.assertCurrent());
    const approve = vi.fn();
    let allowed = true;
    const host = { ...hostState, isOwnerInboxToolTask: () => allowed };
    const remote = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, taskDeletion: () => ({ approve, execute }) });
    const ownerScope = "a".repeat(64);
    const query = { case: "deleteTask" as const, value: create(TaskControlPeerDeleteSchema, { ownerScope, action: { case: "preview", value: true } }) };
    const preview = async () => {
      const request = new AbortController();
      const result = await remote.executeRemoteTaskChange("session-a", query, vi.fn(), { ...origin, signal: request.signal });
      request.abort();
      if (result.case !== "deletePreview") throw new Error("Missing deletion preview.");
      return result.value.token;
    };
    const confirm = (token: string, id = "session-a", scope = ownerScope, source: PeerTaskOrigin = origin) =>
      remote.executeRemoteTaskChange(id, { case: "deleteTask",
        value: create(TaskControlPeerDeleteSchema, { ownerScope: scope, action: { case: "confirm", value: token } }) }, vi.fn(), source);
    const rejected = { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED };
    const denied = { case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED };
    expect(await remote.executeRemoteTaskChange("session-a", query, vi.fn())).toEqual(denied);
    allowed = false;
    expect(await remote.executeRemoteTaskChange("session-a", query, vi.fn(), origin)).toEqual(denied);
    allowed = true;
    const changed = await preview();
    store.updateSession("session-a", { pinned: true }, store.getSession("session-a").revision);
    expect(await confirm(changed)).toEqual(rejected);
    expect(await confirm(changed)).toEqual(rejected);
    const token = await preview();
    expect(await confirm(token, "session-b")).toEqual(rejected);
    expect(await confirm(token, "session-a", "b".repeat(64))).toEqual(rejected);
    for (const other of [{ controllerDeviceId: "other" }, { serverId: "other" }, { route: new AbortController().signal }]) {
      expect(await confirm(token, "session-a", ownerScope, { ...origin, ...other })).toEqual(rejected);
    }
    expect(execute).not.toHaveBeenCalled();
    const [first, concurrent] = await Promise.all([confirm(token), confirm(token)]);
    expect(first).toEqual({ case: "deletedSessionId", value: "session-a" });
    expect(concurrent).toEqual(rejected);
    expect(await confirm(token)).toEqual(rejected);
    expect(execute).toHaveBeenCalledTimes(1);
    const { connection } = execute.mock.calls[0]![0];
    expect(connection).toBeInstanceOf(PeerDeletionAuthority);
    expect(connection).not.toHaveProperty("authKeyDigest");
    expect(JSON.stringify(connection)).not.toContain(token);
    expect(approve).not.toHaveBeenCalled();
  });

  it("uses only the issuing owner and the remote runtime generation for task selection and drops stale replies", async () => {
    const here = fixture(), there = fixture();
    there.hostState.sessionRuntimeFallbackEnabled.mockReturnValue(true);
    const connection = here.store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal };
    let active = true;
    const local = { ...here.hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: () => {
      if (!active) throw new Error("owner retired");
    } }) };
    const remote = there.provider;
    const current = vi.fn();
    const read = { case: "readRuntime", value: true } as const;
    const runtime = vi.fn(async (id: string, change: RuntimeCommand) => {
      const result = await remote.executeRemoteTaskChange(id, change, current, origin);
      if (result.case !== "runtime") throw new Error("unexpected receipt");
      return result.value;
    });
    const taskControl = vi.fn(() => ({ apply: vi.fn(), runtime }));
    const provider = new SessionHelperToolBridgeProvider({ store: here.store, host: () => local as unknown as SessionHost, taskControl });
    const address = { session_id: "away::session-a" };
    const write = { ...address, expected_generation: 0, effort: "medium", fast: false };
    expect(errorData(await callNested(provider, "get_session_runtime", address))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    const { localProductScope: _scope, ...outside } = input;
    expect(errorData(await callNested(provider, "set_session_runtime", write, outside)))
      .toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await callNested(provider, "set_session_runtime", { ...write, permission_mode: "bypassPermissions" }, input)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await callNested(provider, "set_session_runtime", { ...write, session_id: null }, input)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(taskControl).not.toHaveBeenCalled();
    const state = resultData(await callNested(provider, "get_session_runtime", address, input));
    expect(state).toMatchObject({ ...address, generation: 0, turn_generation: 7, phase: "idle", active: false, fallback_enabled: true,
      effective: { harness: "backend-a", model: "model-a", provider_id: "provider-a", effort: "high", fast: true } });
    expect(JSON.stringify(state)).not.toContain("Session A");
    expect(taskControl).toHaveBeenCalledWith(connection, "away");
    expect(there.hostState.getSessionRuntimeControl).toHaveBeenCalledWith("session-a");
    expect(here.hostState.getSessionRuntimeControl).not.toHaveBeenCalled();
    expect(resultData(await callNested(provider, "set_session_runtime", write, input)))
      .toMatchObject({ ...address, generation: 1, status: "applied", effective_boundary: "immediate", effective: { effort: "medium", fast: false } });
    expect(there.hostState.setSessionRuntimeControl).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-a",
      expectedGeneration: 0, patch: { effort: "medium", fastMode: false }, assertAuthority: expect.any(Function) }));
    expect(here.hostState.setSessionRuntimeControl).not.toHaveBeenCalled();
    expect(await remote.executeRemoteTaskChange("session-a", read, current)).toEqual({ case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED });
    expect(await remote.executeRemoteTaskChange("nested::session-a", read, current, origin)).toEqual({ case: "failure", value: TaskControlPeerFailure.INVALID_ARGS });
    const protectedHost = { ...there.hostState, isOwnerInboxToolTask: () => false };
    const blocked = new SessionHelperToolBridgeProvider({ store: there.store, host: () => protectedHost as unknown as SessionHost });
    expect(await blocked.executeRemoteTaskChange("session-a", runtimeCommand(1, { fastMode: true }), current, origin))
      .toEqual({ case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED });
    expect(there.hostState.setSessionRuntimeControl).toHaveBeenCalledTimes(1);
    runtime.mockImplementationOnce(async (id, change) => {
      const response = await remote.executeRemoteTaskChange(id, change, current, origin);
      if (response.case !== "runtime") throw new Error("missing applied receipt");
      active = false;
      return response.value;
    });
    expect(errorData(await callNested(provider, "set_session_runtime", { ...write, expected_generation: 1 }, input)))
      .toMatchObject({ errorCode: "REMOTE_RESULT_UNKNOWN" });
    expect(there.hostState.setSessionRuntimeControl).toHaveBeenCalledTimes(2);
    expect(errorData(await callNested(provider, "get_session_runtime", address, input))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(runtime).toHaveBeenCalledTimes(3);
  });

  it("redeems the original paired checkpoint once, after local consent, without borrowing a receiving connection", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const approve = vi.fn<HelperRewindServices["approve"]>(async () => false);
    const files = { workspaceId: "project", changeSetId: "checkpoint", previewId: "preview", assertWorkspace: vi.fn() };
    const previewMessageRewindFiles = vi.fn(async () => ({ files, count: 2 }));
    const navigateTree = vi.fn(async () => ({}));
    let fence = "initial";
    const host = { ...hostState, previewMessageRewindFiles, navigateTree, rewindMessageHistory: vi.fn(),
      messageRewindBoundary: () => ({ target: { kind: "native_entry", entryId: "parent" }, fence }),
      assertSessionLifecycleIdle: vi.fn(), mutate: vi.fn(), isOwnerRunInput: () => true,
      captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    const remote = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
      historyRewind: () => ({ approve: () => { throw new Error("Do not ask on the receiver"); },
        workspaces: { listRegistrations: () => [] }, changes: {} as HelperRewindServices["changes"] }) });
    const receive = (id: string, value: TaskControlPeerRewind, source: PeerTaskOrigin = origin) =>
      remote.executeRemoteTaskChange(id, { case: "rewind", value }, vi.fn(), source);
    const assertCurrent = vi.fn();
    const preview = vi.fn(async (id: string, value: TaskControlPeerRewind) => {
      const reading = new AbortController();
      const result = await receive(id, value, { ...origin, signal: reading.signal });
      reading.abort();
      if (result.case !== "rewindPreview") throw new TaskControlError("CHECKPOINT_UNAVAILABLE");
      return result.value;
    });
    const confirm = vi.fn(async (id: string, value: TaskControlPeerRewind) => {
      const result = await receive(id, value);
      if (result.case !== "rewound") throw new TaskControlError("PRECONDITION_FAILED");
      return result.value;
    });
    const taskControl = vi.fn(() => ({ apply: vi.fn(), rewind: { assertCurrent, preview, confirm } }));
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, taskControl,
      historyRewind: () => ({ approve, workspaces: { listRegistrations: () => [] }, changes: {} as HelperRewindServices["changes"] }) });
    appendMessage(store, "prompt", "session-a", "user", "First", NOW + 100);
    const args = { session_id: "away::session-a", message_client_id: "prompt" };
    const rewind = () => callNested(provider, "rewind_session", args, input);
    expect(errorData(await rewind())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: args.session_id, eventId: "prompt",
      generation: 7, queueId: "owner-input", connectionId: connection.id, stop: false, restoreFiles: true, fileCount: 2 }), undefined);
    expect(approve.mock.calls[0]![0]).not.toHaveProperty("token");
    approve.mockImplementationOnce(async () => {
      assertCurrent.mockImplementationOnce(() => { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); });
      return true;
    });
    expect(errorData(await rewind())).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(confirm).not.toHaveBeenCalled();
    approve.mockImplementationOnce(async () => { fence = "changed"; return true; });
    expect(errorData(await rewind())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(navigateTree).not.toHaveBeenCalled();
    const rejected = { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED };
    approve.mockImplementationOnce(async () => {
      const [id, request] = preview.mock.calls.at(-1)!;
      const token = (await preview.mock.results.at(-1)!.value).token;
      const value = create(TaskControlPeerRewindSchema, { ...request, action: { case: "confirm", value: token } });
      for (const other of [{ controllerDeviceId: "other" }, { serverId: "other" }, { route: new AbortController().signal }]) {
        expect(await receive(id, value, { ...origin, ...other })).toEqual(rejected);
      }
      for (const other of [{ restoreFiles: false }, { stopIfRunning: true }, { eventId: "later" }, { ownerScope: "b".repeat(64) }]) {
        expect(await receive(id, create(TaskControlPeerRewindSchema, { ...value, ...other }))).toEqual(rejected);
      }
      return true;
    });
    expect(resultData(await rewind())).toEqual({ session_id: args.session_id, stopped: false, files_restored: 2 });
    expect(taskControl).toHaveBeenCalledTimes(4);
    expect(taskControl).toHaveBeenLastCalledWith(connection, "away");
    expect(previewMessageRewindFiles).toHaveBeenCalledTimes(4);
    expect(navigateTree).toHaveBeenCalledExactlyOnceWith("session-a", expect.objectContaining({ entryId: "parent" }), false, undefined, 7,
      expect.objectContaining({ connection: expect.any(PeerHistoryAuthority), operationId: expect.stringMatching(/^peer-rewind-[a-f0-9]{64}$/u),
        files: expect.objectContaining({ previewId: "preview" }) }));
    for (const [id, request] of confirm.mock.calls) expect(await receive(id, request)).toEqual(rejected);
    expect(navigateTree).toHaveBeenCalledOnce();
    expect(hostState.abort).not.toHaveBeenCalled();
  });

  it("confirms each rewind on the original input, fences late changes and never silently drops a requested checkpoint", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const authority = vi.fn();
    const approve = vi.fn<HelperRewindServices["approve"]>(async () => false);
    const native = { kind: "native_entry" as const, entryId: "preceding-message" };
    const files = { workspaceId: "project", changeSetId: "checkpoint", previewId: "preview" };
    const previewMessageRewindFiles = vi.fn(async () => ({ files, count: 2 }));
    const navigateTree = vi.fn(async () => ({})), rewindMessageHistory = vi.fn(async () => ({}));
    const messageRewindBoundary = vi.fn((): { target?: typeof native; fence: string } => ({ target: native, fence: "current" }));
    const host = { ...hostState, previewMessageRewindFiles, navigateTree, rewindMessageHistory, messageRewindBoundary,
      assertSessionLifecycleIdle: vi.fn(), mutate: vi.fn(), isOwnerRunInput: () => true,
      captureOwnerInputConnection: () => ({ connection, assertCurrent: authority }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
      historyRewind: () => ({ approve, workspaces: { listRegistrations: () => [] }, changes: {} as HelperRewindServices["changes"] }) });
    appendMessage(store, "prompt", "session-a", "user", "First", NOW + 100);
    appendMessage(store, "answer", "session-a", "assistant", "Second", NOW + 200);
    const args = { session_id: "session-a", message_client_id: "prompt" };
    const rewind = (overrides = {}, caller: BridgeToolCallContext = input) => callNested(provider, "rewind_session", { ...args, ...overrides }, caller);
    for (const bad of [{ message_client_id: "answer" }, { stop_if_running: 1 }, { restore_files: "false" }, { confirmed: true }]) {
      expect(errorData(await rewind(bad))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await rewind({}, { ...input, assertNativeRoot: undefined }))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(errorData(await rewind({ session_id: "session-b" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    previewMessageRewindFiles.mockRejectedValueOnce(new Error("Missing file"));
    expect(errorData(await rewind())).toMatchObject({ errorCode: "CHECKPOINT_UNAVAILABLE" });
    expect(approve).not.toHaveBeenCalled();
    expect(errorData(await rewind())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "session-a", queueId: "owner-input",
      connectionId: connection.id, eventId: "prompt", generation: 7, fileCount: 2, stop: false, restoreFiles: true }), undefined);
    expect(navigateTree).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(true);
    expect(resultData(await rewind())).toEqual({ session_id: "session-a", stopped: false, files_restored: 2 });
    expect(navigateTree).toHaveBeenCalledExactlyOnceWith("session-a", native, false, undefined, 7,
      expect.objectContaining({ files: { ...files, assertWorkspace: expect.any(Function) }, connection, sourceMessage: expect.objectContaining({ eventId: "prompt" }) }));
    expect(approve).toHaveBeenCalledTimes(2);
    messageRewindBoundary.mockReturnValue({ fence: "old-generation" });
    approve.mockResolvedValueOnce(true);
    expect(resultData(await rewind({ restore_files: false }))).toEqual({ session_id: "session-a", stopped: false, files_restored: 0 });
    expect(rewindMessageHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connection, files: undefined,
      source: expect.objectContaining({ sessionId: "session-a", eventId: "prompt", generation: 7 }) }));
    expect(previewMessageRewindFiles).toHaveBeenCalledTimes(3);
    approve.mockImplementationOnce(async () => { appendMessage(store, "later", "session-a", "user", "Later", NOW + 500); return true; });
    expect(errorData(await rewind({ restore_files: false }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    approve.mockImplementationOnce(async () => { authority.mockImplementationOnce(() => { throw new Error("revoked"); }); return true; });
    expect(errorData(await rewind({ restore_files: false }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(rewindMessageHistory).toHaveBeenCalledOnce();
    store.createRun({ id: "busy", sessionId: "session-a", source: "user", state: "running", createdAt: NOW + 600, startedAt: NOW + 600 });
    expect(errorData(await rewind())).toMatchObject({ errorCode: "TASK_BUSY" });
    expect(errorData(await rewind({ stop_if_running: true }))).toMatchObject({ errorCode: "TASK_BUSY" });
    expect(hostState.abort).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(5);
  });

  it.each(["local", "paired", "changed"])("stops only the confirmed owner attempt and waits for settlement before navigating (%s)", async mode => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const sessions = new SessionHost(store, new ArtifactStore({ rootDirectory: join(roots.base, "artifacts"),
      repository: new OperationalArtifactRepository(store), ingestRoots: [] }), []);
    try {
      const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
      const sessionId = "session-a", runId = "active-run", attemptId = "active-attempt", queueItemId = "active-input";
      appendMessage(store, "previous", sessionId, "user", "Earlier", NOW + 100);
      store.runAuthorizedOperation(connection.id, connection.authKeyDigest, { id: "active-send", kind: "sendInput", body: { sessionId } }, () => {
        store.createRun({ id: runId, source: "user", state: "queued", sessionId, createdAt: NOW + 200 });
        store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 7, startedAt: NOW + 200 });
        store.enqueueQueueItem({ id: queueItemId, runId, attemptId, sessionId, disposition: "prompt", operationId: "active-send",
          body: { text: "Running", disposition: "prompt", images: [], files: [], mentions: [] }, createdAt: NOW + 200 });
        return { queueItemId };
      });
      store.claimNextQueueItem({ sessionId, backendInstanceGeneration: 0 });
      store.updateQueueState({ queueItemId, state: "backend_accepted", traceId: "accepted" });
      store.updateRunState({ runId, state: "running", activeAttemptId: attemptId, traceId: "running" });
      const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
        inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
      const approve = vi.fn<HelperRewindServices["approve"]>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const navigateTree = vi.fn(async () => {
        expect(store.getRun(runId).descriptor.state).toBe("aborted");
        return {};
      });
      const abort = vi.fn(async (_id: string, _runId: string, guard: () => void) => {
        guard();
        setTimeout(() => {
          store.finishAttempt(attemptId);
          store.updateQueueState({ queueItemId, state: "cancelled", traceId: "cancelled" });
          store.updateRunState({ runId, state: "aborted", endedAt: Date.now(), traceId: "aborted" });
        }, 10);
      });
      const host = { ...hostState, abort, navigateTree, rewindMessageHistory: vi.fn(), previewMessageRewindFiles: vi.fn(),
        assertSessionLifecycleIdle: sessions.assertSessionLifecycleIdle.bind(sessions), mutate: sessions.mutate.bind(sessions),
        isOwnerRunInput: sessions.isOwnerRunInput.bind(sessions), captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }),
        messageRewindBoundary: () => ({ target: { kind: "native_entry", entryId: "prior" }, fence: "current" }) };
      const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
        historyRewind: () => ({ approve, workspaces: { listRegistrations: () => [] }, changes: {} as HelperRewindServices["changes"] }) });
      if (mode !== "local") {
        const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
          route: new AbortController().signal };
        const peer = (action: TaskControlPeerRewind["action"]) => provider.executeRemoteTaskChange(sessionId, {
          case: "rewind", value: create(TaskControlPeerRewindSchema, { ownerScope: "c".repeat(64), eventId: "previous",
            stopIfRunning: true, restoreFiles: false, action })
        }, vi.fn(), origin);
        const plan = await peer({ case: "preview", value: true });
        if (plan.case !== "rewindPreview") throw new Error("Missing stop preview.");
        expect(plan.value.stop).toBe(true);
        expect(plan.value.fileCount).toBeUndefined();
        expect(abort).not.toHaveBeenCalled();
        const confirm = { case: "confirm" as const, value: plan.value.token };
        if (mode === "changed") {
          store.finishAttempt(attemptId);
          store.updateQueueState({ queueItemId, state: "cancelled", traceId: "cancelled" });
          store.updateRunState({ runId, state: "aborted", endedAt: Date.now(), traceId: "aborted" });
          expect(await peer(confirm)).toEqual({ case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED });
          expect(abort).not.toHaveBeenCalled();
          expect(navigateTree).not.toHaveBeenCalled();
        } else {
          expect(await peer(confirm)).toMatchObject({ case: "rewound", value: { sessionId, stopped: true, filesRestored: 0 } });
          expect(await peer(confirm)).toEqual({ case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED });
          expect(abort).toHaveBeenCalledExactlyOnceWith(sessionId, runId, expect.any(Function), { ownerStop: true });
          expect(navigateTree).toHaveBeenCalledOnce();
        }
        expect(approve).not.toHaveBeenCalled();
        return;
      }
      const rewind = (stop = false) => callNested(provider, "rewind_session", {
        session_id: sessionId, message_client_id: "previous", restore_files: false, ...(stop && { stop_if_running: true })
      }, input);
      expect(errorData(await rewind())).toMatchObject({ errorCode: "TASK_BUSY" });
      expect(approve).not.toHaveBeenCalled();
      expect(errorData(await rewind(true))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      expect(abort).not.toHaveBeenCalled();
      expect(resultData(await rewind(true))).toEqual({ session_id: sessionId, stopped: true, files_restored: 0 });
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ stop: true, restoreFiles: false }), undefined);
      expect(abort).toHaveBeenCalledExactlyOnceWith(sessionId, runId, expect.any(Function), { ownerStop: true });
      expect(navigateTree).toHaveBeenCalledOnce();
    } finally { await sessions.dispose(); }
  });

  it("pins and snoozes the original local tasks in order with exact failure boundaries and no model turn", async () => {
    const { store, hostState } = fixture();
    const refresh = vi.fn(), current = vi.fn();
    const host = { ...hostState, canSnoozeSession: (task: ReturnType<typeof store.getSession>) => task.descriptor.id !== "session-u" };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
      refreshPinnedSummary: refresh, now: () => NOW + 10_000 });
    const owner = { ...context(), localProductScope: true as const, assertCurrent: current };
    const act = (name: string, ids: string[], until?: string) =>
      callNested(provider, name, { session_ids: ids, ...(until && { until }) }, owner);
    const tasks = ["session-c", "session-b"];
    expect(errorData(await callNested(provider, "pin_sessions", { session_ids: tasks }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    for (const ids of [["session-c", "local::session-c"], ["session-c", "remote::session-b"]]) {
      expect(errorData(await act("pin_sessions", ids))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(resultData(await act("pin_sessions", tasks))).toEqual({ count: 2, changed: tasks.map(session_id => ({ session_id, pinned: true })) });
    expect(refresh.mock.calls).toEqual(tasks.map(id => [id]));
    expect(resultData(await act("pin_sessions", ["local::session-b"]))).toMatchObject({ count: 1 });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(errorData(await act("unpin_sessions", ["session-b", "missing", "session-c"]))).toMatchObject({
      errorCode: "NOT_FOUND", data: { partial: true, changed: [{ session_id: "session-b", pinned: false }],
        failed_session_id: "missing", remaining_session_ids: ["session-c"] }
    });
    expect(store.getSession("session-b").descriptor.pinned).toBe(false);
    expect(store.getSession("session-c").descriptor.pinned).toBe(true);
    const deadline = new Date(NOW + 86_400_000).toISOString();
    for (const invalid of [new Date(NOW).toISOString(), deadline.slice(0, -1), new Date(NOW + 367 * 86_400_000).toISOString()]) {
      expect(errorData(await act("snooze_sessions", tasks, invalid))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await act("snooze_sessions", ["session-c", "session-u"], deadline))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getSession("session-c").descriptor.snooze).toBeUndefined();
    for (const until of [deadline, "indefinite", "cancel"]) {
      const snoozed_until = until === "cancel" ? null : until;
      expect(resultData(await act("snooze_sessions", tasks, until))).toMatchObject({
        count: 2, snoozed_until, changed: tasks.map(session_id => ({ session_id, snoozed_until }))
      });
      for (const sessionId of tasks) {
        const task = store.getSession(sessionId).descriptor;
        if (until === "cancel") expect(task.snooze).toBeUndefined();
        else {
          expect(task.snooze?.setAt).toBe(NOW + 10_000);
          expect(task.snooze?.until).toBe(until === "indefinite" ? undefined : Date.parse(deadline));
        }
        expect(task.pinned).toBe(sessionId === "session-c");
        expect(store.listRuns({ sessionId })).toEqual([]);
      }
    }
    expect(current).toHaveBeenCalled();
  });

  it("previews and confirmation-fences batch rename, then atomically archives and restores", async () => {
    const { store, provider } = fixture();
    const preview = resultData(await callNested(provider, "rename_sessions", {
      changes: [
        { session_id: "session-b", title: "  Renamed   B  " },
        { session_id: "session-c", title: "Renamed C" }
      ]
    })) as { confirmation_token: string; changes: readonly Record<string, unknown>[] };
    expect(preview.changes).toEqual([
      expect.objectContaining({ session_id: "session-b", current_title: "Session B", new_title: "Renamed B" }),
      expect.objectContaining({ session_id: "session-c", current_title: "Session C", new_title: "Renamed C" })
    ]);
    expect(store.getSession("session-b").descriptor.title).toBe("Session B");

    expect(errorData(await callNested(provider, "rename_sessions", {
      changes: [{ session_id: "session-b", title: "Different" }],
      dry_run: false,
      confirmation_token: preview.confirmation_token
    }))).toMatchObject({ errorCode: "CONFIRMATION_REQUIRED" });

    const committed = resultData(await callNested(provider, "rename_sessions", {
      changes: [
        { session_id: "session-b", title: "  Renamed   B  " },
        { session_id: "session-c", title: "Renamed C" }
      ],
      dry_run: false,
      confirmation_token: preview.confirmation_token
    })) as { changes: readonly Record<string, unknown>[] };
    expect(committed.changes).toHaveLength(2);
    expect(store.getSession("session-b").descriptor.title).toBe("Renamed B");

    const failedBatch = await callNested(provider, "archive_sessions", {
      session_ids: ["session-b", "missing"]
    });
    expect(errorData(failedBatch)).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(store.getSession("session-b").descriptor.archived).toBe(false);
    expect(errorData(await callNested(provider, "archive_sessions", { session_ids: ["session-a"] })))
      .toMatchObject({ errorCode: "INVALID_ARGS" });

    expect(resultData(await callNested(provider, "archive_sessions", { session_ids: ["session-b", "session-c"] })))
      .toMatchObject({ status: "archived", count: 2 });
    expect(store.getSession("session-b").descriptor.archived).toBe(true);
    expect(resultData(await callNested(provider, "unarchive_sessions", { session_ids: ["session-b", "session-c"] })))
      .toMatchObject({ status: "active", count: 2 });
    expect(store.getSession("session-b").descriptor.archived).toBe(false);
  });

  it("rejects a generic archive batch containing a Partner canonical task before changing any task", async () => {
    const { store, provider } = fixture(undefined, sessionId => sessionId === "session-c");
    const failed = await callNested(provider, "archive_sessions", { session_ids: ["session-b", "session-c"] });
    expect(errorData(failed)).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getSession("session-b").descriptor.archived).toBe(false);
    expect(store.getSession("session-c").descriptor.archived).toBe(false);
  });

  it("lists workdirs, task metadata, raw role history, semantic fallback search, and stable cursors", async () => {
    const { store, provider, roots } = fixture();
    appendMessage(store, "message-a-user", "session-a", "user", "alpha needle", NOW + 10);
    appendMessage(store, "message-a-assistant", "session-a", "assistant", "first answer", NOW + 20);
    appendMessage(store, "message-b-user", "session-b", "user", "second project", NOW + 30);
    appendMessage(store, "message-b-assistant", "session-b", "assistant", "alpha followup", NOW + 40);

    const workdirs = resultData(await callNested(provider, "list_workdirs", { limit: 1 })) as {
      workdirs: readonly Record<string, unknown>[];
      nextCursor: string;
      hasMore: boolean;
    };
    expect(workdirs.workdirs).toHaveLength(1);
    expect(workdirs.workdirs[0]).toMatchObject({ agentKinds: ["backend-a"] });
    expect(workdirs.hasMore).toBe(true);
    const workdirsNext = resultData(await callNested(provider, "list_workdirs", {
      limit: 10,
      cursor: workdirs.nextCursor
    })) as { workdirs: readonly Record<string, unknown>[] };
    expect(workdirsNext.workdirs.length).toBeGreaterThan(0);

    const sessions = resultData(await callNested(provider, "list_sessions", {
      workdir: roots.b,
      agent_kind: "backend-a"
    })) as {
      sessions: readonly Record<string, unknown>[];
    };
    expect(sessions.sessions).toEqual([
      expect.objectContaining({ id: "session-c", workingDir: roots.b, agentKind: "backend-a" }),
      expect.objectContaining({ id: "session-b", workingDir: roots.b, agentKind: "backend-a", messageCount: 2 })
    ]);
    expect(resultData(await callNested(provider, "list_sessions", {
      workdir: roots.b,
      agent_kind: "backend-b"
    }))).toMatchObject({ sessions: [] });

    const history = resultData(await callNested(provider, "get_chat_history", {
      session_ids: ["session-a", "session-b"],
      roles: ["user", "assistant"],
      limit: 2,
      order: "asc"
    })) as { messages: readonly Record<string, unknown>[]; nextCursor: string; hasMore: boolean };
    expect(history.messages.map((message) => message["id"])).toEqual(["message-a-user", "message-a-assistant"]);
    expect(history.hasMore).toBe(true);
    const next = resultData(await callNested(provider, "get_chat_history", {
      session_ids: ["session-a", "session-b"],
      roles: ["user", "assistant"],
      limit: 10,
      order: "asc",
      cursor: history.nextCursor
    })) as { messages: readonly Record<string, unknown>[] };
    expect(next.messages.map((message) => message["id"])).toEqual(["message-b-user", "message-b-assistant"]);
    expect(errorData(await callNested(provider, "get_chat_history", {})))
      .toMatchObject({ errorCode: "INVALID_FILTER" });

    const search = resultData(await callNested(provider, "search_chat_history", {
      query: "alpha",
      context_radius: 1,
      limit: 10
    })) as {
      hits: readonly { messageId: string; context: readonly Record<string, unknown>[] }[];
      vector_used: boolean;
      vector_skip_reason: string;
    };
    expect(search.hits.map((hit) => hit.messageId)).toEqual(expect.arrayContaining([
      "message-a-user",
      "message-b-assistant"
    ]));
    expect(search.hits.every((hit) => hit.context.some((item) => item["isHit"] === true))).toBe(true);
    expect(search.vector_used).toBe(false);
    expect(search.vector_skip_reason).toEqual(expect.any(String));
  });

  it("reads only visible managed message attachments in image-first order and binds every chunk to the original input", async () => {
    const { store, roots } = fixture();
    const artifacts = new ArtifactStore({ rootDirectory: join(roots.base, "artifacts"), ingestRoots: [], repository: new OperationalArtifactRepository(store) });
    await artifacts.initialize();
    const ingest = async (data: Buffer, fileName: string, mimeType: string) => {
      const row = await artifacts.ingestBytes(data, { fileName, mimeType });
      return store.getArtifact(row.id).blob;
    };
    const imageBytes = Buffer.alloc(65540, 37);
    const image = await ingest(imageBytes, "image.png", "image/png");
    const file = await ingest(Buffer.from("report"), "report.txt", "text/plain");
    const secret = await ingest(Buffer.from("do not disclose"), ".env.local", "text/plain");
    const unrelated = await ingest(Buffer.from("unrelated"), "other.txt", "text/plain");
    const prompt = { text: "read these", disposition: "prompt" as const, images: [{ blob: image }],
      files: [{ blob: file }, { blob: secret }], mentions: [] };
    enqueueService(store, { sessionId: "session-b", operationId: "uploads", source: "system", prompt });
    const target = store.getSession("session-b").descriptor;
    store.appendEvent({
      id: "original-input", backendId: target.backendId, targetId: target.targetId, sessionId: target.id, runId: "run-uploads",
      generation: 7, emittedAt: NOW + 5500, traceId: "uploaded",
      payload: { type: "message_complete", role: "user", acceptedInput: prompt, blocks: [
        { kind: "artifact", blob: file, label: "/private/path/report.txt" }, { kind: "image", blob: image },
        { kind: "artifact", blob: secret, label: "hidden" }, { kind: "artifact", blob: unrelated, label: "forged" }
      ] }
    });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => undefined, artifacts });
    const owner = { ...context(), localProductScope: true as const };
    const args = { session_id: "session-b", message_id: "original-input", attachment_index: 0 };
    const read = (overrides = {}) => callNested(provider, "read_session_attachment", { ...args, ...overrides }, owner);
    expect(errorData(await callNested(provider, "read_session_attachment", args))).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    expect(resultData(await read({ session_id: "local::session-b" }))).toEqual({
      name: "image.png", mimeType: "image/png", size: imageBytes.length, sha256: image.sha256, mediaHash: image.sha256,
      offset: 0, nextOffset: 65536, base64: imageBytes.subarray(0, 65536).toString("base64")
    });
    expect(resultData(await read({ offset: 65536, mediaHash: image.sha256 }))).toMatchObject({
      base64: imageBytes.subarray(65536).toString("base64"), nextOffset: null
    });
    const second = await read({ attachment_index: 1, offset: 1, length: 3 });
    expect(resultData(second)).toMatchObject({ name: "report.txt", offset: 1, base64: Buffer.from("epo").toString("base64"), nextOffset: 4 });
    expect(JSON.stringify(second)).not.toContain("/private");
    const original = artifacts.readVerifiedChunk.bind(artifacts);
    const verify = vi.spyOn(artifacts, "readVerifiedChunk");
    for (const invalid of [{ length: 65537 }, { offset: 65541 }, { offset: -1 }, { attachment_index: 2 },
      { attachment_index: 3 }, { message_id: "missing" }, { session_id: "session-a" }, { mediaHash: file.sha256 },
      { session_id: "peer::session-b" }, { session_id: "local::peer::session-b" }, { path: "report.txt" },
      { attachment_ref: "handoff:00000000-0000-0000-0000-000000000000" }]) expect((await read(invalid)).isError).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    verify.mockImplementationOnce(async (...params) => {
      const result = await original(...params);
      store.deleteArtifact(file.id);
      return result;
    });
    const late = await read({ attachment_index: 1 });
    expect(errorData(late)).toMatchObject({ errorCode: "ATTACHMENT_UNAVAILABLE" });
    expect(JSON.stringify(late)).not.toContain(Buffer.from("report").toString("base64"));
  });

  it("rejects replaced bytes outside the requested historical chunk and artifacts owned by another task", async () => {
    const { store, roots } = fixture();
    const artifacts = new ArtifactStore({ rootDirectory: join(roots.base, "artifacts"), ingestRoots: [], repository: new OperationalArtifactRepository(store) });
    await artifacts.initialize();
    const row = await artifacts.ingestBytes(Buffer.from("trusted"), { fileName: "report.txt", mimeType: "text/plain" });
    const blob = store.putArtifact({ ...store.getArtifact(row.id).blob, id: "report-b", sessionId: "session-b", storageKey: row.storagePath }).blob;
    for (const sessionId of ["session-b", "session-a"]) {
      const session = store.getSession(sessionId).descriptor;
      store.appendEvent({ id: "output-" + sessionId, backendId: session.backendId, targetId: session.targetId,
        sessionId, generation: 7, emittedAt: NOW + 5000, traceId: "output",
        payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "artifact", blob, label: "report" }] } });
    }
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => undefined, artifacts });
    const read = (sessionId: string) => callNested(provider, "read_session_attachment", {
      session_id: sessionId, message_id: "output-" + sessionId, attachment_index: 0, length: 2
    }, { ...context(), localProductScope: true });
    expect(errorData(await read("session-a"))).toMatchObject({ errorCode: "ATTACHMENT_UNAVAILABLE" });
    expect(resultData(await read("session-b"))).toMatchObject({ base64: Buffer.from("tr").toString("base64"), nextOffset: 2 });
    writeFileSync(row.storagePath, "tricked");
    const corrupt = await read("session-b");
    expect(errorData(corrupt)).toMatchObject({ errorCode: "ATTACHMENT_UNAVAILABLE" });
    expect(JSON.stringify(corrupt)).not.toContain(roots.base);
  });

  it("requires a local owner for shared progress and drops a reply if a guest takes over the turn", async () => {
    const { store } = fixture();
    const guest = vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(false);
    const progress = vi.fn(async () => ({ title: "Shared progress", inTurn: false, observedAt: new Date(NOW).toISOString(),
      events: [], nextBefore: null }));
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => undefined, sharedProgress: { progress } });
    const owner = { ...context(), localProductScope: true as const };
    const args = { task_link: "joko://task/remote-task?server=host" };
    expect(errorData(await callNested(provider, "get_shared_task_progress", args))).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    expect(progress).not.toHaveBeenCalled();
    expect(resultData(await callNested(provider, "get_shared_task_progress", args, owner))).toMatchObject({ title: "Shared progress" });
    progress.mockImplementationOnce(async () => {
      guest.mockReturnValue(true);
      return { title: "stale third party data", inTurn: true, observedAt: new Date(NOW).toISOString(), events: [], nextBefore: null };
    });
    const stale = await callNested(provider, "get_shared_task_progress", args, owner);
    expect(errorData(stale)).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    expect(JSON.stringify(stale)).not.toContain("stale third party data");
    expect(errorData(await callNested(provider, "list_tasks", {}, owner))).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    expect(progress).toHaveBeenCalledTimes(2);
  });

  it("keeps private partner traffic and hidden tasks out of session helper history", async () => {
    const { store, provider, roots } = fixture();
    createSession(store, { id: "hidden-task", targetId: "target-b", title: "Background task", hidden: true,
      fastMode: false, permissionMode: "ask", planMode: false, createdAt: NOW + 100, updatedAt: NOW + 100 });
    appendMessage(store, "ordinary-hit", "session-b", "user", "ordinary keyword", NOW + 10);
    appendMessage(store, "private-reply", "session-b", "assistant", "private partner note", NOW + 11, {
      messageId: "partner-message", threadId: "partner-thread", senderPartnerId: "sender",
      recipientPartnerId: "recipient", senderDisplayName: "Partner"
    });
    appendMessage(store, "hidden-reply", "hidden-task", "assistant", "background task note", NOW + 12);

    expect(resultData(await callNested(provider, "list_workdirs", {}))).toMatchObject({ workdirs: expect.arrayContaining([
      expect.objectContaining({ workingDir: roots.b, sessionCount: 2 })
    ]) });
    expect(resultData(await callNested(provider, "get_chat_history", { workdir: roots.b, include_full_history: true })))
      .toMatchObject({ messages: [expect.objectContaining({ id: "ordinary-hit" })] });
    expect(errorData(await callNested(provider, "get_chat_history", { session_ids: ["hidden-task"] }))).toMatchObject({ errorCode: "NOT_FOUND" });
    const search = resultData(await callNested(provider, "search_chat_history", { query: "ordinary", context_radius: 2 }));
    expect(search).toMatchObject({ hits: [expect.objectContaining({ messageId: "ordinary-hit" })] });
    expect(JSON.stringify(search)).not.toContain("private partner note");
    const tasks = resultData(await callNested(provider, "list_tasks", { query: "private" }));
    expect(tasks).toMatchObject({ tasks: [], queryMatched: false });
    expect(JSON.stringify(tasks)).not.toMatch(/private partner note|hidden-task|background task note/u);
    expect(resultData(await callNested(provider, "get_task_digest", { session_id: "session-b" }))).toMatchObject({
      last_user_ask: "ordinary keyword", last_assistant_line: null
    });
    expect(errorData(await callNested(provider, "get_task_digest", { session_id: "hidden-task" }))).toMatchObject({ errorCode: "NOT_FOUND" });
  });

  it("freezes the task and Partner sender snapshot on an explicitly delivered message", async () => {
    const { store, provider } = fixture(id => id === "session-a" ? { senderPartnerId: "partner", senderPartnerName: "Original Partner" } : undefined);
    const title = store.getSession("session-a").descriptor.title;
    const sent = resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message: "Visible message" })) as Record<string, unknown>;
    const queued = store.getQueueItem(String(sent["queued_message_id"]));
    expect(store.getOperation(queued.operationId).body).toMatchObject({ taskMessageOrigin: {
      senderSessionId: "session-a", senderSessionTitle: title, senderPartnerId: "partner", senderPartnerName: "Original Partner"
    } });
    expect(queued.body.text).toBe("Visible message");
  });
  it("creates an isolated managed dialogue only on delivery and rechecks the approved computer before adoption", async ({ onTestFinished }) => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const managedRoot = join(realpathSync(roots.base), "managed-workspaces");
    const model = { backendId: "backend-a", providerId: "provider", modelId: "selected", effort: "high", fastMode: true };
    const ownerScope = historyScopeDigest(["isolated-owner"]);
    const task = create(TaskControlPeerNewTaskSchema, { nonce: "9bcd301c-b49b-40cb-bae3-5fc1791eea9b" });
    const { sessionId } = peerCreationIdentity(ownerScope, task);
    const message = "Start a new dialogue";
    const request = { ownerScope, senderSessionId: "here", messageDigest: historyScopeDigest(["task-message.v1", message]) };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    let active = true;
    const validateTarget = vi.fn(async () => {});
    const host = { ...hostState, validateTarget } as unknown as SessionHost;
    const workspaces = new WorkspaceService();
    onTestFinished(() => workspaces.close());
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host, peerDialogues: { root: managedRoot, workspaces: () => workspaces },
      localModels: () => ({ captureDirect: () => () => { if (!active) throw new Error("Source changed."); },
        choices: [{ name: "Selected", source: "Provider", select: { agent_kind: model.backendId, provider_id: model.providerId,
          model: model.modelId, provider_device_id: "local" } }] }), modelFacts: { defaultModel: () => model, peekUsage: vi.fn() } });
    const receive = (next = task, token?: string) => provider.executeRemoteTaskChange(sessionId, {
      case: "createTask", value: create(TaskControlPeerCreateSchema, { task: next, delivery: { ...request, action: token
        ? { case: "deliver", value: { token, message } } : { case: "prepare", value: true } } })
    }, vi.fn(), origin);
    const prepare = async () => {
      const review = await receive();
      if (review.case !== "messageToken") throw new Error("No dialogue review: " + JSON.stringify(review));
      return review.value;
    };
    expect((await receive(create(TaskControlPeerNewTaskSchema, { nonce: task.nonce, useWorktree: true }))).case).toBe("failure");
    const token = await prepare();
    expect(existsSync(managedRoot)).toBe(false);
    const original = store.listTargets();
    symlinkSync(roots.a, managedRoot, process.platform === "win32" ? "junction" : "dir");
    expect((await receive(task, token)).case).toBe("failure");
    expect(readdirSync(roots.a)).toEqual([]);
    rmSync(managedRoot);
    validateTarget.mockImplementationOnce(async () => { active = false; });
    expect((await receive(task, await prepare())).case).toBe("failure");
    expect(validateTarget).toHaveBeenCalledOnce();
    expect(store.listTargets()).toEqual(original);
    expect(readdirSync(managedRoot)).toEqual([".trash"]);
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    active = true;
    hostState.createServiceSession.mockRejectedValueOnce(new Error("Native session was not admitted."));
    expect((await receive(task, await prepare())).case).toBe("failure");
    expect(workspaces.listRegistrations()).toEqual([]);
    expect(readdirSync(managedRoot)).toEqual([".trash"]);
    expect(store.listTargets().filter(row => row.descriptor.managed && row.descriptor.trusted)).toEqual([]);
    const accepted = await prepare();
    expect(await receive(task, accepted)).toMatchObject({ case: "created", value: { admission: { sessionId } } });
    const session = store.getSession(sessionId).descriptor;
    const target = store.getTarget(session.targetId).descriptor;
    expect(target).toMatchObject({ managed: true, trusted: true, backendId: model.backendId, workspaceRoot: join(managedRoot, target.id) });
    expect(readdirSync(target.workspaceRoot)).toEqual([]);
    expect(workspaces.listRegistrations()).toMatchObject([{ root: target.workspaceRoot, trusted: true }]);
    expect((await receive(task, accepted)).case).toBe("failure");
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(2);
    expect(store.listQueueItems({ sessionId })).toHaveLength(1);
  });

  it("reviews a new paired task once against the original route, trusted project, model and first message", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const route = new AbortController().signal;
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal, route };
    const root = store.getTarget("target-b").descriptor.workspaceRoot;
    const ownerScope = historyScopeDigest(["first-owner"]);
    const nonce = "2cbe301c-579b-4b79-bc98-5b26e200ef43";
    const task = create(TaskControlPeerNewTaskSchema, { nonce, workingDirectory: root });
    const { sessionId } = peerCreationIdentity(ownerScope, task);
    const message = "Start in the original project";
    const request = { ownerScope, senderSessionId: "here", messageDigest: historyScopeDigest(["task-message.v1", message]) };
    let active = true;
    const model = { backendId: "backend-a", providerId: "provider", modelId: "selected", effort: "high", fastMode: true };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost,
      localModels: () => ({ captureDirect: () => () => { if (!active) throw new Error("Source changed."); },
        choices: [{ name: "Selected", source: "Provider", select: { agent_kind: model.backendId, provider_id: model.providerId,
          model: model.modelId, provider_device_id: "local" } }] }), modelFacts: { defaultModel: () => model, peekUsage: vi.fn() } });
    const receive = (next = task, token?: string, text = message, caller = origin) => provider.executeRemoteTaskChange(sessionId, {
      case: "createTask", value: create(TaskControlPeerCreateSchema, { task: next, delivery: { ...request, action: token
        ? { case: "deliver", value: { token, message: text } } : { case: "prepare", value: true } } })
    }, vi.fn(), caller);
    const prepare = async () => {
      const result = await receive();
      if (result.case !== "messageToken") throw new Error("No creation review: " + JSON.stringify(result));
      return result.value;
    };
    const denied = { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED };
    expect(await receive(create(TaskControlPeerNewTaskSchema, { nonce, workingDirectory: store.getTarget("target-u").descriptor.workspaceRoot })))
      .toMatchObject({ case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED });
    const alias = { ...store.getTarget("target-b").descriptor, backendId: "backend-b", id: "other-registration" };
    store.upsertTarget(alias, { workspaceId: "other" });
    expect(await receive()).toMatchObject({ case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED });
    store.upsertTarget(alias, { workspaceId: "target-b" });
    const token = await prepare();
    expect(await receive(task, token, message, { ...origin, route: new AbortController().signal })).toMatchObject(denied);
    expect(await receive(task, token, message, { ...origin, controllerDeviceId: "other" })).toMatchObject(denied);
    expect(await receive(create(TaskControlPeerNewTaskSchema, { nonce, workingDirectory: root, useWorktree: true }), token)).toMatchObject(denied);
    expect(await receive(task, token, "Changed")).toMatchObject(denied);
    expect(await receive(task, token)).toMatchObject(denied);
    const stale = await prepare();
    active = false;
    expect(await receive(task, stale)).toMatchObject(denied);
    active = true;
    const old = await prepare();
    store.upsertTarget({ ...store.getTarget("target-b").descriptor, displayName: "Project changed" });
    expect(await receive(task, old)).toMatchObject(denied);
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    const accepted = await prepare();
    expect(await receive(task, accepted)).toMatchObject({ case: "created", value: { admission: { sessionId, replyAvailable: false },
      providerId: model.providerId, modelId: model.modelId, effort: "high", speed: { case: "fastMode", value: true } } });
    expect(store.getSession(sessionId).descriptor).toMatchObject({ targetId: "target-b", permissionMode: "ask", planMode: false });
    expect((await receive(task, accepted)).case).toBe("failure");
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(1);
    expect(store.listQueueItems({ sessionId })).toHaveLength(1);
  });

  it("probes before disclosing a paired message, binds its exact body and group source and never borrows a local sender", async () => {
    const here = fixture(), there = fixture(undefined, undefined, "pi");
    const connection = here.store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    const host = { ...here.hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    here.store.runOperation({ id: "group-source", kind: "create_group_assistant_session", body: { serviceKind: "group_assistant" } },
      () => ({ sessionId: "session-b" }));
    const receive = (id: string, value: TaskControlPeerMessage, source: PeerTaskOrigin = origin) =>
      there.provider.executeRemoteTaskChange(id, { case: "sendMessage", value }, vi.fn(), source);
    const prepare = vi.fn(async (id: string, value: TaskControlPeerMessage) => {
      const result = await receive(id, value);
      if (result.case !== "messageToken") throw new TaskControlError("PRECONDITION_FAILED");
      return { token: result.value, replySupported: false };
    });
    const deliver = vi.fn(async (id: string, value: TaskControlPeerMessage) => {
      const result = await receive(id, value);
      if (result.case !== "queuedMessage") throw new TaskControlError("PRECONDITION_FAILED");
      return result.value;
    });
    const check = vi.fn();
    const issueReply = vi.fn();
    const taskControl = vi.fn(() => ({ apply: vi.fn(), message: { assertCurrent: check, prepare, deliver, issueReply } }));
    const provider = new SessionHelperToolBridgeProvider({ store: here.store, host: () => host as unknown as SessionHost, taskControl });
    const args = { target_session_id: "away::session-a", message: "Only disclose this after approval" };
    const send = (extra = {}, owner: BridgeToolCallContext = input) => callNested(provider, "send_to_session", { ...args, ...extra }, owner);
    expect(errorData(await send({}, { ...input, assertNativeRoot: undefined }))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(errorData(await send({ group_reply_unavailable: true }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await send({ title: "Not a creation" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockImplementationOnce(async () => { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); });
    expect(errorData(await send())).toMatchObject({ errorCode: "REMOTE_UNSUPPORTED" });
    prepare.mockImplementationOnce(async () => {
      check.mockImplementationOnce(() => { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); });
      return { token: "revoked", replySupported: false };
    });
    expect(errorData(await send())).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(deliver).not.toHaveBeenCalled();
    const rejected = { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED };
    deliver.mockImplementationOnce(async (id, value) => {
      if (value.action.case !== "deliver") throw new Error("Missing message.");
      const changed = create(TaskControlPeerMessageSchema, { ...value,
        action: { case: "deliver", value: { ...value.action.value, message: "Edited" } } });
      expect(await receive(id, changed)).toEqual(rejected);
      expect(await receive(id, value)).toEqual(rejected);
      throw new TaskControlError("PRECONDITION_FAILED");
    });
    expect(errorData(await send())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(there.hostState.enqueueServiceInput).not.toHaveBeenCalled();
    const result = resultData(await send());
    expect(result).toMatchObject({ target_session_id: "away::session-a", group_reply_unavailable: true,
      reply_access_note: expect.stringMatching(/original group.*get_chat_history/u) });
    expect(issueReply).not.toHaveBeenCalled();
    expect(JSON.stringify(prepare.mock.calls)).not.toContain(args.message);
    const [id, request] = deliver.mock.calls.at(-1)!;
    expect(await receive(id, request)).toEqual(rejected);
    expect(there.hostState.enqueueServiceInput).toHaveBeenCalledTimes(1);
    const [entry] = there.hostState.enqueueServiceInput.mock.calls[0]!;
    const owner = new PeerHistoryAuthority(origin, request.ownerScope, vi.fn());
    expect(there.store.getOperation(entry.operationId).body).toMatchObject({ pairedQueueOwner: owner.id });
    expect(JSON.stringify(result)).not.toContain(owner.id);
    expect(entry).not.toHaveProperty("originSessionId");
    expect(entry).toMatchObject({ sessionId: id, source: "system", prompt: { text: args.message },
      taskMessageOrigin: { senderSessionId: "session-b", senderDeviceId: "desktop", groupReplyUnavailable: true, replyUnavailable: true } });
    const backend = there.store.getBackend("backend-a").descriptor;
    there.store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("input.text", { key: "input.text", supported: true }) });
    const sessions = new SessionHost(there.store, new ArtifactStore({ rootDirectory: join(there.roots.base, "artifacts"),
      repository: new OperationalArtifactRepository(there.store), ingestRoots: [] }), []);
    try {
      expect(() => sessions.enqueueServiceInput({ ...entry, taskMessageOrigin: { ...entry.taskMessageOrigin! } })).toThrow(/grant changed/u);
      expect(() => sessions.enqueueServiceInput({ ...entry, originSessionId: "session-b" })).toThrow(/original system handoff/u);
    } finally { await sessions.dispose(); }
    expect(here.hostState.enqueueServiceInput).not.toHaveBeenCalled();
    here.store.createConnection({ id: "other", deviceId: "away", name: "Away", authKeyDigest: "other", pairedAt: NOW });
    here.store.setDeviceRemoteControlEnabled("desktop", true);
    here.store.setDeviceControlRelation({ controllerDeviceId: "away", targetDeviceId: "desktop", inboundAllowed: false });
    createSession(here.store, { ...here.store.getSession("session-b").descriptor, id: "ordinary" });
    const ordinary = { ...input, sessionId: "ordinary" };
    expect(resultData(await send({}, ordinary))).toMatchObject({ reply_access: "controller_revoked",
      reply_access_note: expect.stringMatching(/has not allowed.*get_chat_history/u) });
  });

  it("keeps unavailable remote task replies here without resolving a qualified address in the local store", async () => {
    const { store, provider, hostState } = fixture();
    const other = "peer::session-b";
    createSession(store, { ...store.getSession("session-b").descriptor, id: other, title: "Local collision" });
    const send = (target_session_id: string) => callNested(provider, "send_to_session", { target_session_id, message: "Keep this result" });
    for (const id of [other, "d".repeat(256) + "::" + "t".repeat(256)]) {
      expect(errorData(await send(id))).toMatchObject({
        errorCode: "CAPABILITY_NOT_AVAILABLE", message: expect.stringMatching(/another computer.*current task/u)
      });
    }
    for (const id of ["peer::", "::session-b", "peer::local::session-b"]) {
      expect(errorData(await send(id))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(hostState.enqueueServiceInput).not.toHaveBeenCalled();
    expect(hostState.resume).not.toHaveBeenCalled();
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    expect(resultData(await send("local::session-b"))).toMatchObject({ target_session_id: "session-b" });
    expect(hostState.enqueueServiceInput).toHaveBeenCalledTimes(1);
  });

  it("allows only the active task turn to silence completion and restore notifications", async () => {
    const { store, provider } = fixture();
    resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message: "Review this" }));
    const item = store.claimNextQueueItem({ sessionId: "session-b", backendInstanceGeneration: 0 })!;
    const incoming = { ...context("session-b", "target-b"), assertCurrent() {}, localProductScope: true as const,
      inputQueueItem: { id: item.id, attemptId: item.attemptId!, runId: item.runId } };
    expect(errorData(await callNested(provider, "silence_current_turn", {}, incoming))).toMatchObject({ errorCode: "STALE_SCOPE" });
    store.updateRunState({ runId: item.runId, state: "running", activeAttemptId: item.attemptId!, traceId: "running" });
    expect(errorData(await callNested(provider, "silence_current_turn", { session_id: "session-a" }, incoming)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(resultData(await callNested(provider, "silence_current_turn", {}, incoming)))
      .toMatchObject({ session_id: "session-b", mode: "silent", silenced: true });
    expect(isSilentTaskRun(store, "session-b", item.runId)).toBe(true);
    expect(errorData(await callNested(provider, "notify_current_turn", {}, { ...incoming,
      inputQueueItem: { ...incoming.inputQueueItem, attemptId: "retired" } }))).toMatchObject({ errorCode: "STALE_SCOPE" });
    expect(isSilentTaskRun(store, "session-b", item.runId)).toBe(true);
    expect(resultData(await callNested(provider, "notify_current_turn", {}, incoming)))
      .toMatchObject({ session_id: "session-b", mode: "notify", notified: true });
    expect(isSilentTaskRun(store, "session-b", item.runId)).toBe(false);
    store.updateRunState({ runId: item.runId, state: "completed", endedAt: NOW + 9_000, traceId: "done" });
    expect(store.findSessionAttention("session-b")?.kind).toBe("done");
  });

  it.each(["completed", "failed", "waiting"] as const)("limits quiet delivery to successful completion (%s)", async state => {
    const { store, provider } = fixture();
    resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message: "Review this", silent: true }));
    const item = store.claimNextQueueItem({ sessionId: "session-b", backendInstanceGeneration: 0 })!;
    store.updateRunState({ runId: item.runId, state: "running", activeAttemptId: item.attemptId!, traceId: "running" });
    store.updateRunState({ runId: item.runId, state, traceId: state });
    expect(isSilentTaskRun(store, "session-b", item.runId)).toBe(state === "completed");
    const attention = store.findSessionAttention("session-b")?.kind;
    if (state === "completed") expect(attention).not.toBe("done");
    else expect(attention).toBe(state === "waiting" ? "awaiting" : "error");
    expect(store.findSetting("session", "session-b", "turn.notification:" + item.runId)).toBeUndefined();
  });

  it.each([false, true])("returns a result only to the original local dispatcher and preserves newer activity (%s)", async changed => {
    const { store, provider, hostState } = fixture();
    resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message: "Review this" }));
    const item = store.claimNextQueueItem({ sessionId: "session-b", backendInstanceGeneration: 0 })!;
    const incoming = { ...context("session-b", "target-b"), assertCurrent() {}, assertNativeRoot() {},
      inputQueueItem: { id: item.id, attemptId: item.attemptId!, runId: item.runId } };
    const args = { target_session_id: "session-a", receipt_status: "done", message: "Reviewed." };
    for (const change of [{ receipt_status: "bogus" }, { target_session_id: "session-c" }, { title: "create" }]) {
      expect(errorData(await callNested(provider, "send_to_session", { ...args, ...change }, incoming)))
        .toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await callNested(provider, "send_to_session", args, { ...incoming,
      inputQueueItem: { ...incoming.inputQueueItem, attemptId: "stale" } }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(hostState.enqueueServiceInput).toHaveBeenCalledOnce();
    store.updateSession("session-a", { archived: true }, store.getSession("session-a").revision, NOW + 8_000);
    const sent = resultData(await callNested(provider, "send_to_session", args, incoming)) as Record<string, unknown>;
    expect(sent).toMatchObject({ receipt_status: "done", silent: true, restored_from_archive: true });
    const queued = store.getQueueItem(String(sent["queued_message_id"]));
    expect(store.findOperation(queued.operationId)?.body).toMatchObject({
      taskMessageOrigin: { senderSessionId: "session-b", dispatchReceipt: "done" } });
    expect(isSilentTaskRun(store, "session-a", queued.runId)).toBe(true);
    const report = store.claimNextQueueItem({ sessionId: "session-a", backendInstanceGeneration: 0 })!;
    expect(errorData(await callNested(provider, "send_to_session", { ...args, target_session_id: "session-b" }, {
      ...context(), assertCurrent() {}, inputQueueItem: { id: report.id, attemptId: report.attemptId!, runId: report.runId }
    }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    store.updateRunState({ runId: queued.runId, state: "running", activeAttemptId: report.attemptId!, traceId: "reporting" });
    store.updateRunState({ runId: queued.runId, state: "completed", endedAt: NOW + 9_000, traceId: "reported" });
    if (changed) resultData(await callNested(provider, "send_to_session",
      { target_session_id: "session-a", message: "new work" }, context("session-b", "target-b")));
    const archive = vi.fn(() => 1n);
    await finishDispatchReturns(store, { prepareHelperTaskArchive: async (_task, check) => { check(); return archive; } });
    expect(archive).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect(store.listSettings("service", "dispatch.quiet-archive")).toHaveLength(0);
  });

  it("persists handoff messages before return and enforces per-caller queue edit and cancel ownership", async () => {
    const { store, provider, hostState } = fixture();
    const sent = resultData(await callNested(provider, "send_to_session", {
      target_session_id: "session-b",
      message: "handoff body"
    })) as Record<string, unknown>;
    expect(sent).toMatchObject({
      target_session_id: "session-b",
      wake_kind: "resumed",
      queued_message_id: expect.any(String)
    });
    expect(hostState.resume).toHaveBeenCalledWith("session-b");
    expect(resultData(await callNested(provider, "list_tasks", { scope: "mine" }))).toMatchObject({ tasks: [] });
    const queueItemId = String(sent["queued_message_id"]);
    expect(store.getQueueItem(queueItemId)).toMatchObject({
      sessionId: "session-b",
      state: "accepted",
      body: expect.objectContaining({ text: "handoff body" })
    });
    expect(store.findOperation(store.getQueueItem(queueItemId).operationId)?.body)
      .toMatchObject({ originSessionId: "session-a", taskMessageOrigin: { senderSessionId: "session-a", senderSessionTitle: store.getSession("session-a").descriptor.title } });

    const listed = resultData(await callNested(provider, "list_session_queue", { session_id: "session-b" })) as {
      queue: readonly Record<string, unknown>[];
    };
    expect(listed.queue).toEqual([
      expect.objectContaining({ queued_message_id: queueItemId, source: "session", consuming: false })
    ]);
    expect(resultData(await callNested(provider, "update_session_queued_message", {
      session_id: "session-b",
      queued_message_id: queueItemId,
      message: "replacement"
    }))).toMatchObject({ updated: true });
    expect(store.getQueueItem(queueItemId).body.text).toBe("replacement");

    expect(errorData(await callNested(provider, "cancel_session_queued_message", {
      session_id: "session-b",
      queued_message_id: queueItemId
    }, context("session-c", "target-b")))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    expect(resultData(await callNested(provider, "cancel_session_queued_message", {
      session_id: "session-b",
      queued_message_id: queueItemId
    }))).toMatchObject({ cancelled: true });
    expect(store.getQueueItem(queueItemId).state).toBe("cancelled");
  });

  it("changes a paired queue only for the original controller and sender, on the reviewed route and revision", async () => {
    const here = fixture(), there = fixture();
    const connection = here.store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    let active = true;
    const host = { ...here.hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: () => {
      if (!active) throw new Error("owner retired");
    } }) };
    const receive = (id: string, value: TaskControlPeerMessage) =>
      there.provider.executeRemoteTaskChange(id, { case: "sendMessage", value }, vi.fn(), origin);
    const prepare = async (id: string, value: TaskControlPeerMessage) => {
      const result = await receive(id, value);
      if (result.case !== "messageToken") throw new TaskControlError("PRECONDITION_FAILED");
      return { token: result.value, replySupported: false };
    };
    const deliver = async (id: string, value: TaskControlPeerMessage) => {
      const result = await receive(id, value);
      if (result.case !== "queuedMessage") throw new TaskControlError("PRECONDITION_FAILED");
      return result.value;
    };
    let review: (() => void) | undefined;
    const queueAction = vi.fn(async (id: string, value: import("@joko/contracts").TaskControlPeerQueueAction) => {
      const result = await there.provider.executeRemoteTaskChange(id, { case: "queueAction", value }, vi.fn(), origin);
      if (result.case === "failure" && result.value === TaskControlPeerFailure.MESSAGE_HELD) throw new TaskControlError("MESSAGE_HELD");
      if (result.case === "failure" && result.value === TaskControlPeerFailure.RETRY_NOT_STARTED) throw new TaskControlError("RETRY_NOT_STARTED");
      if (result.case !== "queueResult") throw new TaskControlError("PRECONDITION_FAILED");
      if (value.action.case === "updateDigest") review?.();
      return result.value;
    });
    const taskControl = () => ({ apply: vi.fn(), message: { assertCurrent: vi.fn(), prepare, deliver }, queueAction });
    const provider = new SessionHelperToolBridgeProvider({ store: here.store, host: () => host as unknown as SessionHost, taskControl });
    const session_id = "away::session-a";
    const control = (action: string) => callNested(provider, "control_session", { session_id, action }, input);
    expect(resultData(await control("pause"))).toMatchObject({ result: { queuePaused: true, executionPaused: true } });
    expect(there.store.getQueueControl("session-a").paused).toBe(true);
    expect(here.store.getQueueControl("session-a").paused).toBe(false);
    const send = async (message: string) => resultData(await callNested(provider, "send_to_session", {
      target_session_id: session_id, message
    }, input)) as Record<string, string>;
    const first = await send("original"), second = await send("later");
    const queued_message_id = first["queued_message_id"]!;
    const read = () => there.store.getQueueItem(queued_message_id);
    const update = (message: string) => callNested(provider, "update_session_queued_message", { session_id, queued_message_id, message }, input);
    const cancel = () => callNested(provider, "cancel_session_queued_message", { session_id, queued_message_id }, input);
    expect(errorData(await callNested(provider, "cancel_session_queued_message", { session_id, queued_message_id })))
      .toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(errorData(await callNested(there.provider, "cancel_session_queued_message", {
      session_id: "session-a", queued_message_id
    }, context("session-b", "target-b")))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    const steer = () => callNested(provider, "steer_session_queued_message", { session_id, queued_message_id }, input);
    const steerQueuedTaskMessage = vi.fn(async () => "NO_ACTIVE_TURN");
    Object.assign(there.hostState, { steerQueuedTaskMessage });
    origin.controllerDeviceId = "substitute";
    expect(errorData(await steer())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(errorData(await update("confidential"))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(JSON.stringify(queueAction.mock.calls)).not.toContain("confidential");
    origin.controllerDeviceId = "desktop";
    review = () => { origin.route = new AbortController().signal; };
    expect(errorData(await update("reconnected"))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    review = () => { there.store.editQueueItem({ queueItemId: queued_message_id, body: { ...read().body, text: "newer" }, traceId: "edit" }); };
    expect(errorData(await update("stale"))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(read().body.text).toBe("newer");
    review = () => { active = false; };
    expect(errorData(await update("revoked"))).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(JSON.stringify(queueAction.mock.calls)).not.toContain("revoked");
    active = true;
    review = undefined;
    expect(resultData(await update("edited"))).toMatchObject({ session_id, updated: true });
    expect(read().body.text).toBe("edited");
    const hold = (selected: string) => callNested(provider, "hold_session_queued_message", { session_id, queued_message_id: selected }, input);
    expect(resultData(await hold(queued_message_id))).toMatchObject({ session_id, held: true });
    expect(resultData(await hold(second["queued_message_id"]!))).toMatchObject({ session_id, held: true });
    expect(read().held).toBe(true);
    expect(errorData(await steer())).toMatchObject({ errorCode: "MESSAGE_HELD" });
    expect(steerQueuedTaskMessage).not.toHaveBeenCalled();
    expect(errorData(await callNested(provider, "release_session_queue_hold", { session_id, queued_message_id }, input)))
      .toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    expect(resultData(await callNested(there.provider, "list_session_queue", { session_id: "session-a" }))).toMatchObject({
      queue: [{ position: 0, held: true }, { position: 1, held: true }]
    });
    expect(resultData(await callNested(there.provider, "release_session_queue_hold", { session_id: "session-a", queued_message_id })))
      .toMatchObject({ held: false });
    expect(read().held).toBeFalsy();
    expect(resultData(await steer())).toMatchObject({ session_id, queued_message_id, delivery: "queued", reason: "NO_ACTIVE_TURN" });
    expect(steerQueuedTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ id: queued_message_id, body: expect.objectContaining({ text: "edited" }) }), expect.any(Function));
    expect(there.store.getQueueItem(second["queued_message_id"]!).held).toBe(true);
    expect(resultData(await callNested(there.provider, "release_session_queue_hold", { session_id: "session-a" })))
      .toMatchObject({ held: false });
    expect(there.store.getQueueItem(second["queued_message_id"]!).held).toBeFalsy();
    expect(resultData(await callNested(provider, "move_session_queued_message", {
      session_id, queued_message_id, position: 99
    }, input))).toMatchObject({ session_id, position: 1 });
    expect(there.store.listQueueItems({ sessionId: "session-a", states: ["accepted"] })[0]?.id).toBe(second["queued_message_id"]);
    expect(resultData(await cancel())).toMatchObject({ session_id, cancelled: true });
    expect(read().state).toBe("cancelled");
    expect(resultData(await control("resume"))).toMatchObject({ result: { queuePaused: false, executionPaused: false } });
    expect(errorData(await control("retry"))).toMatchObject({ errorCode: "RETRY_NOT_STARTED" });
    expect(resultData(await callNested(provider, "stop_session_turn", { session_id }, input))).toMatchObject({ session_id, status: "no-active-turn" });
    there.store.createRun({ id: "active", sessionId: "session-a", source: "user", state: "running", createdAt: NOW + 100, startedAt: NOW + 100 });
    const steered = resultData(await callNested(provider, "steer_session", { session_id, message: "here" }, input)) as Record<string, string>;
    expect(there.store.getQueueItem(steered["queued_message_id"]!).disposition).toBe("steer");
    expect(there.hostState.steerTaskMessage).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), true);
    expect(resultData(await callNested(provider, "send_to_session", { target_session_id: session_id, message: "correct", delivery: "steer" }, input)))
      .toMatchObject({ target_session_id: session_id, wake_kind: "already-active", steered: true });
    expect(there.hostState.steerTaskMessage).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), false);
    expect(resultData(await callNested(provider, "stop_session_turn", { session_id }, input))).toMatchObject({ session_id, status: "requested" });
    expect(there.hostState.abort).toHaveBeenCalledWith("session-a", "active", expect.any(Function), expect.objectContaining({ gracefulStop: true }));
  });

  it("reads a paired task queue only through the issuing owner and discards a late page after access changes", async () => {
    const here = fixture(), there = fixture();
    const connection = here.store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, assertNativeRoot: vi.fn() };
    const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
      route: new AbortController().signal };
    let active = true;
    const host = { ...here.hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: () => {
      if (!active) throw new Error("owner retired");
    } }) };
    const sent = resultData(await callNested(there.provider, "send_to_session", {
      target_session_id: "session-b", message: "Only visible on the task computer."
    })) as Record<string, string>;
    let retire = false;
    const queue = vi.fn(async (id: string, value: import("@joko/contracts").TaskControlPeerQueueQuery) => {
      const result = await there.provider.executeRemoteTaskChange(id, { case: "listQueue", value }, vi.fn(), origin);
      if (result.case !== "queue") throw new Error("Expected the original remote queue.");
      if (retire) active = false;
      return result.value;
    });
    const taskControl = vi.fn(() => ({ apply: vi.fn(), queue }));
    const reader = new SessionHelperToolBridgeProvider({ store: here.store, host: () => host as unknown as SessionHost, taskControl });
    const args = { session_id: "away::session-b" };
    expect(errorData(await callNested(reader, "list_session_queue", args))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(errorData(await callNested(reader, "list_session_queue", { ...args, queued_message_id: sent["queued_message_id"] }, input)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(queue).not.toHaveBeenCalled();
    expect(resultData(await callNested(reader, "list_session_queue", args, input))).toMatchObject({
      session_id: args.session_id, queued_count: 1, queue: [{ queued_message_id: sent["queued_message_id"], source: "session",
        content_summary: "Only visible on the task computer." }]
    });
    expect(taskControl).toHaveBeenCalledWith(connection, "away");
    retire = true;
    const denied = await callNested(reader, "list_session_queue", args, input);
    expect(errorData(denied)).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(JSON.stringify(denied)).not.toContain("Only visible");
    expect(here.store.listQueueItems({ sessionId: "session-b" })).toEqual([]);
  });

  it("reports only a still-idle visible queue head and retires its recovery hint on pause or replacement", async () => {
    const { store, hostState, provider } = fixture();
    const send = async (message: string) => {
      const sent = resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message })) as Record<string, string>;
      return store.getQueueItem(sent["queued_message_id"]!);
    };
    const first = await send("First message");
    const next = await send("Second message");
    const last = store.listEvents({ sessionId: "session-b", order: "desc", limit: 1 })[0]!;
    let now = Math.max(last.emittedAt, store.getQueueControl("session-b").updatedAt, first.updatedAt, next.updatedAt);
    const reader = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost, now: () => now });
    const read = async (args = {}) => resultData(await callNested(reader, "list_session_queue", { session_id: "local::session-b", ...args }));
    expect(await read()).toMatchObject({ queued_count: 2, active: false, phase: "queued", queue_paused: false });
    now += 59_999;
    expect(await read()).not.toHaveProperty("queue_stall");
    now++;
    expect(await read()).toMatchObject({ queue_stall: { queued_message_id: first.id, reason: "dispatch_blocked", next_action: "resume" } });
    const selected = await read({ queued_message_id: next.id });
    expect(selected).toMatchObject({ queued_count: 2, queue: [{ queued_message_id: next.id, position: 1 }] });
    expect(selected).not.toHaveProperty("queue_stall");
    store.setQueuePaused({ sessionId: "session-b", paused: true, traceId: "pause", at: now });
    expect(await read()).not.toHaveProperty("queue_stall");
    expect(resultData(await callNested(reader, "get_session_runtime", { session_id: "session-b" }))).toMatchObject({ queue_paused: true, execution_paused: false });
    store.setQueuePaused({ sessionId: "session-b", paused: false, traceId: "unpause", at: now });
    expect(await read()).not.toHaveProperty("queue_stall");
    now += 60_000;
    store.cancelQueueItem({ queueItemId: first.id, traceId: "cancel", at: now });
    expect(await read()).not.toHaveProperty("queue_stall");
    now += 60_000;
    expect(await read()).toMatchObject({ queue_stall: { queued_message_id: next.id } });
  });

  it("keeps a hidden task out of the helper queue and binds an original queue item lookup to its sender", async () => {
    const { store, provider } = fixture();
    const sent = resultData(await callNested(provider, "send_to_session", { target_session_id: "session-b", message: "private handoff" })) as Record<string, string>;
    const args = { session_id: "session-b", queued_message_id: sent["queued_message_id"] };
    expect(errorData(await callNested(provider, "list_session_queue", args, context("session-c", "target-b"))))
      .toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    store.updateSession("session-b", { hidden: true }, store.getSession("session-b").revision);
    const denied = await callNested(provider, "list_session_queue", { session_id: "session-b" });
    expect(errorData(denied)).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    expect(JSON.stringify(denied)).not.toContain("private handoff");
  });

  it("pages the complete task queue and uses the exact durable queue count", async () => {
    const { store, provider, roots } = fixture();
    const sent = resultData(await callNested(provider, "send_to_session", {
      target_session_id: "session-b",
      message: "paged handoff"
    })) as Record<string, unknown>;
    const queueItem = store.getQueueItem(String(sent["queued_message_id"]));
    const originalList = store.listQueueItems.bind(store);
    const listSpy = vi.spyOn(store, "listQueueItems").mockImplementation((options = {}) => {
      if (options.sessionId !== "session-b" || options.states === undefined) return originalList(options);
      const offset = options.offset ?? 0;
      if (offset === 0) return Array.from({ length: 1_000 }, () => queueItem);
      if (offset === 1_000) return [queueItem];
      return [];
    });
    const listed = resultData(await callNested(provider, "list_session_queue", { session_id: "session-b" })) as {
      readonly queued_count: number;
      readonly queue: readonly Record<string, unknown>[];
    };
    expect(listed.queued_count).toBe(1_001);
    expect(listed.queue).toHaveLength(1_001);
    expect(listed.queue[0]).toMatchObject({ position: 0 });
    expect(listed.queue.at(-1)).toMatchObject({ position: 1_000 });
    expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ offset: 1_000, limit: 1_000 }));

    listSpy.mockRestore();
    const originalCount = store.countQueueItems.bind(store);
    const countSpy = vi.spyOn(store, "countQueueItems").mockImplementation((options = {}) =>
      options.sessionId === "session-b" ? 100_001 : originalCount(options));
    const sessions = resultData(await callNested(provider, "list_sessions", { workdir: roots.b })) as {
      readonly sessions: readonly Record<string, unknown>[];
    };
    expect(sessions.sessions.find((session) => session["id"] === "session-b"))
      .toMatchObject({ queuedCount: 100_001 });
    expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-b" }));
  });

  it("queues same-turn steer, stops an active turn, and reports content-free runtime state", async () => {
    const { store, provider, hostState } = fixture();
    store.createRun({
      id: "active-run-b",
      sessionId: "session-b",
      source: "user",
      state: "running",
      createdAt: NOW + 100,
      startedAt: NOW + 100
    });
    const steered = resultData(await callNested(provider, "steer_session", {
      session_id: "session-b",
      message: "look here now"
    })) as Record<string, unknown>;
    expect(steered).toMatchObject({ steered: true, queued_message_id: expect.any(String) });
    expect(store.getQueueItem(String(steered["queued_message_id"])).disposition).toBe("steer");
    expect(hostState.steerTaskMessage).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), true);
    const send = (target_session_id?: string) => callNested(provider, "send_to_session", {
      ...(target_session_id && { target_session_id }), message: "a correction", delivery: "steer"
    });
    expect(errorData(await send())).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(resultData(await send("session-c"))).toMatchObject({ wake_kind: "resumed" });
    expect(hostState.steerTaskMessage).toHaveBeenCalledTimes(1);
    expect(resultData(await send("session-b"))).toMatchObject({ wake_kind: "already-active", steered: true });
    expect(hostState.steerTaskMessage).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), false);
    hostState.steerTaskMessage.mockResolvedValueOnce({ outcome: "STEER_UNSUPPORTED" });
    expect(resultData(await send("session-b"))).toMatchObject({ wake_kind: "queued", steer_fallback_reason: "STEER_UNSUPPORTED" });
    hostState.steerTaskMessage.mockResolvedValueOnce({ outcome: "NO_ACTIVE_TURN" });
    expect(errorData(await callNested(provider, "steer_session", { session_id: "session-b", message: "never later" })))
      .toMatchObject({ errorCode: "NO_ACTIVE_TURN" });
    expect(store.listQueueItems({ sessionId: "session-b" }).map(row => row.body.text)).not.toContain("never later");

    expect(resultData(await callNested(provider, "get_session_runtime", { session_id: "session-b" })))
      .toMatchObject({
        phase: "running",
        active: true,
        current_action_summary: "running",
        graceful_stop_state: "available",
        fallback_enabled: false
      });
    expect(hostState.sessionRuntimeFallbackEnabled).toHaveBeenCalled();
    expect(resultData(await callNested(provider, "stop_session_turn", { session_id: "session-b" })))
      .toMatchObject({ status: "requested", turn_generation: 7 });
    expect(hostState.abort).toHaveBeenCalledWith("session-b", "active-run-b", expect.any(Function), expect.objectContaining({ gracefulStop: true }));
    expect(resultData(await callNested(provider, "stop_session_turn", { session_id: "session-c" })))
      .toMatchObject({ status: "no-active-turn" });
  });

  it("finds the active turn behind more than one hundred newer queued Runs", async () => {
    const { store, provider } = fixture();
    store.createRun({
      id: "deep-active-run-b",
      sessionId: "session-b",
      source: "user",
      state: "running",
      createdAt: NOW + 100,
      startedAt: NOW + 100
    });
    for (let index = 0; index < 101; index += 1) {
      store.createRun({
        id: `newer-queued-run-${index}`,
        sessionId: "session-b",
        source: "system",
        state: "queued",
        createdAt: NOW + 200 + index
      });
    }

    expect(resultData(await callNested(provider, "get_session_runtime", { session_id: "session-b" })))
      .toMatchObject({ phase: "running", active: true, current_action_summary: "running" });
    expect(resultData(await callNested(provider, "list_tasks", { view: "working" }))).toMatchObject({ tasks: [{ id: "session-b", phase: "running" }] });
    expect(resultData(await callNested(provider, "get_task_digest", { session_id: "session-b" }))).toMatchObject({ phase: "running" });
  });

  it("round trips persistent effort for runtime edits and new task handoffs and rejects non-string efforts", async () => {
    const { provider, hostState, store } = fixture();
    for (const name of ["set_session_runtime", "send_to_session"]) {
      expect(SESSION_HELPER_NESTED_TOOLS.find(tool => tool.name === name)?.inputSchema)
        .toMatchObject({ properties: { effort: { enum: expect.arrayContaining(["persistent"]) } } });
    }
    for (const effort of [["persistent"], "persistent-extra"]) {
      expect((await callNested(provider, "set_session_runtime", { effort, expected_generation: 0 })).isError).toBe(true);
    }
    expect(hostState.setSessionRuntimeControl).not.toHaveBeenCalled();
    const result = resultData(await callNested(provider, "set_session_runtime", { effort: "persistent", expected_generation: 0 }));
    expect(result).toMatchObject({ session_id: "session-a", effective: { effort: "persistent" } });
    const created = resultData(await callNested(provider, "send_to_session", { message: "Verify the result", effort: "persistent" })) as Record<string, unknown>;
    expect(created).toMatchObject({ wake_kind: "created", effort: "persistent" });
    expect(store.getSession(String(created["target_session_id"])).descriptor.effort).toBe("persistent");
  });

  it("selects only the requested registered project and allocates an independent dialogue for explicit null", async ({ onTestFinished }) => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" } };
    const workspaces = new WorkspaceService();
    onTestFinished(() => workspaces.close());
    const host = { ...hostState, validateTarget: vi.fn() };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
      localModels: () => ({ choices: [], captureDirect: () => vi.fn() }),
      peerDialogues: { root: join(realpathSync(roots.base), "managed-workspaces"), workspaces: () => workspaces } });
    const send = (args: Record<string, unknown>) => callNested(provider, "send_to_session", { message: "Review", ...args }, owner);
    for (const args of [{ project_path: null, working_dir: roots.a }, { project_path: roots.a, working_dir: roots.b },
      { project_path: null, use_worktree: true }, { project_path: "relative" }]) {
      expect(errorData(await send(args))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    const hidden = { ...store.getTarget("target-b").descriptor, id: "hidden", workspaceRoot: join(roots.base, "hidden") };
    store.upsertTarget(hidden, { state: "archived" });
    expect(errorData(await send({ project_path: hidden.workspaceRoot }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await send({ project_path: roots.u }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    const created = resultData(await send({ project_path: roots.b })) as { target_session_id: string };
    expect(store.getSession(created.target_session_id).descriptor.targetId).toBe("target-b");
    const fresh = resultData(await send({ project_path: null })) as { target_session_id: string };
    const target = store.getTarget(store.getSession(fresh.target_session_id).descriptor.targetId).descriptor;
    expect(target.managed).toBe(true);
    expect([roots.a, roots.b]).not.toContain(target.workspaceRoot);
    expect(workspaces.listRegistrations()).toMatchObject([{ root: target.workspaceRoot, trusted: true }]);
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(2);
  });

  it("keeps literal project and execution directories distinct from their POSIX siblings", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" } };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost,
      localModels: () => ({ choices: [], captureDirect: () => vi.fn() }) });
    const send = (args: Record<string, unknown>) => callNested(provider, "send_to_session", { message: "Review", ...args }, owner);
    const base = store.getTarget("target-b").descriptor;
    for (const [id, workspaceRoot] of [["plain", "/repos/app"], ["padded", "/repos/app "], ["literal", "/repos/app\\name"]] as const) {
      store.upsertTarget({ ...base, id, workspaceRoot });
    }
    for (const args of [{ working_dir: "/repos/app  " }, { working_dir: "/repos/app\\name\\" },
      { working_dir: "/repos/app", project_path: "/repos/app " }]) {
      expect(errorData(await send(args))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await send({ project_path: "/repos/app  " }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    for (const args of [{ working_dir: "/repos/app " }, { working_dir: "/repos/app /" },
      { project_path: "/repos/app " }, { working_dir: "/repos/app ", project_path: "/repos/app " }]) {
      const created = resultData(await send(args)) as { target_session_id: string };
      expect(store.getSession(created.target_session_id).descriptor.targetId).toBe("padded");
    }
  });

  it("rechecks the chosen working directory before admitting a handoff after target replacement", async () => {
    const { store, provider, hostState, roots } = fixture();
    hostState.createServiceSession.mockImplementationOnce(async input => {
      const target = store.getTarget(input.targetId).descriptor;
      store.upsertTarget({ ...target, workspaceRoot: target.workspaceRoot + "-replacement" });
      input.assertServiceScope?.();
      throw new Error("The changed working directory was not rejected.");
    });
    expect(errorData(await callNested(provider, "send_to_session", { message: "Review", working_dir: roots.b })))
      .toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(hostState.enqueueServiceInput).not.toHaveBeenCalled();
  });

  it("pins the approved project directory, allocates a collision once and keeps new targets untrusted", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async request => request.summary.includes(roots.base));
    const register = vi.fn(async (_value: unknown) => {}), unregister = vi.fn(), validate = vi.fn(async () => {});
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(),
      registration: { privateRoot: join(roots.base, "private"), validate, register, unregister },
      revoke: () => () => {}, publish: vi.fn(), redact: text => text });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const call = (id: string, args: Record<string, unknown>, plan = false) => callNested(provider, "create_project", args, {
      ...(plan ? context() : context("session-b", "target-b")), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" },
      requestIdentity: id.repeat(64), effectIdentity: "a".repeat(64)
    });
    const directory = join(roots.base, "existing");
    mkdirSync(directory);
    const originalCount = store.listTargets().length;
    expect(errorData(await call("0", { working_dir: directory }, true))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await call("1", { working_dir: join(roots.base, "private") }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    expect(errorData(await call("2", { name: "Declined" }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await call("2", { name: "Declined" }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledOnce();
    expect(existsSync(join(roots.base, "Declined"))).toBe(false);
    approve.mockImplementationOnce(async () => {
      renameSync(directory, directory + "-old");
      mkdirSync(directory);
      return true;
    });
    expect(errorData(await call("3", { working_dir: directory }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.listTargets()).toHaveLength(originalCount);
    const add = { working_dir: directory, name: "Owner selected" };
    expect(resultData(await call("4", add))).toMatchObject({ project_path: directory, replayed: false });
    expect(resultData(await call("4", add))).toMatchObject({ project_key: "local:" + directory, replayed: true });
    expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ root: directory, trusted: false, displayName: "Owner selected" }));
    const allocation = join(roots.base, "target-a-2");
    expect(resultData(await call("5", { name: "target-a" }))).toMatchObject({ project_path: allocation, device: "local" });
    expect(resultData(await call("5", { name: "target-a" }))).toMatchObject({ project_path: allocation, replayed: true });
    expect(existsSync(allocation)).toBe(true);
    expect(existsSync(join(roots.base, "target-a-3"))).toBe(false);
    expect(store.listTargets().filter(row => [directory, allocation].includes(row.descriptor.workspaceRoot))
      .map(row => row.descriptor.trusted)).toEqual([false, false]);
    validate.mockRejectedValueOnce(new Error("Backend unavailable"));
    expect(errorData(await call("6", { name: "Rollback" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(existsSync(join(roots.base, "Rollback"))).toBe(false);
    register.mockRejectedValueOnce(new Error("Workspace unavailable"));
    expect(errorData(await call("7", { name: "Failed" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(unregister).toHaveBeenCalledOnce();
    expect(existsSync(join(roots.base, "Failed"))).toBe(false);
    expect(store.listTargets()).toHaveLength(originalCount + 2);
  });

  it("clones one approved project from the task computer and replays the original result without another download", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const register = vi.fn(async (_value: unknown) => {});
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(),
      registration: { privateRoot: join(roots.base, "private"), validate: async () => {}, register, unregister: vi.fn() },
      revoke: () => () => {}, publish: vi.fn(), redact: text => text });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const call = (id: string, args: Record<string, unknown>) => callNested(provider, "create_project", args, {
      ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" },
      requestIdentity: id.repeat(64), effectIdentity: "a".repeat(64)
    });
    const origin = await serveProjectGit(roots.base);
    try {
      const repository_url = origin.url;
      const path = join(roots.base, "example");
      const directory = join(roots.base, "selected");
      mkdirSync(directory);
      for (const address of ["ext::helper", "file:///local", "https://user:pw@invalid.test/repo"]) {
        expect(errorData(await call("0", { repository_url: address }))).toMatchObject({ errorCode: "INVALID_ARGS" });
      }
      expect(errorData(await call("0", { repository_url, working_dir: roots.a }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
      expect(approve).not.toHaveBeenCalled();
      approve.mockResolvedValueOnce(false);
      expect(errorData(await call("1", { repository_url }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      expect(errorData(await call("1", { repository_url }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
      expect(approve).toHaveBeenCalledOnce();
      expect(approve.mock.calls[0]![0]).toMatchObject({ tool: "create_project", risk: "high", connectionId: connection.id,
        summary: expect.stringContaining(repository_url) });
      expect(approve.mock.calls[0]![0].summary).toContain(path);
      expect(existsSync(path)).toBe(false);
      approve.mockImplementationOnce(async () => { writeFileSync(join(directory, "user.txt"), "keep"); return true; });
      expect(errorData(await call("2", { repository_url, working_dir: directory }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
      expect(errorData(await call("3", { repository_url, working_dir: directory }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
      expect(readFileSync(join(directory, "user.txt"), "utf8")).toBe("keep");
      expect(origin.requests).toEqual([]);
      expect(approve).toHaveBeenCalledTimes(2);
      expect(register).not.toHaveBeenCalled();
      const result = resultData(await call("4", { repository_url }));
      expect(result).toMatchObject({ project_path: path, project_key: "local:" + path, replayed: false });
      expect(readFileSync(join(path, "version.txt"), "utf8")).toBe("second");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: path, windowsHide: true, encoding: "utf8" }).trim();
      expect(git("rev-list", "--count", "HEAD")).toBe("2");
      expect(git("remote", "get-url", "origin")).toBe(origin.url);
      expect(origin.requests).toContain("POST /example.git/git-upload-pack");
      const requests = origin.requests.slice();
      expect(resultData(await call("4", { repository_url }))).toMatchObject({ project_path: path, replayed: true });
      expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ root: path, displayName: "example", trusted: false }));
      expect(approve).toHaveBeenCalledTimes(3);
      expect(origin.requests).toEqual(requests);
      const saved = store.findOperation("helper-create-project-" + "4".repeat(64));
      expect(saved).toMatchObject({ kind: "register_project" });
      expect(JSON.stringify(saved, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(repository_url);
    } finally { await origin.close(); }
  }, 30_000);

  it("creates an untrusted project and its profile only after separate directory approval and verifies the reviewed roots on commit", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const register = vi.fn(async (_value: unknown) => {}), unregister = vi.fn();
    const manager = new ExtraDirectoryManager(store);
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(),
      registration: { privateRoot: join(roots.base, "private"), validate: async () => {}, register, unregister },
      directories: { manager, refresh: async () => {} }, revoke: () => () => {}, publish: vi.fn(), redact: text => text });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const call = (id: string, args: Record<string, unknown>, tool = "create_project") => callNested(provider, tool, args, {
      ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" },
      requestIdentity: id.repeat(64), effectIdentity: "a".repeat(64)
    });
    const path = join(roots.base, "Field"), first = join(roots.base, "Inbox"), second = join(roots.base, "Logs");
    for (const root of [first, second]) mkdirSync(root);
    const body = { name: "Field", icon: "text:FX:teal", directories: [{ path: second, access: "read" }, { path: first }] };
    const initial = store.listTargets();
    const backend = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs",
      { key: "workspace.extra_dirs", supported: true, options: ["read_write"] }) });
    expect(errorData(await call("0", body))).toMatchObject({ errorCode: "UNSUPPORTED_CAPABILITY" });
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs",
      { key: "workspace.extra_dirs", supported: true }) });
    for (const bad of [{ icon: "symbol:Bad" }, { directories: [{ path }] }, { directories: [{ path: first }, { path: join(first, "nested") }] },
      { directories: [{ path: first, access: "root" }] }, { directories: [{ path: first, admin: true }] }]) {
      expect(errorData(await call("1", { ...body, ...bad }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(errorData(await call("2", body))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await call("2", body))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls[0]![0]).toMatchObject({ connectionId: connection.id, summary: expect.stringContaining(body.icon) });
    expect(approve.mock.calls[1]![0]).toMatchObject({ connectionId: connection.id, risk: "high", summary: expect.stringContaining(first) });
    expect(approve.mock.calls[1]![0].summary).toContain(second);
    expect(existsSync(path)).toBe(false);
    expect(store.listTargets()).toEqual(initial);
    register.mockImplementationOnce(async () => { renameSync(second, second + "-old"); mkdirSync(second); });
    expect(errorData(await call("3", body))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(unregister).toHaveBeenCalledOnce();
    expect(existsSync(path)).toBe(false);
    expect(manager.list()).toEqual([]);
    expect(store.listTargets()).toEqual(initial);
    expect(resultData(await call("4", body))).toMatchObject({ project_path: path, replayed: false });
    expect(resultData(await call("4", body))).toMatchObject({ project_path: path, replayed: true });
    expect(approve).toHaveBeenCalledTimes(6);
    const row = store.listTargets().find(item => item.descriptor.workspaceRoot === path)!;
    expect(row).toMatchObject({ descriptor: { displayName: "Field", trusted: false }, metadata: { projectIcon: body.icon } });
    const records = new ExtraDirectoryManager(store).projectSnapshot(row.descriptor.id).records;
    expect(records).toMatchObject([{ path: second, access: "read_only" }, { path: first, access: "read_write" }]);
    expect(resultData(await call("5", { working_dir: path }, "remove_project"))).toMatchObject({ removed: true });
    expect(store.getTarget(row.descriptor.id).metadata).toMatchObject({ state: "archived" });
    const restore = { working_dir: path, name: "Garden", icon: null };
    expect(resultData(await call("6", restore))).toMatchObject({ project_path: path, replayed: false });
    expect(resultData(await call("6", restore))).toMatchObject({ project_path: path, replayed: true });
    const restored = store.getTarget(row.descriptor.id);
    expect(restored).toMatchObject({ descriptor: { displayName: "Garden", trusted: false }, metadata: { state: "active" } });
    expect(restored.metadata).not.toHaveProperty("projectIcon");
    expect(manager.projectSnapshot(row.descriptor.id).records).toEqual(records);
    expect(resultData(await call("7", { working_dir: path, directories: [] }))).toMatchObject({ project_path: path });
    expect(manager.projectSnapshot(row.descriptor.id).records).toEqual([]);
  });

  it("removes a whole project from navigation only and restores just its original visible Backend targets", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const target = store.getTarget("target-a").descriptor;
    const metadata = { workspaceId: target.id, pinned: true };
    store.upsertTarget(target, metadata);
    store.upsertTarget({ ...target, id: "second" }, metadata);
    const independent = store.upsertTarget({ ...target, id: "independent" }, { ...metadata, state: "archived", archivedAt: NOW });
    const task = store.getSession("session-a");
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(),
      revoke: () => () => {}, publish: () => { throw new Error("unexpected rename"); }, redact: text => text });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const call = (name: string, id: string, args = {}) => callNested(provider, name, { working_dir: roots.a, ...args }, {
      ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" },
      requestIdentity: id.repeat(64), effectIdentity: "a".repeat(64)
    });
    expect(errorData(await call("remove_project", "1", { working_dir: roots.a + "/sub" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(errorData(await call("create_project", "2", { device: "" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await call("create_project", "2", { device: "peer" }))).toMatchObject({ errorCode: "REMOTE_UNSUPPORTED" });
    expect(store.findOperation("helper-create-project-" + "2".repeat(64))).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
    expect(resultData(await call("remove_project", "3"))).toMatchObject({ removed: true, working_dir: roots.a, replayed: false });
    const hidden = store.getTarget(target.id);
    expect(hidden).toMatchObject({ descriptor: target, metadata: { ...metadata, state: "archived" } });
    expect(store.getTarget("second").metadata).toMatchObject({ state: "archived" });
    expect(resultData(await call("remove_project", "4"))).toMatchObject({ removed: true });
    expect(store.getTarget(target.id)).toEqual(hidden);
    expect(store.getSession("session-a")).toEqual(task);
    approve.mockResolvedValueOnce(false);
    expect(errorData(await call("create_project", "5"))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(store.getTarget(target.id)).toEqual(hidden);
    expect(resultData(await call("create_project", "6"))).toMatchObject({ working_dir: roots.a, project_path: roots.a,
      project_key: "local:" + roots.a, device: "local" });
    expect(resultData(await call("remove_project", "3"))).toMatchObject({ removed: true, replayed: true });
    expect(approve).toHaveBeenCalledTimes(4);
    expect(store.getTarget(target.id)).toMatchObject({ descriptor: target, metadata: { ...metadata, state: "active" } });
    expect(store.getTarget("second").metadata).toEqual({ ...metadata, state: "active" });
    expect(store.getTarget("independent")).toEqual(independent);
    expect(store.getSession("session-a")).toEqual(task);
    expect(existsSync(roots.a)).toBe(true);
  });

  it("returns automatic artwork without changing a manual icon and asks the original owner before another project or network lookup", async ({ onTestFinished }) => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "art", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const workspaces = new WorkspaceService();
    onTestFinished(() => workspaces.close());
    const target = store.getTarget("target-b");
    const id = target.descriptor.id;
    const initial = store.upsertTarget(target.descriptor, { projectIcon: "symbol:Rocket" });
    await workspaces.register({ id, root: roots.b, displayName: "Local", trusted: true });
    await workspaces.register({ id: "target-a", root: roots.a, displayName: "Other", trusted: true });
    writeFileSync(join(roots.b, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15"/></svg>');
    writeFileSync(join(roots.a, "package.json"), JSON.stringify({ homepage: "https://example.com" }));
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => false);
    const changes = new HelperProjectChanges({ store, approve, workspaces, run: (_id, task) => task(),
      revoke: () => () => {}, publish: vi.fn(), redact: text => text });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const read = (root: string) => callNested(provider, "get_project_icon", { project_key: "local:" + root }, {
      ...context("session-b", id), localProductScope: true, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "icon-input", runId: "current", attemptId: "attempt" } });
    expect(resultData(await read(roots.b))).toMatchObject({ icon: { source: "favicon.svg", kind: "local", candidate: false,
      image: expect.stringMatching(/^data:image\/png;base64,/u) } });
    expect(approve).not.toHaveBeenCalled();
    expect(store.getTarget(id)).toEqual(initial);
    expect(errorData(await read(roots.a))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    approve.mockResolvedValueOnce(true);
    expect(errorData(await read(roots.a))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledTimes(3);
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: connection.id, tool: "get_project_icon",
      summary: expect.stringContaining("https://example.com") }), expect.anything());
    store.upsertTarget({ ...target.descriptor, trusted: false }, initial.metadata);
    expect(errorData(await read(roots.b))).toMatchObject({ errorCode: "UNTRUSTED_TARGET" });
  });

  it("reads a paired profile and reviews its artwork on the original input with a one-use route-bound proof", async ({ onTestFinished }) => {
    const f = await pairedProjects();
    onTestFinished(() => f.workspaces.close());
    const { provider, args, input, local, approve, remote, invoke, origin, receive } = f;
    const icon = () => callNested(provider, "get_project_icon", args, input);
    expect(resultData(await callNested(provider, "get_project_info", args, input))).toMatchObject({
      project: { ...args, name: "Remote alias", main_directory: remote.roots.b, settings_version: 9, directories: [],
        icon: "symbol:Rocket", notifications_muted: true } });
    expect(f.taskControl).toHaveBeenLastCalledWith(f.connection, "away");
    expect(errorData(await callNested(provider, "get_project_info", { ...args, project_key: "local:" + local.roots.b }, input)))
      .toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(approve).not.toHaveBeenCalled();
    const peek = vi.spyOn(f.workspaces, "capturePreviewAuthority");
    approve.mockResolvedValueOnce(false);
    expect(errorData(await icon())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(peek).not.toHaveBeenCalled();
    approve.mockImplementationOnce(async () => {
      const row = remote.store.getTarget("target-b");
      remote.store.upsertTarget({ ...row.descriptor, displayName: "Rebound" }, row.metadata);
      return true;
    });
    expect(errorData(await icon())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(peek).not.toHaveBeenCalled();
    expect(resultData(await icon())).toMatchObject({ icon: { kind: "local", source: "favicon.svg", image: expect.stringMatching(/^data:image\/png/u) } });
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: f.connection.id, queueId: "owner-input",
      summary: expect.stringContaining(remote.roots.b) }), expect.anything());
    const confirmed = invoke.mock.calls.at(-1)![0];
    const rejected = { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED };
    expect(await receive(confirmed)).toEqual(rejected);
    const prompt = await receive(invoke.mock.calls.at(-2)![0]);
    if (prompt.case !== "artworkPrompt") throw new Error("Missing artwork review");
    const fresh = create(TaskControlPeerProjectActionSchema, { ...confirmed, action: { case: "confirmArtwork", value: prompt.value.token } });
    expect(await receive(fresh, { ...origin, route: new AbortController().signal })).toEqual(rejected);
    expect(await receive(fresh, { ...origin, controllerDeviceId: "other" })).toEqual(rejected);
    expect(await receive(fresh, { serverId: "home", controllerDeviceId: "desktop", signal: origin.signal }))
      .toEqual({ case: "failure", value: TaskControlPeerFailure.PERMISSION_DENIED });
    expect((await receive(fresh)).case).toBe("artwork");
    expect(await receive(fresh)).toEqual(rejected);
    expect(remote.store.getTarget("target-b").metadata).toMatchObject({ projectIcon: "symbol:Rocket" });
  });

  it("stops a paired artwork lookup before an unapproved public origin or a replacement connection", async ({ onTestFinished }) => {
    const f = await pairedProjects();
    onTestFinished(() => f.workspaces.close());
    const args = { ...f.args, project_key: "local:" + f.remote.roots.a };
    const icon = () => callNested(f.provider, "get_project_icon", args, f.input);
    f.approve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(errorData(await icon())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(f.approve).toHaveBeenCalledTimes(2);
    expect(f.approve).toHaveBeenLastCalledWith(expect.objectContaining({ tool: "get_project_icon",
      summary: expect.stringContaining("https://example.com") }), expect.anything());
    expect(f.invoke).toHaveBeenCalledTimes(2);
    f.approve.mockImplementationOnce(async () => {
      f.assertCurrent.mockImplementation(() => { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); });
      return true;
    });
    expect(errorData(await icon())).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(f.invoke).toHaveBeenCalledTimes(3);
    expect(f.taskControl).toHaveBeenCalledTimes(2);
  });

  it("updates a paired project and ordered grants only once, recovering a lost save by status on the original peer", async ({ onTestFinished }) => {
    const f = await pairedProjects();
    onTestFinished(() => f.workspaces.close());
    const { remote: { store, roots }, local, invoke, input, approve, manager, publish, refresh } = f;
    const backend = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
    const id = "target-b", localProject = local.store.getTarget(id);
    const extra = join(roots.base, "project-docs"), other = join(roots.base, "other-docs");
    mkdirSync(extra); mkdirSync(other);
    const change = { name: "Team docs", icon: "text:TD:teal", directories: [{ path: extra, access: "write" }] };
    const write = (request: string, value: unknown, field = "profile") =>
      callNested(f.provider, "update_project_info", { ...f.args, field, value }, { ...input, requestIdentity: request.repeat(64) });
    const read = async () => resultData(await callNested(f.provider, "get_project_info", f.args, input));
    const phases = () => invoke.mock.calls.flatMap(([value]) => value.action.case === "edit" ? [value.action.value.phase.case] : []);
    approve.mockResolvedValueOnce(false);
    expect(errorData(await write("1", change))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await write("1", change))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(phases()).toEqual(["preview"]);
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: f.connection.id, queueId: "owner-input",
      risk: "high", summary: expect.stringContaining(extra) }), expect.anything());
    expect(store.getTarget(id).descriptor.displayName).toBe("Remote alias");
    expect(manager.projectSnapshot(id).records).toHaveLength(0);
    approve.mockImplementationOnce(async () => {
      await manager.add({ workspaceId: id, serverPath: other, access: "read_only" });
      return true;
    });
    expect(errorData(await write("2", change))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getTarget(id).descriptor.displayName).toBe("Remote alias");
    expect(manager.projectSnapshot(id).records.map(row => row.path)).toEqual([other]);
    const originalInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementationOnce(originalInvoke).mockImplementationOnce(async value => {
      expect((await originalInvoke(value)).case).toBe("projectSaved");
      throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    });
    refresh.mockRejectedValueOnce(new Error("Native adapter is offline"));
    expect(errorData(await write("3", change))).toMatchObject({ errorCode: "REMOTE_RESULT_UNKNOWN" });
    const confirmation = invoke.mock.calls.at(-1)![0];
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ summary: expect.stringContaining(other) }), expect.anything());
    expect(manager.projectSnapshot(id).records.map(row => row.path)).toEqual([extra]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(resultData(await write("3", change))).toMatchObject({ saved: true, replayed: true });
    expect(phases().slice(-3)).toEqual(["preview", "confirm", "status"]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledExactlyOnceWith(id, roots.b, "Team docs");
    expect(await f.receive(confirmation)).toMatchObject({ case: "failure" });
    expect(errorData(await write("3", { name: "Unexpected" }))).toMatchObject({ errorCode: "REQUEST_CONFLICT" });
    expect((await read())).toMatchObject({ project: { ...change, notifications_muted: true } });
    expect(resultData(await write("4", false, "notificationsMuted"))).toMatchObject({ saved: true, replayed: false });
    expect(store.projectNotificationsMuted(id)).toBe(false);
    expect(resultData(await write("5", { name: "", icon: null, directories: [] }))).toMatchObject({ saved: true });
    expect((await read())).toMatchObject({ project: { name: null, icon: null, directories: [], notifications_muted: false } });
    expect(local.store.getTarget(id)).toEqual(localProject);
    const receipts = JSON.stringify([local.store.listOperations({ kind: "review_peer_update_project_info" }),
      store.listOperations({ kind: "peer_project_edit" })], (_key, value) => typeof value === "bigint" ? String(value) : value);
    expect(receipts).not.toContain("Team docs");
    expect(receipts).not.toContain("project-docs");
  });

  it("allocates only on the paired computer, reviews grants separately and restores the original profile without a duplicate", async ({ onTestFinished }) => {
    const f = await pairedProjects();
    onTestFinished(() => f.workspaces.close());
    const { remote: { store, roots }, local, invoke, input, approve, manager } = f;
    const backend = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
    const createOnPeer = (request: string, value: Record<string, unknown> = {}) => callNested(f.provider, "create_project",
      { device: "away", ...value }, { ...input, requestIdentity: request.repeat(64) });
    const extra = join(roots.base, "more"), collision = join(roots.base, "Delivery"), path = collision + "-2";
    mkdirSync(extra); mkdirSync(collision);
    const draft = { name: "Delivery", icon: "text:DE:teal", directories: [{ path: extra }] };
    const before = store.listTargets().length;
    approve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(errorData(await createOnPeer("1", draft))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls[0]![0].summary).toContain(path);
    expect(approve.mock.calls[1]![0]).toMatchObject({ risk: "high", summary: expect.stringContaining(extra) });
    expect(existsSync(path)).toBe(false);
    expect(store.listTargets()).toHaveLength(before);
    approve.mockImplementationOnce(async () => { mkdirSync(path); return true; });
    expect(errorData(await createOnPeer("2", { name: "Delivery" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(existsSync(path)).toBe(true);
    expect(existsSync(collision + "-3")).toBe(false);
    const choice = { ...draft, working_dir: path };
    expect(resultData(await createOnPeer("3", choice))).toMatchObject({ approved: true, device: "away",
      project_key: "local:" + path, project_path: path, working_dir: path, replayed: false });
    expect(store.listTargets()).toHaveLength(before + 1);
    expect(existsSync(join(local.roots.base, "Delivery"))).toBe(false);
    const target = store.listTargets().find(row => row.descriptor.workspaceRoot === path)!;
    expect(target).toMatchObject({ descriptor: { backendId: backend.id, trusted: false }, metadata: { projectIcon: draft.icon } });
    expect(manager.projectSnapshot(target.descriptor.id).records).toMatchObject([{ path: extra, access: "read_write" }]);
    expect(resultData(await createOnPeer("3", choice))).toMatchObject({ project_path: path, replayed: true });
    const last = invoke.mock.calls.at(-1)![0].action;
    expect(last).toMatchObject({ case: "registration", value: { phase: { case: "status" } } });
    expect(errorData(await createOnPeer("3", { ...choice, name: "Other" }))).toMatchObject({ errorCode: "REQUEST_CONFLICT" });
    store.upsertTarget(target.descriptor, { ...target.metadata as object, state: "archived" });
    expect(resultData(await createOnPeer("4", { working_dir: path, name: "Restored", directories: [] })))
      .toMatchObject({ project_path: path, replayed: false });
    expect(store.listTargets()).toHaveLength(before + 1);
    expect(store.getTarget(target.descriptor.id)).toMatchObject({ descriptor: { displayName: "Restored", trusted: false },
      metadata: { state: "active", projectIcon: draft.icon } });
    expect(manager.projectSnapshot(target.descriptor.id).records).toEqual([]);
    expect(resultData(await createOnPeer("5", { working_dir: path }))).toMatchObject({ project_path: path });
    expect(store.getTarget(target.descriptor.id).descriptor.displayName).toBe("Restored");
  });

  it("clones on the approved peer once and keeps a lost registration reply separate from a cancelled download", { timeout: 25_000 }, async ({ onTestFinished }) => {
    const f = await pairedProjects();
    onTestFinished(() => f.workspaces.close());
    const { remote: { store, roots }, invoke, input, approve } = f;
    let hold = false;
    const origin = await serveProjectGit(roots.base, () => hold);
    onTestFinished(() => origin.close());
    const call = (request: string, args: Record<string, unknown> = {}) => callNested(f.provider, "create_project",
      { device: "away", repository_url: origin.url, ...args }, { ...input, requestIdentity: request.repeat(64) });
    for (const repository_url of ["file:///tmp", "https://guest:pass@example.org/source"]) {
      expect(errorData(await call("1", { repository_url }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(approve).not.toHaveBeenCalled();
    const path = join(roots.base, "example");
    const originalInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementationOnce(originalInvoke).mockImplementationOnce(async value => {
      expect((await originalInvoke(value)).case).toBe("registeredProject");
      throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    });
    expect(errorData(await call("2"))).toMatchObject({ errorCode: "REMOTE_RESULT_UNKNOWN" });
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: f.connection.id,
      risk: "high", summary: expect.stringContaining(origin.url) }), expect.anything());
    expect(approve.mock.calls[0]![0].summary).toContain(path);
    expect(readFileSync(join(path, "version.txt"), "utf8")).toBe("second");
    const count = origin.requests.length;
    expect(count).toBeGreaterThan(1);
    expect(resultData(await call("2"))).toMatchObject({ device: "away", project_path: path, replayed: true });
    expect(origin.requests).toHaveLength(count);
    expect(existsSync(join(f.local.roots.base, "example"))).toBe(false);
    expect(store.listTargets().filter(row => row.descriptor.workspaceRoot === path)).toMatchObject([{ descriptor: { trusted: false } }]);
    const operations = store.listOperations({ kind: "peer_project_register" });
    expect(operations).toHaveLength(1);
    expect(JSON.stringify(operations.map(row => [row.body, row.response]))).not.toContain(origin.url);
    hold = true;
    const interrupted = call("3", { name: "Interrupted" });
    await vi.waitFor(() => expect(origin.requests.length).toBeGreaterThan(count), { timeout: 8_000 });
    f.assertCurrent.mockImplementation(() => { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); });
    expect((await interrupted).isError).toBe(true);
    expect(store.listTargets().some(row => row.descriptor.displayName === "Interrupted")).toBe(false);
    expect(store.listOperations({ kind: "peer_project_register" }).map(row => row.status).sort()).toEqual(["completed", "failed"]);
  });

  it("binds an SSH project profile and its automatic artwork to the encoded Host, remote path and original task", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "ssh-owner", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const path = "/srv/Docs: v2", hostId = "build:team/02", key = "remote:" + encodeURIComponent(hostId) + ":" + path;
    const binding = { kind: "ssh", hostTargetId: "target-a", hostId, workspaceRoot: path } as const;
    const target = { ...store.getTarget("target-b").descriptor, id: "ssh-target", displayName: "Docs: v2", remoteWorkspace: binding,
      workspaceRoot: join(roots.base, "private-fallback") };
    const original = store.upsertTarget(target, { projectIcon: "symbol:Rocket", workspaceId: "ssh-workspace" });
    const preview = vi.fn(async (file: string) => {
      if (file !== "favicon.svg") throw new Error("Missing");
      return { entry: { path: file }, text: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15"/></svg>' };
    });
    const workspaces = { listRegistrations: () => [{ id: "ssh-workspace", trusted: true, remote: { binding } }],
      capturePreviewAuthority: vi.fn(async () => ({ identity: "ssh-original", assertCurrent: vi.fn(), preview })) } as unknown as WorkspaceService;
    let revision = 2n;
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const publish = vi.fn(), ssh = { publish: vi.fn(), hostRevision: vi.fn(() => revision) };
    const manager = new ExtraDirectoryManager(store);
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(), revoke: () => () => {},
      directories: { manager, refresh: vi.fn() }, ssh, publish, workspaces, redact: text => text });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "ssh-input", runId: "current", attemptId: "attempt" }, effectIdentity: "a".repeat(64) };
    const read = (project_key = key) => callNested(provider, "get_project_info", { project_key }, input);
    const write = (request: string, value: unknown, field = "profile") =>
      callNested(provider, "update_project_info", { project_key: key, field, value }, { ...input, requestIdentity: request.repeat(64) });
    const icon = () => callNested(provider, "get_project_icon", { project_key: key }, input);
    const info = resultData(await read());
    expect(info).toMatchObject({ project: { project_key: key, device: "local", main_directory: path, name: null,
      directories: [], directories_supported: false, icon: "symbol:Rocket", notifications_muted: false } });
    expect(JSON.stringify(info)).not.toContain("private-fallback");
    expect(ssh.hostRevision).toHaveBeenLastCalledWith("target-a", hostId);
    expect(errorData(await callNested(provider, "update_project_info", { project_key: key, field: "name", value: "No" },
      { ...input, ...context(), requestIdentity: "0".repeat(64) }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    for (const bad of ["remote:bad%:/", "remote:build:team:/srv", "remote:build%3Ateam%2F02:/srv/../srv/Docs: v2",
      "remote:another:" + path, "local:" + target.workspaceRoot]) expect(errorData(await read(bad))).toBeDefined();
    expect(errorData(await write("1", { name: "No", directories: [{ path: roots.b, access: "write" }] })))
      .toMatchObject({ errorCode: "UNSUPPORTED_CAPABILITY" });
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    expect(errorData(await icon())).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(preview).not.toHaveBeenCalled();
    expect(resultData(await icon())).toMatchObject({ icon: { kind: "local", source: "favicon.svg", image: expect.stringMatching(/^data:image\/png/u) } });
    expect(workspaces.capturePreviewAuthority).toHaveBeenCalledWith("ssh-workspace", expect.any(AbortSignal));
    approve.mockImplementationOnce(async () => { revision++; return true; });
    expect(errorData(await write("2", { name: "Stale" }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getTarget(target.id)).toEqual(original);
    const profile = { name: "Imported", icon: "text:IM" };
    expect(resultData(await write("3", profile))).toMatchObject({ saved: true, replayed: false });
    expect(resultData(await write("3", profile))).toMatchObject({ replayed: true });
    expect(ssh.publish).toHaveBeenCalledOnce();
    expect(ssh.publish).toHaveBeenCalledWith(original, store.getTarget(target.id), false);
    expect(publish).not.toHaveBeenCalled();
    expect(resultData(await write("4", true, "notificationsMuted"))).toMatchObject({ saved: true });
    expect(resultData(await read())).toMatchObject({ project: { ...profile, notifications_muted: true } });
    expect(resultData(await write("5", "", "name"))).toMatchObject({ saved: true });
    expect(store.getTarget(target.id).descriptor).toEqual(target);
    for (const [request] of approve.mock.calls) {
      expect(request).toMatchObject({ connectionId: connection.id, queueId: "ssh-input", summary: expect.stringContaining(path) });
      expect(request.summary).toContain(hostId);
      expect(request.summary).not.toContain("private-fallback");
    }
    store.upsertTarget({ ...target, id: "duplicate", remoteWorkspace: { ...binding, hostTargetId: "target-b" } });
    expect(errorData(await read())).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(errorData(await write("6", "Wrong", "name"))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  });

  it("approves SSH project roots before the first Host probe and rechecks the exact authority before committing the profile", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "ssh-dirs", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const backend = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
    const remoteWorkspace = { kind: "ssh", hostTargetId: "target-a", hostId: "host", workspaceRoot: "/project" } as const;
    const target = { ...store.getTarget("target-b").descriptor, id: "ssh-target", displayName: "Original", remoteWorkspace };
    store.upsertTarget(target, { workspaceId: "ssh-project" });
    const key = "remote:host:/project";
    let revision = 2n;
    const refresh = vi.fn(), realpath = vi.fn(async (path: string) => path);
    const files = vi.fn(async () => ({ files: { realpath, stat: async () => ({ kind: "directory" }) },
      assertCurrent: vi.fn() } as unknown as RemoteFileAuthority));
    const manager = new ExtraDirectoryManager(store, new SshProjectDirectories(store, { get: () => ({
      id: "host", revision, targetId: "target-a", ownerId: "owner", user: "person", port: 22, hostname: "build", source: "manual",
      autoConnect: false, autoConnectRevision: 1n, authenticationMode: "system_agent", createdAt: 1, updatedAt: 2,
      trust: { algorithm: "test", fingerprint: "key", pinnedAt: 1 }, status: { state: "ready", changedAt: 1 }
    }) }, { files }));
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(), revoke: () => () => {},
      directories: { manager, refresh }, ssh: { publish: vi.fn(), hostRevision: () => revision }, publish: vi.fn(), redact: text => text });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "ssh-input", runId: "current", attemptId: "attempt" }, effectIdentity: "b".repeat(64) };
    const read = async () => resultData(await callNested(provider, "get_project_info", { project_key: key }, input));
    const directories = [{ path: "/opt/A", access: "write" }, { path: "/opt/a", access: "write" }];
    const write = (request: string, rows = directories) => callNested(provider, "update_project_info",
      { project_key: key, field: "profile", value: { name: "Project A", directories: rows } }, { ...input, requestIdentity: request.repeat(64) });
    expect(await read()).toMatchObject({ project: { name: "Original", directories: [], directories_supported: true } });
    expect(errorData(await write("1", [{ path: "/project/child", access: "write" }]))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    expect(errorData(await write("2"))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(files).not.toHaveBeenCalled();
    expect(approve.mock.calls[0]?.[0]).toMatchObject({ connectionId: connection.id, risk: "high", summary: expect.stringContaining("/opt/a") });
    realpath.mockImplementationOnce(async path => { revision++; return path; });
    expect(errorData(await write("3"))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(await read()).toMatchObject({ project: { name: "Original", directories: [] } });
    expect(resultData(await write("4"))).toMatchObject({ saved: true, replayed: false });
    expect(resultData(await write("4"))).toMatchObject({ saved: true, replayed: true });
    expect(refresh).toHaveBeenCalledOnce();
    expect(await read()).toMatchObject({ project: { name: "Project A", directories } });
    expect(files).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledWith(remoteWorkspace, expect.any(AbortSignal));
    expect(resultData(await write("5", []))).toMatchObject({ saved: true });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(manager.list()).toEqual([]);
  });

  it("reads and edits a reviewed local profile atomically and preserves existing roots, task choices and workbench grants", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "profile", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const backend = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
    const manager = new ExtraDirectoryManager(store);
    const target = store.getTarget("target-b");
    const task = store.getSession("session-b");
    const id = target.descriptor.id;
    const key = "local:" + roots.b;
    const path = join(roots.base, "new-root");
    const old = join(roots.base, "first");
    const separate = join(roots.base, "workbench");
    for (const root of [path, old, separate]) mkdirSync(root);
    manager.replaceWorkbenchGrant({ targetId: id, revision: 1n, directories: [{ path: separate, addedAt: NOW }], current: () => true });
    const initial = await manager.add({ workspaceId: id, serverPath: old, access: "read_only" });
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const refresh = vi.fn(async (_id: string) => {});
    const publish = vi.fn(), acceptProjectProfile = vi.fn();
    const changes = new HelperProjectChanges({ store, approve, run: (_id, task) => task(), revoke: () => () => {},
      directories: { manager, refresh }, publish, redact: text => text.replace(/sensitive/gu, "[redacted]") });
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => changes });
    const input = { ...context("session-b", id), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "profile-input", runId: "current", attemptId: "attempt" }, acceptProjectProfile, effectIdentity: "a".repeat(64) };
    const read = (project_key = key) => callNested(provider, "get_project_info", { project_key }, input);
    const write = (request: string, value: unknown, field = "profile", extra = {}) => callNested(provider, "update_project_info",
      { project_key: key, field, value, ...extra }, { ...input, requestIdentity: request.repeat(64) });
    const original = { path: old, access: "read" };
    const added = { path, access: "write" };
    const profile = { name: "Delivery", icon: "symbol:Rocket:blue", directories: [added, original] };
    expect(resultData(await read())).toMatchObject({ project: { project_key: key, device: "local", main_directory: roots.b,
      settings_version: 9, name: null, icon: null, notifications_muted: false, directories_supported: true, directories: [original] } });
    expect(errorData(await read("local:" + path))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    for (const bad of [{}, { name: "sensitive" }, { icon: "text:abc" }, { name: "x", trusted: false },
      { directories: [{ ...added, access: "read" }] }, { directories: [{ ...original, access: "write" }] }, { directories: [added, added] },
      { directories: [{ ...added, path: roots.b }] }, { directories: Array(11).fill(added) }, { directories: [{ ...added, nickname: "extra" }] }]) {
      expect(errorData(await write("1", bad))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await write("1", "true", "notificationsMuted"))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await write("1", profile, "profile", { device: "" }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await write("1", profile, "profile", { device: "foreign" }))).toMatchObject({ errorCode: "REMOTE_UNSUPPORTED" });
    expect(store.getTarget(id)).toEqual(target);
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    expect(errorData(await write("2", profile))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await write("2", profile))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledOnce();
    expect(store.getTarget(id)).toEqual(target);
    expect(manager.projectSnapshot(id).records).toEqual([initial]);
    expect(resultData(await write("3", profile))).toMatchObject({ saved: true, replayed: false });
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: connection.id, risk: "high",
      summary: expect.stringContaining(path), tool: "update_project_info" }), expect.any(AbortSignal));
    expect(acceptProjectProfile).toHaveBeenCalledExactlyOnceWith(store.getTarget(id).revision, "Delivery", { projectIcon: profile.icon });
    expect(publish).toHaveBeenCalledExactlyOnceWith(id, roots.b, "Delivery");
    expect(resultData(await write("3", profile))).toMatchObject({ saved: true, replayed: true });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(id);
    expect(manager.resolveSelection(id, [initial.id])).toEqual([initial]);
    expect(resultData(await read())).toMatchObject({ project: { ...profile, notifications_muted: false } });
    const saved = new ExtraDirectoryManager(store).projectSnapshot(id).records;
    expect(saved.map(row => row.path)).toEqual([path, old]);
    expect(resultData(await write("4", { directories: [original, added] }))).toMatchObject({ saved: true });
    expect(manager.projectSnapshot(id).records).toEqual([initial, saved[0]]);
    expect(resultData(await write("5", true, "notificationsMuted"))).toMatchObject({ saved: true });
    expect(resultData(await read())).toMatchObject({ project: { ...profile, notifications_muted: true, directories: [original, added] } });
    expect(resultData(await write("6", { name: "", icon: null }))).toMatchObject({ saved: true });
    expect(resultData(await read())).toMatchObject({ project: { name: null, icon: null, directories: [original, added] } });
    refresh.mockRejectedValueOnce(new Error("backend offline"));
    expect(resultData(await write("7", { directories: [] }))).toMatchObject({ saved: true, runtime_refresh_pending: true });
    expect(manager.projectSnapshot(id).records).toEqual([]);
    expect(manager.listForTarget(id).map(row => row.path)).toEqual([separate]);
    expect(resultData(await write("7", { directories: [] }))).toEqual({ saved: true, operation_id: "helper-update-project-info-" + "7".repeat(64), replayed: true });
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(store.getSession("session-b")).toEqual(task);
    approve.mockImplementationOnce(async () => { await manager.add({ workspaceId: id, serverPath: old, access: "read_only" }); return true; });
    expect(errorData(await write("8", { ...profile, directories: [added] }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getTarget(id).descriptor).toEqual(target.descriptor);
    const unsafe = join(roots.base, "unsafe");
    symlinkSync(path, unsafe, "junction");
    expect(errorData(await write("9", { name: "No", directories: [{ path: unsafe, access: "write" }] }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(store.getTarget(id).descriptor).toEqual(target.descriptor);
    expect(manager.projectSnapshot(id).records.map(row => row.path)).toEqual([old]);
  });

  it("renames only the reviewed local project and never moves, reveals, or retargets its tasks", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const original = store.getTarget("target-a").descriptor;
    const metadata = { workspaceId: "added-workspace", state: "archived", pinned: true, archivedAt: NOW - 1 };
    store.upsertTarget(original, metadata);
    const task = store.getSession("session-a");
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const publish = vi.fn(), detach = vi.fn(), authorize = vi.fn();
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: authorize }) };
    let revokeOwner: (() => void) | undefined;
    const rename = new HelperProjectChanges({ store, approve, run: (_id, task) => task(), revoke: (_id, close) => {
      revokeOwner = close;
      return detach;
    },
      publish, redact: text => text });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, projectChanges: () => rename });
    const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, requestIdentity: "1".repeat(64), effectIdentity: "a".repeat(64) };
    const call = (args = {}, caller: BridgeToolCallContext = input) =>
      callNested(provider, "rename_project", { working_dir: roots.a, name: "  Blue project  ", ...args }, caller);
    expect(errorData(await call({}, { ...input, ...context() }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    for (const bad of [{ device: "peer" }, { name: null }, { name: "x".repeat(81) }, { name: "a\nb" }, { working_dir: "b" }]) {
      expect(errorData(await call(bad))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await call({ working_dir: join(roots.a, "child") }))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(errorData(await call({}, { ...input, assertNativeRoot: undefined }))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(approve).not.toHaveBeenCalled();
    expect(resultData(await call())).toMatchObject({ working_dir: roots.a, alias: "Blue project", approved: true, replayed: false });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ connectionId: connection.id, tool: "rename_project",
      summary: expect.stringContaining(roots.a) }), expect.any(AbortSignal));
    expect(resultData(await call())).toMatchObject({ alias: "Blue project", replayed: true });
    expect(approve).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledExactlyOnceWith(metadata.workspaceId, roots.a, "Blue project");
    expect(store.getTarget(original.id)).toMatchObject({ descriptor: { ...original, displayName: "Blue project" }, metadata });
    expect(store.getSession("session-a")).toEqual(task);
    expect(existsSync(roots.a)).toBe(true);
    const next = (id: string) => ({ ...input, requestIdentity: id.repeat(64) });
    approve.mockResolvedValueOnce(false);
    expect(errorData(await call({ name: "" }, next("2")))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await call({ name: "" }, next("2")))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(resultData(await call({ name: "" }, next("3")))).toMatchObject({ alias: null });
    expect(store.getTarget(original.id).descriptor.displayName).toBe(basename(roots.a));
    approve.mockImplementationOnce(async () => {
      store.upsertTarget(original, metadata);
      store.upsertTarget({ ...original, displayName: basename(roots.a) }, metadata);
      return true;
    });
    expect(errorData(await call({}, next("4")))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    const previous = store.getTarget(original.id);
    approve.mockImplementationOnce(async () => { revokeOwner!(); return true; });
    await expect(call({}, next("6"))).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getTarget(original.id)).toEqual(previous);
    expect(store.findOperation("helper-rename-project-" + "6".repeat(64))).toBeUndefined();
    store.upsertTarget({ ...original, id: "unrelated" });
    expect(errorData(await call({}, next("5")))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(store.getTarget(original.id).metadata).toEqual(metadata);
    expect(store.getTarget("unrelated").descriptor).toEqual({ ...original, id: "unrelated" });
  });

  it("pages only registered ordinary projects, including empty and missing folders, for the current owner", async () => {
    const { store, hostState, roots } = fixture(undefined, undefined, "pi");
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" } };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost,
      localModels: () => ({ choices: [], captureDirect: () => vi.fn() }) });
    const list = (args: Record<string, unknown> = {}) => callNested(provider, "list_projects", args, owner);
    const target = store.getTarget("target-b").descriptor;
    store.upsertTarget({ ...target, id: "target-alias", backendId: "backend-b" }, { workspaceId: target.id });
    store.upsertTarget({ ...target, id: "hidden", displayName: "Hidden", workspaceRoot: join(roots.base, "missing") }, { state: "archived" });
    for (const [index, kind] of ["partner_home", "personal_development", "extension_task", "partner_group_ro"].entries()) {
      store.upsertTarget({ ...target, id: "private-" + index, workspaceRoot: join(roots.base, "private-" + index) }, { kind });
    }
    store.upsertTarget({ ...target, id: "managed", managed: true, workspaceRoot: join(roots.base, "dialogue") });
    store.upsertTarget({ ...target, id: "extension-team-target-worker", workspaceRoot: join(roots.base, "worker") });
    const expected = expect.objectContaining({ working_dir: roots.b, project_path: roots.b, exists: true, hidden: false, trusted: true });
    const all = resultData(await list()) as { projects: { working_dir: string }[] };
    expect(all).toMatchObject({ device: "local", total: 5, next_offset: null,
      projects_root: { path: roots.base, source: "inferred", exists: true },
      projects: expect.arrayContaining([expected, expect.objectContaining({ alias: "Hidden", hidden: true, exists: false }),
        expect.objectContaining({ working_dir: roots.u, trusted: false })]) });
    expect(resultData(await list({ limit: 1, offset: 1 }))).toMatchObject({ total: 5, next_offset: 2, projects: [all.projects[1]] });
    expect(resultData(await list({ include_hidden: false }))).toMatchObject({ total: 4, next_offset: null });
    expect(resultData(await list({ offset: 5 }))).toMatchObject({ projects: [], next_offset: null });
    for (const args of [{ limit: 501 }, { offset: -1 }, { path: roots.base }, { include_hidden: "yes" }]) {
      expect(errorData(await list(args))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(true);
    expect((await list()).isError).toBe(true);
  });

  it("indexes only selectable routes on the task computer and keeps its default independent of the page", () => {
    const { store } = fixture(undefined, undefined, "pi");
    const routes = Array.from({ length: 60 }, (_, i) => ({ backendId: "backend-a", providerId: "provider-a", modelId: `model-${i}` }));
    const choices = routes.map(({ backendId, providerId, modelId }) => ({
      select: { agent_kind: backendId, provider_id: providerId, model: modelId, provider_device_id: "local" },
      name: modelId, source: "Provider A"
    }));
    const catalog = { choices: [{ name: "Review", source: "Group", select: { model_group: "reviews" }, sources: 2 }, ...choices],
      groups: new Map([["reviews", { kind: "custom" as const, strategy: "ordered",
        routes: [{ ...routes[0]!, providerId: "private-provider" }, ...routes] }]]), captureDirect: () => vi.fn() };
    const facts = { defaultModel: () => ({ ...routes[59]!, effort: "", fastMode: false }), peekUsage: vi.fn() };
    const request = create(TaskControlPeerModelQuerySchema, { includeDirectory: true });
    const page = peerModelPage(store, catalog, facts, request);
    expect(validModelPage(request, page)).toBe(true);
    expect(page.members).toHaveLength(48);
    expect(page.choices[0]).toMatchObject({ membersIncomplete: true, memberIndices: expect.arrayContaining([0, 47]) });
    expect(JSON.stringify(page)).not.toContain("private-provider");
    const hidden = create(TaskControlPeerModelQuerySchema, { includeDirectory: true, query: "private-provider" });
    expect(peerModelPage(store, catalog, facts, hidden).total).toBe(0);
    const compact = remoteModelDirectory("other", request, page);
    expect(compact).toMatchObject({ total: 61, next_offset: 16, pools: {}, activity: { scope: "unavailable", incomplete: true },
      defaults: { app: { device: "other", provider_device_id: "local", model: "model-59" }, task: null } });
    if (!("members" in compact)) throw new Error("Missing member directory");
    const [group, direct] = compact.choices;
    if (!direct || !("member" in direct) || !direct.member) throw new Error("Missing direct member");
    const first = direct.member;
    if (!group || !("members" in group)) throw new Error("Missing group members");
    expect(group.members?.[0]).toEqual({ member: first });
    expect(compact.members[first]).toMatchObject({ agent: "pi", model: "model-0", pools: [], quota_unknown: "no_current_snapshot" });
    expect(Object.values(compact.sources)).toMatchObject([{ device: "other", provider_id: "provider-a", name: "Provider A" }]);
    const full = remoteModelDirectory("other", request, page, false);
    expect(full).toMatchObject({ device: "other", provider_device_id: "local", locations: [{ provider_device_id: "local" }] });
    for (const result of [full, compact]) expect(JSON.stringify(result)).not.toMatch(/execution_device_id|agent_device_id/u);
    expect(full).toMatchObject({ custom_routes: [{ id: "reviews", incomplete: true }],
      pi: expect.arrayContaining([expect.objectContaining({ id: "model-0", providers: [{ id: "provider-a", name: "Provider A" }] })]) });
    const search = create(TaskControlPeerModelQuerySchema, { includeDirectory: true, query: "model-59" });
    const hit = peerModelPage(store, catalog, facts, search);
    expect(validModelPage(search, hit)).toBe(true);
    expect(hit.members[0]?.route).toMatchObject(routes[59]!);
    expect(hit.choices[1]?.appDefault).toBe(true);
    const choicesOnly = create(TaskControlPeerModelQuerySchema);
    const options = peerModelPage(store, catalog, facts, choicesOnly);
    expect(validModelPage(choicesOnly, options)).toBe(true);
    expect(options.members).toEqual([]);
    expect(options.appDefault).toBeUndefined();
    expect(validModelPage(choicesOnly, page)).toBe(false);
    expect(facts.peekUsage).not.toHaveBeenCalled();
    page.choices[0]!.memberIndices.push(48);
    expect(validModelPage(request, page)).toBe(false);
    page.choices[0]!.memberIndices.pop();
    page.members[0]!.source = "private@example.test";
    expect(validModelPage(request, page)).toBe(false);
  });

  it("lists available models from the current input with paged groups, safe quotas, defaults and only visible metered replies", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    store.upsertTarget({ ...store.getTarget("target-b").descriptor, managed: true });
    const route = { backendId: "backend-a", providerId: "provider-a", modelId: "model-a" };
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" } };
    const authority = vi.fn();
    const host = { ...hostState, captureOwnerInputConnection: vi.fn(() => ({ connection: { deviceId: "desktop" }, assertCurrent: authority })) };
    const choice = (model: string) => ({ select: { agent_kind: "backend-a", provider_id: "provider-a", model, provider_device_id: "local" as const },
      name: model, source: "Provider A" });
    const options = { choices: [{ name: "Review", source: "Model group", select: { model_group: "reviews" }, sources: 1 },
      choice("model-a"), ...Array.from({ length: 19 }, (_, i) => choice(`extra-${i}`))],
      groups: new Map([["reviews", { kind: "custom" as const, strategy: "ordered",
        routes: [route, { ...route, providerId: "private@example.test" }] }]]), captureDirect: () => vi.fn() };
    const localModels = vi.fn(() => options);
    const peekUsage = vi.fn(() => ({ providerId: "provider-a", observedAt: NOW - 1_000, planType: "private-plan",
      primaryWindow: { usedPercent: 14, resetAt: NOW + 100_000 }, secondaryWindow: { usedPercent: 92, resetAt: NOW - 1 } }));
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost, localModels, now: () => NOW,
      modelFacts: { peekUsage, defaultModel: () => ({ ...route, effort: "medium", fastMode: false }) } });
    const list = (args: Record<string, unknown>, caller: BridgeToolCallContext = owner) =>
      callNested(provider, "list_available_models", args, caller);
    for (const args of [{ query: " " }, { overview: "yes" }, { days: 13 }, { agent: "bad" }, { offset: 1.5 },
      { execution_device_id: "local" }, { agent_device_id: "local" },
      { device: "local", execution_device_id: "elsewhere" }, { provider_device_id: "local", agent_device_id: "elsewhere" }]) {
      expect(errorData(await list(args))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    expect(errorData(await list({ provider_device_id: "elsewhere" }))).toMatchObject({ errorCode: "CAPABILITY_NOT_AVAILABLE" });
    expect(errorData(await list({}, context()))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(localModels).not.toHaveBeenCalled();
    const detail = resultData(await provider.callTool("list_tools", { key: "models.available" }, undefined, owner));
    expect(detail).toMatchObject({ control: { operations: [{ name: "list_available_models" }] } });
    const operation = resultData(await callNested(provider, "get_capabilities",
      { scope: "control", key: "models.available", operation: "list_available_models" }, owner));
    expect(operation).toMatchObject({ control: { operations: [{ inputSchema: { properties: {
      device: { type: "string" }, provider_device_id: { type: "string" }
    } } }] } });
    expect(JSON.stringify(operation)).not.toMatch(/execution_device_id|agent_device_id/u);
    const full = resultData(await list({ agent: "pi", device: "local" }));
    expect(JSON.stringify(full)).not.toMatch(/execution_device_id|agent_device_id/u);
    expect(full).toMatchObject({ total: 21, custom_routes: [{ id: "reviews", models: ["model-a"], incomplete: true }],
      pi: expect.arrayContaining([expect.objectContaining({ id: "model-a" })]) });
    expect(full).not.toHaveProperty("activity");
    expect(peekUsage).not.toHaveBeenCalled();
    const usage = vi.spyOn(store, "listRunModelActivity").mockReturnValue([
      { sessionId: "session-b", at: NOW - 20, automated: true, routes: [route], incomplete: false },
      { sessionId: "session-a", at: NOW - 80, automated: false, routes: [{ ...route, modelGroupId: "reviews" }], incomplete: false }
    ]);
    const query = resultData(await list({ agent: "pi", provider_device_id: "local", query: "MODEL-A", scenario: "project", days: 30 }));
    expect(query).toMatchObject({ choices: [{ kind: "custom", select: { model_group: "reviews" }, members: [{ member: expect.any(String) }] },
      { kind: "direct", select: choice("model-a").select }], defaults: { app: choice("model-a").select, task: choice("model-a").select },
      activity: { samples: 1, frequent: [{ count: 1, model_group: "reviews", last_at: NOW - 80, origin: "unknown" }] } });
    expect(usage).toHaveBeenLastCalledWith("orchestrator", NOW - 30 * 86_400_000, NOW);
    expect(peekUsage).toHaveBeenCalledExactlyOnceWith("backend-a", "provider-a");
    expect(JSON.stringify(query)).toContain('"used_percent":14');
    expect(JSON.stringify(query)).not.toMatch(/private|@|session-a|session-b|"used_percent":92/u);
    const page = resultData(await list({ overview: true })) as { choices: object[]; next_offset: number };
    expect(page).toMatchObject({ next_offset: 16, activity: { samples: 2, days: 7 } });
    const rest = resultData(await list({ offset: page.next_offset })) as { choices: object[] };
    expect([...page.choices, ...rest.choices]).toHaveLength(21);
    expect(rest).not.toHaveProperty("next_offset");
    expect(resultData(await list({ agent: "codex", query: "model" }))).toMatchObject({ choices: [], total: 0 });
    peekUsage.mockClear();
    usage.mockClear();
    localModels.mockImplementationOnce(() => { authority.mockImplementation(() => { throw new Error("revoked"); }); return options; });
    expect(errorData(await list({ overview: true }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(peekUsage).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
  });

  it("pins a paired provider to the original input, project and peer revision without sharing local quotas", async () => {
    const { store, hostState } = fixture(undefined, undefined, "pi");
    const backend = { ...store.getBackend("backend-b").descriptor, id: "hosted-office" };
    const model = { providerId: "provider", modelId: "selected", displayName: "Selected", thinkingLevels: ["high"],
      api: "openai-responses", contextWindow: 8192, maxOutputTokens: 4096, supportsImages: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    store.upsertBackend({ ...backend, adapterKind: "hosted", models: [model] });
    const connection = store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
    const owner = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "original", runId: "current", attemptId: "attempt" } };
    const entry = { backendId: backend.id, available: true, source: { backendId: "worker", controllerDeviceId: "desktop", targetDeviceId: "office" },
      name: "Office private@example.com", catalog: { nodeId: "office-node", nativeAdapterKind: "pi",
        providers: [{ providerId: "provider", displayName: "Paired" }] } };
    let revision = 1, live = true;
    const hosted = {
      groupCatalog: () => [entry, { ...entry, received: {}, source: { ...entry.source, targetDeviceId: "share" } },
        { ...entry, source: { ...entry.source, controllerDeviceId: "another", targetDeviceId: "hidden" } }],
      modelAvailable: () => true,
      captureCardModelTarget: () => {
        const held = revision;
        return () => { if (held !== revision) throw new Error("Old grant."); };
      }
    } as unknown as HostedAgentSources;
    const captureBinding = vi.fn(() => ({ identity: { relationId: "peer", relationRevision: revision } }));
    const routing = { hosted, peers: { captureBinding } as unknown as DevicePeerOwner };
    const host = { ...hostState, listSelectableTaskModels: () => [model],
      captureOwnerInputConnection: () => ({ connection, assertCurrent: () => { if (!live) throw new Error("Input retired."); } }) };
    const pairedModels = (id: string, device: string) => pairedHelperModels({ store, hostedAgentSources: hosted }, host, routing, id, device);
    const source = new TaskModelComputers(store, () => routing, pairedModels);
    const peekUsage = vi.fn();
    const taskHost = { ...host, taskModelComputers: source, ownsLocalTaskRuntime: (session: SessionDescriptor) =>
      live && session.backendId === backend.id && session.targetId === "target-b" && session.binding.generation === 7 };
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => taskHost as unknown as SessionHost, now: () => NOW,
      localModels: () => ({ choices: [], captureDirect: () => vi.fn() }), pairedModels, pairedLocations: id => pairedHelperLocations(routing, id),
      modelFacts: { peekUsage, defaultModel: () => undefined } });
    const list = (args: Record<string, unknown>) => callNested(provider, "list_available_models", args, owner);
    const select = { provider_id: "provider", agent_kind: backend.id, model: "selected", provider_device_id: "office" };
    const directory = resultData(await list({ provider_device_id: "office" }));
    expect(JSON.stringify(directory)).not.toMatch(/execution_device_id|agent_device_id/u);
    expect(directory).toMatchObject({ device: "local", provider_device_id: "office", locations: [
      { provider_device_id: "local" }, { provider_device_id: "office" }], choices: [{ select }], pi: [{ id: "selected" }] });
    expect(JSON.stringify(directory)).not.toMatch(/private@|hidden|office-node|authKeyDigest|relationRevision/);
    expect(resultData(await list({ provider_device_id: "office", query: "selected", agent: "pi" }))).toMatchObject({
      locations: ["local", "office"], choices: [{ select }], activity: { incomplete: true }, pools: {} });
    expect(peekUsage).not.toHaveBeenCalled();
    expect(resultData(await provider.callTool("list_tools", { name: "send_to_session", provider_device_id: "office" }, undefined, owner)))
      .toMatchObject({ tool: { create_options: { provider_device_id: "office", choices: [{ select }] } } });
    expect(captureBinding).toHaveBeenCalledWith("desktop", "office", ["native_agents"]);
    expect(pairedModels("another", "office")).toBeUndefined();
    expect(pairedModels("desktop", "share")).toBeUndefined();
    const send = (args: Record<string, unknown>) => callNested(provider, "send_to_session", { message: "Check routes", ...args }, owner);
    for (const fields of [{ ...select, provider_device_id: "local" }, { ...select, provider_device_id: "share" },
      { ...select, device: "office" }, { ...select, model: "other" }, { provider_device_id: "office" }]) expect((await send(fields)).isError).toBe(true);
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    expect(resultData(await send(select))).toMatchObject({ provider_device_id: "office", agent_kind: backend.id, model: "selected" });
    const first = hostState.createServiceSession.mock.calls[0]![0];
    expect(first).toMatchObject({ targetId: "target-b", permissionMode: "ask", runtimeBackendId: backend.id,
      explicitModelSourceKey: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(store.getTarget("target-b").descriptor.backendId).toBe("backend-a");
    const guard = (first as { assertServiceScope?: () => void }).assertServiceScope!;
    guard();
    createSession(store, { ...store.getSession("session-b").descriptor, id: "original-model", fastMode: true,
      providerId: "another-local-connection", modelId: "selected", effort: "high" });
    const supply = async (id: string, args: Record<string, unknown> = {}) => callNested(provider, "send_to_session",
      { message: "Same project", ...args }, { ...owner, ...context(id, "target-b") });
    const switched = resultData(await supply("original-model", { provider_device_id: "office" })) as { target_session_id: string };
    expect(switched).toMatchObject({ provider_device_id: "office", model: "selected", provider_id: "provider", fast_mode: true, effort: "high" });
    expect(hostState.createServiceSession.mock.calls[1]![0]).toMatchObject({ targetId: "target-b",
      runtimeBackendId: backend.id, explicitModelSourceKey: first.explicitModelSourceKey });
    const inherited = resultData(await supply(switched.target_session_id));
    expect(inherited).toMatchObject({ provider_device_id: "office", provider_note: expect.stringContaining("inherited"),
      model: "selected", provider_id: "provider", fast_mode: true });
    expect((await supply("original-model", { provider_device_id: "office", model: "unknown" })).isError).toBe(true);
    ++revision;
    expect(guard).toThrow(/no longer available/);
    const check = pairedModels("desktop", "office")!.captureDirect(backend.id, "provider", "selected");
    const reservation = store.reserveBackendInstanceGeneration({ backendId: backend.id, adapterKind: "hosted" });
    store.publishBackendInstanceDescriptor({ descriptor: { ...store.getBackend(backend.id).descriptor, instanceGeneration: reservation.generation },
      expectedCurrentGeneration: backend.instanceGeneration });
    expect(check).toThrow(/no longer available/);
    live = false;
    expect(errorData(await list({ provider_device_id: "office" }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(errorData(await supply(switched.target_session_id))).toMatchObject({ errorCode: "STALE_SCOPE" });
    expect((await send(select)).isError).toBe(true);
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(3);
  });

  it("keeps local creation choices bounded, scoped and identical from category, exact name, intent and key", async () => {
    const { store, hostState } = fixture();
    const owner = { ...context(), localProductScope: true as const, assertCurrent: vi.fn() };
    const choice = { select: { agent_kind: "backend-a", model: "model-b", provider_id: "provider-b", provider_device_id: "local" as const },
      source: "Alternate", name: "B" };
    const options = { choices: [choice, { select: { model_group: "work" }, source: "Group", name: "Work" },
      ...Array.from({ length: 60 }, (_, i) => ({ ...choice, select: { ...choice.select, model: `model-${i}` }, name: "来源".repeat(26) }))],
      captureDirect: vi.fn(() => vi.fn()), captureGroup: vi.fn(() => vi.fn()) };
    const localModels = vi.fn(() => options);
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost, localModels });
    const list = async (args: Record<string, unknown>, caller = owner) => resultData(await provider.callTool("list_tools", args, undefined, caller));
    const exact = await list({ name: "send_to_session" }) as { tool: { create_options: typeof options & { more: boolean } } };
    const create_options = exact.tool.create_options;
    expect(create_options.choices.slice(0, 2)).toEqual(options.choices.slice(0, 2));
    expect(create_options.more).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(create_options.choices))).toBeLessThanOrEqual(3_000);
    expect(await list({ category: "handoff", device: "local" })).toMatchObject({ tools: [{ create_options }] });
    expect(await list({ query: "创建普通任务" })).toMatchObject({ items: [{ create_options }] });
    expect(await list({ key: "native.send_to_session" })).toMatchObject({ control: { operations: [{ create_options }] } });
    localModels.mockClear();
    for (const fields of [{ device: "offline" }, { provider_device_id: "other" }]) {
      expect(await list({ name: "send_to_session", ...fields })).not.toHaveProperty("tool.create_options");
    }
    expect(resultData(await provider.callTool("list_tools", { name: "send_to_session" }, undefined, context())))
      .not.toHaveProperty("tool.create_options");
    expect(errorData(await provider.callTool("list_tools", { query: "task", device: "local" }, undefined, owner)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(localModels).not.toHaveBeenCalled();
    const send = (args: Record<string, unknown>) => callNested(provider, "send_to_session", { message: "Check routes", ...args }, owner);
    for (const fields of [{ provider_id: "provider-b" }, { ...choice.select, model: "invalid" }, { ...choice.select, device: "away" },
      { ...choice.select, target_session_id: "session-b" }, { ...choice.select, model_group: "work" },
      { model_group: "work", fast: true }, { model_group: "missing" }]) expect((await send(fields)).isError).toBe(true);
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    expect(resultData(await send(choice.select))).toMatchObject({ model: "model-b", provider_id: "provider-b", fast_mode: false });
    expect(options.captureDirect).toHaveBeenCalledExactlyOnceWith("backend-a", "provider-b", "model-b");
    const first = hostState.createServiceSession.mock.calls[0]![0];
    expect(first).not.toHaveProperty("effort");
    expect(first).toMatchObject({ permissionMode: "auto", planMode: true });
    const originalGuard = (first as { assertServiceScope?: () => void }).assertServiceScope!;
    originalGuard();
    vi.spyOn(store, "hasAdmittedTaskGuestInput").mockReturnValue(true);
    expect(originalGuard).toThrow(/original task/u);
    expect(await list({ name: "send_to_session" })).not.toHaveProperty("tool.create_options");
    expect(errorData(await send({ model_group: "work" }))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(hostState.createServiceSession).toHaveBeenCalledOnce();
    expect(hostState.enqueueServiceInput).toHaveBeenCalledOnce();
  });

  it("shares only authorized task creation receipts and never duplicates an unconfirmed first prompt", async () => {
    const { store, hostState, provider } = fixture();
    let active = true;
    const another = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost,
      canSendTaskMessage: () => active });
    const send = (args = {}, owner = provider) => callNested(owner, "send_to_session", { message: "Initial", idempotency_key: "same", ...args });
    for (const idempotency_key of ["  ", 42, "a".repeat(161)]) {
      expect(errorData(await send({ idempotency_key }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    }
    const [first, second] = (await Promise.all([send(), send({ message: "Changed", idempotency_key: " same " }, another)])).map(resultData);
    expect(first).toMatchObject({ target_session_id: "created-1", wake_kind: "created" });
    expect(second).toEqual(first);
    expect(resultData(await send({ title: "Retry" }))).toEqual(first);
    active = false;
    expect(errorData(await send({}, another))).toMatchObject({ errorCode: "NEEDS_OWNER_REQUEST" });
    expect(hostState.createServiceSession).toHaveBeenCalledOnce();
    expect(store.listQueueItems({ sessionId: "created-1" }).map(row => row.body.text)).toEqual(["Initial"]);
    for (let n = 0; n < 2; ++n) {
      expect(resultData(await send({ target_session_id: "created-1" }))).toMatchObject({ target_session_id: "created-1" });
    }
    expect(store.listQueueItems({ sessionId: "created-1" })).toHaveLength(3);
    hostState.enqueueServiceInput.mockImplementationOnce(() => { throw new Error("Cannot enqueue"); });
    for (let n = 0; n < 2; ++n) {
      expect(errorData(await send({ idempotency_key: "lost" }))).toMatchObject({
        errorCode: "CREATED_NOT_DELIVERED", data: { target_session_id: "created-2" }
      });
    }
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(2);
    expect(hostState.enqueueServiceInput).toHaveBeenCalledTimes(4);
    expect(store.listQueueItems({ sessionId: "created-2" })).toEqual([]);
  });

  it("pins a lost paired creation receipt to the original owner and checks the route before replay", async () => {
    const { store, hostState } = fixture();
    const connect = (id: string) => store.createConnection({ id, deviceId: id, name: "Desktop", authKeyDigest: id, pairedAt: NOW });
    let active = true, connection = connect("original");
    const host = { ...hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
    const prepareCreate = vi.fn(async () => ({ token: "secret", replySupported: false }));
    const createTask = vi.fn(async () => { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); });
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host as unknown as SessionHost,
      localModels: () => ({ choices: [], captureDirect: vi.fn() }),
      taskControl: () => ({ apply: vi.fn(), message: { assertCurrent() { if (!active) throw new Error("Revoked"); },
        prepare: vi.fn(), deliver: vi.fn(), prepareCreate, createTask } })
    });
    const owner = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
      inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" } };
    const send = async (input: BridgeToolCallContext = owner) => errorData(await callNested(provider, "send_to_session", {
      message: "Create once", device: "office", idempotency_key: "same"
    }, input));
    expect(await send({ ...owner, ...context() })).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    const first = await send();
    expect(first).toMatchObject({ errorCode: "DELIVERY_UNKNOWN", data: { target_session_id: expect.stringMatching(/^office::/u) } });
    expect(await send()).toEqual(first);
    active = false;
    expect(await send()).toMatchObject({ errorCode: "REMOTE_ACCESS_REVOKED" });
    active = true;
    connection = connect("replacement");
    expect(await send()).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(prepareCreate).toHaveBeenCalledOnce();
    expect(createTask).toHaveBeenCalledOnce();
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
  });

  it("applies the latest delegation limit to actual creation origins and leaves existing task delivery available", async () => {
    const { store, hostState } = fixture();
    let depth = 1;
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => hostState as unknown as SessionHost, maxDelegationDepth: () => depth });
    const send = (caller: string, args = {}) => callNested(provider, "send_to_session", { message: "Delegate", ...args }, context(caller));
    expect(resultData(await send("session-a"))).toMatchObject({ target_session_id: "created-1" });
    expect(errorData(await send("created-1"))).toMatchObject({
      errorCode: "RATE_LIMITED", data: { breaker_reason: "delegation_depth_limit", current: 1, limit: 1 }
    });
    expect(resultData(await send("created-1", { target_session_id: "session-a" }))).toMatchObject({ target_session_id: "session-a" });
    depth = 0;
    expect(resultData(await send("created-1"))).toMatchObject({ target_session_id: "created-2" });
    expect(hostState.createServiceSession).toHaveBeenCalledTimes(2);
  });

  it("creates a visible Backend task with inherited execution settings and fails closed for mismatched Backends, unknown roots, or Worktree errors", async () => {
    const { store, provider, hostState, roots } = fixture();
    expect(errorData(await callNested(provider, "send_to_session", { message: "no checkout", base_ref: "origin/topic" })))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await callNested(provider, "send_to_session", { message: "invalid", use_worktree: true, base_ref: "--invalid" })))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(hostState.createServiceSession).not.toHaveBeenCalled();
    const created = resultData(await callNested(provider, "send_to_session", {
      message: "Implement the fix\nwith tests",
      title: "  Issue   42  ",
      working_dir: roots.b,
      model: "model-next",
      effort: "xhigh",
      fast: false,
      use_worktree: true,
      base_ref: " origin/release/2.x ",
      agent_kind: "backend-a"
    })) as Record<string, unknown>;
    const createdId = String(created["target_session_id"]);
    const createdQueue = store.getQueueItem(String(created["queued_message_id"]));
    expect(resultData(await callNested(provider, "list_dispatched_tasks", {}))).toMatchObject({
      total: 1, tasks: [{ session_id: createdId, phase: "provisioning" }]
    });
    expect(resultData(await callNested(provider, "list_tasks", { scope: "mine" }))).toMatchObject({
      tasks: [{ id: createdId, phase: "provisioning", queuedCount: 1 }]
    });
    expect(store.getOperation(createdQueue.operationId).body).toMatchObject({ taskMessageOrigin: { senderSessionId: "session-a" } });
    expect(created).toMatchObject({
      wake_kind: "created",
      target_title: "Issue 42",
      model: "model-next",
      effort: "xhigh",
      fast_mode: false,
      queued_message_id: expect.any(String)
    });
    expect(store.getSession(createdId).descriptor).toMatchObject({
      targetId: "target-b",
      providerId: "provider-a",
      modelId: "model-next",
      effort: "xhigh",
      fastMode: false,
      permissionMode: "auto",
      planMode: true
    });
    expect(hostState.createServiceSession).toHaveBeenCalledWith(expect.objectContaining({
      serviceKind: "session_handoff",
      targetId: "target-b",
      worktree: { refreshRemote: true, sourceRef: "origin/release/2.x" }
    }));

    expect(errorData(await callNested(provider, "send_to_session", {
      target_session_id: "session-b",
      message: "wrong Backend",
      agent_kind: "backend-b"
    }))).toMatchObject({ errorCode: "INVALID_ARGS" });

    const crossBackend = resultData(await callNested(provider, "send_to_session", {
      message: "use destination defaults",
      working_dir: roots.other,
      agent_kind: "backend-b"
    })) as Record<string, unknown>;
    expect(crossBackend).toMatchObject({ agent_kind: "backend-b", fast_mode: false });
    expect(hostState.createServiceSession).toHaveBeenLastCalledWith(expect.objectContaining({
      targetId: "target-other",
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    }));
    const crossBackendInput = hostState.createServiceSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(crossBackendInput).not.toHaveProperty("providerId");
    expect(crossBackendInput).not.toHaveProperty("modelId");
    expect(crossBackendInput).not.toHaveProperty("effort");

    expect(errorData(await callNested(provider, "send_to_session", {
      message: "wrong root",
      working_dir: join(roots.base, "not-registered")
    }))).toMatchObject({ errorCode: "INVALID_ARGS" });

    hostState.createServiceSession.mockRejectedValueOnce({
      code: "WORKTREE_UNAVAILABLE",
      message: "An isolated workspace could not be acquired."
    });
    const beforeQueues = store.listQueueItems().length;
    expect(errorData(await callNested(provider, "send_to_session", {
      message: "must isolate",
      use_worktree: true
    }))).toMatchObject({ errorCode: "WORKTREE_UNAVAILABLE" });
    expect(store.listQueueItems()).toHaveLength(beforeQueues);
    expect(hostState.createServiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ worktree: { refreshRemote: true } }));
  });

  it("returns selected schemas for invalid calls and never accepts unknown nested tools", async () => {
    const { provider } = fixture();
    expect(errorData(await provider.callTool("call_tool", {
      name: "missing_tool",
      args: {}
    }, undefined, context()))).toMatchObject({
      errorCode: "UNKNOWN_TOOL",
      data: { requested: "missing_tool", available: SESSION_HELPER_NESTED_TOOL_NAMES }
    });
    expect(errorData(await provider.callTool("call_tool", {
      name: "get_current_session_id",
      args: "not-json"
    }, undefined, context()))).toMatchObject({
      errorCode: "INVALID_ARGS",
      data: { tool: "get_current_session_id", schema: expect.any(Object) }
    });
    expect(errorData(await callNested(provider, "get_current_session_id", { hidden: true })))
      .toMatchObject({ errorCode: "INVALID_ARGS", message: "Unexpected argument: hidden." });
  });

  it("gates ask_user_question_async and manage_user_questions by backend, enforces native root, and drives SessionHost async lifecycle", async () => {
    const store = new OperationalStore(":memory:");
    openStores.push(store);
    const root = mkdtempSync(join(tmpdir(), "joko-async-questions-"));
    temporaryRoots.push(root);
    const supported = (key: string): Capability => ({ key, supported: true });
    for (const [id, adapterKind] of [
      ["claude-backend", "claude-agent-sdk-stdio"],
      ["pi-backend", "pi-stdio"],
      ["codex-backend", "codex"],
      ["acp-backend", "acp-stdio"]
    ] as const) {
      store.upsertBackend({
        id,
        displayName: id,
        version: "test",
        health: "healthy",
        adapterKind,
        instanceGeneration: 1,
        installationState: "installed",
        authenticationState: "authenticated",
        capabilities: new Map([
          ["input.text", supported("input.text")],
          ["turn.abort", supported("turn.abort")],
          ["turn.graceful_stop", supported("turn.graceful_stop")],
          ["turn.steer", supported("turn.steer")]
        ]),
        models: [],
        tools: [],
        diagnostics: []
      });
      store.upsertTarget({
        id: `target-${id}`,
        backendId: id,
        displayName: id,
        workspaceRoot: root,
        managed: false,
        trusted: true
      });
      createSession(store, {
        id: `session-${id}`,
        backendId: id,
        targetId: `target-${id}`,
        title: id,
        fastMode: false,
        permissionMode: "ask",
        planMode: false,
        createdAt: NOW,
        updatedAt: NOW
      });
    }
    const artifactStore = new ArtifactStore({
      rootDirectory: join(root, "artifacts"),
      repository: new OperationalArtifactRepository(store),
      ingestRoots: [root]
    });
    const host = new SessionHost(store, artifactStore, []);
    const provider = new SessionHelperToolBridgeProvider({ store, host: () => host });
    try {
      const claudeTools = provider.toolsForSession("session-claude-backend", "target-claude-backend");
      expect(claudeTools.find((tool) => tool.name === "ask_user_question_async")).toMatchObject({
        requiresPermission: false,
        requiresNativeRoot: true,
        alwaysLoad: true
      });
      expect(claudeTools.find((tool) => tool.name === "manage_user_questions")).toMatchObject({
        requiresPermission: false,
        requiresNativeRoot: true
      });
      expect(claudeTools.find((tool) => tool.name === "manage_user_questions")?.alwaysLoad).toBeUndefined();

      const piTools = provider.toolsForSession("session-pi-backend", "target-pi-backend");
      expect(piTools.find((tool) => tool.name === "ask_user_question_async")?.alwaysLoad).toBeUndefined();
      expect(piTools.map((tool) => tool.name)).toContain("manage_user_questions");

      const codexTools = provider.toolsForSession("session-codex-backend", "target-codex-backend");
      expect(codexTools.map((tool) => tool.name)).not.toContain("ask_user_question_async");
      expect(codexTools.map((tool) => tool.name)).toContain("manage_user_questions");

      const acpTools = provider.toolsForSession("session-acp-backend", "target-acp-backend");
      expect(acpTools.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);

      // The helper grant can outlive an incoming Worker binding change.
      for (const backend of ["pi-backend", "codex-backend"]) {
        const sessionId = "session-" + backend, targetId = "target-" + backend;
        const scope = { sessionId, generation: 7 };
        const existing = host.openAsyncUserQuestions({ ...scope, questions: [{ question: "Keep?" }] });
        const ctx = { ...scope, targetId, assertNativeRoot: () => undefined };
        store.setSetting("service", sessionId, sessionBindingKey, sessionId);
        for (const state of ["missing", "opening", "ready", "released", "archived"]) {
          if (state !== "missing") store.setSetting("service", incomingScope, sessionId, { sessionId, state });
          expect(provider.toolsForSession(sessionId, targetId).map(tool => tool.name)).toEqual(["list_tools", "call_tool"]);
          if (backend === "pi-backend") {
            expect(errorData(await provider.callTool("ask_user_question_async", {
              questions: [{ question: "Wrong recipient?" }]
            }, undefined, ctx))).toMatchObject({ errorCode: "WORKER_USER_QUESTION_NOT_ALLOWED" });
          }
          for (const args of [{ action: "list" }, { action: "withdraw", request_ids: [existing.request_id], reason: "Done" }]) {
            expect(errorData(await provider.callTool("manage_user_questions", args, undefined, ctx)))
              .toMatchObject({ errorCode: "WORKER_USER_QUESTION_NOT_ALLOWED" });
          }
          expect(store.listInteractions({ sessionId })).toMatchObject([{ id: existing.request_id, status: "open" }]);
        }
      }

      const claudeCtxNoRoot: BridgeToolCallContext = {
        sessionId: "session-claude-backend",
        targetId: "target-claude-backend",
        generation: 7
      };
      expect(errorData(await provider.callTool("ask_user_question_async", {
        questions: [{ question: "Which scope?" }]
      }, undefined, claudeCtxNoRoot))).toMatchObject({ errorCode: "ROOT_REQUIRED" });
      expect(errorData(await provider.callTool("manage_user_questions", {
        action: "list"
      }, undefined, claudeCtxNoRoot))).toMatchObject({ errorCode: "ROOT_REQUIRED" });

      const codexRootCtx: BridgeToolCallContext = {
        sessionId: "session-codex-backend",
        targetId: "target-codex-backend",
        generation: 7,
        assertNativeRoot: () => undefined
      };
      expect(errorData(await provider.callTool("ask_user_question_async", {
        questions: [{ question: "Not for codex?" }]
      }, undefined, codexRootCtx))).toMatchObject({ errorCode: "CAPABILITY_NOT_AVAILABLE" });

      store.createRun({
        id: "run-origin-1",
        sessionId: "session-claude-backend",
        source: "user",
        state: "running",
        createdAt: NOW
      });
      const claudeRootCtx: BridgeToolCallContext = {
        ...claudeCtxNoRoot,
        assertNativeRoot: () => undefined
      };
      const askReceipt = resultData(await provider.callTool("ask_user_question_async", {
        questions: [
          { question: "Already resolved?", options: [{ label: "Yes" }, { label: "No" }] },
          { question: "Need quick steer?", options: [{ label: "Alpha" }, { label: "Beta" }] },
          { question: "Which branch?", options: [{ label: "main", description: "Default" }, { label: "release" }] }
        ]
      }, undefined, claudeRootCtx)) as {
        readonly request_id: string;
        readonly status: string;
        readonly pending_count: number;
        readonly questions: readonly { readonly request_id: string; readonly question: string }[];
      };
      expect(askReceipt.status).toBe("pending");
      expect(askReceipt.pending_count).toBe(3);
      expect(askReceipt.questions).toHaveLength(3);

      const [firstQ, steerQ, secondQ] = askReceipt.questions;
      const revoke = () => { throw new Error("Question tool authority retired."); };
      for (const retired of [
        { ...claudeRootCtx, assertCurrent: revoke },
        { ...claudeRootCtx, assertNativeRoot: revoke },
        { ...claudeRootCtx, generation: claudeRootCtx.generation - 1 }
      ]) {
        expect((await provider.callTool("ask_user_question_async", {
          questions: [{ question: "Stale question" }]
        }, undefined, retired)).isError).toBe(true);
        expect((await provider.callTool("manage_user_questions", {
          action: "withdraw", request_ids: [firstQ!.request_id], reason: "Stale withdrawal"
        }, undefined, retired)).isError).toBe(true);
        expect(store.getInteraction(firstQ!.request_id).status).toBe("open");
      }
      const listedBefore = resultData(await provider.callTool("manage_user_questions", {
        action: "list"
      }, undefined, claudeRootCtx)) as { readonly questions: readonly { readonly request_id: string; readonly question: string; readonly status: string }[] };
      expect(listedBefore.questions.map((q) => q.request_id)).toEqual([firstQ!.request_id, steerQ!.request_id, secondQ!.request_id]);

      const withdrawResult = resultData(await provider.callTool("manage_user_questions", {
        action: "withdraw",
        request_ids: [firstQ!.request_id, "missing-id"],
        reason: "Confirmed from build logs"
      }, undefined, claudeRootCtx)) as { readonly results: readonly { readonly request_id: string; readonly status: string }[] };
      expect(withdrawResult.results).toEqual([
        { request_id: firstQ!.request_id, status: "withdrawn" },
        { request_id: "missing-id", status: "not_pending" }
      ]);
      expect(store.getInteraction(firstQ!.request_id).status).toBe("dismissed");

      // Same-turn answer while run-origin-1 is still running steers without late context
      host.resolveInteraction(
        steerQ!.request_id,
        7,
        { kind: "question", answers: [{ fieldId: "answer", value: { kind: "choice", value: "option_0" } }] },
        "test:same-turn-answer"
      );
      const queuedAfterSteer = store.listQueueItems({ sessionId: "session-claude-backend" });
      expect(queuedAfterSteer).toHaveLength(1);
      expect(queuedAfterSteer[0]!.disposition).toBe("steer");
      expect(queuedAfterSteer[0]!.body.text).toBe("> Need quick steer?\n\nAlpha");
      expect(queuedAfterSteer[0]!.body.text).not.toContain("<joko_question_context>");

      store.updateRunState({ runId: "run-origin-1", state: "completed", traceId: "test:complete" });
      expect(store.getInteraction(secondQ!.request_id).status).toBe("open");

      host.resolveInteraction(
        secondQ!.request_id,
        7,
        { kind: "question", answers: [{ fieldId: "answer", value: { kind: "choice", value: "option_1" } }] },
        "test:late-answer"
      );
      expect(store.getInteraction(secondQ!.request_id).status).toBe("resolved");
      const queuedAfterLate = store.listQueueItems({ sessionId: "session-claude-backend" });
      expect(queuedAfterLate).toHaveLength(2);
      const lateItem = queuedAfterLate.find((item) => item.body.text.includes("Which branch?"))!;
      expect(lateItem.disposition).toBe("prompt");
      expect(lateItem.body.text).toContain("> Which branch?\n\nrelease");
      expect(lateItem.body.text).toContain("<joko_question_context>");

      const thirdReceipt = resultData(await provider.callTool("ask_user_question_async", {
        questions: [{ question: "Keep old draft?" }]
      }, undefined, claudeRootCtx)) as { readonly questions: readonly { readonly request_id: string }[] };
      const thirdId = thirdReceipt.questions[0]!.request_id;
      const conn = store.createConnection({
        id: "conn-user-1",
        deviceId: "device-user-1",
        name: "Test Desktop",
        authKeyDigest: "digest-1",
        pairedAt: NOW
      });
      host.enqueueInput({
        operationId: "user-supersede-1",
        sessionId: "session-claude-backend",
        connection: conn,
        prompt: { text: "Fresh user direction", images: [], files: [], mentions: [], disposition: "prompt" }
      });
      expect(store.getInteraction(thirdId).status).toBe("dismissed");
    } finally {
      await host.dispose();
    }
  });
});

async function pairedProjects() {
  const local = fixture(undefined, undefined, "pi"), remote = fixture(undefined, undefined, "pi");
  const connection = local.store.createConnection({ id: "original", deviceId: "desktop", name: "Desktop", authKeyDigest: "test", pairedAt: NOW });
  const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
  const localChanges = new HelperProjectChanges({ store: local.store, approve, run: (_id, task) => task(),
    revoke: () => () => {}, publish: vi.fn(), redact: text => text });
  const workspaces = new WorkspaceService();
  const { roots, store } = remote;
  const target = store.getTarget("target-b");
  store.upsertTarget({ ...target.descriptor, displayName: "Remote alias" }, { projectIcon: "symbol:Rocket", projectNotificationsMuted: true });
  for (const [id, root] of [["target-a", roots.a], ["target-b", roots.b]] as const) {
    await workspaces.register({ id, root, displayName: id, trusted: true });
  }
  writeFileSync(join(roots.b, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15"/></svg>');
  writeFileSync(join(roots.a, "package.json"), JSON.stringify({ homepage: "https://example.com" }));
  const publish = vi.fn(), refresh = vi.fn(async (_id: string) => {});
  const manager = new ExtraDirectoryManager(store);
  const receiver = new HelperProjectChanges({ store, workspaces, approve: async () => { throw new Error("Approval belongs to the sender."); },
    registration: { privateRoot: join(roots.base, "private"), validate: async () => {},
      register: value => workspaces.register(value), unregister: id => workspaces.unregister(id) },
    run: (_id, task) => task(), revoke: () => () => {}, publish, redact: text => text, directories: { manager, refresh } });
  const away = new SessionHelperToolBridgeProvider({ store, host: () => remote.hostState as unknown as SessionHost, projectChanges: () => receiver });
  const host = { ...local.hostState, captureOwnerInputConnection: () => ({ connection, assertCurrent: vi.fn() }) };
  const origin = { serverId: "home", controllerDeviceId: "desktop", signal: new AbortController().signal,
    route: new AbortController().signal };
  const receive = (value: TaskControlPeerProjectAction, source: PeerTaskOrigin = origin) =>
    away.executeRemoteTaskChange("", { case: "projectAction", value }, vi.fn(), source);
  const invoke = vi.fn(async (value: TaskControlPeerProjectAction, signal?: AbortSignal) => {
    const result = await receive(value, signal ? { ...origin, signal } : origin);
    if (result.case === "failure") throw new TaskControlError(result.value === TaskControlPeerFailure.PRECONDITION_FAILED
      ? "PRECONDITION_FAILED" : "PERMISSION_DENIED");
    return result;
  });
  const assertCurrent = vi.fn();
  const taskControl = vi.fn(() => ({ apply: vi.fn(), project: { assertCurrent, invoke } }));
  const provider = new SessionHelperToolBridgeProvider({ store: local.store, host: () => host as unknown as SessionHost, taskControl,
    projectChanges: () => localChanges });
  const input = { ...context("session-b", "target-b"), localProductScope: true as const, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
    inputQueueItem: { id: "owner-input", runId: "current", attemptId: "attempt" }, effectIdentity: "a".repeat(64) };
  const args = { device: "away", project_key: "local:" + roots.b };
  return { local, remote, workspaces, receive, origin, provider, input, args, approve, assertCurrent, taskControl, invoke,
    connection, publish, refresh, manager };
}

function fixture(
  taskSenderPartner?: (sessionId: string) => Pick<TaskMessageOrigin, "senderPartnerId" | "senderPartnerName"> | undefined,
  isPartnerCanonicalTask?: (sessionId: string) => boolean,
  adapterKind: "fixture" | "pi" = "fixture"
) {
  const store = new OperationalStore(":memory:");
  openStores.push(store);
  const base = mkdtempSync(join(tmpdir(), "joko-session-helper-"));
  temporaryRoots.push(base);
  const roots = {
    base,
    a: join(base, "target-a"),
    b: join(base, "target-b"),
    other: join(base, "target-other"),
    u: join(base, "target-u")
  };
  mkdirSync(roots.a, { recursive: true });
  mkdirSync(roots.b, { recursive: true });
  mkdirSync(roots.other, { recursive: true });
  mkdirSync(roots.u, { recursive: true });
  const supported = (key: string): Capability => ({ key, supported: true });
  store.upsertBackend({
    id: "backend-a",
    displayName: "Backend A",
    version: "test",
    health: "healthy",
    adapterKind,
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map([
      ["turn.abort", supported("turn.abort")],
      ["turn.graceful_stop", supported("turn.graceful_stop")],
      ["turn.steer", supported("turn.steer")],
      ["session.resume", supported("session.resume")]
    ]),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertBackend({
    id: "backend-b",
    displayName: "Backend B",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  for (const [id, root, trusted] of [
    ["target-a", roots.a, true],
    ["target-b", roots.b, true],
    ["target-u", roots.u, false]
  ] as const) {
    store.upsertTarget({
      id,
      backendId: "backend-a",
      displayName: id,
      workspaceRoot: root,
      managed: false,
      trusted
    });
  }
  store.upsertTarget({
    id: "target-other",
    backendId: "backend-b",
    displayName: "target-other",
    workspaceRoot: roots.other,
    managed: false,
    trusted: true
  });
  createSession(store, {
    id: "session-a",
    targetId: "target-a",
    title: "Session A",
    providerId: "provider-a",
    modelId: "model-a",
    effort: "high",
    fastMode: true,
    permissionMode: "auto",
    planMode: true,
    createdAt: NOW,
    updatedAt: NOW
  });
  createSession(store, {
    id: "session-b",
    targetId: "target-b",
    title: "Session B",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    createdAt: NOW + 1,
    updatedAt: NOW + 1
  });
  createSession(store, {
    id: "session-c",
    targetId: "target-b",
    title: "Session C",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    createdAt: NOW + 2,
    updatedAt: NOW + 2
  });
  createSession(store, {
    id: "session-u",
    targetId: "target-u",
    title: "Untrusted",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    createdAt: NOW + 3,
    updatedAt: NOW + 3
  });

  const activeSessions = new Set<string>(["session-a"]);
  let serviceSequence = 0;
  const enqueueServiceInput = vi.fn((input: EnqueueServiceInput) => enqueueService(store, input));
  const createServiceSession = vi.fn(async (input: {
    explicitModelSourceKey?: string;
    assertServiceScope?: () => void;
    operationId: string;
    targetId: string;
    runtimeBackendId?: string;
    title: string;
    providerId?: string;
    modelId?: string;
    effort?: string;
    fastMode: boolean;
    permissionMode: SessionDescriptor["permissionMode"];
    planMode: boolean;
  }) => {
    const sessionId = input.operationId.startsWith("peer-create-") ? serviceSessionIdForOperation(input.operationId) : `created-${++serviceSequence}`;
    const execution = store.runOperation(
      { id: input.operationId, kind: "create_session_handoff", body: { targetId: input.targetId, serviceKind: "session_handoff" } },
      (transactionStore) => {
        const backendId = input.runtimeBackendId ?? transactionStore.getTarget(input.targetId).descriptor.backendId;
        createSession(transactionStore, {
          id: sessionId,
          backendId,
          targetId: input.targetId,
          title: input.title,
          ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
          ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          fastMode: input.fastMode,
          permissionMode: input.permissionMode,
          planMode: input.planMode,
          createdAt: NOW + 100 + serviceSequence,
          updatedAt: NOW + 100 + serviceSequence
        }, input.runtimeBackendId !== undefined);
        return { sessionId };
      }
    );
    activeSessions.add(sessionId);
    return execution;
  });
  const resume = vi.fn(async (sessionId: string) => {
    activeSessions.add(sessionId);
    return {};
  });
  const abort = vi.fn(async () => undefined);
  let runtimeGeneration = 0;
  const getSessionRuntimeControl = vi.fn((sessionId: string) => {
    const descriptor = store.getSession(sessionId).descriptor;
    const baseline = descriptor.providerId === undefined || descriptor.modelId === undefined
      ? undefined
      : {
          backendId: descriptor.backendId,
          providerId: descriptor.providerId,
          modelId: descriptor.modelId,
          ...(descriptor.effort === undefined ? {} : { effort: descriptor.effort }),
          fastMode: descriptor.fastMode
        };
    return {
      generation: runtimeGeneration,
      ...(baseline === undefined ? {} : { baseline, effective: baseline }),
      fallbackHop: 0,
      visitedRoutes: []
    };
  });
  const setSessionRuntimeControl = vi.fn(async (input: {
    sessionId: string;
    expectedGeneration: number;
    patch: { providerId?: string | null; modelId?: string; effort?: string; fastMode?: boolean };
  }) => {
    const current = getSessionRuntimeControl(input.sessionId).effective;
    if (current === undefined) throw new Error("Missing runtime baseline.");
    runtimeGeneration += 1;
    return {
      status: "applied" as const,
      generation: runtimeGeneration,
      effective: {
        ...current,
        ...(input.patch.providerId === undefined || input.patch.providerId === null
          ? {}
          : { providerId: input.patch.providerId }),
        ...(input.patch.modelId === undefined ? {} : { modelId: input.patch.modelId }),
        ...(input.patch.effort === undefined ? {} : { effort: input.patch.effort }),
        ...(input.patch.fastMode === undefined ? {} : { fastMode: input.patch.fastMode })
      }
    };
  });
  const hostState = {
    abort,
    steerTaskMessage: vi.fn<SessionHost["steerTaskMessage"]>(async (input, check) => {
      check();
      return { outcome: "STEERED", admission: enqueueServiceInput({ ...input, prompt: { ...input.prompt, disposition: "steer" } }).value };
    }),
    isOwnerInboxToolTask: () => true,
    prepareHelperTaskArchive: async (before: ReturnType<typeof store.getSession>, check: () => void) => () => {
      check();
      return store.updateSession(before.descriptor.id, { archived: true }, before.revision).revision;
    },
    createServiceSession,
    enqueueServiceInput,
    getSessionRuntimeControl,
    isSessionActive: vi.fn((sessionId: string) => activeSessions.has(sessionId)),
    resume,
    sessionRuntimeFallbackEnabled: vi.fn(() => false),
    setSessionRuntimeControl
  };
  const provider = new SessionHelperToolBridgeProvider({
    store,
    host: () => hostState as unknown as Pick<
      SessionHost,
      "abort" | "createServiceSession" | "enqueueServiceInput" | "getSessionRuntimeControl" |
      "isSessionActive" | "resume" | "sessionRuntimeFallbackEnabled" | "setSessionRuntimeControl"
    >,
    now: () => NOW + 10_000,
    taskSenderPartner,
    isPartnerCanonicalTask
  });
  return { store, provider, hostState, roots };
}

function createSession(
  store: OperationalStore,
  input: Omit<SessionDescriptor, "backendId" | "binding" | "pinned" | "archived"> & { readonly backendId?: string },
  localRuntimeBackendSelection = false
): void {
  store.createSession({
    ...input,
    backendId: input.backendId ?? "backend-a",
    binding: { opaqueRef: `${input.id}.jsonl`, generation: 7 },
    pinned: false,
    archived: false
  }, { localRuntimeBackendSelection });
}

function enqueueService(
  store: OperationalStore,
  input: EnqueueServiceInput
): OperationExecution<{ sessionId: string; runId: string; attemptId: string; queueItemId: string }> {
  const suffix = input.operationId.replace(/[^A-Za-z0-9]/gu, "").slice(-24);
  const runId = `run-${suffix}`;
  const attemptId = `attempt-${suffix}`;
  const queueItemId = `queue-${suffix}`;
  const pairedQueueOwner = input.taskMessageOrigin?.senderDeviceId
    ? consumePeerMessage(input.taskMessageOrigin, input.sessionId, input.operationId, input.prompt.text) : undefined;
  return store.runOperation(
    {
      id: input.operationId,
      kind: "service_send_input",
      body: {
        sessionId: input.sessionId,
        prompt: input.prompt,
        source: input.source,
        ...(input.originSessionId === undefined ? {} : { originSessionId: input.originSessionId }),
        ...(pairedQueueOwner && { pairedQueueOwner }),
        ...(input.taskMessageOrigin === undefined ? {} : { taskMessageOrigin: input.taskMessageOrigin })
      }
    },
    (transactionStore) => {
      transactionStore.createRun({
        id: runId,
        sessionId: input.sessionId,
        source: input.source,
        state: "queued",
        createdAt: NOW + 5_000
      });
      transactionStore.createAttempt({
        id: attemptId,
        runId,
        ordinal: 1,
        generation: transactionStore.getSession(input.sessionId).descriptor.binding.generation,
        startedAt: NOW + 5_000
      });
      transactionStore.enqueueQueueItem({
        id: queueItemId,
        sessionId: input.sessionId,
        runId,
        attemptId,
        operationId: input.operationId,
        disposition: input.prompt.disposition,
        body: input.prompt,
        createdAt: NOW + 5_000
      });
      const receipt = { sessionId: input.sessionId, runId, attemptId, queueItemId };
      input.onAdmitted?.(transactionStore, receipt);
      return receipt;
    }
  );
}

function appendMessage(
  store: OperationalStore,
  id: string,
  sessionId: string,
  role: "user" | "assistant",
  text: string,
  emittedAt: number,
  partnerPrivateOrigin?: PartnerPrivateMessageOrigin
): void {
  const session = store.getSession(sessionId).descriptor;
  store.appendEvent({
    id,
    backendId: session.backendId,
    targetId: session.targetId,
    sessionId,
    generation: session.binding.generation,
    emittedAt,
    traceId: `test:${id}`,
    payload: { type: "message_complete", role, blocks: [{ kind: "text", text }],
      ...(partnerPrivateOrigin === undefined ? {} : { partnerPrivateOrigin }) }
  });
}

async function callNested(
  provider: SessionHelperToolBridgeProvider,
  name: string,
  args: Readonly<Record<string, unknown>>,
  callContext = context()
): Promise<McpCallResult> {
  return provider.callTool("call_tool", { name, args }, undefined, callContext);
}

function context(sessionId = "session-a", targetId = "target-a"): BridgeToolCallContext {
  return { sessionId, targetId, generation: 7 };
}

function resultData(result: McpCallResult): unknown {
  expect(result.isError, result.isError ? JSON.stringify(result.structuredContent) : undefined).toBe(false);
  return result.structuredContent?.["data"];
}

function errorData(result: McpCallResult): Readonly<Record<string, unknown>> {
  expect(result.isError).toBe(true);
  return result.structuredContent ?? {};
}

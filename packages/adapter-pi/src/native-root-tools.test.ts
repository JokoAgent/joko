import { describe, expect, it, vi } from "vitest";
import { PiNativeRootTools, NATIVE_ROOT_REQUEST_PREFIX } from "./native-root-tools.js";
import type { PiMcpToolDescriptor } from "./config.js";
const tool: PiMcpToolDescriptor = { serverId: "owner_input", name: "request_input", runtimeName: "request_owner_input", description: "Owner input", inputSchema: { type: "object" }, requiresPermission: false, requiresNativeRoot: true };
const event = (requestId = "native-1", serverId = tool.serverId) => ({ method: "input", id: "ui-1", title: NATIVE_ROOT_REQUEST_PREFIX + Buffer.from(JSON.stringify({ requestId, serverId, toolName: tool.name })).toString("base64url") });
describe("native root tool admission", () => {
  it("requests a parent proof only for the specified remote session actions, including serialized arguments", () => {
    const { requiresNativeRoot: _, ...shared } = tool;
    const mint = vi.fn(() => "a".repeat(43)), root = {};
    const registry = new PiNativeRootTools([{ ...shared, nativeRootActions: ["delete_session", "rename_project", "remove_project", "create_project"],
      nativeRootRemoteSessionActions: ["get_session_runtime", "set_session_runtime", "send_to_session", "list_available_models", "list_projects"] }], mint);
    const start = { type: "tool_execution_start", toolCallId: "native-1", toolName: shared.runtimeName };
    for (const args of [
      { name: "get_session_runtime", args: {} },
      { name: "send_to_session", device: "local", provider_device_id: "local" },
      { name: "list_available_models", args: { provider_device_id: "local" } },
      { name: "list_projects", args: { device: "local" } },
      { name: "set_session_runtime", args: { session_id: "local-task" } },
      { name: "get_session_runtime", args: { session_id: " local ::task" } },
      { name: "send_to_session", args: { target_session_id: "local::task" } },
      { name: "send_to_session", args: { message: "Create a new local task" } },
      { name: "send_to_session", args: { target_session_id: "local::task", message: "Ordinary message" } },
      { name: "list_tasks", args: { file_paths: ["report.md"] } },
      { name: "list_tasks", args: { session_id: "peer::task" } }
    ]) {
      registry.observe({ ...start, args }, root, () => true);
      expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
    }
    expect(mint).not.toHaveBeenCalled();
    for (const args of [
      { name: "get_session_runtime", args: { session_id: "peer::task" } },
      { name: "send_to_session", device: "peer" },
      { category: "handoff", provider_device_id: "peer" },
      { name: "send_to_session", args: { device: "peer" } },
      { name: "send_to_session", args: JSON.stringify({ provider_device_id: "peer" }) },
      { name: "list_available_models", args: { device: "peer" } },
      { name: "list_projects", args: { device: "peer" } },
      { name: "list_available_models", args: JSON.stringify({ provider_device_id: "peer" }) },
      { name: "send_to_session", args: { target_session_id: "peer::task" } },
      { name: "send_to_session", args: { target_session_id: "local::task", file_paths: ["report.md"] } },
      { name: "send_to_session", args: JSON.stringify({ target_session_id: "task", file_paths: ["one.txt", "two.txt"] }) },
      { name: " set_session_runtime ", args: JSON.stringify({ session_id: "peer::task", fast: false }) },
      { name: "delete_session", args: { session_id: "local-task" } },
      { name: "rename_project", args: { working_dir: "/projects/one", name: "Public name" } },
      { name: "remove_project", args: { working_dir: "/projects/one" } },
      { name: "create_project", args: { working_dir: "/projects/one" } }
    ]) {
      registry.observe({ ...start, args }, root, () => true);
      expect(registry.request(event(), {})).toMatchObject({ cancelled: true });
      expect(registry.request(event(), root)).toEqual({ id: "ui-1", value: "a".repeat(43) });
      expect(mint).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: args }));
      registry.observe({ ...start, type: "tool_execution_end" }, root, () => true);
    }
    expect(mint).toHaveBeenCalledTimes(16);
  });

  it("only attributes the designated nested action to a parent ToolStart with its full original arguments", () => {
    const { requiresNativeRoot: _, ...shared } = tool;
    const mint = vi.fn(() => "a".repeat(43)), root = {};
    const registry = new PiNativeRootTools([{ ...shared, nativeRootActions: ["archive"] }], mint);
    const start = { type: "tool_execution_start", toolCallId: "native-1", toolName: shared.runtimeName };
    registry.observe({ ...start, args: { name: "read", args: { name: "archive" } } }, root, () => true);
    expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
    const args = { name: " archive ", args: { session_id: "original" } };
    registry.observe({ ...start, args }, root, () => true);
    args.args.session_id = "swapped";
    expect(registry.request(event(), {})).toMatchObject({ cancelled: true });
    expect(registry.request(event(), root)).toEqual({ id: "ui-1", value: "a".repeat(43) });
    expect(mint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { name: " archive ", args: { session_id: "original" } } }));
    expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
  });
  it("cannot mint from an inherited bearer, forwarded UI title or another lifecycle", () => {
    const mint = vi.fn(() => "a".repeat(43)), registry = new PiNativeRootTools([tool], mint), root = {};
    expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
    registry.observe({ type: "tool_execution_start", toolCallId: "native-1", toolName: "subagent", args: {} }, root, () => true);
    expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
    registry.observe({ type: "tool_execution_start", toolCallId: "native-1", toolName: tool.runtimeName, args: {} }, root, () => true);
    expect(registry.request(event(), {})).toMatchObject({ cancelled: true }); expect(mint).not.toHaveBeenCalled();
  });
  it("binds the actual root tool arguments, consumes one capture and retires on ToolEnd", () => {
    const mint = vi.fn((_input: { readonly arguments: Readonly<Record<string, unknown>>; readonly assertCurrent: () => void }) => "b".repeat(43)), registry = new PiNativeRootTools([tool], mint), root = {}, args = { purpose: "Original" };
    let current = true;
    registry.observe({ type: "tool_execution_start", toolCallId: "native-1", toolName: tool.runtimeName, args }, root, () => current);
    args.purpose = "Changed";
    expect(registry.request(event(), root)).toEqual({ id: "ui-1", value: "b".repeat(43) });
    expect(mint.mock.calls[0]?.[0]).toMatchObject({ requestId: "native-1", arguments: { purpose: "Original" } });
    expect(registry.request(event(), root)).toMatchObject({ cancelled: true });
    const proof = mint.mock.calls[0]?.[0] as unknown as { assertCurrent(): void }; proof.assertCurrent();
    current = false; expect(() => proof.assertCurrent()).toThrow(); current = true;
    registry.observe({ type: "tool_execution_end", toolCallId: "native-1" }, root, () => true);
    expect(() => proof.assertCurrent()).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import {
  computerToolApprovalPolicy,
  isReadOnlyComputerToolCall
} from "./native-tool-authorization.js";

describe("computerToolApprovalPolicy", () => {
  it("auto-approves list_tools, read-only queries, window-scoped actions, and clean window-scoped run_steps", () => {
    expect(computerToolApprovalPolicy("list_tools", {})).toBe("auto-approve");
    expect(computerToolApprovalPolicy("call_tool", { name: "get_desktop_state", args: {} })).toBe("auto-approve");
    expect(computerToolApprovalPolicy("call_tool", { name: "click", args: { pid: 10, window_id: 1, x: 5, y: 5 } })).toBe("auto-approve");
    expect(
      computerToolApprovalPolicy("call_tool", {
        name: "run_steps",
        args: {
          pid: 10,
          window_id: 1,
          steps: [
            { tool: "set_value", args: { element_index: 1, value: "hello" } },
            { tool: "press_key", args: { key: "return" } }
          ]
        }
      })
    ).toBe("auto-approve");

    expect(isReadOnlyComputerToolCall("list_tools", {})).toBe(true);
    expect(isReadOnlyComputerToolCall("call_tool", { name: "get_window_state", args: { pid: 1 } })).toBe(true);
    expect(isReadOnlyComputerToolCall("call_tool", { name: "click", args: { pid: 1 } })).toBe(false);
  });

  it("forces prompt-each-time for desktop targets, replay_trajectory, empty/nested/desktop run_steps, and malformed arguments", () => {
    expect(
      computerToolApprovalPolicy("call_tool", {
        name: "click",
        args: { target: { kind: "desktop", display_id: "primary" }, capture_id: "c1", x: 10, y: 10 }
      })
    ).toBe("prompt-each-time");
    expect(
      computerToolApprovalPolicy("call_tool", { name: "replay_trajectory", args: { trajectory_file: "t.json" } })
    ).toBe("prompt-each-time");
    expect(
      computerToolApprovalPolicy("call_tool", { name: "run_steps", args: { pid: 1, window_id: 1, steps: [] } })
    ).toBe("prompt-each-time");
    expect(
      computerToolApprovalPolicy("call_tool", {
        name: "run_steps",
        args: { pid: 1, window_id: 1, steps: [{ tool: "run_steps", args: {} }] }
      })
    ).toBe("prompt-each-time");
    expect(
      computerToolApprovalPolicy("call_tool", {
        name: "run_steps",
        args: {
          pid: 1,
          window_id: 1,
          steps: [{ tool: "click", args: { target: { kind: "desktop", display_id: "primary" } } }]
        }
      })
    ).toBe("prompt-each-time");
    expect(computerToolApprovalPolicy("", { name: "click", args: {}, extra: 1 })).toBe("prompt-each-time");
    expect(computerToolApprovalPolicy("call_tool", "not-json")).toBe("prompt-each-time");
  });
});

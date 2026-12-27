// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement("span", {}, children),
  Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress(): void }) =>
    createElement("button", { disabled, onClick: onPress }, children)
}));
import { MobilePluginGroupContinuation } from "./MobilePluginGroupContinuation";

it.each([true, false])("waits for one explicit touch and the plugin group continuation receipt (%s)", async accepted => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host);
  const confirm = vi.fn(async () => accepted);
  const transport = { ownerKey: "task", read: vi.fn(async (_signal: AbortSignal) => ({ label: "Work · Studio", confirm })) };
  try {
    await act(async () => root.render(<MobilePluginGroupContinuation transport={transport} disabled={false}
      colors={{ ink: "#111", negative: "#911" }} locale="zh-CN" />));
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("切换到 Work · Studio 并继续"); expect(confirm).not.toHaveBeenCalled();
    await act(async () => { button.click(); button.click(); });
    expect(confirm).toHaveBeenCalledOnce();
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).toBe(accepted ? "" : "无法在这个成员上继续，请检查任务和可用额度。");
  } finally { await act(async () => root.unmount()); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); }
  expect(transport.read.mock.calls[0]?.[0].aborted).toBe(true);
});

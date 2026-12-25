// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { McpAppCardSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { MobileMcpAppCard } from "./MobileMcpAppCard";

const host = vi.hoisted(() => ({ open: vi.fn(), foreground: true }));
vi.mock("./MobileMcpAppViews", () => ({ useMobileMcpAppViews: () => host, MobileMcpAppSlot: null }));
vi.mock("react-native", () => {
  const stub = (tag: string) => ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
  return { View: stub("div"), Text: stub("span"), Pressable: stub("button"), ActivityIndicator: stub("progress"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 } };
});

it("never opens a local-only card on a phone and retains its public result", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const card = create(McpAppCardSchema, { cardId: "mcp-app:private", sessionId: "task", title: "Chart", text: "Public result", localOnly: true });
  try {
    for (const locale of ["en", "zh-CN"] as const) {
      await act(async () => root.render(createElement(MobileMcpAppCard, { card, enabled: true, visible: true, readOnly: false,
        colors: {} as Parameters<typeof MobileMcpAppCard>[0]["colors"], locale })));
      expect(host.open).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Public result");
      expect(container.textContent).toContain(locale === "en" ? "computer where the plugin is installed" : "安装此插件的电脑");
      expect(container.querySelector("button,progress")).toBeNull();
    }
  } finally { await act(async () => root.unmount()); }
});

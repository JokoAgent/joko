// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import {
  CollaborationGoalSchema,
  CollaborationGoalStatus,
  CollaborationGoalTreeSchema,
  CollaborationWorkerRouteSchema,
  CollaborationWorkerSchema,
  CollaborationWorkerStatus,
  PermissionMode
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    accessibilityHint: _hint,
    onPress,
    onLongPress: _long,
    disabled,
    ...props
  }: Record<string, unknown> & {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean };
    onPress?: () => void;
    disabled?: boolean;
  }) =>
    React.createElement(tag, {
      ...props,
      "aria-label": accessibilityLabel,
      role: accessibilityRole,
      "aria-selected": accessibilityState?.selected,
      disabled,
      onClick: disabled ? undefined : onPress
    });
  return {
    Pressable: element("button"),
    StyleSheet: { create: <T,>(styles: T) => styles },
    Switch: ({ accessibilityLabel, disabled, value, onValueChange }: {
      accessibilityLabel: string; disabled: boolean; value: boolean; onValueChange: (value: boolean) => void;
    }) => React.createElement("input", { type: "checkbox", "aria-label": accessibilityLabel, disabled, checked: value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onValueChange(event.target.checked) }),
    Text: element("span"),
    TextInput: element("input"),
    View: element("div")
  };
});

import { MobileCollaborationViewContent } from "./MobileCollaborationView";
import type { MobileWorkerTarget } from "./mobile-collaboration";

const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
});

describe("MobileCollaborationViewContent in-place worker runtime switching (D3-A3)", () => {
  it("opens runtime editor for an existing local worker and submits selected backend/model/effort/fast", async () => {
    const onWorkerRuntime = vi.fn();
    const worker = create(CollaborationWorkerSchema, {
      workerId: "w-1",
      goalId: "g-1",
      label: "Reviewer",
      role: "reviewer",
      sessionId: "worker-sess-1",
      sessionGeneration: 3n,
      revision: { value: 5n },
      status: CollaborationWorkerStatus.IDLE,
      route: create(CollaborationWorkerRouteSchema, {
        backendId: "pi",
        targetId: "target-pi",
        providerId: "anthropic",
        modelId: "claude-sonnet-4-6",
        effort: "low",
        fastMode: false
      })
    });
    const tree = create(CollaborationGoalTreeSchema, {
      goal: create(CollaborationGoalSchema, {
        goalId: "g-1",
        leadSessionId: "lead-1",
        sessionGeneration: 1n,
        revision: { value: 2n },
        status: CollaborationGoalStatus.ACTIVE
      }),
      workers: [worker]
    });
    const targets: readonly MobileWorkerTarget[] = [
      {
        id: "target-pi",
        name: "Project Pi",
        backendId: "pi",
        backendName: "Pi",
        models: [
          {
            key: "anthropic::claude-sonnet-4-6",
            providerId: "anthropic",
            providerName: "Anthropic",
            modelId: "claude-sonnet-4-6",
            displayName: "Claude Sonnet 4.6",
            efforts: [{ id: "low", label: "Low", order: 0, default: true }, { id: "high", label: "High", order: 1, default: false }],
            canSetFastMode: true,
            supportsFastMode: true,
            supportsUltrafastMode: false
          }
        ],
        permissionModes: [PermissionMode.ASK, PermissionMode.AUTO],
        canSetEffort: true,
        canSetFastMode: true
      },
      {
        id: "target-codex",
        name: "Project Codex",
        backendId: "codex",
        backendName: "Codex",
        models: [
          {
            key: "openai::gpt-5.4",
            providerId: "openai",
            providerName: "OpenAI",
            modelId: "gpt-5.4",
            displayName: "GPT-5.4",
            efforts: [{ id: "medium", label: "Medium", order: 0, default: true }, { id: "high", label: "High", order: 1, default: false }],
            canSetFastMode: true,
            supportsFastMode: true,
            supportsUltrafastMode: true
          }
        ],
        permissionModes: [PermissionMode.ASK, PermissionMode.AUTO],
        canSetEffort: true,
        canSetFastMode: true
      }
    ];

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const renderTeam = () => act(async () => {
      root.render(createElement(MobileCollaborationViewContent, {
        colors: {
          surface: "#151517",
          card: "#1f1f22",
          ink: "#fafafa",
          muted: "#a1a1aa",
          border: "#27272a",
          accent: "#ff9800",
          accentInk: "#17120a",
          negative: "#ef4444"
        } as never,
        locale: "en",
        view: { role: "lead", tree },
        targets,
        showForm: false,
        configure: false,
        loading: false,
        busy: false,
        disabled: false,
        onForm: vi.fn(),
        onTarget: vi.fn(),
        onSubmit: vi.fn(),
        onCreate: vi.fn(),
        onArchive: vi.fn(),
        onWorkerRuntime,
        onOpen: vi.fn(),
        onLead: vi.fn(),
        onEnd: vi.fn(),
        onCancel: vi.fn(),
        onRefresh: vi.fn()
      }));
    });

    await renderTeam();
    const clickLabel = async (label: string) => {
      const btn = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(btn, `Expected button "${label}"`).not.toBeNull();
      await act(async () => btn!.click());
    };

    await clickLabel("Change runtime · Reviewer");
    await clickLabel("Pi · Project Pi");
    await clickLabel("Codex · Project Codex");
    await clickLabel("Reasoning effort · Backend default");
    await clickLabel("High");
    await clickLabel("Ultrafast");
    await clickLabel("Save runtime");

    expect(onWorkerRuntime).toHaveBeenCalledWith(worker, {
      backendId: "codex",
      providerId: "openai",
      modelId: "gpt-5.4",
      effortId: "high",
      fastMode: "ultrafast"
    });

    await clickLabel("Change runtime · Reviewer");
    expect(host.querySelector('button[aria-label="Save runtime"]')).not.toBeNull();
    tree.workers[0] = { ...worker, sessionGeneration: 4n };
    await renderTeam();
    expect(host.querySelector('button[aria-label="Save runtime"]')).toBeNull();
    expect(onWorkerRuntime).toHaveBeenCalledOnce();
  });
});

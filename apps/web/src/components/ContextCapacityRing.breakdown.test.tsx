// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import {
  RevisionSchema,
  SessionContextBreakdownCategoryKey,
  SessionContextBreakdownCategorySchema,
  SessionContextBreakdownSchema,
  SessionContextBreakdownTopItemSchema,
  SessionContextBudgetViewSchema,
  type SessionContextBudgetView
} from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type ProviderRuntimeView, type SessionView } from "../model.js";
import { ContextCapacityRing } from "./ContextCapacityRing.js";

const roots: Root[] = [];
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function makeBudgetView(sessionId: string, accountFingerprint: string, preview: string, mismatchBreakdownFp?: string): SessionContextBudgetView {
  return create(SessionContextBudgetViewSchema, {
    sessionId,
    generation: 1n,
    target: { backendId: "pi", providerId: "openai", modelId: "gpt-5" },
    defaultWindowTokens: 200_000n,
    maximumWindowTokens: 200_000n,
    effectiveWindowTokens: 200_000n,
    revision: create(RevisionSchema, { value: 1n }),
    sourceRevision: "src-1",
    canConfigure: true,
    accountFingerprint,
    breakdown: create(SessionContextBreakdownSchema, {
      sessionId,
      accountFingerprint: mismatchBreakdownFp ?? accountFingerprint,
      reportedContextTokens: 50_000n,
      reportedContextWindow: 200_000n,
      estimatedVisibleTokens: 32_000n,
      totalBasisTokens: 50_000n,
      messageCount: 4,
      categories: [
        create(SessionContextBreakdownCategorySchema, {
          key: SessionContextBreakdownCategoryKey.USER,
          estimatedTokens: 6_000n,
          share: 0.12,
          itemCount: 1
        }),
        create(SessionContextBreakdownCategorySchema, {
          key: SessionContextBreakdownCategoryKey.TOOLS,
          estimatedTokens: 26_000n,
          share: 0.52,
          itemCount: 2
        }),
        create(SessionContextBreakdownCategorySchema, {
          key: SessionContextBreakdownCategoryKey.UNATTRIBUTED,
          estimatedTokens: 18_000n,
          share: 0.36,
          itemCount: 1
        })
      ],
      topItems: [
        create(SessionContextBreakdownTopItemSchema, {
          eventId: "ev-tool-1",
          category: SessionContextBreakdownCategoryKey.TOOLS,
          role: "tool_result",
          label: "Read",
          preview,
          estimatedTokens: 26_000n,
          share: 0.52,
          createdAt: 1_700_000_000_000n,
          mediaCount: 0,
          truncated: true
        })
      ],
      hasTruncatedToolResults: true,
      hasContextRebuild: false,
      computedAt: 1_700_000_005_000n
    })
  });
}

function makeController(
  read: AppController["getSessionContextBudget"],
  accountBalanceRevision: string
): AppController {
  const snapshot = emptySnapshot();
  const provider = {
    backendId: "pi",
    id: "openai",
    name: "OpenAI",
    kind: "subscription",
    authenticationState: "authenticated",
    accountBalanceRevision,
    capabilities: new Set<string>()
  } as unknown as ProviderRuntimeView;
  return {
    state: {
      connectionState: "connected",
      connectionGeneration: 1,
      activeProfile: { id: "profile-1", serverId: "server-1", origin: "http://localhost:3685" },
      snapshot: { ...snapshot, providers: [provider] }
    },
    getSessionContextBudget: read
  } as unknown as AppController;
}

describe("ContextCapacityRing breakdown inspector", () => {
  it("opens the CWeb 0px inspector popover, renders breakdown, jumps to messages, and runs compact", async () => {
    const read = vi.fn(async () => makeBudgetView("sess-1", "fp-alpha", "const result = readFile();"));
    const onCompact = vi.fn();
    const onJumpToMessage = vi.fn();
    const controller = makeController(read, "bal-rev-1");
    const session = {
      id: "sess-1",
      generation: 1n,
      backendId: "pi",
      model: { providerId: "openai", modelId: "gpt-5", contextWindow: 200_000 },
      context: { usedTokens: 50_000, contextWindow: 200_000, reservedTokens: 150_000, utilizationRatio: 0.25 }
    } as SessionView;

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <ContextCapacityRing
          controller={controller}
          session={session}
          context={session.context}
          modelContextWindow={200_000}
          onCompact={onCompact}
          onJumpToMessage={onJumpToMessage}
          t={t}
        />
      );
    });

    expect(read).not.toHaveBeenCalled();
    const trigger = host.querySelector<HTMLButtonElement>("button.context-capacity-ring")!;
    await act(async () => {
      trigger.click();
    });

    expect(read).toHaveBeenCalledWith("sess-1", 1n, expect.any(AbortSignal), {
      reportedContextTokens: 50_000,
      reportedContextWindow: 200_000
    });
    const dialog = host.querySelector<HTMLElement>('[role="dialog"].context-inspector-popover')!;
    expect(dialog).not.toBeNull();
    expect(dialog.dataset["accountFingerprint"]).toBe("fp-alpha");
    expect(dialog.textContent).toContain("const result = readFile();");
    expect(dialog.textContent).toContain(t("context.breakdown.truncatedBadge"));
    expect(dialog.textContent).toContain(t("context.breakdown.truncatedNote"));

    const itemButton = dialog.querySelector<HTMLButtonElement>("button.context-breakdown__item")!;
    await act(async () => {
      itemButton.click();
    });
    expect(onJumpToMessage).toHaveBeenCalledWith("ev-tool-1");
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    // Reopen and trigger compact action
    await act(async () => {
      trigger.click();
    });
    const compactButton = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === t("context.panel.compactAction"))!;
    await act(async () => {
      compactButton.click();
    });
    expect(onCompact).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("clears previous account breakdown immediately when provider account switches or fingerprint mismatches", async () => {
    let resolveNext!: (view: SessionContextBudgetView) => void;
    const read = vi.fn()
      .mockResolvedValueOnce(makeBudgetView("sess-1", "fp-alpha", "alpha-secret-preview"))
      .mockImplementationOnce(() => new Promise<SessionContextBudgetView>((resolve) => {
        resolveNext = resolve;
      }));

    const session = {
      id: "sess-1",
      generation: 1n,
      backendId: "pi",
      model: { providerId: "openai", modelId: "gpt-5", contextWindow: 200_000 },
      context: { usedTokens: 50_000, contextWindow: 200_000, reservedTokens: 150_000, utilizationRatio: 0.25 }
    } as SessionView;

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <ContextCapacityRing
          controller={makeController(read, "bal-rev-alpha")}
          session={session}
          context={session.context}
          modelContextWindow={200_000}
          t={t}
        />
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>("button.context-capacity-ring")!.click();
    });
    expect(host.textContent).toContain("alpha-secret-preview");

    // Switch provider account: old account preview must clear immediately while new read is pending.
    await act(async () => {
      root.render(
        <ContextCapacityRing
          controller={makeController(read, "bal-rev-beta")}
          session={session}
          context={session.context}
          modelContextWindow={200_000}
          t={t}
        />
      );
    });
    expect(host.textContent).not.toContain("alpha-secret-preview");
    expect(host.textContent).toContain(t("context.breakdown.loading"));

    // A mismatched fingerprint payload from server must also be discarded rather than displayed.
    await act(async () => {
      resolveNext(makeBudgetView("sess-1", "fp-beta", "leaked-alpha-preview", "fp-alpha"));
    });
    expect(host.textContent).not.toContain("leaked-alpha-preview");
    expect(host.textContent).toContain(t("context.breakdown.empty"));
  });
});

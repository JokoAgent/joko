// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type BackendView, type ModelView, type SessionView } from "../model.js";
import { readAppDefaultModelPreference, setAppDefaultModelPreference } from "../app-default-model-preferences.js";
import { SessionPane } from "./SessionPane.js";

vi.mock("./Composer.js", () => ({
  Composer: ({ controls }: { readonly controls?: React.ReactNode }) => (
    <div data-testid="composer-toolbar">{controls}</div>
  )
}));
vi.mock("./Timeline.js", () => ({ Timeline: () => null, StreamingMarkdown: () => null }));

const roots: Root[] = [];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  window.localStorage.clear();
});
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const modelA: ModelView = {
  backendId: "backend", providerId: "provider", providerName: "Provider", modelId: "model-a", name: "Model A",
  available: true, supportsImages: false, supportsFast: true, efforts: ["low", "high"],
  inputModalities: ["text"], outputModalities: ["text"], contextWindow: 8192, maximumOutputTokens: 2048,
  inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
};
const modelB: ModelView = { ...modelA, modelId: "model-b", name: "Model B" };
const backend: BackendView = {
  id: "backend", name: "Backend", health: "healthy", version: "1",
  capabilities: new Map(["input.text", "model.switch", "model.effort", "model.fast_mode"].map(name => [name, { name, supported: true, options: [] }]))
};
const session: SessionView = {
  id: "session-remote-1", backendId: "backend", targetId: "target", name: "Remote Task", state: "idle", generation: 1n,
  pinned: false, archived: false, updatedAt: 1, fastMode: false, planMode: false, permissionMode: "ask", effort: "low", model: modelA
};

it("writes back the switched model to the controlled computer only after setModel succeeds, preserving local defaults and blocking guests", async () => {
  const localDefault = { backendId: "backend", providerId: "provider", modelId: "model-a", effort: "low", fastMode: false as const };
  setAppDefaultModelPreference("computer-a", localDefault);

  const setModel = vi.fn<AppController["setModel"]>(async () => undefined);
  const requestAppDefaultModel = vi.fn(async (input: { readonly requested: typeof localDefault; readonly sessionId?: string }) => input.requested);
  const snapshot = { ...emptySnapshot(), revision: 1n, sessions: [session], backends: [backend], models: [modelA, modelB] };

  const mountPane = async (sessionAccess: "owner" | "guest" = "owner") => {
    const controller = {
      setModel,
      setPlanMode: vi.fn(async () => undefined),
      refreshProviderModels: vi.fn(async () => undefined),
      getPortableReplacementCleanup: vi.fn(async () => undefined),
      listPartners: vi.fn(async () => ({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0, errorCount: 0, updatedAt: 0, templates: [], avatarPresets: [] } })),
      loadSessionTimelinePage: vi.fn(async () => ({ items: [] })),
      loadSessionTimelineAround: vi.fn(async () => []),
      saveDraft: vi.fn(async () => undefined),
      navigate: vi.fn(),
      appDefaultModelUi: {
        watchAppDefaultModel: vi.fn(),
        syncAppDefaultModel: vi.fn(),
        claimAppDefaultModel: vi.fn(),
        getAppDefaultModel: vi.fn(async () => ({ current: localDefault, hasLiveOwner: true })),
        requestAppDefaultModel
      },
      state: {
        ready: true, connectionState: "connected", connectionGeneration: 2, navigationRevision: 1,
        activeProfile: { id: "profile-b", serverId: "computer-b", deviceId: "dev-a", name: "Computer B", origin: "http://127.0.0.1:2" },
        sessionAccess: sessionAccess === "guest"
          ? { role: "guest" as const, memberId: "member-1", editableQueueItemIds: new Set<string>() }
          : { role: "host" as const, editableQueueItemIds: new Set<string>() },
        ...(sessionAccess === "guest" ? {
          taskSource: {
            kind: "joined" as const, joinId: "join-1", remoteServerId: "computer-b", shareId: "share-1",
            memberId: "member-1", sessionId: session.id, generation: 1n, memberGeneration: 1n,
            homeProfileId: "profile-b", homeServerId: "computer-b", homeOrigin: "http://127.0.0.1:2"
          }
        } : {}),
        preferences: DEFAULT_UI_PREFERENCES, snapshot, route: { kind: "session", sessionId: session.id }
      }
    } as unknown as AppController;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(
      <SessionPane controller={controller} session={session} backend={backend} reviewReadOnly={false}
        models={[modelA, modelB]} timeline={[]} timelineHasEarlier={false} timelineHistoryLoading={false}
        onLoadEarlierTimeline={async () => undefined} extensionWidgets={[]} extensionStatuses={[]} queue={[]}
        extraDirectories={[]} resources={[]} commandRefreshSignal={[]} remainingInteractions={0}
        navigationOpen inspectorOpen t={key => key} runAction={(_k, action) => { void action().catch(() => undefined); }}
        onOpenNavigation={() => undefined} onOpenInspector={() => undefined} onRename={() => undefined}
        onDelete={() => undefined} onArchive={() => undefined} onCopyTaskLink={() => undefined} />
    ));
    return { host, unmount: async () => { await act(async () => root.unmount()); roots.splice(roots.indexOf(root), 1); host.remove(); } };
  };

  // 1. Successful session model switch writes back with sessionId and keeps computer-a untouched.
  const ownerView = await mountPane("owner");
  await act(async () => ownerView.host.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const rowB = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(el => el.textContent?.includes("Model B"))!;
  expect(rowB).toBeDefined();
  await act(async () => rowB.click());
  await vi.waitFor(() => expect(requestAppDefaultModel).toHaveBeenCalledWith(
    { requested: { backendId: "backend", providerId: "provider", modelId: "model-b", effort: "low", fastMode: false }, sessionId: "session-remote-1" },
    expect.any(AbortSignal)
  ));
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(localDefault);
  expect(readAppDefaultModelPreference("computer-b").current).toMatchObject({ modelId: "model-b" });

  // 2. Failed setModel must NOT write back to the remote peer.
  requestAppDefaultModel.mockClear();
  setModel.mockRejectedValueOnce(new Error("Switch rejected by backend"));
  await act(async () => ownerView.host.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const rowA = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(el => el.textContent?.includes("Model A"))!;
  await act(async () => rowA.click());
  await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(2));
  expect(requestAppDefaultModel).not.toHaveBeenCalled();
  await ownerView.unmount();

  // 3. Guest session model switch must NOT write back to the host's default model.
  requestAppDefaultModel.mockClear();
  const guestView = await mountPane("guest");
  await act(async () => guestView.host.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const guestRowB = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(el => el.textContent?.includes("Model B"))!;
  await act(async () => guestRowB.click());
  await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(3));
  expect(requestAppDefaultModel).not.toHaveBeenCalled();
  await guestView.unmount();
});

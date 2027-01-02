// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MobilePartnerDirectoryScreen,
  type MobilePartnerDirectoryScreenProps
} from "./MobilePartnerDirectoryScreen";
import type {
  MobilePartnerCatalog,
  MobilePartnerDirectoryProfile,
  MobilePartnerDirectoryTransport
} from "./mobile-partner-directory";
import type { MobilePartnerInitializationTransport } from "./mobile-partner-initialization";
import type { MobilePartnerCreationTransport } from "./mobile-partner-creation";
import type { MobilePartnerDeletionTransport } from "./mobile-partner-deletion";
import { create } from "@bufbuild/protobuf";
import * as groupWire from "@joko/contracts";
import { RunState, SessionState, SnapshotSchema, PartnerImportEditor, PartnerImportReceipts, PartnerImportPreviewPageSchema,
  PartnerImportSourceSchema, PartnerImportResultSchema, PartnerImportCategory, PartnerImportStatus, PartnerImportSourceKind, type PartnerImportApi } from "@joko/contracts";
import type { MobilePartnerDirectoryObservation } from "./mobile-partner-activity";
import type { MobilePartnerWorkingTransport } from "./mobile-partner-working";
import type { MobileComposerRichInputProps } from "./MobileComposerRichInput";
import type { MobileGroupAttachmentTransport } from "./mobile-partner-groups";
import type { MobileLocalComposerAttachment } from "./mobile-attachments";
import { MobilePhotoLibrary } from "./mobile-photo-library";
import { MobileAttachmentFiles } from "./mobile-attachment-files";
import * as partnerPhoto from "./mobile-partner-avatar";
import { MobilePartnerRoster, mobilePartnerRosterSourceKey, type MobilePartnerRosterSourceTransport } from "./mobile-partner-roster";
vi.mock("lucide-react-native", () => ({ BellOff: () => null }));
import { MobileHomePartners, type MobileHomePartnerEntry } from "./MobileHomePartners";
import { MobilePartnerGroupRoster, type MobilePartnerGroupSelection } from "./mobile-partner-group-roster";
import { mobileMessage } from "./mobile-messages";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type GroupScrollEvent = { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } };
type GroupCellLayout = (event: { nativeEvent: { layout: { y: number; height: number } } }) => void;
type GroupListEvents = {
  onScroll?: (event: GroupScrollEvent) => void;
  onScrollBeginDrag?: () => void;
  onScrollEndDrag?: (event: GroupScrollEvent) => void;
  onMomentumScrollBegin?: () => void;
  onMomentumScrollEnd?: (event: GroupScrollEvent) => void;
  onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onContentSizeChange?: (width?: number, height?: number) => void;
};
const native = vi.hoisted(() => ({
  platform: "ios", back: undefined as undefined | (() => boolean), dismiss: undefined as undefined | (() => void),
  viewable: undefined as undefined | ((items: unknown) => void), composer: undefined as MobileComposerRichInputProps | undefined,
  groupCell: undefined as GroupCellLayout | undefined,
  groupList: undefined as GroupListEvents | undefined, scrollToEnd: vi.fn()
}));
vi.mock("react-native-svg", () => import("./test/mobile-partner-svg"));
vi.mock("./MobileComposerRichInput", async () => {
  const React = await import("react");
  return { MobileComposerRichInput: React.forwardRef((props: MobileComposerRichInputProps, ref) => {
    native.composer = props; React.useImperativeHandle(ref, () => ({ focus() {}, blur() {} }));
    return React.createElement("input", { "aria-label": props.accessibilityLabel, value: props.draft.text, disabled: !props.editable,
      onInput: (event: React.FormEvent<HTMLInputElement>) => { const text = event.currentTarget.value; props.onEdit({ draft: { ...props.draft, text }, selection: { start: text.length, end: text.length } }, props.draft); } });
  }) };
});
vi.mock("./MobileMarkdownMessage", async () => { const React = await import("react"); return { MobileMarkdownMessage: ({ text }: { text: string }) => React.createElement("span", {}, text) }; });
vi.mock("./MobileInteractionSheet", () => ({ MobileInteractionSheet: () => null }));
vi.mock("./MobileImageLightbox", () => ({ MobileImageLightbox: () => null }));
vi.mock("./MobileMediaPlayer", () => ({ MobileMediaPlayer: () => null }));
vi.mock("./MobileModelViewer", () => ({ MobileModelViewer: () => null }));
vi.mock("./MobileGroupIcon", () => ({ MobileGroupIcon: () => null }));
vi.mock("./MobileActionSheet", async () => { const React = await import("react"); return { MobileActionSheet: ({ visible, items, onClose, onAction }: { visible: boolean; items: readonly { id: string; label: string; disabled?: boolean }[]; onClose(): void; onAction(id: string): void }) => visible ? React.createElement("div", {}, items.map(item => React.createElement("button", { key: item.id, "aria-label": item.label, disabled: item.disabled, onClick: () => { onClose(); onAction(item.id); } }, item.label))) : null }; });
vi.mock("./MobilePhotoLibrarySheet", () => ({ MobilePhotoLibrarySheet: () => null }));
vi.mock("./mobile-image-output", () => ({ mobileImageOutput: { perform: vi.fn() } }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("react-native-safe-area-context", async () => {
  const React = await import("react");
  return { SafeAreaView: ({ children }: { children: React.ReactNode }) => React.createElement("div", {}, children),
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
vi.mock("./MobileKeyboardAvoidingView", async () => {
  const React = await import("react");
  return { MobileKeyboardAvoidingView: ({ children }: { children: React.ReactNode }) => React.createElement("div", {}, children),
    useMobileKeyboardState: () => ({ height: 0, visible: false }) };
});
vi.mock("./MobilePartnerPresenceRing", async () => {
  const React = await import("react");
  return { MobilePartnerPresenceRing: ({ active }: { active: boolean }) => active
    ? React.createElement("span", { "data-testid": "partnerDirectory.presenceRing" }) : null };
});
vi.mock("./MobileWorkingStatusText", async () => {
  const React = await import("react");
  return { MobileWorkingStatusText: ({ text }: { text: string }) => React.createElement("span", { "data-testid": "partnerDirectory.caption" }, text) };
});
vi.mock("./MobilePartnerCreateSheet", async () => {
  const React = await import("react");
  return { MobilePartnerCreateSheet: ({ visible }: { visible: boolean }) => visible ? React.createElement("div", { "data-testid": "partnerCreation.sheet" }) : null };
});

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ accessibilityLabel, accessibilityRole, accessibilityState,
    accessibilityHint: _accessibilityHint, accessible: _accessible, onPress, disabled,
    keyboardShouldPersistTaps: _keyboard, contentContainerStyle: _container, nestedScrollEnabled: _nested, horizontal: _horizontal,
    showsHorizontalScrollIndicator: _indicators,
    accessibilityLiveRegion: _live, accessibilityActions: _actions, onLongPress, onAccessibilityAction: _action, hitSlop: _hitSlop, numberOfLines: _numberOfLines, testID, ...props }: Record<string, unknown> & {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityHint?: string;
      accessibilityState?: { checked?: boolean; disabled?: boolean };
      onPress?: () => void;
      onLongPress?: () => void;
      disabled?: boolean;
      numberOfLines?: number;
      testID?: string;
    }) => React.createElement(tag, {
      ...props,
      ...((props.style as { measureGroup?: boolean })?.measureGroup ? {
        ref: (node: HTMLElement | null) => { if (node) native.groupCell = props.onLayout as GroupCellLayout; }
      } : {}),
      ...(accessibilityLabel ? { "aria-label": accessibilityLabel } : {}),
      ...(accessibilityRole ? { role: accessibilityRole } : {}),
      ...(accessibilityState?.checked === undefined ? {} : { "aria-checked": accessibilityState.checked }),
      ...(accessibilityState?.disabled === undefined ? {} : { "aria-disabled": accessibilityState.disabled }),
      ...(onPress ? { onClick: onPress } : {}),
      ...(onLongPress ? { onContextMenu: onLongPress } : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(testID ? { "data-testid": testID } : {}),
      "data-native-background": Object.assign({}, ...[props.style].flat()).backgroundColor,
      style: { flexWrap: (props.style as React.CSSProperties | undefined)?.flexWrap, opacity: Object.assign({}, ...[props.style].flat()).opacity }
    }, props.children);
  return {
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Image: ({ source, testID }: { source: { uri: string }; testID?: string }) => React.createElement("img", { src: source.uri, "data-testid": testID }),
    Platform: { get OS() { return native.platform; }, select: (options: Record<string, unknown>) => options[native.platform] ?? options.default },
    ActivityIndicator: () => React.createElement("span", { "data-loading": true }),
    BackHandler: { addEventListener: (_name: string, handler: () => boolean) => {
      native.back = handler;
      return { remove: () => { if (native.back === handler) native.back = undefined; } };
    } },
    FlatList: React.forwardRef(({ data, renderItem, ListEmptyComponent, ListHeaderComponent, ListFooterComponent, onViewableItemsChanged, CellRendererComponent: Cell,
      onScroll, onContentSizeChange, onLayout, onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd, testID }: GroupListEvents & {
      testID?: string;
      data: readonly unknown[];
      CellRendererComponent?: React.ComponentType<{ item: unknown; style: { measureGroup: boolean }; children: React.ReactNode }>;
      renderItem: (value: { item: unknown; index: number }) => React.ReactNode;
      ListEmptyComponent?: React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
      onViewableItemsChanged?: (items: unknown) => void;
    }, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToEnd: native.scrollToEnd, scrollToIndex: vi.fn(), scrollToOffset: vi.fn() }), []);
      if (testID === "partnerGroups.messages") native.groupList = {
        onScroll, onContentSizeChange, onLayout, onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd
      };
      if (onViewableItemsChanged) native.viewable = onViewableItemsChanged;
      return React.createElement("div", {}, ListHeaderComponent, data.length === 0 ? ListEmptyComponent
        : data.map((item, index) => Cell && testID === "partnerGroups.messages"
          ? React.createElement(Cell, { key: index, item, style: { measureGroup: true }, children: renderItem({ item, index }) })
          : React.createElement(React.Fragment, { key: index }, renderItem({ item, index }))), ListFooterComponent);
    }),
    Alert: { alert: vi.fn() },
    Pressable: element("button"),
    Modal: ({ visible, children, onDismiss }: { visible: boolean; children: React.ReactNode; onDismiss?: () => void }) => {
      if (onDismiss) native.dismiss = onDismiss;
      return visible ? React.createElement("div", { role: "dialog", "data-testid": "partnerDeletion.sheet" }, children) : null;
    },
    ScrollView: element("div"),
    RefreshControl: () => null,
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
    Text: element("span"),
    TextInput: ({ accessibilityLabel, onChangeText, value, testID, autoCorrect: _autoCorrect,
      clearButtonMode: _clearButtonMode, placeholderTextColor: _placeholderTextColor, multiline: _multi, editable,
      showSoftInputOnFocus: _softInput, onSelectionChange, ...props }: {
      multiline?: boolean; editable?: boolean; showSoftInputOnFocus?: boolean;
      onSelectionChange?(event: { nativeEvent: { selection: { start: number; end: number } } }): void;
      accessibilityLabel?: string;
      onChangeText?: (value: string) => void;
      value?: string;
      testID?: string;
      autoCorrect?: boolean;
      clearButtonMode?: string;
      placeholderTextColor?: string;
    }) => React.createElement("input", { ...props, value, "aria-label": accessibilityLabel, disabled: editable === false,
      onMouseUp: (event: React.MouseEvent<HTMLInputElement>) => onSelectionChange?.({ nativeEvent: {
        selection: { start: event.currentTarget.selectionStart!, end: event.currentTarget.selectionEnd! }
      } }),
      "data-testid": testID, onChange: () => undefined,
      onInput: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(event.target.value),
      style: undefined }),
    View: element("div")
  };
});

const colors: MobilePartnerDirectoryScreenProps["colors"] = {
  background: "#fafafa", surface: "#fff", ink: "#111", muted: "#666",
  border: "#ddd", accent: "#f90", negative: "#b00", brandBackground: "#fff0d0"
};

function profile(input: Partial<MobilePartnerDirectoryProfile> & Pick<MobilePartnerDirectoryProfile,
  "partnerId" | "displayName">): MobilePartnerDirectoryProfile {
  const { partnerId, displayName, ...overrides } = input;
  return {
    partnerId,
    revision: 2n,
    profileVersion: 3n,
    displayName,
    description: "",
    avatar: "mint-crane",
    identitySource: `${displayName} works across product surfaces.`,
    templateId: "general",
    lifecycle: "active",
    initializationState: "ready",
    invitationStage: "ready",
    homeTargetId: `target-${partnerId}`,
    canonicalSessionId: `session-${partnerId}`,
    capabilities: { modelChain: [{ backendId: "backend", providerId: "provider", modelId: "model", fastMode: false }],
      permissionMode: "ask", planMode: false },
    usesDirectoryDefaults: true,
    createdAt: 1_000,
    updatedAt: 2_000,
    activity: { partnerId, unreadReplyCount: 0, artifactCount: 1, activeDelegationCount: 0,
      readThroughCursor: 0n, readUpdatedAt: 1_000 },
    ...overrides
  };
}

const ada = profile({ partnerId: "ada", displayName: "Ada", activity: {
  partnerId: "ada", unreadReplyCount: 2, latestReplyCursor: 5n, latestReplyAt: 3_000,
  artifactCount: 3, activeDelegationCount: 1, readThroughCursor: 3n, readUpdatedAt: 2_000
} });
const pending = profile({ partnerId: "pending", displayName: "Pending", initializationState: "pending",
  invitationStage: "home", canonicalSessionId: undefined });
const archived = profile({ partnerId: "archived", displayName: "Archived", lifecycle: "archived" });
const catalog: MobilePartnerCatalog = {
  directory: { revision: 4n, activeCount: 2, archivedCount: 1, errorCount: 0, updatedAt: 4_000 },
  partners: [ada, pending, archived]
};

function transport(ownerKey = "owner-a"): MobilePartnerDirectoryTransport {
  return {
    ownerKey,
    list: vi.fn(async () => catalog),
    open: vi.fn(async () => ({ sessionId: "session-ada" })),
    openImported: vi.fn()
  };
}

let container: HTMLDivElement;
let root: Root;
const onBack = vi.fn();
const onOpenTask = vi.fn();

async function render(active?: MobilePartnerDirectoryTransport, initializationTransport?: MobilePartnerInitializationTransport,
  creationTransport?: MobilePartnerCreationTransport, observation?: MobilePartnerDirectoryObservation,
  workingTransport?: MobilePartnerWorkingTransport, deletionTransport?: MobilePartnerDeletionTransport,
  resumeFactory?: MobilePartnerDirectoryScreenProps["resumeFactory"], importFactory?: MobilePartnerDirectoryScreenProps["importFactory"],
  groups?: Partial<MobilePartnerDirectoryScreenProps>) {
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => {
    root.render(createElement(MobilePartnerDirectoryScreen, {
      colors, locale: "en", transport: active, initializationTransport, creationTransport, observation, workingTransport, deletionTransport, resumeFactory, importFactory, ...groups, onBack, onOpenTask
    }));
  });
}

async function press(label: string, scope: ParentNode = container) {
  const button = Array.from(scope.querySelectorAll("button"))
    .find((candidate) => candidate.getAttribute("aria-label") === label || candidate.textContent === label);
  expect(button, `Missing accessible button ${label}`).toBeTruthy();
  await act(async () => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  root = undefined as unknown as Root;
  native.platform = "ios";
  native.back = undefined;
  native.dismiss = undefined;
  native.viewable = undefined;
  native.groupCell = undefined;
  native.groupList = undefined;
  native.scrollToEnd.mockClear();
  native.composer = undefined;
  onBack.mockReset();
  onOpenTask.mockReset();
});

function groupFixture(empty = false) {
  const group = create(groupWire.PartnerGroupSummarySchema, { id: "shared-group", name: "Shared project", revision: { value: 1n }, unreadCount: 3n,
    members: [{ partnerId: "ada", name: "Ada", status: groupWire.PartnerGroupMemberStatus.ACTIVE }, { partnerId: "pending", name: "Pending", status: groupWire.PartnerGroupMemberStatus.ACTIVE }] });
  let currentGroups = empty ? [] : [group];
  const plan = create(groupWire.PartnerGroupPlanSchema, { id: "shared-plan", groupId: group.id, revision: { value: 1n }, status: groupWire.PartnerGroupPlanStatus.WAITING, currentStep: 0,
    steps: [{ position: 0, partnerId: "ada", partnerName: "Ada", task: "Write result", status: groupWire.PartnerGroupStepStatus.FAILED }, { position: 1, partnerId: "pending", partnerName: "Pending", task: "Review result", status: groupWire.PartnerGroupStepStatus.PENDING }] });
  const message = create(groupWire.PartnerGroupMessageSchema, { id: "shared-message", sequence: 5n, kind: groupWire.PartnerGroupMessageKind.PLAN, planId: plan.id });
  const api: groupWire.PartnerGroupApi = { ownerKey: "group-owner-one", newRequestId: () => "group-creation-request-0001",
    list: vi.fn(async () => create(groupWire.ListPartnerGroupsResponseSchema, { revision: { value: 1n }, groups: currentGroups })),
    get: vi.fn(async () => create(groupWire.GetPartnerGroupResponseSchema, { detail: { group, plans: [plan], messages: [message], canContinue: true } })),
    readAvatar: vi.fn(),
    create: vi.fn(async () => { currentGroups = [group]; throw new Error("Creation response lost"); }), lookup: vi.fn(async () => create(groupWire.GetPartnerGroupCreationResponseSchema, { group })),
    retire: vi.fn(), update: vi.fn(), members: vi.fn(), remove: vi.fn(), send: vi.fn(), continue: vi.fn(async () => undefined), stop: vi.fn(), markRead: vi.fn(async () => undefined),
    planAction: vi.fn(async () => undefined), planEdit: vi.fn(async () => undefined), respond: vi.fn(), file: vi.fn(),
    changes: async function* (_after, signal) { if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })); } };
  const receipts = new Map<string, string>();
  return { api, group, plan, message, props: { groupApi: api, groupReceiptScope: "node-profile-device", groupCreationStorage: {
    getItem: async (key: string) => receipts.get(key) ?? null, setItem: async (key: string, value: string) => { receipts.set(key, value); }, removeItem: async (key: string) => { receipts.delete(key); } } }, receipts };
}
function pairedGroupsFixture(taskTransport?: (profileId: string) => MobilePartnerRosterSourceTransport["tasks"],
  observe?: (profileId: string) => MobilePartnerDirectoryObservation | undefined,
  directory: (profileId: string) => MobilePartnerCatalog = () => catalog,
  network?: (profileId: string) => import("./mobile-partner-network").MobileHomeNetworkGroups,
  pin?: (profileId: string, partner: MobilePartnerDirectoryProfile) => Promise<void>) {
  const profiles = ["first", "second"].map(id => ({ profileId: id, origin: `https://${id}.test`, serverId: `server-${id}`,
    connectionId: `connection-${id}`, deviceId: `device-${id}`, displayName: "Same node name" }));
  let sources = profiles.map((profile, index) => ({ key: mobilePartnerRosterSourceKey(profile), profile, current: index === 0 }));
  const first = groupFixture(), second = groupFixture(); first.group.name = "First group"; second.group.name = "Second group";
  first.group.lastMessage = create(groupWire.PartnerGroupPreviewSchema, { content: "First preview", createdAt: { seconds: 10n } });
  second.group.lastMessage = create(groupWire.PartnerGroupPreviewSchema, { content: "Second preview", createdAt: { seconds: 20n } });
  first.message.kind = second.message.kind = groupWire.PartnerGroupMessageKind.MESSAGE;
  first.message.content = "First conversation body"; second.message.content = "Second conversation body";
  const apis = [first.api, { ...second.api, ownerKey: "group-owner-second" }];
  const storage = { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined };
  const roster = new MobilePartnerRoster(storage, async (id, signal) => {
    const source = sources.find(item => item.profile.profileId === id)!;
    return { sourceKey: source.key, ownerKey: id, profile: source.profile, isCurrent: () => !signal.aborted, list: async () => directory(id),
      pin: pin && (partner => pin(id, partner)),
      tasks: taskTransport?.(id), observation: () => observe?.(id), canonical: async partner => ({ partner, sessionId: partner.canonicalSessionId! }) };
  });
  let secondOffline = false;
  const groupRoster = new MobilePartnerGroupRoster(storage, async (id, signal) => {
    const index = id === "first" ? 0 : 1, source = sources[index]!;
    return { sourceKey: source.key, ownerKey: `readonly-${id}`, receiptScope: `receipt-${id}`, isCurrent: () => !signal.aborted,
      readAvatar: apis[index]!.readAvatar, networkGroups: network?.(id),
      list: async caller => { if (id === "second" && secondOffline) throw new Error("Network offline"); return apis[index]!.list(caller); } };
  });
  roster.setSources(sources); groupRoster.setSources(sources);
  let active = 0;
  const claims = new Set<MobilePartnerGroupSelection>();
  const props = (): Partial<MobilePartnerDirectoryScreenProps> => ({ ...first.props, groupApi: apis[active], groupReceiptScope: `receipt-${profiles[active]!.profileId}`,
    groupSourceKey: sources[active]!.key, roster, groupRoster, groupSourceClaimCurrent: selection => claims.has(selection) && selection.sourceKey === sources[active]!.key,
    groupSourceClaimRetained: selection => claims.has(selection) && selection.sourceKey === sources[active]!.key,
    onOpenGroupSource: open });
  const adopt = async (index: number) => {
    active = index; sources = sources.map((item, row) => ({ ...item, current: row === index })); roster.setSources(sources); groupRoster.setSources(sources);
    await render(transport(`directory-${active}`), undefined, undefined, undefined, undefined, undefined, undefined, undefined, props());
  };
  const open = vi.fn(async (source: (typeof sources)[number], groupId: string | undefined, _signal: AbortSignal) => {
    const index = source.profile.profileId === "first" ? 0 : 1;
    const selection: MobilePartnerGroupSelection = { sourceKey: source.key, receiptScope: `receipt-${source.profile.profileId}`,
      ownerKey: apis[index]!.ownerKey, profileId: source.profile.profileId, ...(groupId ? { groupId } : {}) };
    claims.add(selection); await adopt(index); return selection;
  });
  return { sources: () => sources, props, adopt, open, roster, groupRoster, first, second, apis,
    failSecond: () => { secondOffline = true; groupRoster.refresh(sources[1]!.key); } };
}
it("pins the original Partner on its own computer from home, the strip and its paired directory", async () => {
  const values = new Map<string, number>();
  const pin = vi.fn(async (id: string, partner: MobilePartnerDirectoryProfile) => {
    if (partner.pinnedAt) values.delete(id); else values.set(id, 50_000);
  });
  const f = pairedGroupsFixture(undefined, undefined, id => ({ ...catalog, partners: [
    { ...ada, displayName: id + " Ada", pinnedAt: values.get(id) }
  ] }), undefined, pin);
  const onOpen = vi.fn(), storage = { getItem: async () => null, setItem: vi.fn(async () => undefined) };
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  const hold = async (item: Element | null, action: string) => {
    expect(item).toBeTruthy();
    await act(async () => item!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await press(action);
  };
  await act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage, colors, locale: "en", query: "", active: true, visible: true, canCreate: true, onOpen
  })));
  await press("Show all");
  const rows = () => container.querySelectorAll('[data-testid="partnerDirectory.item.ada"]');
  await vi.waitFor(async () => { await act(async () => {}); expect(rows()).toHaveLength(2); });
  expect(rows()[0]!.textContent).toContain("first Ada");
  await hold(rows()[1]!, "Pin");
  expect(rows()[0]!.textContent).toContain("second Ada");
  expect(rows()[0]!.textContent).toContain("Pinned");
  expect(storage.setItem).not.toHaveBeenCalled();
  await press("Collapse Partners");
  const strip = () => container.querySelector('[data-testid="home.partners.strip"]');
  expect(strip()?.querySelector("button")?.getAttribute("aria-label")).toBe("second Ada · Pinned");
  await hold(strip()?.querySelector("button") ?? null, "Unpin");
  expect(strip()?.querySelector("button")?.getAttribute("aria-label")).toBe("Second group");
  expect(onOpen).not.toHaveBeenCalled();
  await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props());
  const remote = () => container.querySelector('[data-testid="partnerDirectory.sourceItem.second.ada"]');
  await vi.waitFor(async () => { await act(async () => {}); expect(remote()).toBeTruthy(); });
  await hold(remote()!.querySelector("button"), "Pin");
  expect(remote()?.textContent).toContain("Pinned");
  expect(pin.mock.calls.map(([id, partner]) => [id, partner.partnerId, !!partner.pinnedAt])).toEqual([
    ["second", "ada", false], ["second", "ada", true], ["second", "ada", false]
  ]);
  const stale = f.roster.pinAction(f.sources()[1]!.key, f.roster.snapshot[1]!.catalog!.partners[0]!)!;
  await act(async () => { f.roster.setSources([f.sources()[0]!]); });
  await expect(stale()).rejects.toThrow("source changed");
  expect(pin).toHaveBeenCalledTimes(3);
});

it("shares the exact home pins across expanded, collapsed and source rows, including a same-id joined room", async () => {
  const values = new Map<string, string>();
  const storage = { getItem: async (key: string) => values.get(key) ?? null,
    setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }), removeItem: async (key: string) => { values.delete(key); } };
  const joined = create(groupWire.PartnerNetworkRoomSchema, { id: "shared-group", name: "Joined group", hostServerId: "host",
    joinId: "origin", selfId: "member", state: "active", availability: "available", updatedAtMs: 1n });
  const f = pairedGroupsFixture(undefined, undefined, undefined, id => ({ list: async () => id === "first" ? [joined] : [], readAvatar: vi.fn() }));
  const onOpen = vi.fn();
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  const show = () => act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage, colors, locale: "en", query: "", active: true, visible: true, canCreate: true, onOpen
  })));
  const hold = async (label: string) => {
    const row = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(row, label).toBeTruthy();
    await act(async () => row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  };
  const groupOrder = () => Array.from(container.querySelectorAll("button[aria-label]"), button => button.getAttribute("aria-label")!)
    .filter(label => /^(First|Second|Joined) group/u.test(label));
  await show();
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => !!item.networkRooms)).toBe(true)); });
  await press("Show all");
  await hold("First group"); await press("Pin");
  expect(groupOrder()).toEqual(["First group · Pinned", "Second group", "Joined group"]);
  await press("Collapse Partners");
  await hold("Joined group"); await press("Pin");
  await hold("Second group"); await press("Pin");
  expect(groupOrder()).toEqual(["Second group · Pinned", "Joined group · Pinned", "First group · Pinned"]);
  expect(onOpen).not.toHaveBeenCalled();
  await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), groupCreationStorage: storage });
  const second = () => container.querySelector('[data-testid="partnerGroups.sourceItem.second.shared-group"]');
  await vi.waitFor(async () => { await act(async () => {}); expect(second()?.getAttribute("aria-label")).toContain("Pinned"); });
  await hold(second()!.getAttribute("aria-label")!); await press("Unpin");
  expect(second()?.getAttribute("aria-label")).not.toContain("Pinned");
  expect(f.open).not.toHaveBeenCalled();
  await show();
  await vi.waitFor(async () => { await act(async () => {}); expect(groupOrder()).toEqual(["Joined group · Pinned", "First group · Pinned", "Second group"]); });
  await hold("Second group");
  const calls = storage.setItem.mock.calls.length;
  await act(async () => { f.failSecond(); await vi.waitFor(() => expect(f.groupRoster.snapshot[1]?.status).toBe("offline")); });
  await press("Pin");
  expect(storage.setItem).toHaveBeenCalledTimes(calls);
  expect(onOpen).not.toHaveBeenCalled();
});
it("counts the live home groups once per source, separates personal mentions and opens the exact remote membership", async () => {
  const { roomPositionOwner } = await import("./mobile-network-reading");
  const remote = (name: string, count: bigint, mode: string, mentioned: boolean) => create(groupWire.PartnerNetworkRoomSchema, {
    id: "shared-group", name, hostServerId: "host", joinId: "joined", selfId: "member", state: "active", availability: "available",
    updatedAtMs: 50000n, unreadCount: count, notifications: { mode, mentioned }, members: [{ id: "member", state: "joined", kind: "human", name: "Chris" }]
  });
  const primary = remote("Normal group", 7n, "all", false), personal = remote("Peer mentions", 4n, "mentions", true);
  const muted = remote("Muted room", 60n, "none", true); muted.id = "muted";
  const f = pairedGroupsFixture(undefined, undefined, undefined, id => ({
    list: async () => id === "first" ? [primary] : [personal, muted], readAvatar: vi.fn()
  }));
  const storage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }, onOpen = vi.fn();
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage, colors, locale: "en", query: "", active: true, visible: true, canCreate: true, onOpen
  })));
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => !!item.networkRooms)).toBe(true)); });
  await press("Show all");
  expect(container.querySelector('[data-testid="group.count.mention"]')?.textContent).toBe("@4");
  expect(Array.from(container.querySelectorAll('[data-testid="group.count.ordinary"]'), item => item.textContent).sort()).toEqual(["3", "3", "7"]);
  expect(container.textContent).toContain("Muted room");
  await press("Collapse Partners");
  expect(container.querySelector('[data-testid="home.partners.groupTotal"]')?.textContent).toBe("13");
  expect(container.querySelectorAll('[data-testid="home.partners.mentioned"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-testid="home.partners.groupMention"]')).toHaveLength(1);
  await press("Peer mentions");
  const source = f.sources()[1]!, entry = { kind: "network" as const, sourceKey: source.key, id: roomPositionOwner(source.key, personal) };
  expect(onOpen).toHaveBeenCalledWith(entry);
  const onOpenNetworkSource = vi.fn(async () => {}), consumed = vi.fn();
  await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), initialHomeEntry: entry, onHomeEntryConsumed: consumed, onOpenNetworkSource });
  expect(consumed).toHaveBeenCalledOnce();
  expect(onOpenNetworkSource).toHaveBeenCalledWith(source, entry.id, expect.any(AbortSignal));
  expect(f.open).not.toHaveBeenCalled();
});
it("mixes all saved-source Partners and groups in home activity order, retains collapse, searches names and blocks stale group entry", async () => {
  const f = pairedGroupsFixture(), values = new Map<string, string>(), open = vi.fn();
  const firstJpeg = Uint8Array.of(255, 216, 255, 1, 255, 217), secondJpeg = Uint8Array.of(255, 216, 255, 2, 255, 217);
  f.first.group.avatarSha256 = createHash("sha256").update(firstJpeg).digest("hex");
  f.second.group.avatarSha256 = createHash("sha256").update(secondJpeg).digest("hex");
  vi.mocked(f.apis[0]!.readAvatar).mockResolvedValue(firstJpeg);
  vi.mocked(f.apis[1]!.readAvatar).mockResolvedValue(secondJpeg);
  const storage = { getItem: async (key: string) => values.get(key) ?? null,
    setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }) };
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  const show = async (query = "", active = true, visible = true) => act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage, colors, locale: "en", query, active, visible, canCreate: true, onOpen: open
  })));
  await show();
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")
    && f.roster.snapshot.every(item => item.status === "online")).toBe(true)); });
  const groupPhoto = (label: string) => container.querySelector(`button[aria-label="${label}"] img`)?.getAttribute("src");
  const checkGroupButtons = () => {
    for (const [source, label] of [["first", "First group"], ["second", "Second group"]]) {
      const buttons = container.querySelectorAll<HTMLButtonElement>(`button[data-testid="home.partners.group.${source}.shared-group"]`);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]?.getAttribute("aria-label")).toBe(label);
      expect(buttons[0]?.disabled).toBe(false);
    }
  };
  checkGroupButtons();
  expect(Array.from(container.querySelectorAll('[data-testid="group.count.ordinary"]'), item => item.textContent)).toEqual(["3", "3"]);
  expect(groupPhoto("First group")).toBe(groupWire.partnerGroupAvatarUri(firstJpeg));
  expect(groupPhoto("Second group")).toBe(groupWire.partnerGroupAvatarUri(secondJpeg));
  expect(f.apis[0]!.readAvatar).toHaveBeenCalledWith("shared-group", f.first.group.avatarSha256, expect.any(AbortSignal));
  expect(f.apis[1]!.readAvatar).toHaveBeenCalledWith("shared-group", f.second.group.avatarSha256, expect.any(AbortSignal));
  expect(container.textContent!.indexOf("Second group")).toBeLessThan(container.textContent!.indexOf("First group"));
  expect(container.querySelectorAll('[data-testid="partnerDirectory.item.ada"]')).toHaveLength(1);
  const expand = container.querySelectorAll<HTMLButtonElement>('[data-testid="home.partners.showAll"]');
  expect(expand).toHaveLength(1);
  expect(expand[0]?.getAttribute("aria-label")).toBe("Show all");
  await press("Show all");
  expect(container.querySelector('[data-testid="home.partners.showAll"]')).toBeNull();
  expect(container.querySelector('[data-testid="home.partners.showLess"]')?.getAttribute("aria-label")).toBe("Show less");
  expect(container.querySelectorAll('[data-testid="partnerDirectory.item.ada"]')).toHaveLength(2);
  checkGroupButtons();
  expect(container.textContent).not.toContain("Archived");
  await press(mobileMessage("en", "home.partners.create")); await press(groupWire.partnerGroupMessages("en").create);
  expect(open).toHaveBeenLastCalledWith({ kind: "create-group" });
  await press("Collapse Partners"); expect(container.querySelector('[data-testid="home.partners.strip"]')).not.toBeNull();
  checkGroupButtons();
  expect(container.querySelector('[data-testid="home.partners.groupTotal"]')?.textContent).toBe("6");
  expect(container.querySelector('[data-testid="home.partners.strip"] [data-testid="group.count.ordinary"]')).toBeNull();
  expect(groupPhoto("Second group")).toBe(groupWire.partnerGroupAvatarUri(secondJpeg));
  expect(storage.setItem).toHaveBeenLastCalledWith("joko.mobile.home-partners.v1", "collapsed");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="home.partners.groupTotal"]')!.click());
  expect(container.querySelector('[data-testid="home.partners.strip"]')).toBeNull();
  expect(container.querySelectorAll('[data-testid="partnerDirectory.item.ada"]')).toHaveLength(2);
  expect(container.querySelector('[data-testid="home.partners.groupTotal"]')).toBeNull();
  await press("Collapse Partners");
  await show("Second group"); expect(container.querySelector('[data-testid="home.partners.strip"]')).toBeNull();
  expect(container.textContent).toContain("Second group"); expect(container.textContent).not.toContain("First group");
  const second = container.querySelector<HTMLButtonElement>('button[aria-label="Second group"]')!;
  await act(async () => second.click());
  expect(open).toHaveBeenLastCalledWith({ kind: "group", sourceKey: f.sources()[1]!.key, id: "shared-group" });
  await act(async () => { f.failSecond(); await vi.waitFor(() => expect(f.groupRoster.snapshot[1]?.status).toBe("offline")); });
  expect(groupPhoto("Second group")).toBeUndefined();
  expect(container.textContent).toContain("Second preview"); expect(container.querySelector<HTMLButtonElement>('button[aria-label="Second group"]')!.disabled).toBe(true);
  await show(""); expect(container.querySelector('[data-testid="home.partners.strip"]')).not.toBeNull();
  await show("", false); expect(f.roster.transport(f.sources()[0]!.key)).toBeUndefined();
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Create Partner or group"]')!.disabled).toBe(true);
  await show("", false, false); expect(container.querySelector('[data-testid="home.partners"]')).toBeNull();
});

it.each(["first", "second"])("reads a hidden channel inline on the %s home source without selecting a public task", async id => {
  const task = create(groupWire.PartnerGlanceRowSchema, { sessionId: "hidden", targetId: "guest", generation: 3n,
    creatorPartnerId: ada.partnerId, readOnly: true, title: "Channel", online: true, phase: groupWire.PartnerGlancePhase.RUNNING,
    channel: { connectionKey: "im", bindingKey: "local", displayName: "IM", backendId: "pi", activityAt: { seconds: 1n }, sessionRevision: { value: 3n } } });
  const readChannel = vi.fn(async () => create(groupWire.ReadPartnerChannelResponseSchema, { messages: [{ cursor: 9n, text: "Approved text" }] }));
  const channel = vi.fn(() => ({ readChannel, pinChannel: vi.fn() })), confirm = vi.fn(), snapshot = create(SnapshotSchema);
  const f = pairedGroupsFixture(source => source === id ? { channel, list: async () => [task], confirm } : undefined,
    source => ({ ownerKey: source, online: true, snapshot }));
  const onVisibleTasks = vi.fn(), onOpen = vi.fn(), onOpenTask = vi.fn();
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, { roster: f.roster, groups: f.groupRoster,
    storage: { getItem: async () => null, setItem: async () => undefined }, colors, locale: "en", query: "", active: true, visible: true,
    canCreate: false, snapshot, onVisibleTasks, onOpen, onOpenTask })));
  await act(async () => { await vi.waitFor(() => expect(f.roster.snapshot.every(item => item.status === "online")
    && f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  if (id === "second") await press("Show all");
  await press(id === "first" ? "Ada · Tasks" : "Ada · Same node name · Tasks");
  await press("Channel · IM");
  expect(channel).toHaveBeenCalledWith(ada);
  expect(readChannel).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "hidden", generation: 3n, bindingKey: "local",
    partnerRevision: expect.objectContaining({ value: ada.revision }) }), expect.any(AbortSignal), undefined);
  expect(container.textContent).toContain("Approved text");
  expect(onVisibleTasks.mock.calls.every(([rows]) => !rows.length)).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  expect(onOpenTask).not.toHaveBeenCalled();
});

it("only claims displayed, generation-matched tasks from the active Partner's original source", async () => {
  const task = create(groupWire.PartnerGlanceRowSchema, { sessionId: "nested", targetId: "project", generation: 3n,
    creatorPartnerId: "ada", title: "Original follow-up", online: true });
  const other = create(groupWire.PartnerGlanceRowSchema, { ...task, sessionId: "other", creatorPartnerId: "someone-else", title: "Another Partner's task" });
  const list = vi.fn(async () => [task, other]);
  const confirm = vi.fn(async () => task.sessionId);
  const f = pairedGroupsFixture(id => id === "first" ? { channel: vi.fn(), list, confirm } : undefined);
  const onVisibleTasks = vi.fn(), openTask = vi.fn();
  const storage = { getItem: async () => null, setItem: async () => undefined };
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  const show = async (generation: bigint) => act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage, colors, locale: "en", query: "", active: true, visible: true, canCreate: false,
    snapshot: create(SnapshotSchema, { sessions: [task, other].map(row => ({ sessionId: row.sessionId, targetId: row.targetId,
      nativeBinding: { runtimeGeneration: generation } })) }), onVisibleTasks, onOpen: vi.fn(), onOpenTask: openTask
  })));
  await show(3n);
  await vi.waitFor(() => expect(container.querySelector('button[aria-label="Ada · Tasks"]')).not.toBeNull());
  expect(onVisibleTasks).toHaveBeenLastCalledWith([]);
  await press("Ada · Tasks");
  expect(list).toHaveBeenCalledOnce();
  expect(onVisibleTasks).toHaveBeenLastCalledWith([task]);
  expect(container.textContent).not.toContain("Another Partner's task");
  await press("Original follow-up");
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ partnerId: "ada" }), task, expect.objectContaining({ aborted: false }));
  expect(openTask).toHaveBeenCalledExactlyOnceWith("nested");
  await show(4n);
  expect(container.textContent).not.toContain("Original follow-up");
  expect(onVisibleTasks).toHaveBeenLastCalledWith([]);
});

it("ranks expanded Partner tasks and wakes the original task at its deadline without polling", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100_000);
    const rows = ["ordinary", "earlier", "later", "forever", "waiting"].map(sessionId => create(groupWire.PartnerGlanceRowSchema, {
      sessionId, title: sessionId, targetId: "project", generation: 3n, creatorPartnerId: ada.partnerId, online: true }));
    const list = vi.fn(async () => rows);
    const f = pairedGroupsFixture(id => id === "first" ? { channel: vi.fn(), list, confirm: async () => "unused" } : undefined);
    const onVisibleTasks = vi.fn();
    const snapshot = create(SnapshotSchema, { sessions: rows.map(({ sessionId, targetId }) => ({
      sessionId, targetId, nativeBinding: { runtimeGeneration: 3n },
      state: sessionId === "waiting" ? SessionState.WAITING : sessionId === "ordinary" ? SessionState.IDLE : SessionState.RUNNING,
      lastActivityAt: { seconds: sessionId === "later" ? 7n : 2n },
      ...(sessionId === "forever" || sessionId === "waiting" ? { snooze: { setAt: { seconds: 1n },
        ...(sessionId === "waiting" ? { until: { seconds: 101n } } : {}) } } : {})
    })) });
    container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
    await act(async () => root.render(createElement(MobileHomePartners, {
      roster: f.roster, groups: f.groupRoster, storage: { getItem: async () => null, setItem: async () => undefined },
      colors, locale: "en", query: "", active: true, visible: true, canCreate: false, snapshot, onVisibleTasks, onOpen: vi.fn(), onOpenTask: vi.fn()
    })));
    await press("Ada · Tasks");
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(onVisibleTasks).toHaveBeenLastCalledWith([rows[2], rows[1], rows[0]]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(onVisibleTasks).toHaveBeenLastCalledWith([rows[4], rows[2], rows[1], rows[0]]);
    expect(list).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("opens only the original room task and leaves private and replaced memberships out of the expanded group", async () => {
  const group = create(groupWire.PartnerTaskGroupSchema, { hostServerId: "studio", roomId: "one", joinId: "join-one",
    partnerId: ada.partnerId, actorId: "ada-member", name: "Team room", accessRevision: 3n });
  const task = create(groupWire.PartnerGlanceRowSchema, { sessionId: "group-task", targetId: "original-project", generation: 3n,
    creatorPartnerId: ada.partnerId, group, title: "Team follow-up", online: true });
  const privateTask = { ...task, group: undefined, sessionId: "private-task", title: "Private report" };
  const replaced = { ...task, group: { ...group, accessRevision: 4n }, sessionId: "replaced-task", title: "New membership" };
  const snoozed = { ...task, sessionId: "snoozed-task", title: "Later report" };
  const rows = [task, privateTask, replaced, snoozed];
  const confirm = vi.fn(async () => task.sessionId);
  const f = pairedGroupsFixture(id => id === "first" ? { channel: vi.fn(), list: async () => rows, confirm } : undefined,
    undefined, id => id === "first" ? { ...catalog, taskGroups: [group] } : catalog);
  const onVisibleTasks = vi.fn(), onOpenTask = vi.fn();
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, { roster: f.roster, groups: f.groupRoster,
    storage: { getItem: async () => null, setItem: async () => undefined }, colors, locale: "en", query: "", active: true, visible: true,
    canCreate: false, snapshot: create(SnapshotSchema, { sessions: rows.map(row => ({ sessionId: row.sessionId, targetId: row.targetId,
      ...(row === snoozed ? { snooze: { setAt: { seconds: 1n } } } : {}),
      nativeBinding: { runtimeGeneration: row.generation } })) }), onVisibleTasks, onOpen: vi.fn(), onOpenTask })));
  await vi.waitFor(() => expect(container.querySelector('button[aria-label="Team room · Tasks"]')).not.toBeNull());
  await press("Team room · Tasks");
  expect(onVisibleTasks).toHaveBeenLastCalledWith([task]);
  expect(container.textContent).not.toContain(privateTask.title);
  expect(container.textContent).not.toContain(replaced.title);
  expect(container.textContent).not.toContain(snoozed.title);
  await press(task.title);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ partnerId: ada.partnerId }), task, expect.any(AbortSignal));
  expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(task.sessionId);
  await press("Ada · Tasks");
  expect(onVisibleTasks).toHaveBeenLastCalledWith([privateTask]);
  expect(container.textContent).not.toContain(task.title);
});

it("opens only the original room task for a group assistant without inventing a Partner profile", async () => {
  const group = create(groupWire.PartnerTaskGroupSchema, { hostServerId: "studio", roomId: "research", joinId: "first-join",
    actorId: "assistant", assistant: true, name: "Team room", accessRevision: 3n });
  const task = create(groupWire.PartnerGlanceRowSchema, { sessionId: "assistant", targetId: "project", generation: 3n,
    group, title: "Assistant work", online: true });
  const other = { ...task, group: { ...group, joinId: "second-join" }, sessionId: "wrong", title: "Other group" };
  const list = vi.fn(async () => [task, other]), confirm = vi.fn(async () => task.sessionId);
  const f = pairedGroupsFixture(id => id === "first" ? { channel: vi.fn(), list, confirm } : undefined,
    undefined, id => id === "first" ? { ...catalog, partners: [], taskGroups: [group] } : catalog);
  const onVisibleTasks = vi.fn(), onOpenTask = vi.fn();
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, { roster: f.roster, groups: f.groupRoster,
    storage: { getItem: async () => null, setItem: async () => undefined }, colors, locale: "en", query: "", active: true, visible: true,
    canCreate: false, snapshot: create(SnapshotSchema, { sessions: [task, other].map(row => ({ sessionId: row.sessionId, targetId: row.targetId,
      nativeBinding: { runtimeGeneration: row.generation } })) }), onVisibleTasks, onOpen: vi.fn(), onOpenTask })));
  await vi.waitFor(() => expect(container.querySelector('button[aria-label="Team room · Tasks"]')).not.toBeNull());
  await press("Team room · Tasks");
  expect(list).toHaveBeenCalledExactlyOnceWith(group, expect.any(AbortSignal));
  expect(onVisibleTasks).toHaveBeenLastCalledWith([task]);
  expect(container.textContent).not.toContain(other.title);
  confirm.mockResolvedValueOnce(other.sessionId);
  await press(task.title);
  expect(onOpenTask).not.toHaveBeenCalled();
  await press(task.title);
  expect(confirm).toHaveBeenCalledWith(group, task, expect.any(AbortSignal));
  expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(task.sessionId);
});

it("keeps a second node's Partner task separate from the current home list and hands off its exact source", async () => {
  const task = create(groupWire.PartnerGlanceRowSchema, { sessionId: "same-task", targetId: "original-project", generation: 3n,
    creatorPartnerId: ada.partnerId, title: "Second node follow-up", online: true });
  const local = create(SnapshotSchema, { sessions: [{ sessionId: task.sessionId, targetId: task.targetId, nativeBinding: { runtimeGeneration: 3n } }] });
  const remote = create(SnapshotSchema, local);
  const list = vi.fn(async () => [task]), confirm = vi.fn();
  const f = pairedGroupsFixture(id => id === "second" ? { channel: vi.fn(), list, confirm } : undefined,
    id => id === "second" ? { ownerKey: id, online: true, snapshot: remote } : undefined);
  const onVisibleTasks = vi.fn(), onOpen = vi.fn(), onOpenTask = vi.fn(), onOpenSourceTask = vi.fn(async () => undefined);
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, { roster: f.roster, groups: f.groupRoster,
    storage: { getItem: async () => null, setItem: async () => undefined }, colors, locale: "en", query: "", active: true, visible: true,
    canCreate: false, snapshot: local, onVisibleTasks, onOpen, onOpenTask })));
  await act(async () => { await vi.waitFor(() => expect(f.roster.snapshot.every(item => item.status === "online")
    && f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  await press("Show all");
  await press("Ada · Same node name · Tasks");
  expect(container.textContent).toContain(task.title);
  expect(onVisibleTasks.mock.calls.every(([rows]) => rows.length === 0)).toBe(true);
  await press(task.title);
  const source = f.sources()[1]!;
  const entry: MobileHomePartnerEntry = { kind: "partner-task", sourceKey: source.key, id: ada.partnerId, revision: ada.revision, task };
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(entry);
  expect(onOpenTask).not.toHaveBeenCalled();

  await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), initialHomeEntry: entry, onOpenSourceTask });
  await act(async () => { await vi.waitFor(() => expect(onOpenSourceTask).toHaveBeenCalledExactlyOnceWith(source, ada, task, expect.any(AbortSignal))); });
});

it("draws the correct member portraits by profile and ID, using initials for missing records", async () => {
  const f = pairedGroupsFixture(undefined, undefined, profileId => ({ ...catalog,
    partners: profileId === "first" ? [{ ...pending, avatar: "peach" }, ada] : [{ ...ada, avatar: "nightfall" }],
  }));
  container = document.body.appendChild(document.createElement("div")); root = createRoot(container);
  await act(async () => root.render(createElement(MobileHomePartners, {
    roster: f.roster, groups: f.groupRoster, storage: { getItem: async () => null, setItem: async () => undefined },
    colors, locale: "en", query: "", active: true, visible: true, canCreate: true, onOpen: vi.fn(),
  })));
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")
    && f.roster.snapshot.every(item => item.status === "online")).toBe(true)); });
  const portraits = (source: string) => Array.from(container.querySelectorAll(
    `button[data-testid="home.partners.group.${source}.shared-group"] [data-testid^="partner.avatar."]`),
    node => node.getAttribute("data-testid"));
  expect(portraits("first")).toEqual(["partner.avatar.mint-crane", "partner.avatar.peach"]);
  expect(portraits("second")).toEqual(["partner.avatar.nightfall", "partner.avatar.initial"]);
  expect(container.querySelector('[data-testid="partner.avatar.initial"]')?.textContent).toBe("P");
});

it("revalidates a live Home group directly when the restarted directory poll has not settled", async () => {
  const f = pairedGroupsFixture();
  const entry: MobileHomePartnerEntry = { kind: "group", sourceKey: f.sources()[1]!.key, id: "shared-group" };
  f.roster.setActive(true);
  f.groupRoster.setActive(true);
  await vi.waitFor(() => expect(f.groupRoster.transport(entry.sourceKey)).toBeDefined());
  f.roster.setActive(false);
  f.groupRoster.setActive(false);
  const poll = vi.mocked(f.apis[1]!.list);
  let release!: () => void;
  const refresh = new Promise<void>(resolve => { release = resolve; });
  const result = await poll(new AbortController().signal);
  poll.mockImplementationOnce(async () => { await refresh; return result; });
  const consumed = vi.fn();
  try {
    await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { ...f.props(), initialHomeEntry: entry, onHomeEntryConsumed: consumed });
    await vi.waitFor(async () => { await act(async () => {}); expect(f.open).toHaveBeenCalledOnce(); });
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ key: entry.sourceKey }), entry.id, expect.any(AbortSignal));
    expect(consumed).toHaveBeenCalledOnce();
    expect(f.apis[0]!.get).not.toHaveBeenCalled();
  } finally { await act(async () => release()); }
  expect(f.open).toHaveBeenCalledOnce();
});

it("opens a home group selection once after refreshing its source and rejects a forgotten source", async () => {
  const f = pairedGroupsFixture(), consumed = vi.fn();
  const entry: MobileHomePartnerEntry = { kind: "group", sourceKey: f.sources()[1]!.key, id: "shared-group" };
  await render(transport("directory-0"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), initialHomeEntry: entry, onHomeEntryConsumed: consumed });
  await vi.waitFor(async () => { await act(async () => {}); expect(container.textContent).toContain("Second conversation body"); });
  expect(f.open).toHaveBeenCalledOnce(); expect(consumed).toHaveBeenCalledOnce();
  expect(f.apis[1]!.get).toHaveBeenCalledWith("shared-group", undefined, expect.any(AbortSignal));
  expect(f.apis[0]!.get).not.toHaveBeenCalled();
  expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ key: entry.sourceKey }), "shared-group", expect.any(AbortSignal));
  await act(async () => native.back?.());
  await render(transport("directory-1"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), initialHomeEntry: { kind: "partner", sourceKey: "forgotten-source", id: "ada" }, onHomeEntryConsumed: consumed });
  expect(f.open).toHaveBeenCalledOnce(); expect(container.querySelector('[role="alert"]')).not.toBeNull();
});
it("keeps partner directory headings, paired computer names and group summaries readable over wallpaper", async () => {
  const f = pairedGroupsFixture();
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { ...f.props(), colors: { ...colors, canvas: "transparent" } });
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  const title = Array.from(container.querySelectorAll("span")).find(element => element.textContent === "Partners");
  expect(title?.closest('[data-native-background="#fff"]')).toBeTruthy();
  for (const id of ["partnerDirectory.source.second", "partnerGroups.sourceItem.second.shared-group"]) {
    expect(container.querySelector(`[data-testid="${id}"]`)?.getAttribute("data-native-background")).toBe(colors.surface);
  }
  await act(async () => {
    f.failSecond();
    await vi.waitFor(() => expect(f.groupRoster.snapshot[1]?.status).toBe("offline"));
  });
  const cached = container.querySelector<HTMLButtonElement>('[data-testid="partnerGroups.sourceItem.second.shared-group"]')!;
  expect(cached.disabled).toBe(true);
  expect(cached.textContent).toContain("Offline · Second preview");
  expect(cached.getAttribute("data-native-background")).toBe(colors.surface);
  expect(cached.style.opacity).toBe("");
});
it("opens a same-ID group from its original source and hides its body synchronously on source change", async () => {
  const f = pairedGroupsFixture();
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props());
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  expect(container.querySelector('[data-testid="partnerGroups.sourceItem.first.shared-group"] [data-testid="group.count.ordinary"]')?.textContent).toBe("3");
  expect(container.querySelector('[data-testid="partnerGroups.sourceItem.second.shared-group"]')).not.toBeNull();
  const search = container.querySelector<HTMLInputElement>('[data-testid="partnerDirectory.search"]')!;
  await act(async () => { search.value = "Second preview"; search.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(container.querySelector('[data-testid="partnerGroups.sourceItem.first.shared-group"]')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerGroups.sourceItem.second.shared-group"]')!.click());
  expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ key: f.sources()[1]!.key }), "shared-group", expect.any(AbortSignal));
  expect(f.apis[1]!.get).toHaveBeenCalledWith("shared-group", undefined, expect.any(AbortSignal)); expect(f.apis[0]!.get).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Second conversation body");
  const title = () => container.querySelectorAll('[role="header"][data-testid="partnerGroups.title.shared-group"]');
  expect(title()).toHaveLength(1);
  expect(title()[0]!.textContent).toBe("Second group");
  await act(async () => f.adopt(0));
  expect(title()).toHaveLength(0);
  expect(container.textContent).not.toContain("Second conversation body");
  expect(container.querySelector('[data-testid="partnerGroups.composer"]')).toBeNull();
});
it("keeps failed source previews disabled and offers creation only on a live group source", async () => {
  const f = pairedGroupsFixture(), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props());
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); f.failSecond();
    await vi.waitFor(() => expect(f.groupRoster.snapshot[1]?.status).toBe("offline")); });
  const cached = container.querySelector<HTMLButtonElement>('[data-testid="partnerGroups.sourceItem.second.shared-group"]')!;
  expect(cached.disabled).toBe(true); expect(cached.textContent).toContain("Offline · Second preview");
  expect(container.querySelector('[data-testid="partnerGroups.sourceRetry.second"]')).not.toBeNull();
  await press(m.create);
  const firstChoice = mobileMessage("en", "partnerGroups.sourceChoice", { name: "Same node name", origin: "https://first.test" });
  const secondChoice = mobileMessage("en", "partnerGroups.sourceChoice", { name: "Same node name", origin: "https://second.test" });
  expect(container.querySelector(`button[aria-label="${secondChoice}"]`)).toBeNull(); await press(firstChoice);
  expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ key: f.sources()[0]!.key }), undefined, expect.any(AbortSignal));
  expect(container.querySelector(`input[aria-label="${m.name}"]`)).not.toBeNull();
  expect(f.apis[0]!.create).not.toHaveBeenCalled(); expect(f.apis[1]!.create).not.toHaveBeenCalled();
});
it("retires an unfinished source opening in background and allows a fresh foreground selection", async () => {
  const f = pairedGroupsFixture(); let settle!: (selection: MobilePartnerGroupSelection) => void;
  const opening = vi.fn((_source: Parameters<NonNullable<MobilePartnerDirectoryScreenProps["onOpenGroupSource"]>>[0], _groupId: string | undefined, _signal: AbortSignal) => new Promise<MobilePartnerGroupSelection>(resolve => { settle = resolve; }));
  const props = { ...f.props(), onOpenGroupSource: opening };
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, props);
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerGroups.sourceItem.second.shared-group"]')!.click());
  expect(opening).toHaveBeenCalledOnce();
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...props, rosterActive: false });
  expect(opening.mock.calls[0]![2].aborted).toBe(true);
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, props);
  await act(async () => { await vi.waitFor(() => expect(f.groupRoster.snapshot.every(item => item.status === "online")).toBe(true)); });
  expect(container.querySelector<HTMLButtonElement>('[data-testid="partnerGroups.sourceItem.second.shared-group"]')!.disabled).toBe(false);
  await act(async () => settle({ sourceKey: f.sources()[1]!.key, receiptScope: "receipt-second", ownerKey: f.apis[1]!.ownerKey, profileId: "second", groupId: "shared-group" }));
  expect(container.querySelector('[data-testid="partnerGroups.composer"]')).toBeNull(); expect(container.textContent).not.toContain("Second conversation body");
});
it("creates a group from the actual mixed directory and recovers its durable unknown receipt", async () => {
  const f = groupFixture(true), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props); await press(m.create);
  const name = container.querySelector<HTMLInputElement>(`input[aria-label="${m.name}"]`)!;
  await act(async () => { name.value = "Shared project"; name.dispatchEvent(new Event("input", { bubbles: true })); }); await press("Ada"); await press("Pending");
  await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${m.create}"]`)).at(-1)!.click());
  expect(f.api.create).toHaveBeenCalledTimes(1); expect(f.receipts.size).toBe(1); expect(container.textContent).toContain(m.pendingCreate);
  await press(m.checkCreate); expect(f.receipts.size).toBe(0); expect(container.querySelector('[data-testid="partnerGroups.composer"]')).not.toBeNull(); expect(f.api.markRead).not.toHaveBeenCalled();
});
function measureShortGroup() {
  const list = native.groupList!;
  list.onLayout!({ nativeEvent: { layout: { height: 500 } } });
  list.onContentSizeChange!(360, 240);
}

it("requires both positive group measurements even when the last message is already visible", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const list = native.groupList!;
  await act(async () => native.viewable!({ viewableItems: [{ item: f.message, isViewable: true }] }));
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => list.onContentSizeChange!(360, 240));
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => list.onLayout!({ nativeEvent: { layout: { height: 500 } } }));
  expect(f.api.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 5n, expect.any(AbortSignal));
});

it("follows the group tail on explicit return and signals new messages without acknowledging unseen rows", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en"), latest = mobileMessage("en", "task.returnLatest");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const button = () => container.querySelector('[data-testid="partnerGroups.latest"]');
  expect(button()).toBeNull();
  await act(async () => native.groupList!.onScroll!({ nativeEvent: {
    contentOffset: { y: 200 }, contentSize: { height: 1_600 }, layoutMeasurement: { height: 600 }
  } }));
  expect(button()?.textContent).toBe(latest);
  const next = create(groupWire.PartnerGroupMessageSchema, { id: "group-end", sequence: 6n, kind: groupWire.PartnerGroupMessageKind.ROUND_END });
  vi.mocked(f.api.get).mockResolvedValueOnce(create(groupWire.GetPartnerGroupResponseSchema, {
    detail: { group: f.group, messages: [f.message, next], plans: [f.plan], canContinue: true },
  }));
  await press(m.continue);
  expect(button()?.textContent).toBe(`${m.unread} · ${latest}`);
  expect(native.scrollToEnd).not.toHaveBeenCalled();
  await press(`${m.unread} · ${latest}`);
  expect(native.scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: true });
  await act(async () => native.groupList!.onScroll!({ nativeEvent: {
    contentOffset: { y: 450 }, contentSize: { height: 1_600 }, layoutMeasurement: { height: 600 }
  } }));
  expect(button()).toBeNull();
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => native.viewable!({ viewableItems: [{ item: next, isViewable: true }] }));
  expect(f.api.markRead).not.toHaveBeenCalled();
  const scroll = (y: number) => native.groupList!.onScroll!({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 1_600 }, layoutMeasurement: { height: 600 }
  } });
  await act(async () => scroll(952));
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => native.viewable!({ viewableItems: [{ item: f.message, isViewable: true }] }));
  await act(async () => scroll(953));
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => native.viewable!({ viewableItems: [{ item: next, isViewable: true }] }));
  expect(f.api.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 6n, expect.any(AbortSignal));
});

it("follows the group tail on a keyboard resize without scrolling over a drag or momentum", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const list = native.groupList!;
  const resize = (height: number) => list.onLayout?.({ nativeEvent: { layout: { height } } });
  const scroll = (y: number): GroupScrollEvent => ({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 1_600 }, layoutMeasurement: { height: 600 }
  } });
  list.onContentSizeChange!(400, 1_400);
  native.scrollToEnd.mockClear();
  resize(600);
  expect(native.scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  list.onScrollBeginDrag!();
  list.onContentSizeChange!(400, 1_500);
  resize(500);
  list.onScrollEndDrag!(scroll(990));
  list.onMomentumScrollBegin!();
  list.onContentSizeChange!(400, 1_600);
  resize(600);
  await act(async () => list.onMomentumScrollEnd!(scroll(500)));
  resize(400);
  expect(native.scrollToEnd).toHaveBeenCalledOnce();
  await act(async () => list.onScroll!(scroll(1_000)));
  resize(550);
  expect(native.scrollToEnd).toHaveBeenCalledTimes(2);
  resize(1_700);
  expect(native.scrollToEnd).toHaveBeenCalledTimes(2);
});

it("follows the group tail across growth, pauses at the reading boundary and resumes on return or an accepted send", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const scroll = (distance: number) => native.groupList!.onScroll!({ nativeEvent: {
    contentOffset: { y: 1_000 - distance }, contentSize: { height: 1_600 }, layoutMeasurement: { height: 600 }
  } });
  const grow = () => native.groupList!.onContentSizeChange!();
  grow();
  expect(native.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  await act(async () => scroll(48));
  grow();
  expect(native.scrollToEnd).toHaveBeenCalledOnce();
  await act(async () => scroll(47));
  grow();
  expect(native.scrollToEnd).toHaveBeenCalledTimes(2);
  await act(async () => scroll(500));
  grow();
  expect(native.scrollToEnd).toHaveBeenCalledTimes(2);
  await act(async () => {
    const field = container.querySelector<HTMLInputElement>('[data-testid="partnerGroups.composer"] input')!;
    field.value = "Next message";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(m.send);
  expect(f.api.send).toHaveBeenCalledOnce();
  expect(native.scrollToEnd).toHaveBeenCalledTimes(3);
  grow();
  expect(native.scrollToEnd).toHaveBeenCalledTimes(4);
});
it.each(["original", "changed revision", "other owner"])("checks the %s local group after a native crop returns before reconnection", async mode => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  f.group.supportsGroupAvatar = true;
  const mount = (groupApi?: groupWire.PartnerGroupApi) =>
    render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi });
  let cropped!: (photo: { base64: string }) => void;
  const picker = vi.spyOn(partnerPhoto, "pickMobilePartnerPhoto").mockImplementation(() => new Promise(resolve => { cropped = resolve; }));
  try {
    await mount(f.api);
    await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
    await press(m.settings);
    await press(m.changeAvatar);
    await mount();
    await act(async () => cropped({ base64: "/9j/2Q==" }));
    expect(f.api.update).not.toHaveBeenCalled();
    if (mode === "changed revision") f.group.revision!.value++;
    const restored = mode === "other owner" ? { ...f.api, ownerKey: "other", update: vi.fn() } : f.api;
    await mount(restored);
    if (mode === "original") {
      expect(f.api.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: f.group.id }),
        { avatarSelection: { value: { case: "jpeg", value: Uint8Array.of(255, 216, 255, 217) } } }, expect.any(AbortSignal));
    } else {
      expect(f.api.update).not.toHaveBeenCalled();
      expect(restored.update).not.toHaveBeenCalled();
    }
  } finally { picker.mockRestore(); }
});

it.each(["picker", "transport"])("rebinds visible group receipts to the same pairing after %s retirement", async mode => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  const mount = (groupApi?: groupWire.PartnerGroupApi) =>
    render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi });
  const first = new AbortController();
  await mount({ ...f.api, connectionSignal: first.signal });
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  await press(m.settings);
  if (mode === "picker") await mount();
  act(() => first.abort());
  const restored = { ...f.api, connectionSignal: new AbortController().signal, markRead: vi.fn(async () => undefined), get: vi.fn(f.api.get) };
  await mount(restored);
  expect(restored.markRead).not.toHaveBeenCalled();
  const backs = container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${m.back}"]`);
  await act(async () => backs[backs.length - 1]!.click());
  act(measureShortGroup);
  await act(async () => native.viewable!({ viewableItems: [{ item: f.message, isViewable: true }] }));
  expect(f.api.markRead).not.toHaveBeenCalled();
  expect(restored.get).toHaveBeenCalled();
  expect(restored.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 5n, expect.any(AbortSignal));
});

it("reports an unavailable group service without showing the transport prefix and refreshes the paired directory", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  vi.mocked(f.api.list).mockRejectedValueOnce(new Error("[unimplemented] ListPartnerGroups"));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  expect(container.textContent).toContain(m.unsupported);
  expect(container.textContent).not.toContain("[unimplemented]");
  expect(container.textContent).not.toContain(f.group.name);
  await press(m.refresh);
  expect(f.api.list).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain(f.group.name);
  expect(container.textContent).not.toContain(m.unsupported);
});

it("keeps a denied group read stopped until the user refreshes the same connection", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  vi.mocked(f.api.get).mockRejectedValueOnce(new Error("Permission denied for this group"));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  expect(f.api.get).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Permission denied for this group");
  expect(f.api.markRead).not.toHaveBeenCalled();
  await press(m.refresh);
  expect(f.api.get).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Permission denied for this group");
  expect(container.textContent).toContain(f.group.name);
});

it("keeps group access recovery available after going back from a denied group", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  vi.mocked(f.api.get).mockRejectedValueOnce(new Error("Permission denied for this group"));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  await press(m.back);
  expect(container.textContent).toContain("Permission denied for this group");
  expect(container.textContent).not.toContain(f.group.name);
  await press(m.refresh);
  expect(container.textContent).toContain(f.group.name);
  expect(f.api.get).toHaveBeenCalledOnce();
  expect(f.api.markRead).not.toHaveBeenCalled();
});

it("hides group history and the private draft until access is restored for that group", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  vi.mocked(f.api.get).mockResolvedValueOnce(create(groupWire.GetPartnerGroupResponseSchema, {
    detail: { group: f.group, messages: [f.message], plans: [f.plan], hasMoreBefore: true },
  })).mockRejectedValueOnce(Object.assign(new Error("Group access changed."), { code: 7 }));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const input = () => container.querySelector<HTMLInputElement>('[data-testid="partnerGroups.composer"] input');
  await act(async () => { input()!.value = "My draft"; input()!.dispatchEvent(new Event("input", { bubbles: true })); });
  await press(m.older);
  expect(container.textContent).toContain("Group access changed.");
  expect(container.textContent).not.toContain(f.group.name);
  expect(container.textContent).not.toContain("Write result");
  expect(input()).toBeNull();
  await press(m.refresh);
  expect(container.textContent).toContain(f.group.name);
  expect(input()?.value).toBe("My draft");
  expect(f.api.markRead).not.toHaveBeenCalled();
  expect(f.api.send).not.toHaveBeenCalled();
});

it("keeps an unread group behind settings until its own message is visible again", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const report = native.viewable!;
  act(measureShortGroup);
  await press(m.settings);
  await act(async () => report({ viewableItems: [{ item: f.message, isViewable: true }] }));
  expect(f.api.markRead).not.toHaveBeenCalled();
  const back = Array.from(container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${m.back}"]`)).at(-1)!;
  await act(async () => { back.click(); });
  await vi.waitFor(() => expect(f.api.markRead).toHaveBeenCalledWith(f.group.id, 5n, expect.any(AbortSignal)));
  await act(async () => report({ viewableItems: [{ item: f.message, isViewable: true }] }));
  expect(f.api.markRead).toHaveBeenCalledTimes(1);
});

it("discards a pending oversized group exposure on pairing change and requires a newly measured last cell", async () => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  const mount = (groupApi: groupWire.PartnerGroupApi) =>
    render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi });
  await mount(f.api);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const geometry = () => native.groupList!.onScroll!({ nativeEvent: {
    contentOffset: { y: 640 }, contentSize: { height: 1040 }, layoutMeasurement: { height: 400 }
  } });
  const measure = () => native.groupCell!({ nativeEvent: { layout: { y: 100, height: 920 } } });
  const next = { ...f.api, ownerKey: "group-owner-two", markRead: vi.fn(async () => undefined) };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    act(() => { measure(); geometry(); });
    await advance(249);
    await mount(next);
    act(geometry);
    await advance(300);
    expect(f.api.markRead).not.toHaveBeenCalled();
    expect(next.markRead).not.toHaveBeenCalled();
    act(measure);
    await advance(249);
    expect(next.markRead).not.toHaveBeenCalled();
    await advance(1);
    expect(next.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 5n, expect.any(AbortSignal));
    expect(f.api.markRead).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("rejects a retired group viewport even if the new connection has the same message and sequence", async () => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  const mount = (groupApi: groupWire.PartnerGroupApi) =>
    render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi });
  await mount(f.api);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const retired = native.viewable!;
  act(measureShortGroup);
  const next = { ...f.api, ownerKey: "group-owner-two", markRead: vi.fn(async () => undefined) };
  await mount(next);
  const report = native.viewable!;
  const visible = { viewableItems: [{ item: f.message, isViewable: true }] };
  await act(async () => retired(visible));
  await act(async () => report({ viewableItems: [{ item: { ...f.message, id: "another" }, isViewable: true }] }));
  expect(f.api.markRead).not.toHaveBeenCalled();
  expect(next.markRead).not.toHaveBeenCalled();
  await act(async () => report(visible));
  expect(next.markRead).not.toHaveBeenCalled();
  act(measureShortGroup);
  expect(next.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 5n, expect.any(AbortSignal));
});

it("quotes a local group selection without waking a partner and restores it through settings and a lost receipt", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en");
  Object.assign(f.message, { kind: groupWire.PartnerGroupMessageKind.MESSAGE, authorKind: groupWire.PartnerGroupAuthorKind.PARTNER,
    authorName: "Ada", authorPartnerId: "ada", planId: "", content: "@all @Ada" });
  vi.mocked(f.api.send).mockRejectedValueOnce(new Error("Send response lost"));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props);
  await press(f.group.name + " · " + m.groups + " · " + m.unread);
  await press("Quote selection");
  await press(mobileMessage("en", "quote.selectAllLabel"));
  await press(mobileMessage("en", "quote.addLabel"));
  await press(m.settings);
  const backs = container.querySelectorAll<HTMLButtonElement>('button[aria-label="' + m.back + '"]');
  await act(async () => backs[backs.length - 1]!.click());
  await press(m.send);
  expect(container.querySelector('[aria-label="Remove quote · Ada"]')).toBeTruthy();
  await press(m.send);
  const calls = vi.mocked(f.api.send).mock.calls;
  expect(calls).toHaveLength(2); expect(calls[1]!.slice(1, 3)).toEqual(calls[0]!.slice(1, 3));
  expect(calls[1]![1].mentions).toEqual({ all: false, partnerIds: [] });
  expect(groupWire.parseGroupQuotes(calls[1]![1].text!)).toEqual({ quotes: [{ author: "Ada", text: "@all @Ada" }], body: "" });
  expect(container.querySelector('[aria-label="Remove quote · Ada"]')).toBeNull();
});

it("keeps the group draft through settings and reconnection while binding visible reads and failed-step actions to the current owner", async () => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  await render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, f.props); await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  act(measureShortGroup);
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => native.viewable!({ viewableItems: [{ item: f.message, isViewable: true }] }));
  expect(f.api.markRead).toHaveBeenCalledWith(f.group.id, 5n, expect.any(AbortSignal));
  const input = () => container.querySelector<HTMLInputElement>('[data-testid="partnerGroups.composer"] input')!;
  await act(async () => { input().value = "Keep this draft"; input().dispatchEvent(new Event("input", { bubbles: true })); }); await press(m.settings);
  const backs = container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${m.back}"]`); await act(async () => backs[backs.length - 1]!.click()); expect(input().value).toBe("Keep this draft");
  const next = { ...f.api, ownerKey: "group-owner-two", markRead: vi.fn(async () => undefined) };
  await render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi: next }); expect(input().value).toBe("Keep this draft");
  await press(m.retry); expect(next.planAction).toHaveBeenCalledWith(f.group.id, expect.objectContaining({ id: f.plan.id }), groupWire.PartnerGroupPlanAction.RETRY, expect.any(AbortSignal));
  await press(`${m.reassign} 1`); await press("Pending"); expect(next.planEdit).toHaveBeenCalledWith(f.group.id, expect.objectContaining({ id: f.plan.id }), 0, groupWire.PartnerGroupPlanEditAction.REASSIGN, "pending", expect.any(AbortSignal));
});
it.each(["Alex", "all"])("sends only the newly picked %s from the reconnected group composer", async name => {
  const f = groupFixture(), active = transport(), m = groupWire.partnerGroupMessages("en");
  const mount = (groupApi: groupWire.PartnerGroupApi) =>
    render(active, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupApi });
  const edit = (value: string) => act(async () => {
    const field = container.querySelector<HTMLInputElement>('[data-testid="partnerGroups.composer"] input')!;
    field.value = value; field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  f.group.members[0]!.name = name;
  f.group.members[1]!.name = "Reviewer";
  await mount(f.api);
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  await edit(`@${name}`); await press(name);
  await edit(""); await edit("draft ");
  f.group.members[0]!.name = "Writer";
  f.group.members[1]!.name = name;
  await mount({ ...f.api, ownerKey: "reconnected" });
  expect(native.composer?.draft.text).toBe("draft ");
  await edit(`draft @${name}`); await press(name);
  await press(m.send);
  expect(f.api.send).toHaveBeenCalledOnce();
  expect(vi.mocked(f.api.send).mock.calls[0]![1]).toMatchObject({
    text: `draft @${name} `, mentions: { all: false, partnerIds: ["pending"] }
  });
});

it("loads the system clipboard only for explicit copy of the current original group page or inline text", async () => {
  const f = groupFixture(), name = "meeting.txt", m = groupWire.partnerGroupMessages("en");
  const { mobileTextDocument } = await import("./mobile-text-pages");
  const bytes = new TextEncoder().encode("a".repeat(1_048_576) + "tail");
  const preview = { kind: "text", fileName: name, title: name, sourceLabel: f.group.name, mediaType: "text/plain", startByte: 0n,
    byteSize: BigInt(bytes.length), languageId: "", revisionKey: "a".repeat(64), ...await mobileTextDocument(bytes, new AbortController().signal) };
  f.message.kind = groupWire.PartnerGroupMessageKind.MESSAGE;
  f.message.attachments = [create(groupWire.PartnerGroupAttachmentSchema, { id: "approved-text", name,
    category: groupWire.PartnerGroupAttachmentCategory.TEXT, blob: { blobId: "original", fileName: name,
      byteSize: preview.byteSize, mediaType: preview.mediaType, sha256Hex: preview.revisionKey } })];
  const inlineName = "notes.txt", source = "Group notes 🌿\r\n" + "v".repeat(4_200) + " original tail\n";
  const inlineBytes = new TextEncoder().encode(source);
  const inline = { ...preview, pages: undefined, fileName: inlineName, title: inlineName, byteSize: BigInt(inlineBytes.length), revisionKey: "b".repeat(64),
    ...await mobileTextDocument(inlineBytes, new AbortController().signal) };
  f.message.attachments.push(create(groupWire.PartnerGroupAttachmentSchema, { id: "inline", name: inlineName,
    category: groupWire.PartnerGroupAttachmentCategory.TEXT, blob: { blobId: "notes", fileName: inlineName,
      byteSize: inline.byteSize, mediaType: inline.mediaType, sha256Hex: inline.revisionKey } }));
  const write = vi.fn(async () => true), load = vi.fn(() => ({ setStringAsync: write })), assertCurrent = vi.fn();
  const media = { ownerKey: f.api.ownerKey, photoLibrary: { directlyBrowsable: async () => false },
    prepareMediaFile: vi.fn(async () => preview), releaseMediaFile: vi.fn(async () => {}),
    prepareMediaTextCopy: vi.fn(async () => ({ text: preview.pages!.read(1).text, kind: "source", assertCurrent })) };
  vi.doMock("expo-clipboard", load);
  try {
    await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { ...f.props, groupAttachments: media as unknown as MobileGroupAttachmentTransport });
    await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
    await press(name);
    await press("Next page");
    expect(load).not.toHaveBeenCalled();
    await press("Copy this page");
    await act(async () => { await vi.waitFor(() => expect(write).toHaveBeenCalledOnce()); });
    expect(media.prepareMediaTextCopy).toHaveBeenCalledExactlyOnceWith(preview, 1, expect.any(AbortSignal));
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith(preview.pages!.read(1).text);
    await press("Close", container.querySelector('[role="dialog"]')!);
    expect(media.releaseMediaFile).toHaveBeenCalledWith(preview);
    media.prepareMediaFile.mockResolvedValueOnce(inline);
    media.prepareMediaTextCopy.mockResolvedValueOnce({ text: source, kind: "source", assertCurrent });
    await press(inlineName);
    expect(write).toHaveBeenCalledTimes(1);
    await press("Copy source");
    await act(async () => { await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2)); });
    expect(media.prepareMediaTextCopy).toHaveBeenLastCalledWith(inline, undefined, expect.any(AbortSignal));
    expect(write).toHaveBeenLastCalledWith(source);
    expect(assertCurrent).toHaveBeenCalledTimes(4);
    await press("Close", container.querySelector('[role="dialog"]')!);
    expect(media.releaseMediaFile).toHaveBeenLastCalledWith(inline);
  } finally { vi.doUnmock("expo-clipboard"); }
});

it("pastes an image into the mounted group composer and reuses its uploaded bytes and send receipt after a lost response", async () => {
  const f = groupFixture(), m = groupWire.partnerGroupMessages("en"), photoLibrary = new MobilePhotoLibrary(new MobileAttachmentFiles());
  vi.spyOn(photoLibrary, "directlyBrowsable").mockResolvedValue(false);
  const file: MobileLocalComposerAttachment = { attachmentId: "pasted-image", fileName: "clipboard.png", kind: "image", state: "local", mediaType: "image/png", byteSize: 32, sha256Hex: "a".repeat(64), capturedAtUnixMs: 1 };
  const attached = create(groupWire.PartnerGroupAttachmentSchema, { id: file.attachmentId, name: file.fileName, category: groupWire.PartnerGroupAttachmentCategory.IMAGE,
    blob: { blobId: "uploaded-image", fileName: file.fileName, mediaType: file.mediaType, byteSize: 32n, sha256Hex: file.sha256Hex } });
  const media = { ownerKey: f.api.ownerKey, photoLibrary, paste: vi.fn(async () => [file]), upload: vi.fn(async () => attached), remove: vi.fn(async () => undefined) };
  const groupAttachments = media as unknown as MobileGroupAttachmentTransport;
  vi.mocked(f.api.send).mockRejectedValueOnce(new Error("Send response lost"));
  await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...f.props, groupAttachments });
  await press(`${f.group.name} · ${m.groups} · ${m.unread}`);
  const source = native.composer!.draft;
  await act(async () => { expect(native.composer!.onPasteImagesStart!({ draft: source, count: 1 })).toBe(true); });
  await act(async () => { native.composer!.onPasteImages!({ draft: source, count: 1, images: [{ base64: "fixture-bytes", mediaType: "image/png", name: file.fileName }] }); });
  expect(media.paste).toHaveBeenCalledWith(f.group, [], expect.any(Array), expect.any(AbortSignal)); expect(container.textContent).toContain(file.fileName);
  await press(m.send); expect(container.textContent).toContain("Send response lost"); expect(container.textContent).toContain(file.fileName);
  await press(m.send); expect(media.upload).toHaveBeenCalledTimes(1); expect(f.api.send).toHaveBeenCalledTimes(2);
  expect(vi.mocked(f.api.send).mock.calls[1]!.slice(1, 3)).toEqual(vi.mocked(f.api.send).mock.calls[0]!.slice(1, 3));
  expect(media.remove).toHaveBeenCalledExactlyOnceWith(file); expect(container.textContent).not.toContain(file.fileName);
});

describe("MobilePartnerDirectoryScreen", () => {
  it.each(["en", "zh-CN"] as const)("keeps the directory title independent of the four wrapping actions (%s)", async locale => {
    const active = transport(), onOpenConversations = vi.fn(), onOpenIdentities = vi.fn();
    await render(active, undefined, { ownerKey: active.ownerKey } as MobilePartnerCreationTransport, undefined, undefined, undefined, undefined, undefined,
      { locale, onOpenConversations, onOpenIdentities });
    const actions = container.querySelector('[data-testid="partnerDirectory.refresh"]')!.parentElement!;
    const heading = actions.previousElementSibling!;
    expect(heading.textContent).toContain(mobileMessage(locale, "partnerDirectory.title"));
    expect(heading.textContent).toContain(mobileMessage(locale, "partnerDirectory.subtitle"));
    expect(Array.from(heading.querySelectorAll("button"), item => item.textContent)).toEqual([mobileMessage(locale, "common.back")]);
    expect(actions.style.flexWrap).toBe("wrap");
    const conversations = locale === "en" ? "Group conversations" : "群聊", identities = groupWire.partnerIdentityMessages(locale).title;
    expect(Array.from(actions.querySelectorAll("button"), item => item.textContent)).toEqual(
      [conversations, identities, mobileMessage(locale, "common.refresh"), mobileMessage(locale, "partnerCreation.create")]);
    await press(conversations, actions); await press(identities, actions);
    expect(onOpenConversations).toHaveBeenCalledOnce(); expect(onOpenIdentities).toHaveBeenCalledOnce();
  });
  it.each(["ios", "android"] as const)("distinguishes Grok review from paused routines on %s", async platform => {
    native.platform = platform;
    const active = transport();
    const source = create(PartnerImportSourceSchema, { id: "grok", name: "Analyst", kind: PartnerImportSourceKind.GROK_BOT });
    const api: PartnerImportApi = { ownerKey: active.ownerKey, newRequestId: vi.fn(), packages: vi.fn(), invitePackage: vi.fn(),
      sources: vi.fn(async () => [source]), registerGrokBotExport: vi.fn(), status: vi.fn(), retry: vi.fn(), start: vi.fn(),
      preview: vi.fn(async () => create(PartnerImportPreviewPageSchema, { id: "preview", source, name: source.name,
        avatar: { value: { case: "presetId", value: "peach" } }, total: 2, entries: [
          { id: "identity", index: 0, name: "Identity", category: PartnerImportCategory.PERSONALITY, selected: true },
          { id: "routine", index: 1, name: "Weekly", category: PartnerImportCategory.AUTOMATIONS, enabled: false }
        ] })) };
    const editor = new PartnerImportEditor(api, new PartnerImportReceipts({ getItem: async () => null,
      setItem: vi.fn(), removeItem: vi.fn() }, "node"));
    const observation = { ownerKey: active.ownerKey, online: true, snapshot: create(SnapshotSchema) };
    await render(active, undefined, undefined, observation, undefined, undefined, undefined, () => editor);
    await press("Import a local agent");
    await press("Analyst · Grok Bot");
    expect(container.textContent).toContain("review file");
    expect(container.textContent).not.toContain("Turn off the originals");
    expect(container.textContent).not.toContain("Take over selected");
    await press("Routines");
    expect(container.textContent).not.toContain("review file");
    expect(container.textContent).toContain("Turn off the originals");
    expect(container.textContent).not.toContain("Take over selected");
    expect(api.start).not.toHaveBeenCalled();
  });

  it.each([
    { platform: "ios", partial: false, outcome: "success" },
    { platform: "android", partial: true, outcome: "success" },
    { platform: "ios", partial: false, outcome: "owner change" },
    { platform: "ios", partial: false, outcome: "unavailable task" }
  ])("opens a saved import after dismissal on $platform ($outcome)", async ({ platform, partial, outcome }) => {
    native.platform = platform;
    const active = transport(); const values = new Map<string, string>();
    const observation = { ownerKey: active.ownerKey, online: true, snapshot: create(SnapshotSchema) };
    let finish!: (result: { sessionId: string }) => void;
    let fail!: (error: Error) => void;
    vi.mocked(active.openImported).mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const api: PartnerImportApi = { packages: vi.fn(), invitePackage: vi.fn(), registerGrokBotExport: vi.fn(),
      ownerKey: active.ownerKey, newRequestId: () => "mobile_directory_import_0001",
      sources: vi.fn(async () => [create(PartnerImportSourceSchema, { id: "source", name: "Native analyst" })]),
      preview: vi.fn(async () => create(PartnerImportPreviewPageSchema, { id: "preview", source: { id: "source", name: "Native analyst" }, name: "Local analyst", avatar: { value: { case: "presetId", value: "peach" } }, total: 4,
        entries: [
          { id: "identity", index: 0, name: "Identity", category: PartnerImportCategory.PERSONALITY, selected: true },
          { id: "work", index: 1, name: "Work credential", category: PartnerImportCategory.CONNECTIONS, exclusiveWith: ["personal"] },
          { id: "personal", index: 2, name: "Personal credential", category: PartnerImportCategory.CONNECTIONS, exclusiveWith: ["work"] },
          { id: "other", index: 3, name: "Independent credential", category: PartnerImportCategory.CONNECTIONS }
        ] })),
      status: vi.fn(async () => undefined), retry: vi.fn(), start: vi.fn(async selection => create(PartnerImportResultSchema, { requestId: selection.requestId,
        partnerId: "imported", canonicalSessionId: "imported-task", saved: true, savedEntryIds: partial ? [] : ["identity"],
        status: partial ? PartnerImportStatus.NEEDS_ATTENTION : PartnerImportStatus.COMPLETE })) };
    const editor = new PartnerImportEditor(api, new PartnerImportReceipts({ getItem: async key => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value); }, removeItem: async key => { values.delete(key); } }, "node"));
    await render(active, undefined, undefined, observation, undefined, undefined, undefined, () => editor);
    await press("Import a local agent"); await press("Native analyst");
    expect(editor.state.avatar).toBe("peach");
    await press("Mint Crane");
    await press("Connections");
    expect([...editor.state.selected]).toEqual(["identity", "other"]);
    expect(container.querySelector('[aria-label="Connections"]')?.getAttribute("aria-checked")).toBe("mixed");
    await press("Connections · 1 / 3 ›"); await press("Work credential");
    expect(container.querySelector('[aria-label="Select all"]')?.getAttribute("aria-checked")).toBe("true");
    await press("Select all");
    expect([...editor.state.selected]).toEqual(["identity"]);
    await press("Work credential"); await press("Select all");
    expect([...editor.state.selected]).toEqual(["identity", "work", "other"]);
    const importSheet = container.querySelector('[role="dialog"]');
    expect(importSheet).not.toBeNull();
    await press("Back", importSheet!);
    expect(container.querySelector('[aria-label="Connections"]')?.getAttribute("aria-checked")).toBe("true");
    await press("Connections");
    expect([...editor.state.selected]).toEqual(["identity"]);
    await press("Save Partner");
    expect(api.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Local analyst", avatar: expect.objectContaining({ value: { case: "presetId", value: "mint-crane" } }), deferSetup: true, requestId: "mobile_directory_import_0001" }), expect.any(AbortSignal));
    if (partial) {
      expect(active.openImported).not.toHaveBeenCalled();
      expect(values.size).toBe(1);
      await press("Open task");
    }
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(values.size).toBe(0);
    if (platform === "ios") {
      expect(active.openImported).not.toHaveBeenCalled();
      await act(async () => native.dismiss!());
    }
    expect(active.openImported).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ partnerId: "imported", canonicalSessionId: "imported-task" }), expect.any(AbortSignal));
    expect(editor.active).toBe(false);
    expect(onOpenTask).not.toHaveBeenCalled();
    const [, signal] = vi.mocked(active.openImported).mock.calls[0]!;
    if (outcome === "owner change") {
      await render(transport("owner-b"));
      expect(signal.aborted).toBe(true);
      await act(async () => finish({ sessionId: "imported-task" }));
      expect(onOpenTask).not.toHaveBeenCalled();
    } else if (outcome === "unavailable task") {
      await act(async () => fail(new Error("The saved Partner task could not be loaded.")));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("The saved Partner task could not be loaded.");
      expect(onOpenTask).not.toHaveBeenCalled();
    } else {
      await render(undefined, undefined, undefined, { ...observation, online: false });
      expect(signal.aborted).toBe(false);
      await render(active, undefined, undefined, observation);
      await act(async () => finish({ sessionId: "imported-task" }));
      expect(onOpenTask).toHaveBeenCalledExactlyOnceWith("imported-task");
    }
  });
  it("offers paused resume from the main roster without opening a task", async () => {
    const selected = { ...catalog.partners[0]!, lifecycle: "paused" as const, pauseCleanupPending: false };
    const active = transport(); vi.mocked(active.list).mockResolvedValue({ ...catalog, directory: { ...catalog.directory, activeCount: 0 }, partners: [selected] });
    const factory = vi.fn(() => undefined); await render(active, undefined, undefined, undefined, undefined, undefined, factory);
    expect(container.textContent).toContain("Paused"); await press("Resume partner");
    expect(factory).toHaveBeenCalledExactlyOnceWith(selected); expect(active.open).not.toHaveBeenCalled(); expect(onOpenTask).not.toHaveBeenCalled();
  });
  it.each([pending, { ...pending, initializationState: "error" as const }, archived])
    ("deletes a $lifecycle / $initializationState profile from the roster without opening or initializing a task", async (selected) => {
      const active = transport(); vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [selected] });
      const deletion: MobilePartnerDeletionTransport = { ownerKey: active.ownerKey, newRequestId: () => "deletion-directory-intent",
        listRequests: vi.fn(async () => []), read: vi.fn(async () => ({ retired: false })), retry: vi.fn(), retire: vi.fn(),
        delete: vi.fn(async (requestId, partner) => {
          vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [] });
          return { requestId, partnerId: partner.partnerId, keepLocalProject: false, phase: "completed" as const, createdAt: 1, updatedAt: 2 };
        }) };
      await render(active, undefined, undefined, undefined, undefined, deletion);
      if (selected.lifecycle === "archived") await press("Archived");
      await act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="partnerDirectory.delete.${selected.partnerId}"]`)!.click());
      expect(container.querySelector('[data-testid="partnerDeletion.sheet"]')).not.toBeNull();
      const input = container.querySelector<HTMLInputElement>(`input[aria-label="Type ${selected.displayName} to confirm"]`)!;
      expect(input).not.toBeNull(); expect(deletion.delete).not.toHaveBeenCalled();
      await act(async () => { input.value = selected.displayName; input.dispatchEvent(new Event("input", { bubbles: true })); });
      const confirmation = container.querySelector<HTMLButtonElement>('[data-testid="partnerDeletion.sheet"] button[aria-label="Delete Partner"]')!;
      await act(async () => confirmation.click());
      expect(deletion.delete).toHaveBeenCalledWith("deletion-directory-intent", selected, selected.displayName, false, expect.any(AbortSignal));
      expect(container.querySelector('[data-testid="partnerDeletion.sheet"]')).toBeNull();
      expect(container.querySelector(`[data-testid="partnerDirectory.item.${selected.partnerId}"]`)).toBeNull();
      expect(active.open).not.toHaveBeenCalled(); expect(onOpenTask).not.toHaveBeenCalled();
    });
  it("retires a deletion sheet immediately on node change and ignores the late result", async () => {
    const active = transport(); let finish!: (value: Awaited<ReturnType<MobilePartnerDeletionTransport["delete"]>>) => void;
    let deletionSignal!: AbortSignal;
    const deletion: MobilePartnerDeletionTransport = { ownerKey: active.ownerKey, newRequestId: () => "deletion-directory-intent",
      listRequests: vi.fn(async () => []), read: vi.fn(async () => ({ retired: false })), retry: vi.fn(), retire: vi.fn(),
      delete: vi.fn((_id, _partner, _name, _keep, signal) => { deletionSignal = signal; return new Promise<Awaited<ReturnType<MobilePartnerDeletionTransport["delete"]>>>((resolve) => { finish = resolve; }); }) };
    await render(active, undefined, undefined, undefined, undefined, deletion);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.delete.ada"]')!.click());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Type Ada to confirm"]')!;
    await act(async () => { input.value = ada.displayName; input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerDeletion.sheet"] button[aria-label="Delete Partner"]')!.click());
    const next = transport("next-node"); await render(next, undefined, undefined, undefined, undefined, deletion);
    expect(deletionSignal.aborted).toBe(true); expect(container.querySelector('[data-testid="partnerDeletion.sheet"]')).toBeNull();
    expect(container.querySelector('[data-testid="partnerDirectory.delete.ada"]')).toBeNull();
    const reads = vi.mocked(next.list).mock.calls.length;
    await act(async () => finish({ requestId: "deletion-directory-intent", partnerId: ada.partnerId, keepLocalProject: false, phase: "completed", createdAt: 1, updatedAt: 2 }));
    expect(next.list).toHaveBeenCalledTimes(reads); expect(deletion.delete).toHaveBeenCalledOnce();
  });
  it("uses current Host facts and the shared optional caption without granting an old turn display", async () => {
    const status = { sessionId: ada.canonicalSessionId!, targetId: ada.homeTargetId, backendId: "backend", generation: 2n,
      runId: "run", attemptId: "attempt", phase: "testing" as const };
    const working = { ...ada, activity: { ...ada.activity, workingStatus: status } };
    const active = transport(); vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [working] });
    const observation = { ownerKey: active.ownerKey, online: true, snapshot: create(SnapshotSchema, {
      sessions: [{ sessionId: status.sessionId, targetId: status.targetId, backendId: status.backendId, state: SessionState.RUNNING, version: { generation: 2n } }],
      runs: [{ runId: status.runId, sessionId: status.sessionId, targetId: status.targetId, backendId: status.backendId,
        activeAttemptId: status.attemptId, state: RunState.RUNNING, version: { generation: 2n } }]
    }) };
    const read = vi.fn(async () => "Looking through the tests");
    const captionTransport = { ownerKey: active.ownerKey, read };
    await render(active, undefined, undefined, observation, captionTransport);
    expect(container.querySelector('[data-testid="partnerDirectory.caption"]')?.textContent).toBe("Looking through the tests");
    expect(read).toHaveBeenCalledOnce();
    observation.snapshot.runs[0]!.activeAttemptId = "next-attempt";
    await render(active, undefined, undefined, observation, captionTransport);
    expect(container.querySelector('[data-testid="partnerDirectory.caption"]')).toBeNull();
    expect(container.textContent).not.toContain("Looking through the tests");
    expect(read).toHaveBeenCalledOnce();
  });
  it("offers creation through the matching node header and empty-state CTA without bypassing an offline owner", async () => {
    const active = transport(); vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [], directory: { ...catalog.directory, activeCount: 0 } });
    const creation = { ownerKey: active.ownerKey } as MobilePartnerCreationTransport;
    await render(active, undefined, creation);
    const header = container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.create"]')!;
    const empty = container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.emptyCreate"]')!;
    expect(header.disabled).toBe(false); expect(empty.disabled).toBe(false);
    await act(async () => empty.click()); expect(container.querySelector('[data-testid="partnerCreation.sheet"]')).not.toBeNull();
    await render(active, undefined, { ...creation, ownerKey: "other-owner" });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.create"]')!.disabled).toBe(true);
  });
  it("opens pending setup through the matching node owner and returns to the roster on Android back", async () => {
    const active = transport();
    const initialization: MobilePartnerInitializationTransport = { ownerKey: active.ownerKey,
      load: vi.fn(async () => pending), retry: vi.fn(async () => ada), open: vi.fn(async () => ({ sessionId: "session-ada" })) };
    await render(active, initialization); await press("View Pending's setup");
    expect(initialization.load).toHaveBeenCalledWith("pending", expect.any(AbortSignal));
    expect(container.textContent).toContain("Getting Pending ready"); expect(active.open).not.toHaveBeenCalled();
    await act(async () => { expect(native.back?.()).toBe(true); });
    expect(container.querySelector('[data-testid="partnerDirectory.item.ada"]')).toBeTruthy();
    expect(onBack).not.toHaveBeenCalled(); expect(onOpenTask).not.toHaveBeenCalled();
    await render(active, { ...initialization, ownerKey: "another-node" });
    expect((container.querySelector('[aria-label="Open Pending\'s task"]') as HTMLButtonElement).disabled).toBe(true);
  });
  it("opens the same Partner when a model is configured elsewhere while Mobile remains on setup", async () => {
    vi.useFakeTimers();
    try {
      const active = transport();
      const failed = { ...pending, initializationState: "error" as const, invitationStage: "failed" as const,
        initializationErrorCode: "modelUnavailable" as const };
      const ready = profile({ partnerId: failed.partnerId, displayName: failed.displayName, revision: failed.revision + 1n,
        profileVersion: failed.profileVersion + 1n });
      vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [failed] });
      const load = vi.fn(async (): Promise<MobilePartnerDirectoryProfile> => failed);
      const initialization: MobilePartnerInitializationTransport = { ownerKey: active.ownerKey, load,
        retry: vi.fn(), configure: vi.fn(), open: vi.fn(async (partner: MobilePartnerDirectoryProfile) => ({ sessionId: partner.canonicalSessionId! })) };
      await render(active, initialization);
      await press("View Pending's setup");
      expect(container.textContent).toContain(mobileMessage("en", "partnerInitialization.reason.modelUnavailable"));
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(load).toHaveBeenCalledTimes(2);
      expect(initialization.open).not.toHaveBeenCalled();

      await render(active, initialization, undefined, undefined, undefined, undefined, undefined, undefined, { rosterActive: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(7500); });
      expect(load).toHaveBeenCalledTimes(2);
      expect(onOpenTask).not.toHaveBeenCalled();

      await render(active, initialization);
      expect(load).toHaveBeenCalledTimes(3);
      load.mockResolvedValue(ready);
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(load).toHaveBeenCalledTimes(4);
      expect(load).toHaveBeenLastCalledWith(failed.partnerId, expect.any(AbortSignal));
      expect(initialization.open).toHaveBeenCalledExactlyOnceWith(ready, expect.any(AbortSignal));
      expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(ready.canonicalSessionId);
      expect(initialization.retry).not.toHaveBeenCalled();
      expect(initialization.configure).not.toHaveBeenCalled();
      expect(active.open).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(7500); });
      expect(load).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });
  it("shows activity, disables unavailable entries, searches and opens an exact Partner task", async () => {
    const active = transport();
    await render(active);
    expect(container.textContent).toContain("Ada");
    expect(container.textContent).toContain("Ada works across product surfaces.");
    expect((container.querySelector('[aria-label="Open Pending\'s task"]') as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('[aria-label="Search Partners"]')).toBeTruthy();
    const input = container.querySelector('[aria-label="Search Partners"]') as HTMLInputElement;
    await act(async () => {
      input.value = "Pending";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="partnerDirectory.item.ada"]')).toBeNull();
    expect(container.querySelector('[data-testid="partnerDirectory.item.pending"]')).toBeTruthy();
    await press("Clear");
    await press("Open Ada's task");
    expect(active.open).toHaveBeenCalledWith(ada, expect.any(AbortSignal));
    expect(onOpenTask).toHaveBeenCalledWith("session-ada");
  });

  it("switches to archived state and retires a late directory from an old owner", async () => {
    let finish!: (value: MobilePartnerCatalog) => void;
    const old = transport("owner-old");
    vi.mocked(old.list).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(old);
    const next = transport("owner-new");
    vi.mocked(next.list).mockResolvedValue({ ...catalog, partners: [profile({ partnerId: "new", displayName: "New" })],
      directory: { ...catalog.directory, activeCount: 1, archivedCount: 0 } });
    await render(next);
    expect(container.textContent).toContain("New");
    await act(async () => finish(catalog));
    expect(container.textContent).not.toContain("Ada works");
    await render(transport());
    await press("Archived");
    expect(container.querySelector('[data-testid="partnerDirectory.item.archived"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="partnerDirectory.item.ada"]')).toBeNull();
  });

  it("shows the bounded offline state and handles Android back", async () => {
    await render(undefined);
    expect(container.textContent).toContain("Reconnect to view Partners");
    expect(native.back?.()).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("renders same-ID Partners under independent saved node sources, routes original-source settings and blocks cached navigation", async () => {
    const profiles = ["first", "second"].map(id => ({ profileId: id, origin: `https://${id}.test`, serverId: `server-${id}`,
      connectionId: `connection-${id}`, deviceId: `device-${id}`, displayName: `Node ${id}` }));
    const sources = profiles.map((profile, index) => ({ key: mobilePartnerRosterSourceKey(profile), profile, current: index === 0 }));
    let offline = false;
    const roster = new MobilePartnerRoster({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      async (profileId, signal): Promise<MobilePartnerRosterSourceTransport> => {
        if (offline && profileId === "second") throw new Error("Network offline");
        const source = sources.find(item => item.profile.profileId === profileId)!;
        return { sourceKey: source.key, ownerKey: profileId, profile: source.profile, isCurrent: () => !signal.aborted,
          list: async () => ({ ...catalog, partners: [{ ...ada, displayName: profileId === "second" ? "Remote Ada" : "Ada",
            ...(profileId === "second" ? { lifecycle: "paused" as const, pauseCleanupPending: false } : {}) }] }),
          observation: () => undefined, canonical: async partner => ({ partner, sessionId: partner.canonicalSessionId! }) };
      });
    roster.setSources(sources);
    const openSource = vi.fn(async () => undefined);
    await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, { roster, onOpenSource: openSource });
    await act(async () => { await vi.waitFor(() => expect(roster.snapshot.every(item => item.status === "online")).toBe(true)); });
    expect(container.querySelector('[data-testid="partnerDirectory.item.ada"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="partnerDirectory.sourceItem.second.ada"]')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.sourceItem.second.ada"] [data-testid="partnerDirectory.item.ada"]')!.disabled).toBe(true);
    expect(container.textContent).toContain("Node first"); expect(container.textContent).toContain("Node second");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.sourceSettings.second.ada"]')!.click());
    expect(openSource).toHaveBeenCalledWith(sources[1], expect.objectContaining({ partnerId: "ada", displayName: "Remote Ada" }), "settings", expect.any(AbortSignal));
    offline = true; await act(async () => { roster.refresh(sources[1]!.key); await vi.waitFor(() => expect(roster.snapshot[1]?.status).toBe("offline")); });
    expect(container.querySelector('[data-testid="partnerDirectory.cached.second.ada"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="partnerDirectory.sourceSettings.second.ada"]')).toBeNull();
    await act(async () => { roster.setSources([sources[0]!]); });
    expect(container.textContent).not.toContain("Remote Ada");
  });

  it("hands an unfinished remote Partner to the actual original initialization screen and its explicit retry", async () => {
    const remote = { profileId: "remote", origin: "https://remote.test", serverId: "remote-node", connectionId: "remote-connection", deviceId: "phone", displayName: "Remote node" };
    const source = { key: mobilePartnerRosterSourceKey(remote), profile: remote, current: false };
    const failed = profile({ partnerId: "failed-remote", displayName: "Preparing Partner", canonicalSessionId: undefined,
      initializationState: "error", invitationStage: "failed", initializationErrorCode: "homeUnavailable" });
    const roster = new MobilePartnerRoster({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      async (_id, signal) => ({ sourceKey: source.key, ownerKey: "remote-roster", profile: remote, isCurrent: () => !signal.aborted,
        list: async () => ({ ...catalog, partners: [failed] }), observation: () => undefined,
        canonical: async () => { throw new Error("Unfinished Partner cannot open a generic Task."); } }));
    roster.setSources([source]);
    const initialization: MobilePartnerInitializationTransport = { ownerKey: "remote-initialization",
      load: vi.fn(async () => failed), retry: vi.fn(async () => ({ ...ada, partnerId: failed.partnerId, displayName: failed.displayName })),
      open: vi.fn(async () => ({ sessionId: "remote-canonical" })) };
    const adopt = vi.fn(async () => ({ ownerKey: initialization.ownerKey, partnerId: failed.partnerId }));
    await render(transport(), initialization, undefined, undefined, undefined, undefined, undefined, undefined,
      { roster, onOpenSourceInitialization: adopt });
    await act(async () => { await vi.waitFor(() => expect(roster.snapshot[0]?.status).toBe("online")); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.item.failed-remote"]')!.click());
    expect(adopt).toHaveBeenCalledWith(source, failed, expect.any(AbortSignal));
    expect(container.querySelector('[data-testid="partnerInitialization.screen"]')).not.toBeNull();
    expect(initialization.retry).not.toHaveBeenCalled();
    await press(mobileMessage("en", "partnerInitialization.retry"));
    expect(initialization.retry).toHaveBeenCalledWith(failed, expect.any(AbortSignal));
    expect(onOpenTask).toHaveBeenCalledWith("remote-canonical");
  });

  it("cancels remote Partner preparation on Back before the directory unmounts", async () => {
    const remote = { profileId: "remote", origin: "https://remote.test", serverId: "remote-node", connectionId: "remote-connection",
      deviceId: "phone", displayName: "Remote node" };
    const source = { key: mobilePartnerRosterSourceKey(remote), profile: remote, current: false };
    const roster = new MobilePartnerRoster({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      async (_id, signal) => ({ sourceKey: source.key, ownerKey: "remote-roster", profile: remote, isCurrent: () => !signal.aborted,
        list: async () => ({ ...catalog, partners: [pending] }), observation: () => undefined,
        canonical: async () => { throw new Error("Unfinished Partner cannot open a generic Task."); } }));
    roster.setSources([source]);
    let navigation: AbortSignal | undefined;
    let finish!: () => void;
    const adopt: NonNullable<MobilePartnerDirectoryScreenProps["onOpenSourceInitialization"]> = async (_source, partner, signal) => {
      navigation = signal;
      await new Promise<void>(resolve => { finish = resolve; });
      return { ownerKey: "remote-owner", partnerId: partner.partnerId };
    };
    await render(transport(), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { roster, onOpenSourceInitialization: adopt });
    await act(async () => { await vi.waitFor(() => expect(roster.snapshot[0]?.status).toBe("online")); });
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[data-testid="partnerDirectory.sourceItem.remote.pending"] [data-testid="partnerDirectory.item.pending"]')!.click());
    expect(navigation?.aborted).toBe(false);
    onBack.mockImplementation(() => expect(navigation?.aborted).toBe(true));
    await press(mobileMessage("en", "common.back"));
    expect(onBack).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(container.querySelector('[data-testid="partnerInitialization.screen"]')).toBeNull();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  it("opens cached Partner text read-only and retires it when the original source is forgotten", async () => {
    const profile = { profileId: "remote", origin: "https://remote.test", serverId: "remote-server", connectionId: "remote-connection", deviceId: "phone", displayName: "Remote node" };
    const source = { key: mobilePartnerRosterSourceKey(profile), profile, current: false };
    let offline = false;
    const roster = new MobilePartnerRoster({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      async (_id, signal) => {
        if (offline) throw new Error("Network offline");
        return { sourceKey: source.key, profile, ownerKey: "remote-owner", isCurrent: () => !signal.aborted,
          list: async () => ({ ...catalog, partners: [ada] }), observation: () => undefined,
          canonical: vi.fn(async () => { throw new Error("Offline content must not open a live task."); }) };
      });
    roster.setSources([source]);
    const event = create(groupWire.EventSchema, { eventId: "saved-reply", identity: { sessionId: ada.canonicalSessionId },
      cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageCompleted", value: { messageId: "reply",
        role: groupWire.MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Saved reply from the original node" } }] } } } });
    const read = vi.fn(async () => ({ sourceKey: source.key, partnerId: ada.partnerId, sessionId: ada.canonicalSessionId!,
      displayName: ada.displayName, savedAt: 1234, events: [event] }));
    await render(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { roster, readOfflineConversation: read });
    await act(async () => { await vi.waitFor(() => expect(roster.snapshot[0]?.status).toBe("online")); });
    offline = true;
    await act(async () => { roster.refresh(); await vi.waitFor(() => expect(roster.snapshot[0]?.status).toBe("offline")); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.cached.remote.ada"]')!.click());
    expect(read).toHaveBeenCalledWith(source, expect.objectContaining({ partnerId: "ada" }), expect.any(AbortSignal));
    expect(container.textContent).toContain("Saved reply from the original node");
    expect(container.textContent).toContain("read-only");
    expect(container.querySelector("input, textarea")).toBeNull();
    expect(onOpenTask).not.toHaveBeenCalled();
    await act(async () => roster.setSources([]));
    expect(container.querySelector('[data-testid="partnerOfflineConversation.screen"]')).toBeNull();
    expect(container.textContent).not.toContain("Saved reply from the original node");
  });

  it("shows canonical working and waiting state, preserves the same owner's reply offline and retires it on owner loss", async () => {
    const active = transport();
    vi.mocked(active.list).mockResolvedValue({ ...catalog, partners: [{ ...ada,
      activity: { ...ada.activity, latestReplyPreview: "**Ready** [report](https://example.test)" } }] });
    const observation: MobilePartnerDirectoryObservation = { ownerKey: active.ownerKey, online: true,
      snapshot: create(SnapshotSchema, { sessions: [{ sessionId: ada.canonicalSessionId, targetId: ada.homeTargetId,
        backendId: "backend", state: SessionState.RUNNING, version: { generation: 1n } }] }) };
    await render(active, undefined, undefined, observation);
    expect(container.textContent).toContain("Thinking…");
    expect(container.querySelector('[data-testid="partnerDirectory.presenceRing"]')).not.toBeNull();
    observation.snapshot.sessions[0]!.state = SessionState.WAITING;
    await render(active, undefined, undefined, observation);
    expect(container.textContent).toContain("Waiting for your confirmation · Ready report");
    expect(container.querySelector('[data-testid="partnerDirectory.presenceRing"]')).toBeNull();
    await render(undefined, undefined, undefined, { ...observation, online: false });
    expect(container.textContent).toContain("Offline · Ready report");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.item.ada"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="partnerDirectory.refresh"]')!.disabled).toBe(true);
    expect(active.open).not.toHaveBeenCalled();
    await render(undefined);
    expect(container.textContent).not.toContain("Ready report");
  });

  it("polls without overlapping reads and stops after a read failure or offline transition", async () => {
    vi.useFakeTimers();
    try {
      const active = transport(); await render(active);
      let finish!: (value: MobilePartnerCatalog) => void;
      vi.mocked(active.list).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(active.list).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(7500); });
      expect(active.list).toHaveBeenCalledTimes(2);
      await act(async () => finish(catalog));
      vi.mocked(active.list).mockRejectedValueOnce(new Error("connection lost"));
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(container.textContent).toContain("The saved list may be out of date");
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(active.list).toHaveBeenCalledTimes(3);
      await render(undefined);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(active.list).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
});

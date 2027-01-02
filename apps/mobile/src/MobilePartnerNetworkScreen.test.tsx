// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { base64Decode, base64Encode } from "@bufbuild/protobuf/wire";
import { Code, ConnectError } from "@connectrpc/connect";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as contract from "@joko/contracts";
import { MobileComposerDraftStore } from "./composer-draft-store";
import { mobileNetworkMentionLayout } from "./mobile-network-mentions";
import { networkShareDestinations, networkShareId, verifyNetworkShare } from "./mobile-network-share";
import { mobilePartnerGroupDraftSessionId } from "./mobile-incoming-share-order";
import { plainTextMobileComposerDraft } from "./mobile-composer-document";
import type { MobileComposerRichInputProps } from "./MobileComposerRichInput";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";
import { pickMobilePartnerPhoto } from "./mobile-partner-avatar";
import { MobileAttachmentFiles, type MobileAttachmentFileSnapshot } from "./mobile-attachment-files";
import { MobileNetworkFile, mobileNetworkAttachmentPolicy, type MobileNetworkPicker } from "./mobile-network-attachments";
import { wallpaperReadingFill } from "./mobile-wallpaper";
type MeasureCell = (event: { nativeEvent: { layout: { y: number; height: number } } }) => void;
type ListMeasurements = {
  CellRendererComponent?: import("react").ComponentType<{ item: unknown; style: { measure: boolean }; children: ReactNode }>;
  onScrollBeginDrag?(): void;
  onScroll?(event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }): void;
  onContentSizeChange?(width: number, height: number): void;
  onLayout?(event: { nativeEvent: { layout: { height: number } } }): void;
};
type ViewItem = Pick<contract.PartnerNetworkMessage, "id" | "sequence"> & { failure?: contract.PartnerNetworkFailureView };
type Viewable = (input: { viewableItems: { item: ViewItem; isViewable: boolean }[] }) => void;
const hardware = vi.hoisted(() => ({ back: undefined as (() => boolean) | undefined, keyboardVisible: false }));
const native = vi.hoisted(() => ({ composer: undefined as MobileComposerRichInputProps | undefined, id: 0,
  measuredId: undefined as string | undefined,
  openURL: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined), alert: vi.fn(),
  cellLayout: undefined as MeasureCell | undefined, scrollToOffset: vi.fn(), scrollToIndex: vi.fn(), scrollToEnd: vi.fn(), geometry: {} as ListMeasurements, viewable: undefined as Viewable | undefined, timeline: [] as ViewItem[] }));
vi.mock("expo-crypto", () => ({ randomUUID: () => `operation-${++native.id}` }));
const copyInvitation = vi.hoisted(() => vi.fn(async (_link: string) => true));
vi.mock("expo-clipboard", () => ({ setStringAsync: copyInvitation }));
vi.mock("./mobile-partner-avatar", () => ({ pickMobilePartnerPhoto: vi.fn() }));
const burn = vi.hoisted(() => vi.fn());
vi.mock("./use-mobile-annotation-burn", () => ({ useMobileAnnotationBurn: () => ({ burnIn: burn, host: null }) }));
vi.mock("./mobile-annotation-raster", () => ({ prepareMobileAnnotationRaster: async (value: unknown) => value }));
vi.mock("./MobileActionSheet", () => ({ MobileActionSheet: ({ visible, items, onAction, onClose }: {
  visible: boolean; items: { id: string; label: string }[]; onAction(id: string): void; onClose(): void;
}) => visible ? createElement("div", {}, items.map(item => createElement("button", { key: item.id, onClick() {
  onClose(); onAction(item.id);
} }, item.label))) : null }));
vi.mock("./MobileComposerRichInput", async () => {
  const React = await import("react");
  return { MobileComposerRichInput: React.forwardRef((props: MobileComposerRichInputProps, ref) => {
    native.composer = props;
    React.useImperativeHandle(ref, () => ({ focus() {}, blur() {} }));
    return React.createElement("input", { "aria-label": props.accessibilityLabel, value: props.draft.text, disabled: !props.editable,
      onMouseUp: (event: React.MouseEvent<HTMLInputElement>) => props.onSelectionChange({
        start: event.currentTarget.selectionStart!, end: event.currentTarget.selectionEnd!
      }, props.draft),
      onInput: (event: React.FormEvent<HTMLInputElement>) => {
        const text = event.currentTarget.value;
        props.onEdit({ draft: { ...props.draft, text }, selection: { start: text.length, end: text.length } }, props.draft);
      } });
  }) };
});
vi.mock("./MobilePhotoLibrarySheet", () => ({ MobilePhotoLibrarySheet: () => null }));
vi.mock("./MobileImageLightbox", () => ({ MobileImageLightbox: ({ onSaveDrawing }: {
  onSaveDrawing?: (strokes: { points: { x: number; y: number }[] }[], size: { width: number; height: number }, signal: AbortSignal) => Promise<void>;
}) => onSaveDrawing ? createElement("button", { onClick: () => onSaveDrawing([{ points: [{ x: 0.2, y: 0.4 }] }], { width: 1, height: 1 }, new AbortController().signal) }, "Save lines") : null }));
vi.mock("./MobileMarkdownMessage", () => ({ MobileMarkdownMessage: ({ text, answerStateKey, messageId }: { text: string; answerStateKey?: string; messageId?: string }) =>
  createElement("p", { "data-answer-state-key": answerStateKey, "data-message-id": messageId }, text) }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
  useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("./MobileKeyboardAvoidingView", () => ({
  useMobileKeyboardState: () => ({ visible: false, height: 0 }),
  MobileKeyboardAvoidingView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children)
}));
vi.mock("react-native", async () => {
  const React = await import("react");
  const box = ({ children, style, accessible, accessibilityLabel, accessibilityHint, onLayout }: {
    children?: ReactNode; style?: { backgroundColor?: string; measure?: boolean } | unknown[]; accessible?: boolean; onLayout?: MeasureCell;
    accessibilityLabel?: string; accessibilityHint?: string;
  }) => createElement("div", { ref: (node: HTMLDivElement | null) => { if (node && !Array.isArray(style) && style?.measure) native.cellLayout = onLayout; },
    "aria-label": accessible ? accessibilityLabel : undefined,
    "aria-description": accessible ? accessibilityHint : undefined, "data-surface": (Array.isArray(style) ? Object.assign({}, ...style) : style)?.backgroundColor }, children);
  return { BackHandler: { addEventListener(event: string, handler: () => boolean) {
    if (event === "hardwareBackPress") hardware.back = handler;
    return { remove() { if (hardware.back === handler) hardware.back = undefined; } };
  } }, Keyboard: { isVisible: () => hardware.keyboardVisible, dismiss: () => { hardware.keyboardVisible = false; } },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, View: box, ScrollView: box, Text: ({ children, accessibilityRole, testID }: {
      children?: ReactNode; accessibilityRole?: string; testID?: string;
    }) => createElement("span", { role: accessibilityRole, "data-testid": testID }, children),
    Image: ({ source }: { source: { uri: string } }) => createElement("img", { src: source.uri }),
    ActivityIndicator: () => createElement("span", {}, "Loading"), StyleSheet: { create: (styles: unknown) => styles }, Linking: { openURL: native.openURL }, Alert: { alert: (...args: unknown[]) => native.alert(...args) },
    Pressable: ({ children, testID, accessibilityRole, accessibilityLabel, accessibilityHint, accessibilityState, disabled, onPress, onLongPress, style }: {
      children?: ReactNode; testID?: string; accessibilityRole?: string; accessibilityLabel?: string; accessibilityHint?: string; accessibilityState?: { checked?: boolean };
      disabled?: boolean; onPress?(): void; onLongPress?(): void; style?: { minHeight?: number } | { minHeight?: number }[];
    }) => createElement("button", { "data-testid": testID, role: accessibilityRole, "aria-label": accessibilityLabel, title: accessibilityHint, "aria-checked": accessibilityState?.checked,
      style: { minHeight: (Array.isArray(style) ? Object.assign({}, ...style) : style)?.minHeight },
      ref: (node: HTMLButtonElement | null) => { if (node) Object.assign(node, { __rnPress: onPress }); },
      disabled, onClick: onPress, onContextMenu: onLongPress }, children),
    TextInput: ({ value, onChangeText, onSelectionChange, editable, accessibilityLabel }: { value: string; onChangeText(value: string): void;
      onSelectionChange?(event: { nativeEvent: { selection: { start: number; end: number } } }): void; editable?: boolean; accessibilityLabel?: string }) =>
      createElement("input", { value, disabled: editable === false, "aria-label": accessibilityLabel, onChange: () => {},
        onMouseUp: (event: { currentTarget: HTMLInputElement }) => onSelectionChange?.({ nativeEvent: {
          selection: { start: event.currentTarget.selectionStart!, end: event.currentTarget.selectionEnd! } } }),
        onInput: (event: { currentTarget: { value: string } }) => onChangeText(event.currentTarget.value) }),
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => visible ? createElement("div", { role: "dialog" }, children) : null,
    FlatList: React.forwardRef(({ data, renderItem, ListEmptyComponent, ListFooterComponent, ListHeaderComponent, onViewableItemsChanged, ...geometry }: ListMeasurements & { data?: readonly unknown[]; renderItem(value: { item: unknown; index: number }): ReactNode; ListEmptyComponent?: ReactNode; ListFooterComponent?: ReactNode; ListHeaderComponent?: ReactNode; onViewableItemsChanged?: Viewable }, ref) => {
      native.viewable = onViewableItemsChanged;
      if (onViewableItemsChanged) { native.timeline = (data ?? []) as ViewItem[]; native.geometry = geometry; }
      React.useImperativeHandle(ref, () => ({ scrollToEnd: native.scrollToEnd, scrollToOffset: native.scrollToOffset, scrollToIndex: native.scrollToIndex }));
      const Cell = geometry.CellRendererComponent;
      return createElement("div", {}, ListHeaderComponent, data?.length ? data.map((item, index) => Cell &&
        ((item as { unreadMention?: boolean }).unreadMention || native.measuredId && (item as ViewItem).id === native.measuredId)
        ? createElement(Cell, { key: index, item, style: { measure: true }, children: renderItem({ item, index }) })
        : createElement(React.Fragment, { key: index }, renderItem({ item, index }))) : ListEmptyComponent, ListFooterComponent); }) };
});
import { mobileMessage } from "./mobile-messages";
import { MobileNetworkViewport, readThreadEntry } from "./mobile-network-reading";
vi.mock("lucide-react-native", () => ({ BellOff: () => null }));
import { MobilePartnerNetworkScreen } from "./MobilePartnerNetworkScreen";
const roots: Root[] = [];
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); native.openURL.mockClear(); native.alert.mockClear();
  native.measuredId = undefined; native.cellLayout = undefined;
});
afterEach(async () => { await act(async () => { for (const root of roots.splice(0)) root.unmount(); }); document.body.replaceChildren(); });
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#777", border: "#ccc", accent: "#f90", negative: "#c00", brandBackground: "#fff" };
function fixture() {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "room", hostServerId: "authority", hostOrigin: "https://authority.test", name: "Shared room", selfId: "owner", revision: 1n, state: "active", replyMode: "all", speakingMode: "auto",
    members: [{ id: "owner", kind: "human", role: "owner", state: "joined", name: "Owner" }, { id: "partner", kind: "partner", role: "member", state: "joined", ownerId: "owner", name: "Nova", guestAccess: "chat" }] });
  const rows: contract.PartnerNetworkMessage[] = [], disk = new Map<string, string>(), storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => { disk.set(key, value); } };
  const send = vi.fn(async (request: contract.SendPartnerNetworkRequest) => { const message = create(contract.PartnerNetworkMessageSchema, { id: "accepted", text: request.text, authorId: room.selfId, sequence: 1n }); rows.push(message); return create(contract.SendPartnerNetworkResponseSchema, { message }); });
  const manage = vi.fn(async () => create(contract.ManagePartnerNetworkResponseSchema, { room })), media = vi.fn(async () => create(contract.MediaPartnerNetworkResponseSchema, { downloadUrl: `${room.hostOrigin}/v1/blobs/download/ticket/short-secret` }));
  const api = { ownerKey: "authority:browser:1", listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, { rooms: [room] }), getPartnerNetwork: async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room, messages: rows } }), readPartnerNetworkFailures: async () => create(contract.ReadPartnerNetworkFailuresResponseSchema), sendPartnerNetwork: send, managePartnerNetwork: manage, mediaPartnerNetwork: media } as unknown as MobilePartnerNetworkApi;
  return { room, rows, disk, storage, send, manage, media, api };
}
async function mount(f: ReturnType<typeof fixture>, api = f.api, theme: typeof colors & { canvas?: string } = colors,
  share?: { pinScope?: string; initialHomeGroup?: import("./mobile-partner-network").MobileHomeNetworkSelection; onHomeGroupOpened?(): void; notification?: import("./mobile-network-alerts").MobileNetworkNotice; onNotificationOpened?(): void; initialShareId?: string; incomingDraftStore?: MobileComposerDraftStore; onShareOpened?(): void; onOpenTask?(id: string, owner: string, signal: AbortSignal): Promise<void> }) { const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  const setForeground = (foreground: boolean) => act(async () => {
    root.render(<MobilePartnerNetworkScreen {...share} api={api} storage={f.storage} colors={theme} locale="en" foreground={foreground} onBack={() => {}} />);
    await pause();
  });
  await setForeground(true); return { root, container, setForeground }; }
async function pause() { await new Promise(resolve => setTimeout(resolve, 10)); }
function findButton(label: string, parent: ParentNode = document.body) {
  const target = Array.from(parent.querySelectorAll<HTMLButtonElement>("button"))
    .find(button => button.getAttribute("aria-label") === label || button.textContent === label || button.textContent?.startsWith(label));
  expect(target).toBeDefined();
  return target!;
}
async function click(label: string, parent?: ParentNode) {
  const target = findButton(label, parent);
  await act(async () => { target.click(); await pause(); });
}
async function fill(value: string, label = "Message") { const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); await pause(); }); }
function networkFiles() {
  const stored = new Map<string, MobileAttachmentFileSnapshot>();
  const digest = async (data: Uint8Array) => bytesToHex(sha256(data));
  const files = new MobileAttachmentFiles({
    pick: vi.fn(), stage: vi.fn(), clearProfile: vi.fn(),
    async stageBytes(profile, id, bytes) {
      const row = { uri: "file:///private/" + profile + "/" + id, bytes, byteSize: bytes.length };
      stored.set(id, row); return row;
    },
    async read(_profile, id) { return stored.get(id)!; },
    async remove(_profile, id) { stored.delete(id); }
  }, digest);
  const nextId = () => "local-" + ++native.id;
  const make = async (fileName: string, bytes: Uint8Array, mediaType = "text/plain") => new MobileNetworkFile(
    await files.stageVerifiedBytes("profile", [], mobileNetworkAttachmentPolicy, {
      fileName, bytes, byteSize: bytes.length, mediaType, sha256Hex: await digest(bytes)
    }, nextId), files, "profile", nextId);
  const pick = vi.fn<MobileNetworkPicker["pick"]>();
  const attachmentPicker = { pick, profileId: "profile", shareOwner: "paired-connection",
    adopt: (file: MobileNetworkFile["source"]) => new MobileNetworkFile(file, files, "profile", nextId), photoLibrary: { directlyBrowsable: async () => false } } as unknown as MobileNetworkPicker;
  const offsets = new Map<string, bigint>(), intents = new Map<string, contract.PartnerNetworkAttachment>();
  const media = vi.fn<MobilePartnerNetworkApi["mediaPartnerNetwork"]>(async input => {
    const req = create(contract.MediaPartnerNetworkRequestSchema, input);
    if (req.action === "begin") {
      const id = "media:" + req.operationId;
      intents.set(id, create(contract.PartnerNetworkAttachmentSchema, { id, name: req.name, mediaType: req.mediaType, sizeBytes: req.sizeBytes }));
      req.mediaId = id;
    }
    const attachment = intents.get(req.mediaId)!;
    const offset = (offsets.get(req.mediaId) ?? 0n) + BigInt(req.data.length);
    offsets.set(req.mediaId, offset);
    return create(contract.MediaPartnerNetworkResponseSchema, { attachment, offset, complete: offset === attachment.sizeBytes });
  });
  return { stored, make, pick, attachmentPicker, media };
}

it("limits an incoming network share to its active original membership and revalidates the live group before import", async () => {
  const f = fixture(), { attachmentPicker } = networkFiles();
  const api = { ...f.api, attachmentPicker };
  Object.assign(f.room, { joinId: "join", availability: "available" });
  const other = { ...f.room, hostServerId: "other", joinId: "other" };
  const rooms = [f.room, other, { ...f.room, removedFromList: true }, { ...f.room, availability: "denied" },
    { ...f.room, state: "dissolved" }, { ...f.room, selfId: "gone" },
    { ...f.room, chatMode: "topic", topicPostPermission: "managers", members: [{ ...f.room.members[0]!, role: "member" }] }];
  const rows = networkShareDestinations(attachmentPicker.shareOwner, rooms);
  expect(rows).toHaveLength(2);
  expect(rows[0]!.groupId).not.toBe(rows[1]!.groupId);
  expect(rows[0]!.groupId).not.toBe(networkShareId("another-pairing", f.room));
  expect(networkShareDestinations(attachmentPicker.shareOwner, [f.room, f.room])).toEqual([]);
  const signal = new AbortController().signal;
  expect(await verifyNetworkShare(api, rows[0]!, "profile", signal)).toBe(true);
  expect(await verifyNetworkShare(api, rows[0]!, "foreign", signal)).toBe(false);
  f.room.joinId = "rejoined";
  expect(await verifyNetworkShare(api, rows[0]!, "profile", signal)).toBe(false);
  f.room.joinId = "join"; f.room.members[0]!.state = "removed";
  expect(await verifyNetworkShare(api, rows[0]!, "profile", signal)).toBe(false);
});

it.each(["", "Shared note", "x".repeat(8001)])("opens an incoming network share in the main group after cold reopen without auto-sending (%#)", async text => {
  const f = fixture(), { make, media, stored, attachmentPicker } = networkFiles();
  Object.assign(f.room, { joinId: "join", availability: "available" });
  const id = networkShareId(attachmentPicker.shareOwner, f.room);
  const identity = { profileId: "profile", sessionId: mobilePartnerGroupDraftSessionId(id) };
  const driver = { getItem: async (key: string) => f.storage.getItem(key), setItem: async (key: string, value: string) => f.storage.setItem(key, value),
    removeItem: async (key: string) => { f.disk.delete(key); } };
  const before = new MobileComposerDraftStore(driver);
  const file = await make("review.txt", new Uint8Array([33]));
  before.save(identity, { ...plainTextMobileComposerDraft(text), attachments: [file.source] });
  await before.flush();
  const incomingDraftStore = new MobileComposerDraftStore(driver), onShareOpened = vi.fn();
  const { container } = await mount(f, { ...f.api, ownerKey: "incoming-network-" + text.length + ":3", attachmentPicker, mediaPartnerNetwork: media },
    colors, { incomingDraftStore, initialShareId: id, onShareOpened });
  await act(async () => { await pause(); });
  expect(onShareOpened).toHaveBeenCalled();
  expect(container.textContent).toContain("review.txt");
  expect(native.composer!.draft.text).toBe(text);
  expect(await incomingDraftStore.readDurable(identity)).toBeNull();
  expect(f.send).not.toHaveBeenCalled(); expect(media).not.toHaveBeenCalled();
  if (text.length > 8000) {
    await click("Send"); expect(f.send).not.toHaveBeenCalled(); expect(media).not.toHaveBeenCalled();
    await fill("Shortened");
  }
  await click("Send");
  expect(f.send.mock.calls[0]![0]).toMatchObject({ roomId: "room", joinId: "join", threadRootId: "", text: text.length > 8000 ? "Shortened" : text });
  expect(f.send.mock.calls[0]![0].attachments.map(row => row.name)).toEqual(["review.txt"]);
  expect(stored.size).toBe(0);
});

it("pastes a network group draft at the selection and sends both native images in order only after confirmation", async () => {
  const f = fixture(), { make, pick, media, stored, attachmentPicker } = networkFiles();
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const images = ["left.png", "right.png"].map(name => ({ name, base64, mediaType: "image/png" as const }));
  pick.mockResolvedValue(await Promise.all(images.map(image => make(image.name, base64Decode(base64), image.mediaType))));
  await mount(f, { ...f.api, ownerKey: "multi-paste:1", attachmentPicker, mediaPartnerNetwork: media });
  await click("Shared room"); await fill("Try # here");
  await act(async () => { const ui = native.composer!; ui.onPasteText({ draft: ui.draft, text: "two", selection: { start: 4, end: 5 } }); });
  const draft = native.composer!.draft;
  expect(draft.text).toBe("Try two here");
  const start = () => native.composer!.onPasteImagesStart!({ draft, count: 2 });
  await act(async () => { expect(start()).toBe(true); expect(start()).toBe(false); });
  await click("Send"); expect(f.send).not.toHaveBeenCalled();
  await act(async () => { native.composer!.onPasteImagesCancel!(draft); });
  await act(async () => { native.composer!.onPasteImages!({ draft, count: 2, images }); });
  expect(pick).not.toHaveBeenCalled();
  await act(async () => { expect(start()).toBe(true); });
  await act(async () => { native.composer!.onPasteImages!({ draft, count: 2, images }); await pause(); });
  expect(pick.mock.calls[0]?.[0]).toEqual({ images });
  expect(media).not.toHaveBeenCalled();
  await click("Send");
  expect(f.send.mock.calls[0]![0].attachments.map(row => row.name)).toEqual(["left.png", "right.png"]);
  expect(stored.size).toBe(0);
});

it("resumes a network group draft at the acknowledged byte and retries a lost send without repeating uploads", async () => {
  const f = fixture(), { make, pick, media, stored, attachmentPicker } = networkFiles();
  const first = await make("notes.txt", new Uint8Array([5]));
  const second = await make("long.txt", new Uint8Array(256 * 1024 + 1).fill(34));
  pick.mockResolvedValueOnce([first, second]);
  const handle = media.getMockImplementation()!;
  let lost = true;
  media.mockImplementation(async (request, options) => {
    const receipt = await handle(request, options);
    if (lost && request.action === "write" && !receipt.complete) { lost = false; throw new Error("Lost chunk ACK"); }
    return receipt;
  });
  f.send.mockRejectedValueOnce(new Error("Lost send ACK"));
  const { container } = await mount(f, { ...f.api, ownerKey: "chunks:1", attachmentPicker, mediaPartnerNetwork: media });
  await click("Shared room"); await click("Add attachments"); await click("file picker");
  expect(media).not.toHaveBeenCalled(); expect(container.textContent).toContain("long.txt");
  await click("Send"); expect(f.send).not.toHaveBeenCalled(); expect(stored.size).toBe(2);
  await click("Send");
  expect(media.mock.calls.map(([r]) => [r.action, r.offset])).toEqual([
    ["begin", undefined], ["write", 0n], ["begin", undefined], ["write", 0n], ["begin", undefined], ["write", 262144n]
  ]);
  expect(media.mock.calls[2]![0].operationId).toBe(media.mock.calls[4]![0].operationId);
  expect(f.send.mock.calls[0]![0].attachments.map(item => item.name)).toEqual(["notes.txt", "long.txt"]);
  expect(f.send.mock.calls[0]![0].text).toBe("");
  expect([...f.disk.values()].join("")).not.toContain("file://");
  await click("Retry");
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.calls[1]![0]).toEqual(f.send.mock.calls[0]![0]);
  expect(media).toHaveBeenCalledTimes(6); expect(stored.size).toBe(0);
});

it("burns a network group draft only on send and rejects a different file receipt", async () => {
  const f = fixture(), { make, pick, media, stored, attachmentPicker } = networkFiles();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const image = await make("sketch.png", base64Decode(png), "image/png");
  pick.mockResolvedValue([image]);
  burn.mockReset().mockResolvedValue({ base64: png, mediaType: "image/png", width: 1, height: 1 });
  const handle = media.getMockImplementation()!;
  media.mockImplementationOnce(async input => {
    const result = await handle(input);
    result.attachment!.name = "foreign.png"; return result;
  });
  await mount(f, { ...f.api, ownerKey: "sketch:1", attachmentPicker, mediaPartnerNetwork: media });
  await click("Shared room"); await click("Add attachments"); await click("Paste image");
  await click("sketch.png"); await click("Save lines");
  expect(burn).not.toHaveBeenCalled(); expect(media).not.toHaveBeenCalled(); expect(stored.size).toBe(1);
  await click("Send");
  expect(f.send).not.toHaveBeenCalled(); expect(media).toHaveBeenCalledOnce();
  expect(stored.size).toBe(2);
  await click("Send");
  expect(burn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ strokes: [{ points: [{ x: 0.2, y: 0.4 }] }] }));
  expect(f.send.mock.calls[0]![0].attachments[0]?.name).toBe("sketch-annotated.png");
  expect(stored.size).toBe(0);
});

it("keeps a network group draft in its thread and discards a late selection after leaving", async () => {
  const f = fixture(), { make, pick, media, stored, attachmentPicker } = networkFiles();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "original", text: "Hello", authorId: "owner", sequence: 1n }));
  const file = await make("thread.txt", new Uint8Array([3]));
  let finish!: (files: MobileNetworkFile[]) => void;
  pick.mockResolvedValueOnce([file]).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { container } = await mount(f, { ...f.api, ownerKey: "picker:1", attachmentPicker, mediaPartnerNetwork: media });
  await click("Shared room"); await click("Create thread"); await click("Add attachments"); await click("photo library");
  expect(container.textContent).toContain("thread.txt");
  await click("Back to group"); expect(container.textContent).not.toContain("thread.txt");
  await click("Add attachments"); await click("Paste image"); await click("Create thread");
  expect(pick.mock.calls[1]![2].aborted).toBe(true);
  await act(async () => { finish([await make("other.txt", new Uint8Array([1]))]); await pause(); });
  expect(container.textContent).not.toContain("other.txt");
  expect(stored.size).toBe(1);
  await click("Remove attachment thread.txt");
  expect(stored.size).toBe(0); expect(media).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
});

it.each([false, true])("protects the room, messages and composer over high-visibility wallpaper (dark %s)", async dark => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "original", text: "Check", authorName: "Owner", authorId: "owner", sequence: 1n }));
  const surface = wallpaperReadingFill(dark ? "#24292d" : "#ffffff", dark, { visibility: 90, blur: 0 });
  const { container } = await mount(f, f.api, { ...colors, canvas: "transparent", surface });
  const fill = (node: Element | null) => node?.closest("[data-surface]")?.getAttribute("data-surface");
  const title = () => Array.from(container.querySelectorAll("span")).find(node => node.textContent === "Shared room") ?? null;
  expect(fill(title())).toBe(surface);
  await click("Shared room");
  expect(fill(title())).toBe(surface);
  const body = container.querySelector('[data-message-id="original"]');
  expect(fill(body)).toBe(surface);
  expect(fill(body!.parentElement!.parentElement)).toBeUndefined();
  expect(fill(container.querySelector('input[aria-label="Message"]'))).toBe(surface);
});
it("identifies the original hosted photo group separately from a same-name joined room with the same id", async () => {
  const f = fixture();
  const joined = create(contract.PartnerNetworkRoomSchema, { ...f.room, hostServerId: "another", joinId: "other" });
  const get = vi.fn(f.api.getPartnerNetwork);
  const { container } = await mount(f, { ...f.api, getPartnerNetwork: get,
    listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, { rooms: [joined, f.room] }) });
  const original = container.querySelectorAll<HTMLButtonElement>('[data-testid="partnerNetwork.hosted.room"]');
  expect(original).toHaveLength(1);
  expect(original[0]!.textContent).toContain("Shared room");
  expect(original[0]!.textContent).toContain("Owner · Nova");
  await act(async () => { original[0]!.click(); await pause(); });
  expect(get).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", joinId: "" }), expect.anything());
  const titles = container.querySelectorAll('[role="header"][data-testid="partnerNetwork.hostedTitle.room"]');
  expect(titles).toHaveLength(1);
  expect(titles[0]!.textContent).toBe("Shared room");
});

it("unwinds keyboard, thread and room on Android back and leaves directory navigation to the frame", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "discussion", sequence: 1n, authorId: "owner", text: "Planning", kind: "message" }));
  const { container, setForeground } = await mount(f, { ...f.api, ownerKey: "authority:android-back:1" });
  const back = () => act(async () => { expect(hardware.back?.()).toBe(true); await pause(); });
  const draft = () => container.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value;
  expect(hardware.back).toBeUndefined();
  await click("Shared room"); await fill("Group response");
  await click("Create thread"); await fill("Reply to thread");
  await setForeground(false);
  expect(hardware.back).toBeUndefined();
  await setForeground(true);
  hardware.keyboardVisible = true;
  await back();
  expect(hardware.keyboardVisible).toBe(false);
  expect(draft()).toBe("Reply to thread");
  await back();
  expect(draft()).toBe("Group response");
  await back();
  expect(container.textContent).toContain("Show archived and past groups");
  expect(hardware.back).toBeUndefined();
  await click("Shared room"); await click("Create thread");
  expect(draft()).toBe("Reply to thread");
  expect(f.send).not.toHaveBeenCalled();
});

it("names the actual destination at every step back from network settings to the Partner directory", async () => {
  const { container } = await mount(fixture());
  const back = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  expect(back("Back to Partners")?.textContent).toBe("Back");
  await click("Shared room");
  await click("Group settings");
  await click("Back to group", container.querySelector('[role="dialog"]')!);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(back("Back to Group conversations")?.textContent).toBe("Back");
  await click("Back to Group conversations");
  expect(back("Back to Partners")?.textContent).toBe("Back");
  expect(container.textContent).toContain("Show archived and past groups");
});

it("keeps a slow avatar read through wrapper renders but retires it on a new authenticated connection", async () => {
  const f = fixture();
  const jpeg = Uint8Array.of(255, 216, 255, 217);
  f.room.avatarSha256 = bytesToHex(sha256(jpeg));
  f.room.availability = "available";
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const original = vi.fn<MobilePartnerNetworkApi["readPartnerNetworkAvatar"]>(async () => {
    await slow;
    return create(contract.ReadPartnerNetworkAvatarResponseSchema, { jpeg });
  });
  const readAvatar = vi.fn(async () => create(contract.ReadPartnerNetworkAvatarResponseSchema, { jpeg }));
  const api = { ...f.api, readPartnerNetworkAvatar: original };
  const { root, container } = await mount(f, api);
  const render = (next: MobilePartnerNetworkApi) => act(async () => {
    root.render(<MobilePartnerNetworkScreen api={next} storage={f.storage} colors={colors} locale="en" foreground onBack={() => {}} />);
    await pause();
  });
  expect(original).toHaveBeenCalledOnce();
  const signal = original.mock.calls[0]![1]!.signal!;
  await render({ ...api });
  expect(original).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(false);
  await act(async () => release());
  expect(container.querySelector("img")?.getAttribute("src")).toBe(contract.partnerGroupAvatarUri(jpeg));
  await render({ ...api, ownerKey: "authority:browser:2", readPartnerNetworkAvatar: readAvatar });
  expect(signal.aborted).toBe(true);
  expect(readAvatar).toHaveBeenCalledOnce();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(contract.partnerGroupAvatarUri(jpeg));
});

it("changes only a joined member’s photo in the original room without changing the group photo", async () => {
  const f = fixture();
  f.room.joinId = "original-join"; f.room.availability = "available"; f.room.supportsMemberAvatar = true;
  f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "guest", name: "Visitor", kind: "human", state: "joined" }));
  const jpeg = Uint8Array.of(255, 216, 255, 217), digest = bytesToHex(sha256(jpeg));
  vi.mocked(pickMobilePartnerPhoto).mockResolvedValueOnce({ base64: base64Encode(jpeg) });
  const read = vi.fn(async () => create(contract.ReadPartnerNetworkAvatarResponseSchema, { jpeg }));
  const manage = vi.fn(async (request: Parameters<MobilePartnerNetworkApi["managePartnerNetwork"]>[0]) => {
    f.room.members[0]!.avatarSha256 = request.avatarSelection?.value?.case === "jpeg" ? digest : undefined;
    f.room.revision++;
    return create(contract.ManagePartnerNetworkResponseSchema, { room: f.room });
  });
  const { container } = await mount(f, { ...f.api, managePartnerNetwork: manage, readPartnerNetworkAvatar: read });
  await click(f.room.name);
  await click("Group settings");
  expect(container.textContent).not.toContain("Choose group photo for Visitor");
  expect(container.textContent).toContain("Choose group photo for Nova");
  await click("Choose group photo for Owner");
  expect(manage).toHaveBeenCalledWith(expect.objectContaining({ action: "member-avatar", actorId: "owner", roomId: "room",
    joinId: "original-join", expectedRevision: 1n, avatarSelection: { value: { case: "jpeg", value: jpeg } } }), expect.anything());
  expect(read).toHaveBeenCalledWith({ roomId: "room", joinId: "original-join", actorId: "owner", sha256: digest }, expect.anything());
  expect(container.querySelector("img")?.getAttribute("src")).toBe(contract.partnerGroupAvatarUri(jpeg));
  await click("Reset group photo for Owner");
  expect(manage).toHaveBeenLastCalledWith(expect.objectContaining({ actorId: "owner", expectedRevision: 2n,
    avatarSelection: { value: { case: "reset", value: true } } }), expect.anything());
  expect(container.querySelector("img")).toBeNull();
  expect(f.room.avatarSha256).toBeUndefined();
});

it("does not apply a late member photo to a same-name replacement after reconnect", async () => {
  const f = fixture();
  f.room.joinId = "original-join"; f.room.availability = "available"; f.room.supportsMemberAvatar = true;
  let cropped!: (result: { base64: string }) => void;
  vi.mocked(pickMobilePartnerPhoto).mockImplementationOnce(() => new Promise(resolve => { cropped = resolve; }));
  const { root } = await mount(f);
  await click(f.room.name); await click("Group settings"); await click("Choose group photo for Nova");
  const render = async (api?: MobilePartnerNetworkApi) => act(async () => {
    root.render(<MobilePartnerNetworkScreen api={api} storage={f.storage} colors={colors} locale="en" foreground={!!api} onBack={() => {}} />);
    await pause();
  });
  await render();
  f.room.revision++;
  f.room.members[1]!.id = "replacement";
  const save = vi.fn(async () => create(contract.ManagePartnerNetworkResponseSchema, { room: f.room }));
  await render({ ...f.api, ownerKey: "authority:browser:2", managePartnerNetwork: save });
  await act(async () => { cropped({ base64: "/9j/2Q==" }); await pause(); });
  expect(f.manage).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it("updates and resets the original joined room avatar through the native picker", async () => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  f.room.joinId = "original-join"; f.room.availability = "available"; f.room.supportsGroupAvatar = true;
  const jpeg = Uint8Array.of(255, 216, 255, 217), digest = bytesToHex(sha256(jpeg));
  vi.mocked(pickMobilePartnerPhoto).mockResolvedValue({ base64: base64Encode(jpeg) });
  const readAvatar = vi.fn(async () => create(contract.ReadPartnerNetworkAvatarResponseSchema, { jpeg }));
  const manage = vi.fn(async (request: Parameters<MobilePartnerNetworkApi["managePartnerNetwork"]>[0]) => {
    f.room.avatarSha256 = request.avatarSelection?.value?.case === "jpeg" ? digest : undefined;
    f.room.revision++;
    return create(contract.ManagePartnerNetworkResponseSchema, { room: f.room });
  });
  const { container } = await mount(f, { ...f.api, managePartnerNetwork: manage, readPartnerNetworkAvatar: readAvatar });
  await click(f.room.name);
  await click(m.settings);
  await click(m.changeAvatar);
  expect(pickMobilePartnerPhoto).toHaveBeenCalledWith(expect.any(AbortSignal), contract.partnerGroupAvatarPhoto);
  expect(manage).toHaveBeenCalledWith(expect.objectContaining({ roomId: f.room.id, joinId: "original-join", expectedRevision: 1n,
    action: "group-avatar", avatarSelection: { value: { case: "jpeg", value: jpeg } } }), expect.anything());
  expect(readAvatar).toHaveBeenCalledWith({ roomId: f.room.id, joinId: "original-join", sha256: digest }, expect.anything());
  expect(container.querySelector("img")?.getAttribute("src")).toBe(contract.partnerGroupAvatarUri(jpeg));
  await click(m.resetAvatar);
  expect(manage).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2n, avatarSelection: { value: { case: "reset", value: true } } }), expect.anything());
  expect(container.querySelector("img")).toBeNull();
});
it("uses the reauthenticated room connection once when the system crop outlives the original connection", async () => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  f.room.joinId = "original-join"; f.room.availability = "available"; f.room.supportsGroupAvatar = true;
  let cropped!: (photo: { base64: string }) => void;
  vi.mocked(pickMobilePartnerPhoto).mockImplementationOnce(() => new Promise(resolve => { cropped = resolve; }));
  const { root } = await mount(f);
  const reconnect = async (api?: MobilePartnerNetworkApi) => act(async () => {
    root.render(<MobilePartnerNetworkScreen api={api} storage={f.storage} colors={colors} locale="en" foreground={!!api} onBack={() => {}} />);
    await pause();
  });
  await click(f.room.name); await click(m.settings); await click(m.changeAvatar);
  await reconnect();
  await act(async () => cropped({ base64: "/9j/2Q==" }));
  const save = vi.fn(async () => create(contract.ManagePartnerNetworkResponseSchema, { room: f.room }));
  await reconnect({ ...f.api, ownerKey: "authority:browser:2", managePartnerNetwork: save });
  expect(f.manage).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    roomId: "room", joinId: "original-join", expectedRevision: 1n, action: "group-avatar",
    avatarSelection: { value: { case: "jpeg", value: Uint8Array.of(255, 216, 255, 217) } }
  }), expect.objectContaining({ signal: expect.objectContaining({ aborted: false }) }));
});

it.each([["owner", false], ["member", true]] as const)("keeps room avatar actions unavailable to %s with host capability %s", async (role, supported) => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  f.room.members[0]!.role = role;
  f.room.supportsGroupAvatar = supported;
  const { container } = await mount(f);
  await click(f.room.name);
  await click(m.settings);
  expect(container.textContent).not.toContain(m.changeAvatar);
  expect(container.textContent).not.toContain(m.resetAvatar);
  expect(f.manage).not.toHaveBeenCalled();
});
function invitationOwner() {
  const f = fixture();
  copyInvitation.mockClear();
  f.room.availability = "available";
  f.room.joinId = "original-join";
  f.room.members[0]!.role = "admin";
  const issued = create(contract.InvitePartnerNetworkResponseSchema, { invitation: "joko://conversation/join#private",
    link: { roomId: f.room.id, id: "original-link", state: "active", expiresAtMs: BigInt(Date.now() + 86_400_000) } });
  const invite = vi.fn<MobilePartnerNetworkApi["invitePartnerNetwork"]>(async () => issued);
  const manage = vi.fn<MobilePartnerNetworkApi["managePartnerNetwork"]>(async () =>
    create(contract.ManagePartnerNetworkResponseSchema, { room: { ...f.room, revision: 2n } }));
  const open = async () => {
    const view = await mount(f, { ...f.api, invitePartnerNetwork: invite, managePartnerNetwork: manage });
    if (f.room.state === "archived") await click("Show archived and past groups");
    await click(f.room.name);
    await click("Group settings");
    return view;
  };
  return { ...f, invite, manage, issued, open };
}
it.each(["standard", "topic", ""])("offers thread replies only in supported standard chat (%s)", async mode => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.chatMode = mode; f.room.replyInThread = mode ? false : undefined;
  const { container } = await mount(f); await click(f.room.name); await click(m.settings);
  if (mode !== "standard") { expect(container.textContent).not.toContain(m.replyInThread); return; }
  await click(m.replyInThread);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "reply-in-thread", expectedRevision: 1n, value: "true" }), expect.anything());
});

it("releases the original group's open and parked attachment drafts only on a matching removal receipt", async () => {
  const f = fixture(), { make, pick, media, stored, attachmentPicker } = networkFiles();
  const m = contract.partnerNetworkMessages("en");
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "original", text: "Hello", authorId: "owner", sequence: 1n }));
  pick.mockResolvedValueOnce([await make("reply.txt", new Uint8Array([3]))])
    .mockResolvedValueOnce([await make("main.txt", new Uint8Array([4]))]);
  f.manage.mockResolvedValueOnce(create(contract.ManagePartnerNetworkResponseSchema, {
    room: { ...f.room, revision: 2n, removedFromList: true, selfId: "someone-else" }
  })).mockResolvedValueOnce(create(contract.ManagePartnerNetworkResponseSchema, {
    room: { ...f.room, revision: 2n, removedFromList: true }
  }));
  const { container } = await mount(f, { ...f.api, ownerKey: "remove-confirm:1", attachmentPicker, mediaPartnerNetwork: media });
  await click(f.room.name); await click("Create thread"); await fill("thread draft");
  await click("Add attachments"); await click("photo library");
  await click("Back to group"); await fill("main draft"); await click("Add attachments"); await click("file picker");
  await click(m.settings);
  const remove = async () => {
    await click(m.removeList);
    const choices = native.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
    await act(async () => { choices.find(item => item.text === m.confirm)?.onPress?.(); await pause(); });
  };
  await remove();
  expect(stored.size).toBe(2);
  await remove();
  expect(stored.size).toBe(0);
  await click(f.room.name);
  expect(native.composer!.draft.text).toBe("");
  expect(container.textContent).not.toContain("main.txt");
  await click("Create thread");
  expect(native.composer!.draft.text).toBe("");
  expect(container.textContent).not.toContain("reply.txt");
  expect(media).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("confirms removal from all paired devices and retires a delayed native confirmation with the room", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  await mount(f); await click(f.room.name); await click(m.settings);
  await click(m.removeList);
  expect(native.alert).toHaveBeenCalledWith(m.settings, m.removeListNote, expect.any(Array));
  expect(f.manage).not.toHaveBeenCalled();
  const choices = native.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
  await click(m.back); await click("Back to Group conversations");
  await act(async () => { choices.find(item => item.text === m.confirm)?.onPress?.(); await pause(); });
  expect(f.manage).not.toHaveBeenCalled();
  await click(f.room.name); await click(m.settings); await click(m.removeList);
  const fresh = native.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
  await act(async () => { fresh.find(item => item.text === m.confirm)?.onPress?.(); await pause(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "remove-list", roomId: f.room.id, expectedRevision: 1n }), expect.anything());
});

it("confirms the topic switch on the original phone group and keeps its reply settings available", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.singleSpeaker = true; f.room.chatMode = "standard"; f.room.supportsTopicReplyRules = true;
  const { container } = await mount(f); await click(f.room.name); await click(m.settings);
  expect(container.textContent).toContain(m.replyMode);
  expect(container.textContent).not.toContain(m.speakingMode);
  await click(m.topicMode);
  expect(native.alert).toHaveBeenCalledWith(m.settings, m.switchToTopics, expect.any(Array));
  expect(f.manage).not.toHaveBeenCalled();
  const buttons = native.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
  await act(async () => { buttons.find(item => item.text === m.confirm)?.onPress?.(); await pause(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "chat-mode", value: "topic", expectedRevision: 1n }), expect.anything());
});

it("quotes the selected reply inside its own topic without offering a quote on the topic feed", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.chatMode = "topic"; f.room.supportsTopicReplyRules = true;
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "root", authorId: "owner", text: "Question", topicRoot: true, sequence: 1n }));
  const get = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => create(contract.GetPartnerNetworkResponseSchema, {
    snapshot: { room: f.room, messages: request.threadRootId ? [...f.rows, {
      id: "answer", threadRootId: "root", authorId: "partner", authorName: "Nova", text: "Ready?", sequence: 2n
    }] : f.rows }
  }));
  const { container } = await mount(f, { ...f.api, getPartnerNetwork: get }); await click(f.room.name);
  expect(container.textContent).not.toContain(m.quote);
  await click(m.thread);
  expect(document.body.textContent).not.toContain(m.alsoShare);
  expect(document.body.textContent).not.toContain(m.shareToMain);
  await fill("yes");
  await click(m.quote, container.querySelector('[data-message-id="answer"]')!.parentElement!);
  await click(m.send);
  expect(f.send.mock.calls[0]?.[0]).toMatchObject({ threadRootId: "root", quoteId: "answer", mentions: ["partner"] });
});

it("separates manager-only topic posting from replies and respects a locked root", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.chatMode = "topic"; f.room.topicPostPermission = "managers"; f.room.members[0]!.role = "member";
  f.rows.push(create(contract.PartnerNetworkMessageSchema,
    { id: "root", authorId: "partner", topicRoot: true, topicTitle: "Planning", text: "Body", locked: true, sequence: 1n }));
  const { container } = await mount(f); await click(f.room.name);
  expect(container.textContent).toContain(m.topicRestricted);
  expect(container.textContent).toContain("Planning");
  await fill("Cannot publish"); await click(m.newTopic); expect(f.send).not.toHaveBeenCalled();
  await click(m.thread);
  expect(container.textContent).toContain(m.topicLocked);
  expect(container.textContent).not.toContain(m.unlockTopic);
  await fill("Cannot reply"); await click(m.send); expect(f.send).not.toHaveBeenCalled();
});
it("renames the original phone topic without changing its reply draft and retires editing on background", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.chatMode = "topic"; f.room.members[0]!.role = "member";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "root", authorId: f.room.selfId,
    locked: true, topicRoot: true, canRenameTopic: true, text: "Body", sequence: 1n }));
  const { container, setForeground } = await mount(f); await click(f.room.name);
  await fill("Other post", m.topicTitle); await click(m.renameTopic);
  await fill("   ", m.newTitle); await click(m.save); expect(f.manage).not.toHaveBeenCalled();
  await fill(" New   🚀 name ", m.newTitle); await click(m.save);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({
    action: "rename-topic", roomId: f.room.id, threadRootId: "root", value: "New 🚀 name", expectedRevision: 1n
  }), expect.anything());
  expect(container.querySelector<HTMLInputElement>(`input[aria-label="${m.topicTitle}"]`)?.value).toBe("Other post");
  await click(m.renameTopic); await fill("Unsent", m.newTitle); await setForeground(false); await setForeground(true);
  expect(container.querySelector(`input[aria-label="${m.newTitle}"]`)).toBeNull();
  expect(f.send).not.toHaveBeenCalled();
});
it("sends a normalized topic title from the original phone composer", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.chatMode = "topic"; f.room.topicPostPermission = "managers";
  await mount(f); await click(f.room.name);
  await fill("  Meeting   notes ", m.topicTitle); await fill("Body"); await click(m.newTopic);
  expect(f.send.mock.calls[0]?.[0]).toMatchObject({ topicPost: true, topicTitle: "Meeting notes", text: "Body" });
});
it("keeps a member draft while the original room send interval is active", async () => {
  const f = fixture();
  f.room.members[0]!.role = "member";
  f.room.slowmodeSeconds = 30; f.room.nextMessageAtMs = BigInt(Date.now() + 30000);
  const { container } = await mount(f);
  await click(f.room.name); await fill("Waiting"); await click("Send");
  expect(container.textContent).toContain("Send again in");
  expect(f.send).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Message"]')!.value).toBe("Waiting");
  await click("Group settings");
  expect(container.textContent).not.toContain("Member message interval");
});
it("copies a permanent public group address without granting members a revocation action", async () => {
  const f = invitationOwner(), m = contract.partnerNetworkMessages("en");
  f.room.members[0]!.role = "member";
  f.room.publicAddress = "project-team"; f.room.allowMemberInvites = false;
  const invitation = "joko://conversation/g/project-team#original";
  f.invite.mockResolvedValue(create(contract.InvitePartnerNetworkResponseSchema, { invitation,
    link: { roomId: f.room.id, id: "public", state: "active", publicAddress: "project-team", reusable: true } }));
  const { container } = await f.open();
  await click(m.invite);
  expect(f.invite.mock.calls[0]![0]).toMatchObject({ publicAddress: "project-team", reusable: true, lifetimeMs: 0n });
  expect(container.textContent).toContain(invitation);
  expect(container.textContent).not.toContain(m.revoke);
  expect(container.textContent).not.toContain(m.publishGroupAddress);
  await click(m.copy); expect(copyInvitation).toHaveBeenCalledWith(invitation);
});
it("issues a phone group invitation on the original node, copies only on request, and confirms the exact revocation", async () => {
  const f = invitationOwner(), { container } = await f.open();
  f.invite.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
  await click("Invite people");
  expect(container.textContent).not.toContain(f.issued.invitation);
  await click("Invite people");
  const request = f.invite.mock.calls[0]![0];
  expect(request).toMatchObject({ roomId: f.room.id, joinId: "original-join", expectedRevision: 1n,
    lifetimeMs: 86_400_000n, reusable: false, operationId: expect.any(String) });
  expect(f.invite.mock.calls.map(call => call[0])).toEqual([request, request]);
  expect(container.textContent).toContain(f.issued.invitation);
  expect(container.textContent).toContain("Single use");
  expect(copyInvitation).not.toHaveBeenCalled();
  copyInvitation.mockResolvedValueOnce(false);
  await click("Copy");
  expect(container.textContent).toContain("Could not copy the invitation");
  await click("Copy");
  expect(copyInvitation.mock.calls).toEqual([[f.issued.invitation], [f.issued.invitation]]);
  expect(container.textContent).toContain("Invitation copied");
  expect(JSON.stringify([...f.disk])).not.toContain("private");
  await click("Revoke this link"); await click("Cancel");
  expect(f.manage).not.toHaveBeenCalled();
  f.manage.mockResolvedValueOnce(create(contract.ManagePartnerNetworkResponseSchema, {
    room: { ...f.room, joinId: "other", revision: 2n }
  }));
  const revoke = async () => { await click("Revoke this link"); await click("Confirm"); };
  await revoke();
  expect(container.textContent).not.toContain("Invitation revoked");
  await revoke();
  expect(f.manage.mock.calls[0]![0]).toMatchObject({ action: "revoke-link", value: "original-link",
    expectedRevision: 1n, roomId: f.room.id, joinId: "original-join" });
  expect(f.manage.mock.calls[1]![0]).toEqual(f.manage.mock.calls[0]![0]);
  expect(container.textContent).toContain("Invitation revoked");
  expect(container.textContent).not.toContain(f.issued.invitation);
});
it.each(["member", "archived", "unavailable", "duplicate"])("hides phone group invitation issuance for %s", async state => {
  const f = invitationOwner();
  if (state === "member") f.room.members[0]!.role = "member";
  if (state === "archived") f.room.state = "archived";
  if (state === "unavailable") f.room.availability = "joining";
  if (state === "duplicate") f.room.members.push(f.room.members[0]!);
  const { container } = await f.open();
  expect(container.textContent).not.toContain("Invite people");
  expect(f.invite).not.toHaveBeenCalled();
});
it.each(["different room", "reusable", "missing expiry", "expired", "invalid link"])("refuses a phone group invitation with %s", async problem => {
  const f = invitationOwner(), { container } = await f.open();
  const link = f.issued.link!;
  if (problem === "different room") link.roomId = "other";
  if (problem === "reusable") link.reusable = true;
  if (problem === "missing expiry") link.expiresAtMs = 0n;
  if (problem === "expired") link.expiresAtMs = 1n;
  if (problem === "invalid link") f.issued.invitation = "https://example.test/unrelated";
  await click("Invite people");
  expect(container.textContent).not.toContain(f.issued.invitation);
  expect(container.textContent).toMatch(/invalid|expired/u);
  expect(copyInvitation).not.toHaveBeenCalled();
});
it("retires the original phone group invitation request and queued actions on background and expiry", async () => {
  const f = invitationOwner(), view = await f.open();
  let release!: () => void;
  f.invite.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.issued); }));
  await click("Invite people");
  await view.setForeground(false);
  expect(f.invite.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await view.setForeground(true);
  await act(async () => { release(); await pause(); });
  expect(view.container.textContent).not.toContain(f.issued.invitation);
  await click("Invite people");
  const queued = (name: string) => view.container.querySelector<HTMLButtonElement & { __rnPress(): void }>(`button[aria-label="${name}"]`)!.__rnPress;
  const copy = queued("Copy");
  await click("Revoke this link");
  const revoke = queued("Confirm");
  await view.setForeground(false);
  await view.setForeground(true);
  await act(async () => { copy(); revoke(); await pause(); });
  expect(copyInvitation).not.toHaveBeenCalled();
  expect(f.manage).not.toHaveBeenCalled();
  await click("Invite people");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Number(f.issued.link!.expiresAtMs));
  try { await click("Copy"); } finally { clock.mockRestore(); }
  expect(copyInvitation).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("Invitation expired");
  expect(view.container.textContent).not.toContain(f.issued.invitation);
});

it("requests admission without opening a room and lets the applicant withdraw on this Home", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  const pending = create(contract.PartnerNetworkRoomSchema, { ...f.room, joinId: "request", availability: "requested", members: [],
    removedFromList: true, myApplication: create(contract.PartnerNetworkJoinApplicationSchema, { id: "request", roomId: f.room.id, note: "For review", state: "pending" }) });
  const preview = vi.fn(async () => create(contract.PreviewPartnerNetworkResponseSchema, {
    room: { ...f.room, selfId: "", joinVerification: "approval" }, link: { roomId: f.room.id, state: "active" } }));
  const join = vi.fn(async () => create(contract.JoinPartnerNetworkResponseSchema, { room: pending }));
  const read = vi.fn(f.api.getPartnerNetwork);
  const { container } = await mount(f, { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join,
    listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, { rooms: join.mock.calls.length ? [pending] : [] }),
    getPartnerNetwork: read });
  await click(m.join); await fill("joko://conversation/join#request", m.invitation); await click(m.preview);
  await fill("Third", m.yourName); await fill(" For review ", m.joinNote); await click(m.requestJoin);
  expect(join).toHaveBeenCalledWith(expect.objectContaining({ requestApproval: true, note: "For review" }), expect.anything());
  expect(container.textContent).toContain(m.joinPending); expect(read).not.toHaveBeenCalled();
  await click(m.withdrawJoin);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "withdraw-join", roomId: f.room.id,
    joinId: "request", value: "request" }), expect.anything());
});
it("reviews join applications from the manager settings on the current room", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.joinVerification = "approval"; f.room.revision = 8n;
  const { container } = await mount(f, { ...f.api, getPartnerNetwork: async () => create(contract.GetPartnerNetworkResponseSchema,
    { snapshot: { room: f.room, pendingApplicationCount: 1, pendingApplications: [
      { id: "current", roomId: f.room.id, displayName: "Third", note: "Review this note", state: "pending" }
    ] } }) });
  await click(f.room.name); await click(m.settings);
  expect(container.textContent).toContain("Review this note");
  await click(m.rejectJoin);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "reject-join", roomId: f.room.id,
    expectedRevision: 8n, value: "current" }), expect.anything());
});

it("previews a hidden membership and opens only its original join after a separate tap", async () => {
  const f = fixture();
  const group = create(contract.PartnerNetworkRoomSchema, { ...f.room, joinId: "original", availability: "available", removedFromList: true });
  const preview = vi.fn(async () => create(contract.PreviewPartnerNetworkResponseSchema,
    { room: { ...group, members: [] }, link: { roomId: group.id, state: "active", expiresAtMs: 1n } }));
  const read = vi.fn(async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
  const join = vi.fn();
  const { container } = await mount(f, { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join, getPartnerNetwork: read });
  await click("Enter invitation link…");
  await fill("joko://conversation/join#already", "Invitation link");
  await click("Read invitation");
  expect(container.textContent).toContain("You already belong to this group.");
  expect(container.querySelector('input[aria-label="Your display name"]')).toBeNull();
  expect(read).not.toHaveBeenCalled();
  await click("Open group");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith(expect.objectContaining({ roomId: group.id, joinId: "original" }), expect.anything()));
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(join).not.toHaveBeenCalled();
  expect(f.manage).not.toHaveBeenCalled();
});

it.each(["duplicate", "left", "unversioned"])("does not enter a room on a %s membership receipt", async condition => {
  const f = fixture();
  const preview = vi.fn(async () => create(contract.PreviewPartnerNetworkResponseSchema, {
    room: { ...f.room, selfId: "" }, link: { roomId: f.room.id, state: "active" }
  }));
  const join = vi.fn(async () => create(contract.JoinPartnerNetworkResponseSchema, { room: {
    ...f.room, joinId: "original", availability: condition === "left" ? "denied" : "available",
    revision: condition === "unversioned" ? 0n : 1n,
    members: condition === "duplicate" ? [...f.room.members, f.room.members[0]!] : f.room.members
  } }));
  const read = vi.fn(f.api.getPartnerNetwork);
  const view = await mount(f, { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join, getPartnerNetwork: read });
  await click("Enter invitation link…"); await fill("joko://conversation/join#original", "Invitation link");
  await fill("Joining member", "Your display name"); await click("Read invitation"); await click("Accept and join");
  expect(join).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(view.container.querySelector('[role="dialog"]')?.textContent).toContain(contract.partnerNetworkMessages("en").denied);
  await click("Read invitation");
  expect(preview).toHaveBeenCalledTimes(2);
  expect(join).toHaveBeenCalledOnce();
});

it("reuses an uncertain join across a new mobile connection without persisting the invitation or display name", async () => {
  const f = fixture(), link = "joko://conversation/join#original-secret", name = "Visiting member";
  const group = create(contract.PartnerNetworkRoomSchema, { ...f.room, joinId: "accepted", availability: "available" });
  const preview = vi.fn(async () => create(contract.PreviewPartnerNetworkResponseSchema,
    { room: { ...group, joinId: "", selfId: "" }, link: { roomId: group.id, state: "active" } }));
  const join = vi.fn<MobilePartnerNetworkApi["joinPartnerNetwork"]>(async () => create(contract.JoinPartnerNetworkResponseSchema, { room: group }))
    .mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
  const read = vi.fn(async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
  const api = { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join, getPartnerNetwork: read };
  const input = async () => {
    await click("Enter invitation link…"); await fill(link, "Invitation link"); await fill(name, "Your display name");
    await click("Read invitation");
  };
  const first = await mount(f, api);
  await input();
  expect(join).not.toHaveBeenCalled();
  await click("Accept and join");
  expect(first.container.textContent).toContain("Retry joining");
  expect(read).not.toHaveBeenCalled();
  const disk = JSON.stringify([...f.disk]);
  expect(disk).not.toContain("original-secret");
  expect(disk).not.toContain(name);
  await act(async () => first.root.render(null));
  const reopened = await mount(f, { ...api, ownerKey: "authority:browser:2" });
  await input();
  expect(preview).toHaveBeenCalledTimes(1);
  expect(join).toHaveBeenCalledTimes(1);
  await click("Retry joining");
  const original = join.mock.calls[0]![0];
  expect(original).toMatchObject({ invitation: link, displayName: name, operationId: expect.any(String) });
  expect(join.mock.calls.map(call => call[0])).toEqual([original, original]);
  expect(reopened.container.querySelector('[role="dialog"]')).toBeNull();
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
});

it.each(["link", "name", "background"])("retires a queued invitation acceptance after changing the %s", async change => {
  const f = fixture();
  const preview = vi.fn(async () => create(contract.PreviewPartnerNetworkResponseSchema, {
    room: { ...f.room, selfId: "" }, link: { roomId: f.room.id, state: "active" }
  }));
  const join = vi.fn(async () => create(contract.JoinPartnerNetworkResponseSchema, {
    room: { ...f.room, joinId: "original", availability: "available" }
  }));
  const view = await mount(f, { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join });
  await click("Enter invitation link…");
  await fill("joko://conversation/join#original", "Invitation link");
  await fill("Guest", "Your display name");
  await click("Read invitation");
  const queued = view.container.querySelector<HTMLButtonElement & { __rnPress(): void }>('button[aria-label="Accept and join"]')!.__rnPress;
  if (change === "background") {
    await view.setForeground(false);
    await view.setForeground(true);
  } else if (change === "link") {
    await fill("joko://conversation/join#replacement", "Invitation link");
    await click("Read invitation");
  } else {
    await fill("New guest", "Your display name");
    await fill("Guest", "Your display name");
  }
  await act(async () => { queued(); await pause(); });
  expect(join).not.toHaveBeenCalled();
  expect([...f.disk.keys()].some(key => key.startsWith("joko.conversation-entry.v1:"))).toBe(false);
  if (change !== "background") {
    await click("Accept and join");
    expect(join).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      displayName: "Guest", invitation: "joko://conversation/join#" + (change === "link" ? "replacement" : "original")
    }), expect.anything());
  }
});

it("drops a late preview on link edits and on backgrounding, and refuses an expired invitation", async () => {
  const f = fixture(), join = vi.fn(), read = vi.fn(f.api.getPartnerNetwork);
  let release!: (response: contract.PreviewPartnerNetworkResponse) => void;
  const expired = create(contract.PreviewPartnerNetworkResponseSchema,
    { room: { ...f.room, name: "Old invitation", selfId: "" }, link: { roomId: f.room.id, state: "active", expiresAtMs: 1n } });
  const preview = vi.fn(async () => expired)
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = await mount(f, { ...f.api, previewPartnerNetwork: preview, joinPartnerNetwork: join, getPartnerNetwork: read });
  await click("Enter invitation link…"); await fill("joko://conversation/join#first", "Invitation link"); await click("Read invitation");
  await fill("joko://conversation/join#second", "Invitation link");
  await act(async () => release(expired));
  expect(view.container.textContent).not.toContain("Old invitation");
  await click("Read invitation"); await view.setForeground(false);
  await act(async () => release(expired));
  await view.setForeground(true);
  expect(view.container.querySelector('[role="dialog"]')).toBeNull();
  await click("Enter invitation link…"); await fill("joko://conversation/join#expired", "Invitation link");
  await fill("Guest", "Your display name"); await click("Read invitation");
  expect(view.container.textContent).toContain("This invitation expired.");
  await click("Accept and join");
  expect(read).not.toHaveBeenCalled(); expect(join).not.toHaveBeenCalled();
});

it("keeps ordinary group counts separate from mentions and muted groups in the mobile list", async () => {
  const f = fixture();
  const rooms = [
    { id: "ordinary", unreadCount: 3n, notifications: { mode: "all" } },
    { id: "mention", unreadCount: 105n, notifications: { mode: "mentions", mentioned: true } },
    { id: "quiet", unreadCount: 6n, notifications: { mode: "mentions" } },
    { id: "silent", unreadCount: 5n, notifications: { mode: "none", mentioned: true } },
    { id: "zero", unreadCount: 0n, notifications: { mode: "none" } }
  ].map(row => ({ ...f.room, availability: "available", joinId: "", name: row.id, ...row, notifications: create(contract.PartnerNetworkNotificationsSchema, row.notifications) }));
  const read = vi.fn(f.api.getPartnerNetwork);
  await mount(f, { ...f.api, listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, { rooms }), getPartnerNetwork: read });
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="partnerNetwork.hosted.${id}"]`)!;
  const copy = contract.partnerNetworkMessages("en");
  expect(button("ordinary").querySelector('[data-testid="group.count.ordinary"]')?.textContent).toBe("3");
  expect(button("mention").querySelector('[data-testid="group.count.mention"]')?.textContent).toBe("@99+");
  expect(button("mention").title).toContain("105");
  expect(button("quiet").title).toBe(copy.notifyMentions);
  expect(button("silent").title).toBe(copy.notifyNone);
  expect(button("zero").title).toBe(copy.notifyNone);
  expect(document.querySelectorAll('[data-testid^="group.count."]')).toHaveLength(2);
  expect(read).not.toHaveBeenCalled();
  expect(f.manage).not.toHaveBeenCalled();
});

it("refreshes hidden mobile groups on conflict and restores the selected revision without opening or reading the room", async () => {
  const f = fixture();
  const hidden = create(contract.PartnerNetworkRoomSchema, { ...f.room, availability: "available", joinId: "home", removedFromList: true,
    unreadCount: 1n, notifications: create(contract.PartnerNetworkNotificationsSchema, { mode: "all", inherited: true }) });
  let current = hidden;
  const list = async () => create(contract.ListPartnerNetworkResponseSchema, { rooms: [
    current, { ...hidden, id: "left", name: "No access", availability: "denied" },
    { ...hidden, id: "archived", name: "Old room", state: "archived" }
  ] });
  const manage = vi.fn<MobilePartnerNetworkApi["managePartnerNetwork"]>(async request => {
    if (request.expectedRevision === 1n) {
      current = create(contract.PartnerNetworkRoomSchema, { ...hidden, revision: 3n, name: "Renamed" });
      throw new ConnectError("changed", Code.Aborted);
    }
    current = create(contract.PartnerNetworkRoomSchema, { ...current, removedFromList: false, revision: 4n });
    return create(contract.ManagePartnerNetworkResponseSchema, { room: current });
  });
  const read = vi.fn(f.api.getPartnerNetwork);
  await mount(f, { ...f.api, listPartnerNetwork: list, managePartnerNetwork: manage, getPartnerNetwork: read });
  expect(document.body.textContent).not.toContain("Shared room");
  await click("Hidden groups");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Shared room");
  expect(dialog.textContent).not.toContain("No access");
  expect(dialog.textContent).not.toContain("Old room");
  await click("Restore to list", dialog);
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("The group changed");
  expect(dialog.textContent).toContain("Renamed");
  expect(manage).toHaveBeenCalledTimes(1);
  await click("Restore to list", dialog);
  const [first, second] = manage.mock.calls.map(([request]) => request);
  expect(first).toMatchObject({ roomId: "room", joinId: "home", actorId: "owner", action: "restore-list", expectedRevision: 1n });
  expect(second).toMatchObject({ expectedRevision: 3n, action: "restore-list" });
  expect(second!.operationId).not.toBe(first!.operationId);
  expect(dialog.textContent).toContain("No hidden groups");
  await click("Close", dialog);
  const restored = Array.from(document.querySelectorAll("button")).find(row => row.textContent?.includes("Renamed"))!;
  expect(restored.querySelector('[data-testid="group.count.ordinary"]')?.textContent).toBe("1");
  expect(current.notifications).toMatchObject({ mode: "all", inherited: true });
  expect(current.unreadCount).toBe(1n);
  expect(read).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("recovers only the main share after the original thread reply is acknowledged", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.id = "room-with-share"; f.room.joinId = "original"; f.room.chatMode = "standard";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "original-root", text: "Root", sequence: 1n, authorId: "owner" }));
  f.send.mockImplementation(async request => {
    const message = create(contract.PartnerNetworkMessageSchema, { id: "posted", text: request.text, threadRootId: request.threadRootId, authorId: f.room.selfId, sequence: 2n });
    f.rows.push(message); return create(contract.SendPartnerNetworkResponseSchema, { message });
  });
  const shares: unknown[] = [];
  const manage = vi.fn(async (request: contract.ManagePartnerNetworkRequest) => {
    if (request.action === "share-thread") {
      shares.push(request);
      if (shares.length === 1) throw new ConnectError("ack lost", Code.Unavailable);
    }
    return create(contract.ManagePartnerNetworkResponseSchema, { room: f.room });
  });
  Object.assign(f.api, { managePartnerNetwork: manage });
  const first = await mount(f); await click("Shared room"); await click(m.thread);
  expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false");
  await click(m.alsoShare); await fill("Thread report"); await click(m.send);
  expect(f.send).toHaveBeenCalledOnce();
  expect(shares).toEqual([expect.objectContaining({ action: "share-thread", roomId: f.room.id, joinId: "original",
    value: "posted", operationId: "thread-share:posted" })]);
  expect(document.body.textContent).toContain(m.sharePending);
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')!.value).toBe("");
  await act(async () => first.root.unmount()); roots.splice(roots.indexOf(first.root), 1);
  await mount(f); await click("Shared room"); await click(m.thread);
  expect(shares).toHaveLength(1);
  await click(m.retryShare);
  expect(shares).toEqual([shares[0], shares[0]]);
  expect(document.body.textContent).not.toContain(m.sharePending);
  expect(f.send).toHaveBeenCalledOnce();
  expect(await new contract.PartnerNetworkSendJournal(f.storage, "authority:browser").initialize()).toEqual([]);
});

it("shows only the live shared source, opens its thread and can stop retrying an independent share", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.id = "share-view"; f.room.chatMode = "standard";
  const root = { id: "root", authorId: "owner", text: "Root", sequence: 1n };
  const sharedReply = { id: "source", authorId: "partner", authorName: "Nova", threadRootId: root.id, sequence: 2n,
    text: "Current source", attachments: [{ id: "report", name: "result.pdf", mediaType: "application/pdf", sizeBytes: 10n }] };
  const get = vi.fn(async ({ threadRootId }: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => create(contract.GetPartnerNetworkResponseSchema, {
    snapshot: { room: f.room, messages: threadRootId ? [root, sharedReply] : [root,
      { id: "card", kind: "thread-share", authorId: "owner", text: "Stale excerpt", sequence: 3n, threadShareId: sharedReply.id, sharedReply },
      { id: "deleted-share", kind: "thread-share", text: "Hidden excerpt", threadShareId: "missing", sequence: 4n }] }
  }));
  const manage = vi.fn(async (request: contract.ManagePartnerNetworkRequest) => {
    if (request.action === "share-thread") throw new ConnectError("closed", Code.PermissionDenied);
    return create(contract.ManagePartnerNetworkResponseSchema, { room: f.room });
  });
  Object.assign(f.api, { getPartnerNetwork: get, managePartnerNetwork: manage });
  await mount(f); await click("Shared room");
  expect(document.body.textContent).toContain("Current source"); expect(document.body.textContent).toContain("result.pdf");
  expect(document.body.textContent).toContain(m.sourceUnavailable); expect(document.body.textContent).not.toContain("excerpt");
  native.scrollToIndex.mockClear();
  const open = Array.from(document.querySelectorAll("button")).find(button => button.textContent === m.replies)!;
  await act(async () => { open.click(); await pause(); });
  expect(native.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  await click(m.shareToMain);
  expect(manage).toHaveBeenCalledWith(expect.objectContaining({ action: "share-thread", value: "source", operationId: "thread-share:source" }), expect.anything());
  await click(m.cancelShare); expect(document.body.textContent).not.toContain(m.sharePending);
  expect(f.send).not.toHaveBeenCalled();
});

it("opens a native topic, preserves both drafts and uses the topic read cursor, follow receipt and send target", async () => {
  const f = fixture();
  const root = { id: "topic", sequence: 1n, authorId: "owner", text: "Planning", kind: "message" };
  const manage = vi.fn(async () => create(contract.ManagePartnerNetworkResponseSchema));
  const get = vi.fn(async ({ threadRootId }: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
    room: f.room, readerStateSupported: true, threadReadSequence: 2n,
    threads: [{ rootId: root.id, rootText: root.text, unreadCount: 1n, mentioned: true }],
    messages: threadRootId ? [root, { id: "old", sequence: 2n, threadRootId, authorId: "partner", text: "Earlier" },
      { id: "new", sequence: 3n, threadRootId, authorId: "partner", text: "Latest" }] : [root]
  } }));
  Object.assign(f.api, { getPartnerNetwork: get, managePartnerNetwork: manage });
  await mount(f); await click("Shared room"); await fill("Group draft"); await click("Threads in this group"); await click("Planning");
  expect(document.body.textContent).toContain("New replies");
  await click("Follow");
  expect(manage).toHaveBeenCalledWith(expect.objectContaining({ action: "follow-thread", threadRootId: "topic", throughSequence: 2n }), expect.anything());
  await fill("Topic draft"); await click("Back");
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value).toBe("Group draft");
  await click("Create thread");
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value).toBe("Topic draft");
  await click("Send"); expect(f.send.mock.calls[0]![0]).toMatchObject({ threadRootId: "topic", text: "Topic draft" });
});

it("shows an optimistic reaction, orders opposite taps and retries a lost reply using its original operation", async () => {
  const f = fixture();
  const message = create(contract.PartnerNetworkMessageSchema, { id: "hello", kind: "message", sequence: 1n, authorId: "partner", text: "Hello" });
  f.rows.push(message);
  let release!: () => void;
  let lost = false;
  const first = new Promise<void>(resolve => { release = resolve; });
  const react = vi.fn(async (request: contract.ReactPartnerNetworkRequest) => {
    if (request.add) await first;
    else if (!lost) { lost = true; throw new ConnectError("reply lost", Code.Unavailable); }
    message.reactions = request.add ? [create(contract.PartnerNetworkReactionSchema, { emoji: request.emoji, actorIds: ["owner"] })] : [];
    return create(contract.ReactPartnerNetworkResponseSchema, { message });
  });
  Object.assign(f.api, { reactPartnerNetwork: react });
  const view = await mount(f); await click("Shared room"); await click("React"); await click("More reactions"); await click("🚀");
  expect(document.body.textContent).toContain("🚀 1");
  await click("🚀 1"); expect(react).toHaveBeenCalledTimes(1); expect(document.body.textContent).not.toContain("🚀 1");
  await act(async () => { release(); await pause(); });
  expect(react.mock.calls.map(([r]) => r.add)).toEqual([true, false]);
  // The host received the first action. Read its present state before retrying the pending removal.
  await view.setForeground(false); await view.setForeground(true);
  expect(document.body.textContent).toContain("🚀 1");
  await click("🚀 1");
  expect(react.mock.calls[2]![0]).toEqual(react.mock.calls[1]![0]);
  expect(react.mock.calls[2]![0]).toMatchObject({ roomId: "room", messageId: "hello", emoji: "🚀", add: false });
  expect(document.body.textContent).not.toContain("🚀 1");
});

it("uses the original native group plan controls for a long talk queue and retains an unknown continue request", async () => {
  const f = fixture(); f.room.singleSpeaker = true;
  const plan = create(contract.PartnerNetworkPlanSchema, { id: "talk", roomId: f.room.id, revision: 1n, kind: "talk", status: "waiting", currentStep: 4, requesterId: f.room.selfId,
    steps: Array.from({ length: 6 }, (_, position) => ({ position, actorId: "partner", status: position < 5 ? "completed" : "pending" })) });
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "queue-card", sequence: 1n, kind: "plan", planId: plan.id }));
  const send = vi.fn(async (_request: Partial<contract.PlanPartnerNetworkRequest>) => { throw new ConnectError("Lost continue", Code.Unavailable); });
  Object.assign(f.api, { getPartnerNetwork: async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, messages: f.rows, plans: [plan] } }), planPartnerNetwork: send });
  const view = await mount(f); await click("Shared room"); expect(view.container.textContent).toContain("6 speakers");
  await click("6 speakers"); expect(view.container.textContent).toContain("Collapse");
  await click("Continue"); const original = send.mock.calls[0]![0]; await click("Continue");
  expect(send.mock.calls[1]![0]).toEqual(original); expect(original).toMatchObject({ action: "continue", planId: plan.id, expectedRevision: 1n });
  await click("Group settings"); expect(view.container.textContent).not.toContain("Reply mode"); expect(view.container.textContent).not.toContain("Speaking mode");
});
it("restores an unknown native send after reconnect and explicitly retries its original complete request", async () => {
  const f = fixture(); f.send.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable)); const first = await mount(f); await click("Shared room"); await fill("Keep the same send"); await click("Send");
  expect(f.send).toHaveBeenCalledTimes(1); const original = f.send.mock.calls[0]![0];
  await act(async () => first.root.unmount()); roots.splice(roots.indexOf(first.root), 1); first.container.remove();
  await mount(f, { ...f.api, ownerKey: "authority:browser:2" }); await click("Shared room"); expect(f.send).toHaveBeenCalledTimes(1); expect(document.body.textContent).toContain("Keep the same send");
  await click("Retry"); expect(f.send).toHaveBeenCalledTimes(2); expect(f.send.mock.calls[1]![0]).toEqual(original); expect(f.rows).toHaveLength(1);
});

it("copies visible human excerpts and their body on the phone and reports a refused clipboard write", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "message", authorId: f.room.selfId, sequence: 1n,
    text: contract.formatGroupQuotes([{ author: "Nova", text: "@Everyone" }], "Check") }));
  const { container } = await mount(f); await click(f.room.name);
  copyInvitation.mockClear(); copyInvitation.mockResolvedValueOnce(false);
  await click("Copy message"); expect(container.textContent).toContain("Could not copy message");
  await click("Copy message"); expect(container.textContent).toContain("Copied");
  expect(copyInvitation.mock.calls).toEqual([["Nova: @Everyone\n\nCheck"], ["Nova: @Everyone\n\nCheck"]]);
  copyInvitation.mockClear();
});

it("selects a native group excerpt without pinging the author or quoted broadcast, removes it and retries only the original send", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "source", authorId: "partner", authorName: "Nova", text: "One @Everyone", sequence: 1n }));
  f.send.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable));
  await mount(f); await click("Shared room");
  const add = async (start: number) => {
    await click("Quote selection");
    const field = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    expect(field.value).toBe("One @Everyone");
    await act(async () => { field.setSelectionRange(start, 13); field.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
    await click(mobileMessage("en", "quote.addLabel"));
  };
  await add(0); await add(4); await click("Remove quote · Nova");
  await fill("answer"); await click("Send");
  const first = f.send.mock.calls[0]![0];
  expect(first).toMatchObject({ mentions: [], quoteId: "", mentionAll: false, mentionAllPartners: false });
  expect(contract.parseGroupQuotes(first.text)).toEqual({ quotes: [{ author: "Nova", text: "@Everyone" }], body: "answer" });
  await click("Retry");
  expect(f.send.mock.calls[1]![0]).toEqual(first);
});

it("keeps a quote and its exact addressee on the original native outbox request", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "original", text: "Ready?", authorId: "partner", authorName: "Nova", sequence: 1n }));
  f.send.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
  await mount(f); await click("Shared room"); await fill("yes"); await click("Quote reply"); await click("Send");
  const original = f.send.mock.calls[0]![0];
  expect(original).toMatchObject({ roomId: "room", text: "@Nova (Owner) yes", quoteId: "original", mentions: ["partner"] });
  await click("Retry"); expect(f.send.mock.calls[1]![0]).toEqual(original);
});
it("keeps the room author's long-press mention reachable with a 44-point target", async () => {
  const f = fixture();
  f.room.id = "mention-target-room";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "reply", sequence: 1n, kind: "message", authorId: "partner", authorName: "Nova", text: "Hello" }));
  const { container } = await mount(f);
  await click("Shared room");
  const author = container.querySelector<HTMLButtonElement>('button[aria-label="@Nova"]')!;
  expect(parseFloat(author.style.minHeight)).toBeGreaterThanOrEqual(44);
  await act(async () => { author.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Message"]')!.value).toBe("@Nova (Owner) ");
  await click("Send");
  expect(f.send.mock.calls[0]?.[0].mentions).toEqual(["partner"]);
});
it("acknowledges personal mentions only after the actual mobile cell stays 60 percent visible for 800 ms", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "named", text: "Visible original", authorId: "peer",
    unreadMention: true, revision: 3, sequence: 12n }));
  native.cellLayout = undefined;
  await mount(f); await click("Shared room");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const observe = (y: number) => native.cellLayout!({ nativeEvent: { layout: { y, height: 100 } } });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    native.geometry.onLayout!({ nativeEvent: { layout: { height: 200 } } });
    observe(141); await advance(1000);
    expect(f.manage).not.toHaveBeenCalled();
    observe(140); await advance(799); observe(141);
    await advance(300);
    expect(f.manage).not.toHaveBeenCalled();
    observe(140); await advance(799);
    expect(f.manage).not.toHaveBeenCalled();
    await advance(1);
    expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "mark-mentions-read",
      seenMentions: [{ messageId: "named", revision: 3 }] }), expect.anything());
    await advance(1200);
    expect(f.manage).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("reads the home pin for the original membership after reconnecting and drops it on rejoin or different pairing", async () => {
  const f = fixture();
  f.room.availability = "available"; f.room.joinId = "joined";
  const { setMobileGroupPinned, federatedPartnerNetworkPinId, readMobileGroupPins } = await import("./mobile-partner-group-pins");
  const pinScope = "original-phone", pinId = federatedPartnerNetworkPinId(f.room);
  await setMobileGroupPinned(f.storage, pinScope, pinId, true);
  const active = await mount(f, { ...f.api, ownerKey: "live:7" }, colors, { pinScope });
  expect(active.container.textContent).toContain("Shared room · Pinned");
  const different = await mount(f, f.api, colors, { pinScope: "other-phone" });
  expect(different.container.textContent).not.toContain("Pinned");
  const rejoined = { ...f.api, listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, {
    rooms: [{ ...f.room, joinId: "replacement" }]
  }) };
  const replaced = await mount(f, rejoined, colors, { pinScope });
  expect(replaced.container.textContent).not.toContain("Pinned");
  expect(active.container.textContent).toContain("Shared room · Pinned");
  await click("Unpin", active.container);
  expect((await readMobileGroupPins(f.storage, pinScope)).has(pinId)).toBe(false);
  expect(f.manage).not.toHaveBeenCalled();
});
it("opens a home selection only on its original connection and refuses a replaced member in the first page", async () => {
  const f = fixture(), onHomeGroupOpened = vi.fn();
  f.room.availability = "available"; f.room.joinId = "original";
  const page = (selfId: string) => create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
    room: { ...f.room, selfId }, messages: [{ id: "message", sequence: 91n, text: "Original home conversation" }]
  } });
  const getPartnerNetwork = vi.fn(async () => page(f.room.selfId)), api = { ...f.api, getPartnerNetwork };
  const initialHomeGroup = { room: f.room, ownerKey: api.ownerKey };
  await mount(f, api, colors, { initialHomeGroup: { ...initialHomeGroup, ownerKey: "foreign" }, onHomeGroupOpened });
  expect(getPartnerNetwork).not.toHaveBeenCalled();
  const view = await mount(f, api, colors, { initialHomeGroup, onHomeGroupOpened });
  expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", joinId: "original" }), expect.anything());
  expect(view.container.textContent).toContain("Original home conversation");
  const replaced = await mount(f, { ...api, getPartnerNetwork: async () => page("other") }, colors, { initialHomeGroup, onHomeGroupOpened });
  expect(replaced.container.textContent).not.toContain("Original home conversation");
  expect(onHomeGroupOpened).toHaveBeenCalledTimes(3);
  expect(f.manage).not.toHaveBeenCalled();
});
it("opens a group notification on the original mobile page and refuses another connection owner", async () => {
  const f = fixture();
  f.room.availability = "available";
  const position = { messageId: "floor", sequence: 610n, threadRootId: "thread" };
  const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) =>
    create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, readingAfterSequence: request.afterSequence,
      messages: request.threadRootId ? [{ id: "thread", sequence: 5n, text: "Original topic" },
        { id: "floor", sequence: 610n, threadRootId: "thread", text: "Full personal reply", authorName: "Peer" }] : [] } }));
  const onNotificationOpened = vi.fn();
  const api = { ...f.api, getPartnerNetwork };
  await mount(f, api, colors, { notification: { room: f.room, position, ownerKey: "foreign" }, onNotificationOpened });
  expect(getPartnerNetwork).not.toHaveBeenCalled();
  const view = await mount(f, api, colors, { notification: { room: f.room, position, ownerKey: f.api.ownerKey }, onNotificationOpened });
  expect(onNotificationOpened).toHaveBeenCalledTimes(2);
  expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "thread", afterSequence: 609n }), expect.anything());
  expect(view.container.textContent).toContain("Full personal reply");
});

it("keeps group notifications personal and restores the mobile choice after a rejected save", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.room.notifications = create(contract.PartnerNetworkNotificationsSchema, { mode: "all", inherited: true });
  f.manage.mockImplementationOnce(async () => {
    f.room.notifications = create(contract.PartnerNetworkNotificationsSchema, { mode: "none", revision: 1n });
    return create(contract.ManagePartnerNetworkResponseSchema, { room: f.room });
  }).mockRejectedValueOnce(new Error("rejected"));
  await mount(f); await click("Shared room"); await click("Group settings");
  expect(document.body.textContent).toContain("All messages · Group default");
  await click("Mute group");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "notifications", expectedRevision: 0n,
    notificationPreference: { mode: "none", expectedRevision: 0n } }), expect.anything());
  expect(document.body.textContent).toContain("Silence notifications for this group");
  await click("Mentions only");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ notificationPreference: { mode: "mentions", expectedRevision: 1n } }), expect.anything());
  expect(document.body.textContent).toContain("Notification setting wasn’t saved");
  expect(document.body.textContent).toContain("Silence notifications for this group");
});

it("keeps mobile message readers on the exact message and distinguishes sent from a restricted list", async () => {
  const f = fixture();
  f.room.availability = "available";
  const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) =>
    create(contract.GetPartnerNetworkResponseSchema, { snapshot: request.readersMessageId ? { room: f.room, messageReaders:
      request.readersMessageId === "q" ? { messageId: "q", eligibleCount: 2, listed: true }
        : { messageId: "r", eligibleCount: 180, listed: false, readCount: 37 } }
      : { room: f.room, messages: [
        { id: "q", sequence: 1n, authorId: "owner", text: "First", readByOthers: false },
        { id: "r", sequence: 2n, authorId: "owner", text: "Second", readByOthers: true }
      ] } }));
  await mount(f, { ...f.api, getPartnerNetwork });
  await click("Shared room"); await click("Sent");
  expect(document.body.textContent).toContain("No one has read this yet");
  await click("Close"); await click("Read");
  expect(document.body.textContent).toContain("37 of 180 have read this");
  expect(getPartnerNetwork).toHaveBeenCalledWith({ roomId: "room", joinId: "", readersMessageId: "r" }, expect.anything());
  await click("Close");
  expect(document.body.textContent).toContain("Second");
});

it.each([[140, 50, null], [60, 300, null], [75, 50, 75], [250, 80, 130], [125, 320, 125]])(
  "reveals a measured personal mention in its original mobile viewport at %i with height %i", async (y, height, expected) => {
    const f = fixture();
    f.room.availability = "available";
    const item = { messageId: "original", sequence: 5n, revision: 1, unread: true, text: "Notice", authorName: "Peer" };
    const getPartnerNetwork = vi.fn(async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
      room: f.room, personalMentions: { items: [item], unreadCount: 1 },
      messages: [{ id: item.messageId, text: "Original text", sequence: item.sequence, authorId: "peer", revision: 1, unreadMention: true }]
    } }));
    await mount(f, { ...f.api, ownerKey: "reveal-" + y, getPartnerNetwork });
    await click("Shared room");
    await act(async () => {
      native.geometry.onScroll!({ nativeEvent: { contentOffset: { y: 100 }, contentSize: { height: 900 }, layoutMeasurement: { height: 200 } } });
      native.cellLayout!({ nativeEvent: { layout: { y, height } } });
    });
    native.scrollToOffset.mockClear(); native.scrollToIndex.mockClear(); getPartnerNetwork.mockClear();
    await click("Mentioned you · 1");
    expect(native.scrollToIndex).not.toHaveBeenCalled();
    if (expected === null) expect(native.scrollToOffset).not.toHaveBeenCalled();
    else expect(native.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: expected, animated: false });
    expect(getPartnerNetwork).not.toHaveBeenCalled();
    expect(f.manage).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Original text");
  });

it("keeps dismissed personal mentions unread and locates only a new mobile alert after returning", async () => {
  const f = fixture();
  f.room.availability = "available";
  const items = [3n, 2n].map(sequence => ({ messageId: "mention-" + sequence, threadRootId: "topic",
    text: "Review " + sequence, sequence, authorName: "Peer", unread: true, revision: 1 }));
  const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) =>
    create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, readingAfterSequence: request.afterSequence,
      personalMentions: { items, unreadCount: items.length },
      messages: request.threadRootId ? [{ id: "topic", sequence: 1n, text: "Original topic" },
        { id: "latest", sequence: 4n, threadRootId: "topic", text: "Newest original", authorName: "Peer" }] : [] } }));
  const view = await mount(f, { ...f.api, ownerKey: "personal-hint", getPartnerNetwork });
  await click("Shared room");
  expect(document.body.textContent).toContain("Mentioned you · 2");
  await click("Dismiss mention alert");
  expect(document.body.textContent).not.toContain("Mentioned you ·");
  await click("Mentions of me");
  expect(document.body.textContent).toContain("Review 2");
  await click("Close");
  await view.setForeground(false);
  items.unshift({ ...items[0]!, messageId: "latest", sequence: 4n });
  await view.setForeground(true);
  await click("Mentioned you · 1");
  expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "topic", afterSequence: 3n }), expect.anything());
  expect(document.body.textContent).toContain("Newest original");
  expect(f.manage).not.toHaveBeenCalled();
});

it("reads personal mentions separately on mobile and checks the original offscreen reply without leaving the current timeline", async () => {
  const f = fixture();
  f.room.availability = "available";
  const item = { messageId: "floor", sequence: 610n, threadRootId: "thread", revision: 2, unread: true, text: "On the earlier page", authorName: "Peer" };
  const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) =>
    create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, readingAfterSequence: request.afterSequence,
      personalMentions: { items: [item], unreadCount: 1 },
      messages: request.threadRootId ? [{ id: "thread", sequence: 5n, text: "Original topic" },
        { id: "floor", sequence: 610n, threadRootId: "thread", text: "Full personal reply", authorName: "Peer" }] : [] } }));
  await mount(f, { ...f.api, getPartnerNetwork });
  await click("Shared room"); await click("Mentions of me");
  expect(document.body.textContent).toContain("On the earlier page");
  expect(f.manage).not.toHaveBeenCalled();
  await click("Mark all as read");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", action: "mark-mentions-read",
    seenMentions: [{ messageId: "floor", revision: 2 }] }), expect.anything());
  expect(document.body.textContent).toContain("No mentions");
  await click("Mention history");
  await click("Peer · Thread reply · On the earlier page");
  expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "thread", afterSequence: 609n }), expect.anything());
  expect(document.body.textContent).toContain("Full personal reply");
  expect(document.body.textContent).not.toContain("Original topic");
  await click("Mention history");
  await click("Close");
  expect(document.body.textContent).toContain("Shared room");
});

it("edits group history without replacing quotes or sending another message", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "source", authorId: f.room.selfId, revision: 2,
    text: contract.formatGroupQuotes([{ author: "Guest", text: "Keep it" }], "Caption"), sequence: 1n, canEdit: true, editWork: "stop" }));
  await mount(f); await click("Shared room"); await click("Edit message");
  const field = () => document.querySelector<HTMLInputElement>('input[aria-label="Edit message"]');
  expect(field()?.value).toBe("Caption");
  expect(document.body.textContent).toContain("Saving will stop the current reply.");
  await fill("Skipped", "Edit message"); await click("Cancel");
  await click("Edit message");
  expect(field()?.value).toBe("Caption");
  await fill("Updated", "Edit message"); await click("Save");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "edit-message", roomId: "room",
    messageTarget: { messageId: "source", expectedRevision: 2, edit: { text: "Updated", rerunIfActive: false } } }), expect.anything());
  expect(field()).toBeNull();
  expect(f.send).not.toHaveBeenCalled();
});

it("deletes only the reviewed group message after explicit native confirmation", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "only", text: "Withdraw me", authorId: f.room.selfId,
    revision: 2, sequence: 1n, topicRoot: true, canDelete: true }));
  await mount(f); await click("Shared room"); await click("Delete message");
  expect(native.alert).toHaveBeenCalledWith("Delete message", expect.stringContaining("read-only"), expect.any(Array));
  const buttons = native.alert.mock.calls.at(-1)![2] as { style: string; onPress?: () => void }[];
  expect(buttons.map(item => item.style)).toEqual(["cancel", "destructive"]);
  expect(f.manage).not.toHaveBeenCalledWith(expect.objectContaining({ action: "delete-message" }), expect.anything());
  await act(async () => { buttons[1]!.onPress!(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "delete-message", roomId: "room", expectedRevision: 1n,
    messageTarget: { messageId: "only", expectedRevision: 2 } }), expect.anything());
});

it("keeps owner settings reachable and hides last-owner leave until transfer or dissolution", async () => {
  const f = fixture();
  f.room.availability = "available";
  await mount(f); await click("Shared room"); await click("Group settings");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Invite my companion"); expect(Array.from(document.querySelectorAll("button")).some(button => button.textContent === "Leave group")).toBe(false);
  await fill("Renamed", "Group name");
  await fill("Original topic", "Group topic");
  await fill("Context for everyone", "Group background");
  await click("Save");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "update-profile",
    profile: { name: "Renamed", topic: "Original topic", description: "Context for everyone" },
    roomId: "room", expectedRevision: 1n }), expect.anything());
});
it.each([0, 5])("preserves the remaining external room recipient when deleting the @all at offset %i", async start => {
  const f = fixture();
  f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "person", kind: "human", role: "member", state: "joined", name: "all" }));
  await mount(f); await click("Shared room"); await fill("@all "); await click("@all");
  const input = document.querySelector<HTMLInputElement>('[aria-label="Message"]')!;
  expect(input.value).toBe("@all @all ");
  await act(async () => { input.setSelectionRange(start, start + 5); input.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
  await fill("@all "); await click("Send");
  expect(f.send.mock.calls[0]![0]).toMatchObject({ mentions: start === 0 ? ["person"] : [], mentionAll: start === 5, mentionAllPartners: false });
});
it("fits five mention rows, preserves the input and switches to one strip only for a crowded keyboard", () => {
  expect(mobileNetworkMentionLayout(730, 12, 44, 44, true, 10)).toEqual({ horizontal: false, height: 220, inputMax: 180 });
  expect(mobileNetworkMentionLayout(278, 12, 44, 160, true, 4)).toMatchObject({ horizontal: false, inputMax: 73 });
  expect(mobileNetworkMentionLayout(278, 80, 44, 160, true, 4)).toEqual({ horizontal: true, height: 44, inputMax: 44 });
  expect(mobileNetworkMentionLayout(278, 80, 44, 160, true, 1)).toMatchObject({ horizontal: false, height: 44 });
  expect(mobileNetworkMentionLayout(278, 12, 44, 44, false, 0)).toEqual({ horizontal: true, height: 44, inputMax: 180 });
});

it("reveals a new leading phone mention but keeps the scroll offset across an unchanged refresh", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const f = fixture();
    f.room.id = "mention-order";
    for (let i = 0; i < 10; i++) {
      f.room.members.push(create(contract.PartnerNetworkActorSchema, {
        id: "guest-" + i, kind: "human", name: "Guest " + i, state: "joined"
      }));
    }
    const { container } = await mount(f);
    await click("Shared room");
    await fill("@");
    const strip = () => container.querySelector('button[aria-label="@Everyone"]')!.parentElement!;
    const refresh = () => act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    strip().scrollLeft = 160;
    await refresh();
    expect(strip().scrollLeft).toBe(160);
    f.rows.push(create(contract.PartnerNetworkMessageSchema, {
      id: "latest", sequence: 1n, authorId: "guest-8", authorName: "Guest 8", text: "Hello"
    }));
    await refresh();
    expect(strip().firstElementChild?.textContent).toContain("@Guest 8");
    expect(strip().scrollLeft).toBe(0);
    expect(native.composer?.draft.text).toBe("@");
    await click("@Guest 8", strip());
    await click("Send");
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]?.[0]).toMatchObject({ roomId: f.room.id, mentions: ["guest-8"], mentionAll: false });
  } finally {
    vi.useRealTimers();
  }
});

it("ranks current phone mention targets before the assistant, filters broadcasts and picks the exact recipient", async () => {
  const f = fixture();
  f.room.allowMentionAllPartners = true;
  f.room.assistantId = "assistant";
  f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "guest", kind: "human", name: "Allan", state: "joined" }));
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "m", sequence: 1n, authorId: "guest", authorName: "Allan", text: "Ready?" }));
  const { container } = await mount(f);
  await click("Shared room");
  const names = () => Array.from(container.querySelectorAll("button"), node => node.getAttribute("aria-label") ?? node.textContent).filter(text => text?.startsWith("@"));
  await fill("@");
  expect(names()).toEqual(["@Allan, Recent", "@Joko, Group assistant", "@Nova (Owner), My companion", "@All companions", "@Everyone"]);
  expect(container.querySelector('button[aria-label="@Allan, Recent"]')!.getAttribute("title")).toBeNull();
  expect(container.querySelector('button[aria-label="@All companions"]')!.getAttribute("title")).toBe("Mention all companions");
  await fill("@All c");
  expect(names()).toEqual(["@All companions"]);
  await fill("@All");
  expect(names()).toEqual(["@Allan, Recent", "@All companions"]);
  await click("@Allan");
  await click("Send");
  expect(f.send.mock.calls[0]?.[0]).toMatchObject({ text: "@Allan ", mentions: ["guest"], mentionAll: false, mentionAllPartners: false });
});

it("keeps a denied phone broadcast as a draft while preserving companion mentions", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.members[0]!.role = "member"; f.room.allowMemberMentionAll = false; f.room.allowMentionAllPartners = true;
  const { container } = await mount(f); await click(f.room.name);
  expect(container.textContent).not.toContain("@Everyone");
  expect(container.textContent).toContain("@All companions");
  await fill("@Everyone hello"); await click(m.send);
  expect(f.send).not.toHaveBeenCalled();
  expect(container.textContent).toContain(m.memberBroadcastDisabled);
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Message"]')!.value).toBe("@Everyone hello");
});
it("lets an admin enable human broadcasts without changing the owner-only companion permission", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  f.room.members[0]!.role = "admin"; f.room.allowMemberMentionAll = false; f.room.supportsMentionAudiences = true;
  const { container } = await mount(f); await click(f.room.name);
  expect(container.textContent).toContain("@Everyone");
  await click(m.settings);
  expect(container.textContent).not.toContain(m.allowMentionAllPartners);
  await click(m.memberBroadcast);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "member-broadcast", expectedRevision: 1n, value: "true" }), expect.anything());
});
it("switches member invitations and companion enrollment independently with the original revision", async () => {
  const f = fixture();
  f.room.allowMemberInvites = false; f.room.allowMemberPartners = true;
  await mount(f); await click("Shared room"); await click("Group settings");
  await click("Allow members to invite people");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "member-invites", expectedRevision: f.room.revision, value: "true" }), expect.anything());
  await click("Allow members to add their own companions");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "member-partners", expectedRevision: f.room.revision, value: "false" }), expect.anything());
});
it("uses the same people and companion audiences on native sends and retries", async () => {
  const f = fixture(); f.room.allowMentionAllPartners = true;
  f.send.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
  await mount(f); await click("Shared room"); await click("@Everyone"); await click("@All companions"); await click("Send");
  const original = f.send.mock.calls[0]![0];
  expect(original).toMatchObject({ mentionAll: true, mentionAllPartners: true, mentions: [] });
  await click("Retry");
  expect(f.send.mock.calls[1]![0]).toEqual(original);
  await click("Group settings"); await click("Allow mentioning all companions");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "partner-broadcast", value: "false" }), expect.anything());
});
it.each([false, true])("shows the inactive companion audience switch only when the room supports it (%s)", async supported => {
  const f = fixture(); f.room.supportsMentionAudiences = supported;
  await mount(f); await click("Shared room"); await click("Group settings");
  expect(document.querySelector('[role="dialog"]')?.textContent?.includes("Allow mentioning all companions")).toBe(supported);
  expect(f.manage).not.toHaveBeenCalled();
});
it("keeps a late send in its original room when the user opens a second conversation", async () => {
  const f = fixture();
  const other = create(contract.PartnerNetworkRoomSchema, { ...f.room, id: "second-room", name: "Second room" });
  let finish!: (response: contract.SendPartnerNetworkResponse) => void;
  f.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(f, { ...f.api, ownerKey: "two-rooms:1",
    listPartnerNetwork: async () => create(contract.ListPartnerNetworkResponseSchema, { rooms: [f.room, other] }),
    getPartnerNetwork: async request => create(contract.GetPartnerNetworkResponseSchema, {
      snapshot: { room: request.roomId === other.id ? other : f.room }
    }) });
  await click("Shared room"); await fill("Same text"); await click("Send");
  expect(f.send.mock.calls[0]?.[0].roomId).toBe(f.room.id);
  await click("Back to Group conversations"); await click("Second room"); await fill("Same text");
  await act(async () => { finish(create(contract.SendPartnerNetworkResponseSchema, { message: { id: "first-message" } })); await pause(); });
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value).toBe("Same text");
  expect(document.body.textContent).toContain("Second room");
  expect(document.body.textContent).not.toContain("Shared room");
  expect(f.send).toHaveBeenCalledTimes(1);
});
it("allocates a fresh ID for a new send of the same text after the original was confirmed", async () => {
  const f = fixture();
  let finish!: (response: contract.SendPartnerNetworkResponse) => void;
  f.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(f, { ...f.api, ownerKey: "confirmed-send:1" }); await click("Shared room"); await fill("Same message"); await click("Send");
  const original = f.send.mock.calls[0]![0];
  await fill("Working on the next message");
  await act(async () => {
    finish(create(contract.SendPartnerNetworkResponseSchema, { message: { id: "original-message" } }));
    await pause();
  });
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value).toBe("Working on the next message");
  await fill("Same message"); await click("Send");
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.calls[1]![0].operationId).not.toBe(original.operationId);
});
it("keeps a newly typed audience while an identical-looking personal mention is being confirmed", async () => {
  const f = fixture();
  f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "person", name: "all", kind: "human", state: "joined" }));
  let finish!: (response: contract.SendPartnerNetworkResponse) => void;
  f.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(f, { ...f.api, ownerKey: "edited-audience:1" }); await click("Shared room"); await click("@all"); await click("Send");
  const original = f.send.mock.calls[0]![0];
  expect(original).toMatchObject({ text: "@all ", mentions: ["person"], mentionAll: false });
  await fill(""); await fill("@all ");
  await act(async () => {
    finish(create(contract.SendPartnerNetworkResponseSchema, { message: { id: "personal-message" } }));
    await pause();
  });
  expect(document.querySelector<HTMLInputElement>('[aria-label="Message"]')?.value).toBe("@all ");
  await click("Send");
  expect(f.send.mock.calls[1]![0]).toMatchObject({ text: "@all ", mentions: [], mentionAll: true });
  expect(f.send.mock.calls[1]![0].operationId).not.toBe(original.operationId);
});
it("opens files using only a current short-lived download URL and never hands a membership bearer to the system", async () => {
  const f = fixture(); f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "file-message", authorId: "partner", text: "A document", sequence: 1n, attachments: [{ id: "file", name: "report.txt", mediaType: "text/plain", sizeBytes: 12n }] }));
  const authorize = vi.fn(f.api.mediaPartnerNetwork);
  const chooser = Promise.withResolvers<void>();
  native.openURL.mockImplementationOnce(() => chooser.promise);
  await mount(f, { ...f.api, mediaPartnerNetwork: authorize }); await click("Shared room"); await click("report.txt");
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ action: "authorize", mediaId: "file" }), expect.anything());
  expect(document.querySelector('[data-message-id="file-message"]')?.getAttribute("data-answer-state-key")).toBe(JSON.stringify(["authority:browser:1", "room", "file-message"]));
  expect(native.openURL).toHaveBeenCalledExactlyOnceWith("https://authority.test/v1/blobs/download/ticket/short-secret");
  expect(authorize.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await act(async () => { chooser.resolve(); await pause(); });
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(authorize.mock.calls[0]![1]?.signal?.aborted).toBe(true);
});
it("keeps a second file launch busy when the retired system chooser settles", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "document", sequence: 1n,
    attachments: [{ id: "file", name: "report.txt", mediaType: "text/plain", sizeBytes: 12n }] }));
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  native.openURL.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const view = await mount(f); await click("Shared room"); await click("report.txt");
  await view.setForeground(false); await view.setForeground(true); await click("report.txt");
  expect(native.openURL).toHaveBeenCalledTimes(2);
  await act(async () => { first.reject(new Error("Retired chooser")); await pause(); });
  await click("report.txt");
  expect(f.media).toHaveBeenCalledTimes(2);
  await act(async () => { second.resolve(); await pause(); });
  await click("report.txt");
  expect(native.openURL).toHaveBeenCalledTimes(3);
});
it("retires a pending file open when the user leaves the room", async () => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "document", sequence: 1n,
    attachments: [{ id: "file", name: "report.txt", mediaType: "text/plain", sizeBytes: 12n }] }));
  let finish!: (response: contract.MediaPartnerNetworkResponse) => void;
  f.media.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(f); await click("Shared room"); await click("report.txt"); await click("Back to Group conversations");
  await act(async () => {
    finish(create(contract.MediaPartnerNetworkResponseSchema, { downloadUrl: `${f.room.hostOrigin}/v1/blobs/download/file/ticket` }));
    await pause();
  });
  expect(native.openURL).not.toHaveBeenCalled();
});
it.each(["inactive", "resumed"])("retires a file open across a temporary interruption even if its reply arrives while %s", async when => {
  const f = fixture();
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "document", sequence: 1n,
    attachments: [{ id: "file", name: "report.txt", mediaType: "text/plain", sizeBytes: 12n }] }));
  let release!: (response: contract.MediaPartnerNetworkResponse) => void;
  f.media.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = await mount(f); await click("Shared room"); await click("report.txt");
  await view.setForeground(false);
  if (when === "resumed") await view.setForeground(true);
  await act(async () => {
    release(create(contract.MediaPartnerNetworkResponseSchema, { downloadUrl: `${f.room.hostOrigin}/v1/blobs/download/file/old-ticket` }));
    await pause();
  });
  expect(native.openURL).not.toHaveBeenCalled();
  if (when === "inactive") await view.setForeground(true);
  await click("report.txt");
  expect(f.media).toHaveBeenCalledTimes(2);
  expect(native.openURL).toHaveBeenCalledExactlyOnceWith(`${f.room.hostOrigin}/v1/blobs/download/ticket/short-secret`);
});
it("keeps the finished plans for every visible history page on load and foreground refresh", async () => {
  const f = fixture();
  const page = (id: string, sequence: bigint, task: string, hasMore: boolean) => create(contract.GetPartnerNetworkResponseSchema, {
    snapshot: { room: f.room, hasMore, messages: [{ id: `card-${id}`, sequence, kind: "plan", planId: id }],
      plans: [{ id, roomId: f.room.id, revision: 1n, status: "completed", steps: [{ actorId: "partner", task, status: "completed" }] }] }
  });
  const earlier = page("earlier", 1n, "Inspect the old drawing", false), latest = page("latest", 101n, "Check the revised drawing", true);
  const read = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => request.beforeSequence === 101n ? earlier : latest);
  const view = await mount(f, { ...f.api, getPartnerNetwork: read }); await click("Shared room");
  const expectBoth = () => {
    expect(view.container.textContent).toContain("Check the revised drawing");
    expect(view.container.textContent).toContain("Inspect the old drawing");
  };
  await click("View earlier"); expectBoth();
  read.mockClear();
  await view.setForeground(false); await view.setForeground(true);
  expect(read.mock.calls.map(([request]) => request.beforeSequence)).toEqual([undefined, 101n]); expectBoth();
});
it("displays a slow first room snapshot and resumes polling after it finishes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const f = fixture();
    const page = create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, messages: [
      { id: "original-message", sequence: 1n, text: "Recovered from a slow connection" }
    ] } });
    let release!: (response: contract.GetPartnerNetworkResponse) => void;
    const read = vi.fn(() => new Promise<contract.GetPartnerNetworkResponse>(resolve => { release = resolve; }));
    const view = await mount(f, { ...f.api, getPartnerNetwork: read });
    await click("Shared room");
    const firstReply = release;
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    await act(async () => { firstReply(page); });
    expect(view.container.textContent).toContain("Recovered from a slow connection");
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(page);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(read).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
it("shows read-only plans, welcome events and localized task cards without exposing plan controls", async () => {
  const f = fixture(), plan = create(contract.PartnerNetworkPlanSchema, { id: "plan", roomId: "room", requesterId: "owner", status: "proposed", steps: [{ position: 0, actorId: "partner", task: "Write the result", status: "pending" }] });
  f.room.selfId = "reader"; f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "reader", kind: "human", role: "member", state: "joined", name: "Reader" }));
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "plan-card", kind: "plan", planId: plan.id, sequence: 1n }), create(contract.PartnerNetworkMessageSchema, { id: "join", kind: "member-joined", eventActorId: "owner", authorName: "Owner", sequence: 2n }));
  await mount(f, { ...f.api, getPartnerNetwork: async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, messages: f.rows, plans: [plan] } }) }); await click("Shared room");
  expect(document.body.textContent).toContain("Write the result"); expect(document.body.textContent).toContain("joined the group");
  expect(Array.from(document.querySelectorAll("button")).some(button => [contract.partnerGroupMessages("en").start, "Create thread", "Share to main conversation"].includes(button.textContent ?? ""))).toBe(false);
});
it("keeps an unsent group draft while leaving the group view and reuses a matching unknown send", async () => {
  const f = fixture(); f.send.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable)); await mount(f, { ...f.api, ownerKey: "draft-owner:1" }); await click("Shared room"); await fill("Keep this draft"); await click("Back to Group conversations"); await click("Shared room");
  expect((document.querySelector('[aria-label="Message"]') as HTMLInputElement).value).toBe("Keep this draft"); await click("Send"); const original = f.send.mock.calls[0]![0];
  await click("Back to Group conversations"); await click("Shared room"); await click("Send"); expect(f.send.mock.calls[1]![0]).toEqual(original);
});
it("keeps the unread network group behind settings until the current message is exposed", async () => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  const source = create(contract.PartnerNetworkMessageSchema, { id: "original", text: "Check", authorId: "partner", sequence: 7n });
  f.rows.push(source);
  const { container } = await mount(f);
  await click("Shared room");
  const report = native.viewable!;
  await act(async () => {
    native.geometry.onLayout!({ nativeEvent: { layout: { height: 500 } } });
    native.geometry.onContentSizeChange!(360, 240);
  });
  await click(m.settings);
  await act(async () => report({ viewableItems: [{ item: source, isViewable: true }] }));
  expect(f.manage).not.toHaveBeenCalled();
  await click(m.back, container.querySelector('[role="dialog"]')!);
  await vi.waitFor(() => expect(f.manage).toHaveBeenCalledWith(
    expect.objectContaining({ action: "mark-read", roomId: f.room.id, throughSequence: 7n }), expect.anything()));
  await act(async () => report({ viewableItems: [{ item: source, isViewable: true }] }));
  expect(f.manage).toHaveBeenCalledTimes(1);
});

it("does not mark an obscured network message after it leaves the viewport or the app goes to the background", async () => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  const source = create(contract.PartnerNetworkMessageSchema, { id: "first", authorId: "partner", sequence: 3n });
  f.rows.push(source);
  const { container, setForeground } = await mount(f);
  await click("Shared room");
  await click(m.settings);
  const report = native.viewable!;
  await act(async () => report({ viewableItems: [{ item: source, isViewable: true }] }));
  await click(m.back, container.querySelector('[role="dialog"]')!);
  await act(async () => report({ viewableItems: [] }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 290)); });
  expect(f.manage).not.toHaveBeenCalled();
  await setForeground(false);
  await act(async () => report({ viewableItems: [{ item: source, isViewable: true }] }));
  expect(f.manage).not.toHaveBeenCalled();
  await setForeground(true);
  await act(async () => report({ viewableItems: [{ item: { ...source, id: "other" }, isViewable: true }] }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 290)); });
  expect(f.manage).not.toHaveBeenCalled();
});

async function exposeTimelineRows(...indices: number[]) {
  const viewableItems = indices.map(index => {
    const item = native.timeline[index];
    expect(item).toBeDefined();
    return { item: item!, isViewable: true };
  });
  await act(async () => native.viewable!({ viewableItems }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 290)); });
}

it("waits for the measured end of the actual main group before accepting a visible last message", async () => {
  const f = fixture();
  for (const sequence of [7n, 8n]) f.rows.push(create(contract.PartnerNetworkMessageSchema,
    { id: String(sequence), text: "Long reply", authorId: "partner", sequence }));
  await mount(f); await click("Shared room");
  await exposeTimelineRows(1);
  expect(f.manage).not.toHaveBeenCalled();
  const events = native.geometry;
  const scroll = (y: number) => events.onScroll!({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 400 }
  } });
  await act(async () => { events.onContentSizeChange!(360, 900); scroll(452); });
  expect(f.manage).not.toHaveBeenCalled();
  await exposeTimelineRows(0);
  await act(async () => scroll(453));
  expect(f.manage).not.toHaveBeenCalled();
  await exposeTimelineRows(1);
  expect(f.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "mark-read", threadRootId: "", throughSequence: 8n
  }), expect.anything());
});

it("requires the measured bottom of an oversized last row for a continuous foreground exposure", async () => {
  const f = fixture(), m = contract.partnerGroupMessages("en");
  native.measuredId = "oversized";
  f.rows.push(create(contract.PartnerNetworkMessageSchema,
    { id: native.measuredId, text: "Long reply", authorId: "partner", sequence: 8n }));
  const { container } = await mount(f);
  await click("Shared room");
  const measure = (height: number) => native.cellLayout!({ nativeEvent: { layout: { y: 1196 - height, height } } });
  const scroll = (y: number, content = 1200) => native.geometry.onScroll!({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: content }, layoutMeasurement: { height: 650 }
  } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    // Exactly 65% fits. These rows still need the native viewability event.
    act(() => { measure(1000); scroll(550); });
    await advance(300);
    act(() => { scroll(545); measure(1080); });
    await advance(300); // final pixel clipped, despite reaching the 48px end zone
    act(() => scroll(780, 1430));
    await advance(300); // too much footer, only 416 of 650 visible
    expect(f.manage).not.toHaveBeenCalled();
    act(() => scroll(550));
    await advance(249);
    act(() => scroll(500));
    await advance(1);
    expect(f.manage).not.toHaveBeenCalled();
    act(() => scroll(550));
    await advance(249);
    act(() => findButton(m.settings).click());
    await advance(300);
    expect(f.manage).not.toHaveBeenCalled();
    act(() => findButton(m.back, container.querySelector('[role="dialog"]')!).click());
    await advance(249);
    expect(f.manage).not.toHaveBeenCalled();
    await advance(1);
    expect(f.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "mark-read", threadRootId: "", throughSequence: 8n
    }), expect.anything());
  } finally { vi.useRealTimers(); }
});

it.each(["main", "thread", "late cell", "earlier", "mention", "clipped", "more", "covered", "drag"] as const)(
  "confirms only the measured ordinary notification at the mobile group tail (%s)", async mode => {
    const f = fixture();
    f.room.availability = "available";
    const thread = ["thread", "mention", "earlier"].includes(mode) ? "root" : "";
    const position = { messageId: "notice", sequence: 17n, threadRootId: thread };
    const message = { id: position.messageId, text: "Original notification", sequence: 17n,
      authorId: "partner", threadRootId: thread, unreadMention: mode === "mention" };
    native.measuredId = message.id;
    const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) =>
      create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
        room: f.room, readingAfterSequence: request.afterSequence, nextAfterSequence: mode === "more" ? 17n : undefined,
        messages: [...thread ? [{ id: thread, sequence: 3n, text: "Root" }] : [], message,
          ...mode === "earlier" ? [{ ...message, id: "newer", sequence: 18n, text: "Next" }] : []]
      } }));
    const { container } = await mount(f, { ...f.api, getPartnerNetwork }, colors,
      { notification: { room: f.room, position, ownerKey: f.api.ownerKey } });
    expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: thread, afterSequence: 16n }), expect.anything());
    const events = native.geometry;
    const measure = () => native.cellLayout!({ nativeEvent: { layout: { y: mode === "clipped" ? 360 : 100, height: 80 } } });
    if (mode === "covered") await click(contract.partnerGroupMessages("en").settings);
    await act(async () => {
      events.onLayout!({ nativeEvent: { layout: { height: 400 } } });
      events.onContentSizeChange!(360, mode === "clipped" ? 440 : mode === "drag" ? 800 : 240);
      if (mode !== "late cell") measure();
    });
    expect(f.manage).not.toHaveBeenCalled();
    await exposeTimelineRows(native.timeline.length - 1);
    if (mode === "late cell") {
      expect(f.manage).not.toHaveBeenCalled();
      await act(async () => measure());
    }
    if (mode === "covered") {
      expect(f.manage).not.toHaveBeenCalled();
      await click(contract.partnerGroupMessages("en").back, container.querySelector('[role="dialog"]')!);
      await vi.waitFor(() => expect(f.manage).toHaveBeenCalledTimes(1));
    }
    if (mode === "drag") {
      expect(f.manage).not.toHaveBeenCalled();
      await act(async () => {
        events.onScrollBeginDrag!();
        events.onScroll!({ nativeEvent: {
          contentOffset: { y: 400 }, contentSize: { height: 800 }, layoutMeasurement: { height: 400 }
        } });
      });
      expect(f.manage).toHaveBeenCalledTimes(1);
    }
    if (["earlier", "mention", "clipped", "more"].includes(mode)) {
      expect(f.manage).not.toHaveBeenCalledWith(expect.objectContaining({ action: "mark-read" }), expect.anything());
      return;
    }
    await act(async () => events.onContentSizeChange!(360, 240));
    expect(f.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "mark-read", threadRootId: thread, throughSequence: 17n
    }), expect.anything());
  });

it("keeps group history failures inline while scrolling and retries only the owner's original decision", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "long", text: "Check\n".repeat(200), authorId: "owner", sequence: 1n }),
    create(contract.PartnerNetworkMessageSchema, { id: "foreign", text: "Other", authorId: "partner", sequence: 2n }));
  const planPartnerNetwork = vi.fn(async () => create(contract.PlanPartnerNetworkResponseSchema));
  const readPartnerNetworkFailures = vi.fn(async () => create(contract.ReadPartnerNetworkFailuresResponseSchema, { executions: [
    { id: "original", kind: "plan-decision", actorId: "partner", sourceMessageId: "long", status: "failed", lease: 3n, failureCode: "NETWORK_ERROR" },
    { id: "another", kind: "reply", actorId: "partner", sourceMessageId: "long", status: "failed", lease: 4n, failureCode: "RATE_LIMITED" },
    { id: "foreign-job", kind: "plan-decision", actorId: "partner", sourceMessageId: "foreign", status: "failed", lease: 5n, failureCode: "NETWORK_ERROR" }
  ] }));
  await mount(f, { ...f.api, readPartnerNetworkFailures, planPartnerNetwork });
  await click("Shared room"); await act(async () => pause());
  expect(native.timeline.map(row => row.failure?.id ?? row.id)).toEqual(["long", "original", "another", "foreign", "foreign-job"]);
  expect(document.body.textContent).toContain(contract.partnerNetworkFailureMessage("NETWORK_ERROR", "en"));
  expect(document.body.textContent).toContain(contract.partnerNetworkFailureMessage("RATE_LIMITED", "en"));
  const retry = contract.partnerGroupMessages("en").planFailed + " · " + contract.partnerNetworkMessages("en").retry;
  expect(Array.from(document.querySelectorAll("button")).filter(button => button.textContent === retry)).toHaveLength(1);
  await exposeTimelineRows(1, 2);
  expect(f.manage).not.toHaveBeenCalled();
  await click(retry);
  expect(planPartnerNetwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ roomId: "room", action: "retry-decision",
    sourceMessageId: "long", decisionExecutionId: "original", decisionLease: 3n }), expect.anything());
});

it("loads the first unread reply before exposing the tail, then returns to the original main page", async () => {
  const f = fixture();
  f.room.unreadCount = 1n;
  const message = (sequence: number, reply = false, authorId = "partner") => ({
    id: "m" + sequence, sequence: BigInt(sequence), threadRootId: reply ? "m2" : "", authorId, kind: "message", text: "row " + sequence
  });
  const root = message(2);
  const get = vi.fn(async (request: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => {
    if (!request.threadRootId) return create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
      room: f.room, readingAfterSequence: 0n, nextAfterSequence: 2n, messages: [message(1), root],
      threads: [{ rootId: root.id, rootText: root.text, unreadCount: 6n, mentioned: true }]
    } });
    const earlier = request.beforeSequence === 8n;
    return create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
      room: f.room, readerStateSupported: true, threadReadSequence: 3n, hasMore: !earlier,
      messages: earlier ? [root, message(3, true), message(4, true, "owner"), message(5, true), message(6, true)]
        : [root, message(8, true), message(9, true)]
    } });
  });
  await mount(f, { ...f.api, getPartnerNetwork: get });
  await click("Shared room");
  await exposeTimelineRows(1);
  const copy = contract.partnerNetworkMessages("en");
  const button = Array.from(document.querySelectorAll("button")).find(row => row.textContent?.startsWith(copy.thread)
    && row.textContent.includes(copy.mentionedYou));
  expect(button?.textContent).toContain(copy.newReplies.replace("{count}", "6"));
  native.scrollToIndex.mockClear(); native.scrollToEnd.mockClear();
  await act(async () => { button!.click(); await pause(); });
  expect(get.mock.calls.map(([r]) => [r.threadRootId, r.beforeSequence])).toContainEqual(["m2", 8n]);
  expect(native.timeline.map(row => row.id)).toEqual(["m2", "m3", "m4", "m5", "m6", "m8", "m9"]);
  expect(native.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 3, viewPosition: 0 }));
  const events = native.geometry;
  const scroll = (y: number) => events.onScroll!({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 1100 }, layoutMeasurement: { height: 400 }
  } });
  await act(async () => { events.onContentSizeChange!(320, 1100); scroll(700); });
  expect(native.scrollToEnd).not.toHaveBeenCalled();
  await exposeTimelineRows(6);
  expect(f.manage).not.toHaveBeenCalled();
  await act(async () => { events.onScrollBeginDrag!(); scroll(652); });
  expect(f.manage).not.toHaveBeenCalled();
  await act(async () => scroll(653));
  expect(f.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "mark-read", threadRootId: "m2", throughSequence: 9n
  }), expect.anything());
  native.scrollToIndex.mockClear();
  await click("Back");
  expect(get.mock.calls.at(-1)?.[0]).toMatchObject({ threadRootId: "", afterSequence: 0n });
  expect(native.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1, viewOffset: 0 }));
  await act(async () => { events.onScrollBeginDrag!(); scroll(700); });
  expect(f.manage).toHaveBeenCalledTimes(1);
});

it("requires both measured fit and visible rows in a short thread, even after leaving the foreground", async () => {
  const f = fixture(), root = { id: "q", kind: "message", sequence: 1n, authorId: "owner", text: "Question" };
  const get = async ({ threadRootId }: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => create(contract.GetPartnerNetworkResponseSchema, {
    snapshot: { room: f.room, readerStateSupported: true, threadReadSequence: 0n,
      messages: threadRootId ? [root, { id: "r", sequence: 2n, threadRootId, kind: "message", authorId: "partner", text: "Reply" }] : [root] }
  });
  const { setForeground } = await mount(f, { ...f.api, getPartnerNetwork: get });
  await click("Shared room"); await click("Create thread");
  await exposeTimelineRows(1);
  expect(f.manage).not.toHaveBeenCalled();
  await setForeground(false);
  await act(async () => {
    native.geometry.onLayout!({ nativeEvent: { layout: { height: 500 } } });
    native.geometry.onContentSizeChange!(360, 240);
  });
  expect(f.manage).not.toHaveBeenCalled();
  await setForeground(true); await exposeTimelineRows(1);
  expect(f.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "mark-read", threadRootId: "q", throughSequence: 2n
  }), expect.anything());
});

it("limits backfill to four distinct earlier pages and rejects late, foreign and repeated cursors", async () => {
  const f = fixture();
  const response = (sequence: bigint, room = f.room) => create(contract.GetPartnerNetworkResponseSchema, {
    snapshot: { room, threadReadSequence: 0n, hasMore: true, messages: [{ id: "r" + sequence, sequence, threadRootId: "q" }] }
  });
  const first = response(15n).snapshot!;
  const read = vi.fn(async (before: bigint) => response(before - 1n));
  expect((await readThreadEntry(first, "q", read, () => true))?.cursors).toEqual([15n, 14n, 13n, 12n]);
  expect(read).toHaveBeenCalledTimes(4);
  const repeated = vi.fn(async () => response(15n));
  await expect(readThreadEntry(first, "q", repeated, () => true)).rejects.toThrow("earlier page");
  expect(repeated).toHaveBeenCalledTimes(3);
  let live = true;
  expect(await readThreadEntry(first, "q", async () => { live = false; return response(2n); }, () => live)).toBeUndefined();
  expect(await readThreadEntry(first, "q", async () => response(2n, { ...f.room, selfId: "someone-else" }), () => true))
    .toEqual({ denied: true });
  const viewport = new MobileNetworkViewport();
  viewport.cells.set("previous", { y: 0, height: 100 }); viewport.cells.set("partial", { y: 100, height: 160 });
  viewport.cells.set("next", { y: 260, height: 80 }); viewport.offset = 135; viewport.height = 480;
  expect(viewport.anchor("next")).toEqual({ id: "partial", offset: -35 });
});

it("positions a short main timeline on the first incoming unread after a visible earlier row", async () => {
  const f = fixture();
  f.room.readSequence = 1n; f.room.unreadCount = 1n; f.room.availability = "available";
  f.rows.push(...["partner", "owner", "partner"].map((authorId, index) => create(contract.PartnerNetworkMessageSchema,
    { id: "m" + index, text: "row " + index, authorId, sequence: BigInt(index + 1) })));
  native.scrollToIndex.mockClear();
  await mount(f); await click("Shared room"); await act(async () => pause());
  expect(document.body.textContent).toContain("New messages");
  expect(native.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2, viewPosition: 0 }));
});
it("starts at the original unread page on mobile and never marks the unseen tail on entry", async () => {
  const f = fixture();
  f.room.readSequence = 0n; f.room.unreadCount = 1n; f.room.availability = "available";
  const get = vi.fn(async (query: MessageInitShape<typeof contract.GetPartnerNetworkRequestSchema>) => {
    const after = query.fromUnread ? 0n : query.afterSequence;
    const sequence = (after ?? 200n) + 1n;
    return create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, readingAfterSequence: after,
      nextAfterSequence: after === undefined ? undefined : sequence,
      messages: [{ id: "m" + sequence, sequence, authorId: "partner", text: "Unread row " + sequence }] } });
  });
  const manage = vi.fn<MobilePartnerNetworkApi["managePartnerNetwork"]>(async () => create(contract.ManagePartnerNetworkResponseSchema, { room: f.room }));
  await mount(f, { ...f.api, getPartnerNetwork: get, managePartnerNetwork: manage });
  await click("Shared room"); await act(async () => pause());
  expect(document.body.textContent).not.toContain("New messages");
  expect(document.body.textContent).toContain("Unread row 1");
  expect(document.body.textContent).not.toContain("Unread row 201");
  await exposeTimelineRows(0);
  expect(manage.mock.calls.some(([request]) => request.action === "mark-read")).toBe(false);
  await click("Read next messages");
  expect(document.body.textContent).toContain("Unread row 2");
  expect(get.mock.calls.map(([request]) => request.afterSequence)).toContain(0n);
  await click("Jump to latest");
  expect(document.body.textContent).toContain("Unread row 201");
  expect(document.body.textContent).not.toContain("Unread row 1");
});

it("expands and copies a local companion diagnostic only for the owning member and current lease", async () => {
  const f = fixture();
  f.room.availability = "available";
  f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: "request", sequence: 1n, authorId: "owner", text: "test" }));
  const detail = { executionId: "round", lease: 4n, actorId: "partner", sourceMessageId: "request", stage: "runtime", errorCode: "ECONNRESET" };
  const readPartnerNetworkFailures = async () => create(contract.ReadPartnerNetworkFailuresResponseSchema,
    { executions: [{ id: "round", roomId: f.room.id, actorId: "partner", lease: 4n, sourceMessageId: "request", status: "failed", failureCode: "NETWORK_ERROR" }],
      localDiagnostics: [detail] });
  copyInvitation.mockClear();
  await mount(f, { ...f.api, readPartnerNetworkFailures });
  await click("Shared room"); await act(async () => pause());
  expect(document.body.textContent).not.toContain("ECONNRESET");
  await click("Local failure details");
  expect(document.body.textContent).toContain("Execution · ECONNRESET");
  copyInvitation.mockResolvedValueOnce(false);
  await click("Copy diagnostics");
  expect(document.body.textContent).toContain("Copy failed");
  await click("Copy diagnostics");
  expect(document.body.textContent).toContain("Copied");
  expect(copyInvitation).toHaveBeenLastCalledWith(expect.stringContaining("Execution · ECONNRESET"));
  await click("Local failure details");
  expect(document.body.textContent).not.toContain("ECONNRESET");
});

it("projects localized failures next to old loaded sources using complete bounded queries", async () => {
  const f = fixture(), query = vi.fn(async (request: Partial<contract.ReadPartnerNetworkFailuresRequest>) => create(contract.ReadPartnerNetworkFailuresResponseSchema, { executions: request.sourceMessageIds?.includes("source-0") ? [{ id: "failure", sourceMessageId: "source-0", actorId: "partner", status: "failed", failureCode: "AUTH_REQUIRED", lease: 1n }] : [] }));
  for (let index = 0; index < 131; index++) f.rows.push(create(contract.PartnerNetworkMessageSchema, { id: `source-${index}`, text: `Old message ${index}`, sequence: BigInt(index + 1) }));
  await mount(f, { ...f.api, readPartnerNetworkFailures: query }); await click("Shared room"); await act(async () => pause());
  expect(query.mock.calls.map(call => call[0].sourceMessageIds?.length)).toEqual([100, 31]); expect(document.body.textContent).toContain("Sign in or update credentials on the companion's home computer");
});

it("keeps a failed network directory on a transient error but withdraws it on denial until manual refresh", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const f = fixture(), m = contract.partnerNetworkMessages("en");
    const listPartnerNetwork = vi.fn(f.api.listPartnerNetwork);
    const { container } = await mount(f, { ...f.api, listPartnerNetwork });
    expect(container.textContent).toContain("Nova");
    listPartnerNetwork.mockRejectedValueOnce(new ConnectError("temporary", Code.Unavailable));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(container.textContent).toContain("Nova");
    listPartnerNetwork.mockRejectedValueOnce(new ConnectError("removed", Code.Unauthenticated));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(container.textContent).toContain(m.denied);
    expect(container.textContent).not.toContain("Nova");
    const attempts = listPartnerNetwork.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(listPartnerNetwork).toHaveBeenCalledTimes(attempts);
    await click(m.refresh);
    expect(container.textContent).toContain("Nova");
  } finally { vi.useRealTimers(); }
});

it("keeps a denied room address for manual recovery without exposing cached members or unread badges", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  const listPartnerNetwork = async () => create(contract.ListPartnerNetworkResponseSchema, {
    rooms: [{ ...f.room, availability: "denied", unreadCount: 1n }]
  });
  const { container } = await mount(f, { ...f.api, listPartnerNetwork });
  expect(container.textContent).toContain("Shared room");
  expect(container.textContent).toContain(m.denied);
  expect(container.textContent).not.toContain("Nova");
  expect(container.textContent).not.toContain(m.unread);
  await click("Shared room"); await click("Group settings");
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Nova");
});

it.each(["host", "group", "join", "next member"])("refuses a substituted %s during manual group recovery", async change => {
  const f = fixture();
  f.room.availability = "available";
  f.room.joinId = "original";
  const listPartnerNetwork = async () => create(contract.ListPartnerNetworkResponseSchema, {
    rooms: [{ ...f.room, availability: "denied" }]
  });
  let calls = 0;
  const getPartnerNetwork = async () => {
    calls++;
    const room = { ...f.room, ...(change === "host" ? { hostServerId: "other" } : change === "group" ? { id: "other" }
      : change === "join" ? { joinId: "other" } : calls > 1 ? { selfId: "other" } : {}) };
    return create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room, messages: [{ id: "private", sequence: 20n, text: "Wrong member body" }] } });
  };
  const { container } = await mount(f, { ...f.api, listPartnerNetwork, getPartnerNetwork });
  await click("Shared room");
  expect(calls).toBe(change === "next member" ? 2 : 1);
  expect(container.textContent).toContain(contract.partnerNetworkMessages("en").denied);
  expect(container.textContent).not.toContain("Wrong member body");
  expect(f.manage).not.toHaveBeenCalled();
});

it("keeps entry actions closed while the directory refreshes after leaving a denied room", async () => {
  const f = fixture(), m = contract.partnerNetworkMessages("en");
  const list = vi.fn(f.api.listPartnerNetwork), read = vi.fn(f.api.getPartnerNetwork);
  const { container } = await mount(f, { ...f.api, listPartnerNetwork: list, getPartnerNetwork: read });
  expect(container.textContent).toContain(m.join);
  read.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
  await click(f.room.name);
  expect(container.textContent).toContain(m.denied);

  let failRead!: (error: Error) => void;
  list.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
  await click("Back to Group conversations");
  expect(container.textContent).not.toContain(m.join);
  expect(container.textContent).not.toContain(m.hiddenGroups);
  await act(async () => { failRead(new ConnectError("offline", Code.Unavailable)); await pause(); });
  expect(container.textContent).toContain(m.unavailable);
  expect(container.textContent).not.toContain(m.join);
  expect(container.textContent).not.toContain(m.hiddenGroups);

  list.mockResolvedValueOnce(create(contract.ListPartnerNetworkResponseSchema));
  await click(m.refresh);
  expect(container.textContent).toContain(m.join);
  expect(container.textContent).toContain(m.hiddenGroups);
  expect(container.textContent).not.toContain(f.room.name);
});

it.each(["request", "snapshot"])("retires open network group settings and drafts on a denied %s until explicit refresh", async reason => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const f = fixture(), m = contract.partnerNetworkMessages("en");
    let denied = false;
    const read = vi.fn(async () => {
      if (denied && reason === "request") throw new ConnectError("revoked", Code.PermissionDenied);
      return create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
        room: { ...f.room, availability: denied ? "denied" : "available" },
        messages: [{ id: "original", sequence: 1n, authorId: "partner", text: "Original reply" }]
      } });
    });
    const { container } = await mount(f, { ...f.api, ownerKey: `revoke-${reason}:1`, getPartnerNetwork: read });
    await click("Shared room"); await fill("Unsent idea"); await click("Group settings");
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Nova");
    denied = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain(m.denied);
    for (const text of ["Nova", "Shared room", "Original reply"]) expect(container.textContent).not.toContain(text);
    expect(container.querySelector('input[aria-label="Message"]')).toBeNull();
    const attempts = read.mock.calls.length;
    denied = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(read).toHaveBeenCalledTimes(attempts);
    await click(m.refresh);
    expect(container.textContent).toContain("Original reply");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Message"]')?.value).toBe("Unsent idea");
    expect(f.send).not.toHaveBeenCalled(); expect(f.manage).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(["dissolved", "archived", "denied"] as const)("stops 2s room polling when the room becomes %s", async reason => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const f = fixture();
    const read = vi.fn(async () => {
      if (reason === "denied") throw new ConnectError("Access denied", Code.PermissionDenied);
      return create(contract.GetPartnerNetworkResponseSchema, {
        snapshot: { room: create(contract.PartnerNetworkRoomSchema, { ...f.room, state: reason }), messages: [] }
      });
    });
    await mount(f, { ...f.api, getPartnerNetwork: read });
    await click("Shared room");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const afterInitial = read.mock.calls.length;
    expect(afterInitial).toBeGreaterThanOrEqual(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(read.mock.calls.length).toBe(afterInitial);
  } finally {
    vi.useRealTimers();
  }
});

it("requests the named group assistant and opens only the paired Home task on the phone", async () => {
  const f = fixture(), onOpenTask = vi.fn(async () => {});
  Object.assign(f.room, { availability: "available", assistantId: "joko:group-assistant", assistantRevision: 7, replyMode: "mentioned" });
  const api = { ...f.api, getPartnerNetwork: async () => create(contract.GetPartnerNetworkResponseSchema, { snapshot: { room: f.room, messages: f.rows },
    localTasks: [{ sessionId: "native-assistant", current: true, title: "Phone assistant" }] }) };
  await mount(f, api, colors, { onOpenTask }); await click("Shared room"); await click("@Joko");
  await fill("@Joko report"); await click("Send");
  expect(f.send.mock.calls.at(-1)?.[0]).toMatchObject({ mentions: ["joko:group-assistant"], assistantRevision: 7, assistantReplyInThread: false });
  await click("Group settings"); await click("My group assistant tasks"); await click("Current task · Phone assistant");
  expect(onOpenTask).toHaveBeenCalledWith("native-assistant", api.ownerKey, expect.any(AbortSignal));
  await click("Group settings"); await click("Enable Joko as group assistant");
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "assistant", value: "false" }), expect.anything());
});

it("saves and resets only the owned companion model and group instructions on the phone", async () => {
  const f = fixture(), c = contract.companionLabels("en");
  f.room.id = "companion-room"; f.room.joinId = "original";
  Object.assign(f.room.members[1]!, { partnerId: "nova", accessRevision: 2n });
  f.room.members.push({ ...f.room.members[1]!, id: "other", ownerId: "another" });
  const configure = vi.fn(async (request: contract.ConfigurePartnerNetworkCompanionRequest) =>
    create(contract.ConfigurePartnerNetworkCompanionResponseSchema, {
      revision: request.replacement ? request.expectedRevision + 1n : 7n, settings: request.replacement ?? { systemPrompt: "" },
      supportsModelSources: true, modelGroups: [{ groupId: "team", name: "Team reviewers" },
        { groupId: "remote", name: "Editors", sourceBackendIds: ["paired"], modelSourceKey: "remote-key" }], modelGroupRevision: 11n,
      modelSources: [{ backendId: "paired", executionDeviceId: "desktop", name: "Office", key: "original" }],
      projects: [{ key: "local-project", name: "App", directory: "/app" }],
      models: [{ name: "Team model", efforts: ["low", "high"], supportsUltrafastMode: true,
        route: { backendId: "local", selection: { model: { modelId: "one", providerId: "provider" }, effortId: "low" } } },
        { name: "Team model", route: { backendId: "paired", selection: { model: { modelId: "one", providerId: "provider" } } } }] }));
  Object.assign(f.api, { configurePartnerNetworkCompanion: configure });
  await mount(f); await click("Shared room"); await click("Group settings");
  expect(Array.from(document.querySelectorAll("button")).filter(node => node.textContent === c.open)).toHaveLength(1);
  await click(c.open); await click(c.project); await click("App · /app"); await click(c.model); await click("Team model"); await click("high"); await click(c.ultra);
  await fill("Group only", c.prompt); await click(c.save);
  expect(configure.mock.calls[1]![0]).toMatchObject({ roomId: f.room.id, hostServerId: "authority", joinId: "original", actorId: "partner", partnerId: "nova",
    accessRevision: 2n, expectedRevision: 7n, replacement: { systemPrompt: "Group only", projectMode: "project", projectKey: "local-project", modelOverride: { backendId: "local", selection: { effortId: "high", ultrafastMode: true } } } });
  expect(document.body.textContent).toContain(c.saved);
  await click(c.reset); await click(c.save);
  expect(configure.mock.calls[2]![0].expectedRevision).toBe(8n);
  expect(configure.mock.calls[2]![0].replacement).toMatchObject({ systemPrompt: "", projectMode: "", projectKey: "" });
  expect(configure.mock.calls[2]![0].replacement?.modelOverride).toBeUndefined();
  await click(c.model); await click(c.group + " · Team reviewers"); await click(c.save);
  expect(configure.mock.calls[3]![0]).toMatchObject({ supportsModelSources: true, expectedRevision: 9n, expectedModelGroupRevision: 11n,
    replacement: { taskModelGroupId: "team", modelSourceKey: "", executionDeviceId: "" } });
  expect(configure.mock.calls[3]![0].replacement?.modelOverride).toBeUndefined();
  await click(c.model); await click(c.device + " · Office · Team model"); await click(c.save);
  expect(configure.mock.calls[4]![0]).toMatchObject({ expectedRevision: 10n,
    replacement: { modelOverride: { backendId: "paired" }, executionDeviceId: "desktop", modelSourceKey: "original", taskModelGroupId: "" } });
  expect(configure.mock.calls[4]![0].expectedModelGroupRevision).toBeUndefined();
  await click(c.model); await click(c.routedGroup + " · Editors · " + c.device + " · Office"); await click(c.save);
  expect(configure.mock.calls[5]![0]).toMatchObject({ supportsGroupModelSources: true, expectedRevision: 11n, expectedModelGroupRevision: 11n,
    replacement: { taskModelGroupId: "remote", groupModelSourceKey: "remote-key", modelSourceKey: "", executionDeviceId: "" } });
  expect(document.body.textContent).toContain(c.saved);
});

it("reviews the exact Home grant after confirmation on a joined phone group", async () => {
  const f = fixture();
  f.room.joinId = "review"; f.room.supportsGuestRequests = true;
  f.room.members[1]!.homeAuthorizationRequired = true;
  f.room.members[1]!.guestRequests = create(contract.PartnerNetworkGuestRequestsSchema, { trustedOnly: true });
  await mount(f); await click("Shared room"); await click("Group settings");
  await click("Confirm access on Home");
  expect(native.alert).toHaveBeenCalledWith("Confirm access on Home", contract.partnerNetworkMessages("en").reviewHomePrompt, expect.any(Array));
  expect(f.manage).not.toHaveBeenCalledWith(expect.objectContaining({ action: "confirm-home-access" }), expect.anything());
  const buttons = native.alert.mock.calls.at(-1)![2] as { text?: string; onPress?: () => void }[];
  await act(async () => { buttons.find(item => item.text === "Confirm")!.onPress!(); await pause(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ action: "confirm-home-access", joinId: "review", roomId: "room",
    actorId: "partner", value: "chat", expectedRevision: 1n, guestRequests: f.room.members[1]!.guestRequests }), expect.anything());
});

it("offers read-only-project companion authorization in mobile group settings with confirmation", async () => {
  const f = fixture();
  await mount(f);
  await click("Shared room");
  await click("Group settings");
  await click("Read-only project");
  expect(native.alert).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("read-only mode"), expect.any(Array));
  const buttons = native.alert.mock.calls.at(-1)![2] as { text?: string; onPress?: () => void }[];
  await act(async () => { buttons.find(item => item.text === "Confirm")?.onPress?.(); await pause(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({
    action: "set-access", actorId: "partner", value: "read-only-project"
  }), expect.anything());
});

it("explains the live guest grant by member without exposing another owner's private choices", async () => {
  const f = fixture();
  f.room.supportsGuestMemory = true;
  f.room.members[1]!.guestRequests = create(contract.PartnerNetworkGuestRequestsSchema, { allowGuestMemory: true });
  f.room.members.push(
    create(contract.PartnerNetworkActorSchema, { id: "guest", kind: "human", state: "joined", name: "Alex" }),
    ...["chat", "none", "auto", "tools", "read-only-project"].map((access, index) => create(contract.PartnerNetworkActorSchema, {
      id: "companion-" + index, name: "Guest " + index, ownerId: "guest", kind: "partner", state: "joined", guestAccess: access,
      guestRequests: { allowGuestMemory: true, trustedOnly: true, trustedMemberIds: ["private-member"] },
      canRequestReply: index !== 0
    })),
    create(contract.PartnerNetworkActorSchema, { id: "mine", kind: "partner", name: "Lin", state: "joined", ownerId: "owner", guestAccess: "tools" }));
  await mount(f);
  await click("Shared room"); await click("Group settings");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const hint = (name: string) => {
    const row = Array.from(dialog.querySelectorAll<HTMLElement>("[aria-description]")).find(node =>
      node.getAttribute("aria-label")?.startsWith(name + " ("))!;
    const description = row.getAttribute("aria-description")!;
    expect(row.textContent).toContain(description);
    expect(row.querySelector("button")).toBeNull();
    return description;
  };
  expect(hint("Nova")).toContain("without tools or access to your private files");
  expect(hint("Nova")).toContain("You also share a read-only memory summary");
  expect(hint("Guest 0")).toContain("cannot currently request a reply");
  expect(hint("Guest 0")).toContain("Its owner can separately share");
  expect(hint("Guest 0")).not.toContain("You also share");
  expect(hint("Guest 1")).toContain("Only its owner");
  expect(hint("Guest 2")).toContain("Full bypass does not carry over");
  expect(hint("Guest 3")).toContain("its owner’s private information");
  expect(hint("Guest 4")).toContain("cannot edit files");
  expect(hint("Lin")).toContain("Revoking access cannot undo completed actions");
  expect(dialog.textContent).not.toContain("private-member");
  expect(f.manage).not.toHaveBeenCalled();
});

it("offers auto companion authorization in mobile group settings when supported with confirmation", async () => {
  const f = fixture();
  f.room.supportsAutoGuestAccess = true;
  await mount(f);
  await click("Shared room");
  await click("Group settings");
  await click(contract.partnerNetworkMessages("en").accessAuto);
  expect(native.alert).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("auto permission mode"), expect.any(Array));
  const buttons = native.alert.mock.calls.at(-1)![2] as { text?: string; onPress?: () => void }[];
  await act(async () => { buttons.find(item => item.text === "Confirm")?.onPress?.(); await pause(); });
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({
    action: "set-access", actorId: "partner", value: "auto"
  }), expect.anything());
});

it("sets the companion's trusted member from its original mobile group settings", async () => {
  const f = fixture();
  f.room.supportsGuestRequests = true;
  f.room.supportsGuestMemory = true;
  f.room.members[1]!.guestAccess = "chat";
  f.room.members[1]!.guestRequests = create(contract.PartnerNetworkGuestRequestsSchema, { trustedOnly: true });
  f.room.members.push(create(contract.PartnerNetworkActorSchema, { id: "known-guest", kind: "human", state: "joined", name: "Alex" }));
  await mount(f);
  await click("Shared room");
  await click("Group settings");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(Array.from(dialog.querySelectorAll('[role="checkbox"]'), button => button.textContent)).toEqual(["Alex"]);
  await click(contract.partnerNetworkMessages("en").guestMemory, dialog);
  expect(f.manage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "set-guest-requests", actorId: "partner",
    guestRequests: { trustedOnly: true, trustedMemberIds: [], allowGuestMemory: true } }), expect.anything());
  await click("Alex", dialog);
  expect(f.manage).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", expectedRevision: 1n,
    action: "set-guest-requests", actorId: "partner", guestRequests: { trustedOnly: true, trustedMemberIds: ["known-guest"] } }), expect.anything());
});

it("updates the enabled guest reply limit and resumes it on the mobile companion settings", async () => {
  const f = fixture(), copy = contract.partnerNetworkMessages("en");
  f.room.supportsGuestRequests = true;
  f.room.supportsIdleGuestReplyLimit = true;
  f.room.members[1]!.guestRequests = create(contract.PartnerNetworkGuestRequestsSchema, { idleReplyLimitEnabled: true, idleReplyLimit: 4 });
  f.room.members[1]!.idleGuestRepliesPaused = true;
  await mount(f);
  await click("Shared room");
  await click("Group settings");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const limit = dialog.querySelector<HTMLInputElement>(`input[aria-label="${copy.idleGuestReplyLimit}"]`)!;
  expect(limit.value).toBe("4");
  expect(dialog.textContent).toContain(copy.idleGuestRepliesPaused);
  await fill("0", copy.idleGuestReplyLimit);
  expect(Array.from(dialog.querySelectorAll("button")).find(item => item.textContent === copy.saveIdleGuestReplyLimit)?.disabled).toBe(true);
  await fill("7", copy.idleGuestReplyLimit);
  await click(copy.saveIdleGuestReplyLimit, dialog);
  expect(f.manage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "set-guest-requests", actorId: "partner",
    guestRequests: { trustedOnly: false, trustedMemberIds: [], idleReplyLimit: 7 } }), expect.anything());
  await click(copy.resumeIdleGuestReplies, dialog);
  expect(f.manage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "resume-idle-guest-replies", actorId: "partner" }), expect.anything());
});

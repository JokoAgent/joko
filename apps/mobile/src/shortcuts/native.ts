import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";

export interface ShortcutCatalogNode {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly platform?: string;
}

export interface ShortcutCatalogPartner {
  readonly id: string;
  readonly partnerId: string;
  readonly name: string;
  readonly profileId?: string;
  readonly hostName?: string;
  readonly hostOnline?: boolean;
  readonly isDefault?: boolean;
}

export interface ShortcutCatalogTaskStatus {
  readonly waitingCount: number;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly updatedAtMs: number;
  readonly topTaskTitle?: string;
  readonly topTaskNodeName?: string;
  readonly topTaskLink?: string;
  readonly topTaskKind?: "waiting" | "unread" | "running";
}

export interface ShortcutCatalogPayload {
  readonly version: 1;
  readonly ownerKey: string | null;
  readonly updatedAtMs: number;
  readonly defaultProfileId: string | null;
  readonly nodes: readonly ShortcutCatalogNode[];
  readonly partners: readonly ShortcutCatalogPartner[];
  readonly taskStatus: ShortcutCatalogTaskStatus | null;
}

export interface ShortcutStagedAttachment {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly kind: "image" | "file";
}

export type ShortcutDestination =
  | "pending-tasks"
  | "new-task"
  | "remote-desktop"
  | "usage"
  | "automations"
  | "home";

export type ShortcutForegroundActionKind =
  | "voice_new_task"
  | "voice_call"
  | "new_task"
  | "open_destination"
  | "open_session";

export interface ShortcutForegroundAction {
  readonly id: string;
  readonly kind: ShortcutForegroundActionKind;
  readonly createdAtMs?: number;
  readonly profileId?: string;
  readonly nodeName?: string;
  readonly partnerId?: string;
  readonly partnerName?: string;
  readonly destination?: ShortcutDestination;
  readonly initialText?: string;
  readonly sessionId?: string;
}

export type ShortcutBackgroundRequestKind =
  | "send_task"
  | "message_partner"
  | "get_task_status"
  | "get_quota_summary";

export interface ShortcutBackgroundRequest {
  readonly id: string;
  readonly kind: ShortcutBackgroundRequestKind;
  readonly createdAtMs?: number;
  readonly prompt?: string;
  readonly message?: string;
  readonly profileId?: string;
  readonly partnerId?: string;
  readonly refreshLive?: boolean;
  readonly attachments?: readonly ShortcutStagedAttachment[];
}

export interface JokoShortcutsNativeModule {
  writeCatalog(json: string): boolean;
  readCatalog(): string | null;
  clearCatalog(): void;
  consumePendingForegroundActions(): readonly Record<string, unknown>[];
  consumePendingRequests(): readonly Record<string, unknown>[];
  isRequestPending?(id: string): boolean;
  resolveRequest(id: string, resultJson: string): Promise<void | boolean>;
  cleanupAttachments(requestId: string): void;
  reloadControls(): void;
  isProtectedDataAvailable(): Promise<boolean>;
  addListener?(event: "onForegroundAction", listener: (payload: Record<string, unknown>) => void): { remove(): void };
  addListener?(event: "onShortcutRequest", listener: (payload: Record<string, unknown>) => void): { remove(): void };
  addListener?(event: "onShortcutRequestCancelled", listener: (payload: { id?: string }) => void): { remove(): void };
}

let cachedModule: JokoShortcutsNativeModule | null | undefined;

export function getJokoShortcutsNative(): JokoShortcutsNativeModule | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  if (cachedModule !== undefined) return cachedModule;
  try {
    const mod = requireOptionalNativeModule<JokoShortcutsNativeModule>("JokoShortcuts");
    cachedModule = typeof mod?.writeCatalog === "function" ? mod : null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export function resetJokoShortcutsNativeCacheForTests(): void {
  cachedModule = undefined;
}

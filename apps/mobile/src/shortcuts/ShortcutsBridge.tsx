import { useEffect, useMemo, useRef } from "react";
import type { MobileAttachmentFiles } from "../mobile-attachment-files";
import type { MobileClient, MobileState } from "../mobile-client";
import { useMobilePartnerVoice } from "../MobilePartnerVoiceSurface";
import {
  getJokoShortcutsNative,
  type ShortcutBackgroundRequest,
  type ShortcutForegroundAction,
} from "./native";
import {
  buildShortcutCatalog,
  stableShortcutCatalogFingerprint,
  type ShortcutPartnerCatalogEntry,
} from "./shortcut-catalog";
import {
  executeShortcutBackgroundRequest,
  executeShortcutForegroundAction,
  sendShortcutPartnerMessage,
  stageShortcutAttachments,
  type ShortcutLaunchComposerRequest,
} from "./shortcut-execution";
import {
  normalizeBackgroundRequestPayload,
  normalizeForegroundActionPayload,
  ShortcutDeduplicator,
} from "./shortcut-intent";

export interface ShortcutsBridgeProps {
  readonly client: MobileClient;
  readonly state: MobileState;
  readonly locale: string;
  readonly enabled: boolean;
  readonly attachmentFiles?: Pick<MobileAttachmentFiles, "stageCandidates">;
  readonly generateId?: () => string;
  readonly pendingDeepLinkAction?: ShortcutForegroundAction;
  readonly onDeepLinkActionConsumed?: (id: string) => void;
  readonly onOpenPage: (page: "home" | "new" | "task" | "settings" | "automations" | "partner-directory") => void;
  readonly onOpenRemoteDesktop: (targetDeviceId?: string) => void;
  readonly onOpenNewTaskShortcut: (launch: ShortcutLaunchComposerRequest) => void;
}

const fallbackId = (): string =>
  typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

export function ShortcutsBridge({
  client,
  state,
  locale,
  enabled,
  attachmentFiles,
  generateId = fallbackId,
  pendingDeepLinkAction,
  onDeepLinkActionConsumed,
  onOpenPage,
  onOpenRemoteDesktop,
  onOpenNewTaskShortcut,
}: ShortcutsBridgeProps): null {
  const native = useMemo(getJokoShortcutsNative, []);
  const partnerVoice = useMobilePartnerVoice();
  const dedupeRef = useRef<ShortcutDeduplicator | undefined>(undefined);
  if (!dedupeRef.current) dedupeRef.current = new ShortcutDeduplicator();
  const inFlightRequestsRef = useRef(new Map<string, AbortController>());
  const lastFingerprintRef = useRef<string | undefined>(undefined);
  const partnersRef = useRef<readonly ShortcutPartnerCatalogEntry[]>([]);
  const latestPropsRef = useRef({
    client,
    state,
    locale,
    enabled,
    attachmentFiles,
    generateId,
    partnerVoice,
    onOpenPage,
    onOpenRemoteDesktop,
    onOpenNewTaskShortcut,
  });
  latestPropsRef.current = {
    client,
    state,
    locale,
    enabled,
    attachmentFiles,
    generateId,
    partnerVoice,
    onOpenPage,
    onOpenRemoteDesktop,
    onOpenNewTaskShortcut,
  };

  // Refresh known Partners list when connected to keep iOS/Android shortcut entity pickers populated.
  useEffect(() => {
    if (!enabled || state.status !== "connected") {
      partnersRef.current = [];
      return;
    }
    const transport = client.partnerVoiceTransport?.(() => false);
    if (!transport) {
      partnersRef.current = [];
      return;
    }
    const abort = new AbortController();
    void transport.list(abort.signal).then(rows => {
      if (abort.signal.aborted) return;
      const activeNode = client.state.saved.find(item => item.profileId === client.state.activeProfileId);
      partnersRef.current = rows.map((row, index) => ({
        id: row.id,
        partnerId: row.id,
        name: row.name,
        ...(activeNode ? { profileId: activeNode.profileId, hostName: activeNode.displayName || activeNode.profileId, hostOnline: true } : {}),
        isDefault: index === 0,
      }));
      if (native) {
        const payload = buildShortcutCatalog(client.state, partnersRef.current);
        const fp = stableShortcutCatalogFingerprint(payload);
        if (fp !== lastFingerprintRef.current) {
          lastFingerprintRef.current = fp;
          if (payload) native.writeCatalog(JSON.stringify(payload));
          else native.clearCatalog();
        }
      }
    }).catch(() => undefined);
    return () => abort.abort();
  }, [client, enabled, native, state.activeProfileId, state.status]);

  // Synchronize shortcut catalog on state transitions; clear immediately when unpaired or revoked.
  useEffect(() => {
    if (!native || state.status === "starting") return;
    if (!enabled) {
      if (lastFingerprintRef.current !== "") {
        lastFingerprintRef.current = "";
        native.clearCatalog();
      }
      return;
    }
    const payload = buildShortcutCatalog(state, partnersRef.current);
    const fp = stableShortcutCatalogFingerprint(payload);
    if (fp === lastFingerprintRef.current) return;
    lastFingerprintRef.current = fp;
    if (payload) {
      native.writeCatalog(JSON.stringify(payload));
    } else {
      native.clearCatalog();
    }
  }, [enabled, native, state]);

  // Helper to execute foreground actions uniformly across iOS App Intents and Android deep links.
  const runForegroundAction = useRef<(action: ShortcutForegroundAction) => void>(() => undefined);
  runForegroundAction.current = (action: ShortcutForegroundAction) => {
    const live = latestPropsRef.current;
    if (!live.enabled) return;
    if (!dedupeRef.current!.claim(`fg:${action.id}`)) return;
    void executeShortcutForegroundAction(action, {
      snapshot: () => live.client.state,
      connectProfile: profileId => live.client.connectSaved(profileId),
      selectSession: sessionId => live.client.select(sessionId),
      openPage: live.onOpenPage,
      openRemoteDesktop: live.onOpenRemoteDesktop,
      openNewTaskWithShortcut: live.onOpenNewTaskShortcut,
      openPartnerVoice: async (partnerId?: string) => {
        const transport = live.client.partnerVoiceTransport?.(() => false);
        if (!transport || !live.partnerVoice) {
          live.onOpenPage("partner-directory");
          return;
        }
        try {
          const rows = await transport.list(AbortSignal.timeout(8_000));
          const chosen = partnerId ? rows.find(row => row.id === partnerId) ?? rows[0] : rows[0];
          if (chosen) {
            await live.partnerVoice.open(chosen.id, { autoStart: true });
          } else {
            live.onOpenPage("partner-directory");
          }
        } catch {
          live.onOpenPage("partner-directory");
        }
      },
    }).catch(() => undefined);
  };

  // Deliver Android shortcut deep links routed from App.tsx after startup connection settles.
  useEffect(() => {
    if (!pendingDeepLinkAction || !enabled || state.status === "starting" || state.status === "connecting") return;
    runForegroundAction.current(pendingDeepLinkAction);
    onDeepLinkActionConsumed?.(pendingDeepLinkAction.id);
  }, [enabled, onDeepLinkActionConsumed, pendingDeepLinkAction, state.status]);

  // Subscribe to native iOS App Intent foreground actions and background requests.
  useEffect(() => {
    if (!native || !enabled) return;

    const inFlight = inFlightRequestsRef.current;

    const handleBackgroundRequest = (request: ShortcutBackgroundRequest): void => {
      if (inFlight.has(request.id)) return;
      const isRequestPending = () => native.isRequestPending?.(request.id) ?? true;
      if (!isRequestPending()) return;
      if (!dedupeRef.current!.claim(`bg:${request.id}`)) return;
      const abort = new AbortController();
      inFlight.set(request.id, abort);
      const live = latestPropsRef.current;
      void executeShortcutBackgroundRequest(request, {
        snapshot: () => live.client.state,
        isProtectedDataAvailable: () => native.isProtectedDataAvailable().catch(() => false),
        connectProfile: profileId => live.client.connectSaved(profileId),
        stageAttachments: (attachments, targetId) => stageShortcutAttachments({
          profileId: live.client.state.activeProfileId,
          policy: targetId ? live.client.newTaskAttachmentControls(targetId)?.policy : undefined,
          attachmentFiles: live.attachmentFiles,
          newId: live.generateId,
          attachments,
        }),
        createTask: async (targetId, draft) => {
          const result = await live.client.create(targetId, "", draft);
          return {
            ok: Boolean(result.created && result.sessionId),
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          };
        },
        sendPartnerMessage: (partnerId, message, attachments) => sendShortcutPartnerMessage({
          client: live.client,
          attachmentFiles: live.attachmentFiles,
          newId: live.generateId,
          ...(partnerId ? { partnerId } : {}),
          message,
          attachments,
          signal: abort.signal,
        }),
        readQuotaSource: () => live.client.homeSurfaceUsage?.(),
        cleanupAttachments: requestId => native.cleanupAttachments(requestId),
        locale: () => live.locale,
      }, {
        signal: abort.signal,
        isRequestPending,
      }).then(result => {
        if (!abort.signal.aborted) {
          return native.resolveRequest(request.id, JSON.stringify(result));
        }
      })
        .catch(() => {
          if (!abort.signal.aborted) {
            return native.resolveRequest(request.id, JSON.stringify({ ok: false, errorCode: "failed" })).catch(() => undefined);
          }
        })
        .finally(() => {
          inFlight.delete(request.id);
        });
    };

    const onForeground = (raw: Record<string, unknown>) => {
      const action = normalizeForegroundActionPayload(raw);
      if (action) runForegroundAction.current(action);
    };
    const onRequest = (raw: Record<string, unknown>) => {
      const request = normalizeBackgroundRequestPayload(raw);
      if (request) handleBackgroundRequest(request);
    };
    const onRequestCancelled = (payload: { id?: string }) => {
      if (typeof payload?.id === "string") {
        inFlight.get(payload.id)?.abort();
      }
    };

    const fgSub = native.addListener?.("onForegroundAction", onForeground);
    const reqSub = native.addListener?.("onShortcutRequest", onRequest);
    const cancelSub = native.addListener?.("onShortcutRequestCancelled", onRequestCancelled);

    for (const raw of native.consumePendingForegroundActions()) onForeground(raw);
    for (const raw of native.consumePendingRequests()) onRequest(raw);

    return () => {
      fgSub?.remove();
      reqSub?.remove();
      cancelSub?.remove();
      for (const abort of inFlight.values()) abort.abort();
      inFlight.clear();
    };
  }, [enabled, native]);

  return null;
}

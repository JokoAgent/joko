import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  StyleSheet,
  Text,
  TextInput,
  View,
  type AccessibilityActionEvent,
  type GestureResponderEvent
} from "react-native";
import * as Clipboard from "expo-clipboard";
import Constants from "expo-constants";
import { Code } from "@connectrpc/connect";
import { usageWidgetScope, widgetComputer, type WidgetUsagePreference } from "./mobile-widget-usage";
import { chooseUsageComputer, readUsageChoice, usageComputerKey, type UsageChoice } from "./mobile-usage-choice";
import { mobileComputerUsage, mobileQuotaAccess, mobileUsageTokenCard, type MobileQuotaAccess } from "./mobile-computer-usage";
import { MobileProviderSharingSettings } from "./MobileProviderSharingSettings";
import { mobileAccountUsageWindows, mobileUsageTimestamp } from "./mobile-account-usage";
import { animatedWallpaperPresets, isProviderSharingBackendId, ConnectionState, DeviceKind, PiReleasePhase, type Device, type PiReleaseState } from "@joko/contracts";
import type { MobileClient, MobileState, SavedMobileConnection } from "./mobile-client";
import { MobileAppIconSettings } from "./MobileAppIconSettings";
import type { MobileThemePreference, MobileThemePreferenceState } from "./mobile-theme-preference";
import type { MobileDiagnosticsState } from "./mobile-diagnostics";
import {
  MOBILE_UI_LOCALES,
  type MobileLocalePreference,
  type MobileLocalePreferenceState,
  type MobileSupportedLocale
} from "./mobile-locale-preference";
import { mobileMessage, type MobileMessageKey } from "./mobile-messages";
import { validMobileDeviceName } from "./mobile-device-name";
import { MobileDevicePairingInvitation } from "./MobileDevicePairingInvitation";
import { MobileDeviceAuthorizationSettings } from './MobileDeviceAuthorizationSettings';
import { MobileServerAccessSettings } from './MobileServerAccessSettings';
import { MobileVoiceDictionaryScreen } from "./MobileVoiceDictionaryScreen";
import { MobileVoiceDictionaryReadOnlyScreen } from "./MobileVoiceDictionaryReadOnlyScreen";
import { MobileAccountUsageSummary } from "./MobileAccountUsageSummary";
import { MobileHandheldSettingsSection } from "./MobileHandheldSettingsSection";
import { MobileSavedMemoryScreen } from "./MobileSavedMemoryScreen";
import { MobileSessionImportSheet } from "./MobileSessionImportSheet";
import { MobileSpeakerFilterScreen } from "./MobileSpeakerFilterScreen";
import { mobileSpeakerMessage } from "./speaker-filter/messages";
import type { MobileVoiceDictionaryReadOnlyController } from "./mobile-voice-dictionary-readonly-controller";
import type { MobileVoicePreferencesStoreState } from "./mobile-voice-preferences-store";
import { MobileUpdateSettingsSection, type MobileUpdateActions } from "./MobileUpdateSurface";
import type { MobileUpdateControllerState } from "./mobile-update-controller";
import { groupPreviewCopy } from "./mobile-push-messages";
import type { MobilePushControllerState } from "./mobile-push-controller";
import type { MobileVoiceSettingsTransport } from "./mobile-voice-service-settings";
import type { MobileVoiceServiceDraft } from "./MobileVoiceServiceSettings";
import {
  defaultWallpaperAppearance,
  lazyWallpaperPicker,
  wallpaperVisibility,
  type MobileWallpaperStore,
  type WallpaperAppearance,
} from "./mobile-wallpaper";
import { WallpaperScene } from "./MobileWallpaperScene";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

export interface MobileSettingsColors {
  readonly canvas?: string;
  readonly background: string;
  readonly surface: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly accent: string;
  readonly negative: string;
  readonly brandBackground: string;
  readonly dark?: boolean;
}

export type MobileSettingsClient = Pick<MobileClient,
  "renameCurrentDevice" | "resetCurrentDevice" | "reconcile" | "dismissUnconfirmed"> & Partial<Pick<MobileClient, "setWidgetUsage" | "usageChoice" | "rememberUsageChoice" | "readComputerUsage" | "readProviderShares" | "readPiReleaseSettings" | "authorizeNewDevice" | "cancelDevicePairing" | 'deviceAuthorizationOwner' | 'serverAccess' | "savedMemoryApi" | "externalSessionImportApi" | "refresh">>;

export interface MobileSettingsScreenProps {
  readonly wallpaper?: MobileWallpaperStore;
  readonly colors: MobileSettingsColors;
  readonly state: MobileState;
  readonly foreground: boolean;
  readonly theme: MobileThemePreferenceState;
  readonly locale: MobileLocalePreferenceState;
  readonly diagnostics: MobileDiagnosticsState;
  readonly voiceDictionary: MobileVoicePreferencesStoreState;
  readonly voiceServiceTransport?: MobileVoiceSettingsTransport;
  readonly onVoiceRecognitionContextChange?: (enabled: boolean, contextData: readonly { readonly text: string }[]) => Promise<void>;
  readonly readOnlyDictionary: MobileVoiceDictionaryReadOnlyController;
  readonly updates: MobileUpdateControllerState;
  readonly push: MobilePushControllerState;
  readonly updateActions: Pick<MobileUpdateActions, "onChannelChange" | "onCheck" | "onReset">;
  readonly client: MobileSettingsClient;
  readonly onThemeChange: (preference: MobileThemePreference) => Promise<void>;
  readonly onLocaleChange: (preference: MobileLocalePreference) => Promise<void>;
  readonly onPushBackgroundModeChange: (mode: import("./android-notification-receiver").AndroidBackgroundMode) => Promise<void>;
  readonly onPushEnabledChange: (enabled: boolean) => Promise<void>;
  readonly onPushPreviewEnabledChange: (enabled: boolean, source?: "task" | "group") => Promise<void>;
  readonly onDiagnosticsEnabledChange: (enabled: boolean) => Promise<void>;
  readonly onDiagnosticsClear: () => Promise<void>;
  readonly onDiagnosticsExport: () => Promise<void>;
  readonly onVoiceDictionaryRetry: () => Promise<void>;
  readonly onVoiceDictionaryReset: () => Promise<void>;
  readonly onVoiceInstructionsChange: (value: string) => Promise<void>;
  readonly onVoiceAutoLearningChange: (enabled: boolean) => Promise<void>;
  readonly onBack: () => void;
  readonly onConnections: () => void;
  readonly onDevices: () => void;
  readonly onTaskSharing?: () => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly appVersion?: string;
}

export interface MobileSettingsCurrentDevice {
  readonly profile: SavedMobileConnection;
  readonly device: Device;
  readonly ownerKey: string;
}

export function resolveMobileSettingsCurrentDevice(state: MobileState): MobileSettingsCurrentDevice | undefined {
  const profiles = state.saved.filter((profile) => profile.profileId === state.activeProfileId);
  if (profiles.length !== 1) return undefined;
  const profile = profiles[0]!;
  if (state.node?.serverId !== profile.serverId || state.owner?.server?.serverId !== profile.serverId
    || state.owner.server.apiVersion !== state.node.apiVersion || state.origin !== profile.origin) return undefined;
  const connections = state.owner.connections.filter((connection) => connection.connectionId === profile.connectionId);
  if (connections.length !== 1 || connections[0]!.connectionProfileId !== profile.profileId
    || connections[0]!.deviceId !== profile.deviceId || connections[0]!.state !== ConnectionState.CONNECTED) {
    return undefined;
  }
  const devices = state.owner.devices.filter((device) => device.deviceId === profile.deviceId);
  if (devices.length !== 1) return undefined;
  const device = devices[0]!;
  if (device.revoked || device.kind !== DeviceKind.MOBILE || !device.connectionIds.includes(profile.connectionId)) {
    return undefined;
  }
  return {
    profile,
    device,
    ownerKey: `${profile.profileId}\u001f${profile.serverId}\u001f${profile.connectionId}\u001f${profile.deviceId}\u001f${profile.origin}\u001f${profile.endpointPublicKey ?? ''}\u001f${profile.transportKind ?? 'https'}`
  };
}

export function MobileSettingsScreen(props: MobileSettingsScreenProps) {
  const { colors, state, foreground, theme, locale, diagnostics, voiceDictionary, client, onThemeChange,
  onLocaleChange, onPushEnabledChange, onPushBackgroundModeChange, onPushPreviewEnabledChange, onDiagnosticsEnabledChange, onDiagnosticsClear, onDiagnosticsExport, onBack,
  onVoiceDictionaryRetry, onVoiceDictionaryReset, onVoiceInstructionsChange, onVoiceAutoLearningChange,
  onConnections, onDevices, updates, updateActions, push,
  appVersion } = props;
  const current = resolveMobileSettingsCurrentDevice(state);
  const backgroundCopy = locale.effectiveLocale === "zh-CN"
    ? { title: "后台通知连接", auto: "自动", on: "始终开启", off: "关闭",
      description: "自动模式在中国大陆或 Google 推送不可用时直连已配对的电脑。常驻通知可以停止连接，可能增加耗电量。",
      direct: "正在通过后台连接接收通知" }
    : { title: "Background notification connection", auto: "Automatic", on: "Always on", off: "Off",
      description: "Automatic connects to your paired computer in mainland China or when Google push is unavailable. You can stop it from the ongoing notification. This may use more battery.",
      direct: "Receiving notifications over the background connection" };
  const readingLabelStyle = colors.canvas
    ? { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 4, alignSelf: "flex-start" as const }
    : undefined;
  const t = (key: MobileMessageKey, variables?: Readonly<Record<string, string | number>>): string =>
    mobileMessage(locale.effectiveLocale, key, variables);
  const resolvedAppVersion = appVersion || Constants.expoConfig?.version || t("common.unknown");
  const [editor, setEditor] = useState<{ readonly ownerKey: string; readonly original: string; readonly draft: string }>();
  const [savingName, setSavingName] = useState(false);
  const [renameUnknown, setRenameUnknown] = useState<"rename" | "reset">();
  const [localError, setLocalError] = useState("");
  const [notice, setNotice] = useState("");
  const [developerOpen, setDeveloperOpen] = useState(false);
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [speakerOpen, setSpeakerOpen] = useState(false);
  const voiceServiceDraft = useRef<MobileVoiceServiceDraft | undefined>(undefined);
  const [readOnlyOpen, setReadOnlyOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [piReleasesOpen, setPiReleasesOpen] = useState(false);
  const [memoryOwner, setMemoryOwner] = useState<string>();
  const memoryApi = foreground && current && state.taskSource?.kind !== "joined" && state.status === "connected"
    ? client.savedMemoryApi?.() : undefined;
  useEffect(() => {
    if (memoryOwner && memoryApi?.ownerKey !== memoryOwner) setMemoryOwner(undefined);
  }, [memoryApi?.ownerKey, memoryOwner]);
  const [importOwner, setImportOwner] = useState<{ readonly ownerKey: string; readonly deviceOwnerKey: string }>();
  const lastImportApi = useRef<NonNullable<ReturnType<NonNullable<MobileSettingsClient["externalSessionImportApi"]>>>>(undefined);
  const liveImportApi = foreground && current && state.taskSource?.kind !== "joined" && state.status === "connected"
    ? client.externalSessionImportApi?.() : undefined;
  if (liveImportApi) lastImportApi.current = liveImportApi;
  const importSameOwner = importOwner !== undefined
    && foreground
    && current !== undefined
    && current.ownerKey === importOwner.deviceOwnerKey
    && state.taskSource?.kind !== "joined"
    && (state.status === "connected" || state.status === "connecting");
  const activeImportApi = importOwner && importSameOwner
    ? (liveImportApi && liveImportApi.ownerKey === importOwner.ownerKey
      ? liveImportApi
      : lastImportApi.current?.ownerKey === importOwner.ownerKey ? lastImportApi.current : undefined)
    : undefined;
  const liveImportOwnerKey = liveImportApi?.ownerKey;
  useEffect(() => {
    if (!importOwner) return;
    if (!importSameOwner || (liveImportOwnerKey !== undefined && liveImportOwnerKey !== importOwner.ownerKey)) {
      setImportOwner(undefined);
    }
  }, [importOwner, importSameOwner, liveImportOwnerKey]);
  const usageLabels = usageCopy(locale.effectiveLocale);
  const saveGeneration = useRef(0);
  const unknownReceiptSeen = useRef(false);
  const currentOwnerKey = current?.ownerKey;
  const currentOwnerKeyRef = useRef(currentOwnerKey);
  currentOwnerKeyRef.current = currentOwnerKey;
  const pendingRename = current === undefined ? undefined : state.pending.find(
    (item) => item.kind === "device-rename" && item.targetDeviceId === current.device.deviceId
  );
  const online = foreground && state.status === "connected";
  const canRename = current !== undefined && (current.device.version?.revision?.value ?? 0n) > 0n
    && online && !state.busy && !savingName
    && !renameUnknown && pendingRename === undefined;

  useEffect(() => () => { saveGeneration.current += 1; }, []);

  useEffect(() => {
    if (!editor || editor.ownerKey === currentOwnerKey) return;
    saveGeneration.current += 1;
    setSavingName(false);
    setRenameUnknown(undefined);
    unknownReceiptSeen.current = false;
    setEditor(undefined);
    setLocalError(t("settings.rename.ownerChanged"));
  }, [currentOwnerKey, editor, locale.effectiveLocale]);

  useEffect(() => {
    if (!renameUnknown || !editor) return;
    if (pendingRename) {
      unknownReceiptSeen.current = true;
      return;
    }
    if (!unknownReceiptSeen.current || !current || current.ownerKey !== editor.ownerKey) return;
    setRenameUnknown(undefined);
    unknownReceiptSeen.current = false;
    if (renameUnknown === "reset" && current.device.manualDisplayName === undefined
      && current.device.defaultDisplayName.trim() && current.device.displayName === current.device.defaultDisplayName) {
      setEditor({ ...editor, original: current.device.displayName, draft: current.device.displayName });
      setLocalError("");
      setNotice(t("settings.rename.restored"));
    } else if (renameUnknown === "rename" && current.device.manualDisplayName === editor.draft.trim()
      && current.device.displayName === editor.draft.trim()) {
      setEditor(undefined);
      setLocalError("");
      setNotice(t("settings.rename.saved"));
    }
  }, [current, editor, locale.effectiveLocale, pendingRename, renameUnknown]);

  const discardEditor = (): void => {
    if (savingName) return;
    setEditor(undefined);
    setLocalError("");
  };

  const requestCloseEditor = (): void => {
    if (!editor || savingName) return;
    if (editor.draft === editor.original) {
      discardEditor();
      return;
    }
    Alert.alert(
      t("settings.rename.discardTitle"),
      t("settings.rename.discardBody"),
      [
        { text: t("settings.rename.keepEditing"), style: "cancel" },
        { text: t("settings.rename.discard"), style: "destructive", onPress: discardEditor }
      ]
    );
  };

  useEffect(() => {
    if (!editor && !developerOpen) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (editor) requestCloseEditor();
      else setDeveloperOpen(false);
      return true;
    });
    return () => subscription.remove();
  }, [editor, developerOpen, savingName, locale.effectiveLocale]);

  const saveName = async (): Promise<void> => {
    if (!editor || !current || editor.ownerKey !== current.ownerKey || !canRename) return;
    const value = editor.draft.trim();
    if (!validMobileDeviceName(value)) {
      setLocalError(t("settings.rename.invalid"));
      return;
    }
    const generation = ++saveGeneration.current;
    const ownerKey = editor.ownerKey;
    setSavingName(true);
    setLocalError("");
    setNotice("");
    try {
      const confirmed = await client.renameCurrentDevice(current.device.deviceId, value);
      if (saveGeneration.current !== generation || currentOwnerKeyRef.current !== ownerKey) return;
      if (!confirmed) {
        setRenameUnknown("rename");
        unknownReceiptSeen.current = pendingRename !== undefined;
        setLocalError(t("settings.rename.unknown"));
        return;
      }
      setRenameUnknown(undefined);
      unknownReceiptSeen.current = false;
      setEditor(undefined);
      setNotice(t("settings.rename.saved"));
    } catch (error) {
      if (saveGeneration.current === generation) setLocalError(errorText(error, locale.effectiveLocale));
    } finally {
      if (saveGeneration.current === generation) setSavingName(false);
    }
  };

  const resetName = async (): Promise<void> => {
    if (!editor || !current || editor.ownerKey !== current.ownerKey || !canRename) return;
    const generation = ++saveGeneration.current;
    const ownerKey = editor.ownerKey;
    setSavingName(true);
    setLocalError("");
    setNotice("");
    try {
      const confirmed = await client.resetCurrentDevice(current.device.deviceId);
      if (saveGeneration.current !== generation || currentOwnerKeyRef.current !== ownerKey) return;
      if (!confirmed) {
        setRenameUnknown("reset");
        unknownReceiptSeen.current = pendingRename !== undefined;
        setLocalError(t("settings.rename.unknown"));
        return;
      }
      setRenameUnknown(undefined);
      unknownReceiptSeen.current = false;
      setEditor({ ...editor, original: confirmed.displayName, draft: confirmed.displayName });
      setNotice(t("settings.rename.restored"));
    } catch (error) {
      if (saveGeneration.current === generation) setLocalError(errorText(error, locale.effectiveLocale));
    } finally {
      if (saveGeneration.current === generation) setSavingName(false);
    }
  };

  const changeTheme = async (preference: MobileThemePreference): Promise<void> => {
    setLocalError("");
    try { await onThemeChange(preference); }
    catch { setLocalError(t("settings.theme.error")); }
  };

  const changeLocale = async (preference: MobileLocalePreference): Promise<void> => {
    setLocalError("");
    try { await onLocaleChange(preference); }
    catch { setLocalError(t("settings.language.error")); }
  };

  const runReceiptAction = async (action: () => Promise<void>): Promise<void> => {
    setLocalError("");
    try { await action(); }
    catch (error) { setLocalError(errorText(error, locale.effectiveLocale)); }
  };

  const runDiagnosticsAction = async (action: () => Promise<void>, success: string): Promise<void> => {
    setLocalError("");
    setNotice("");
    try {
      await action();
      setNotice(success);
    } catch {
      setLocalError(t("settings.diagnostics.error"));
    }
  };

  if (memoryApi && memoryOwner === memoryApi.ownerKey) {
    return <MobileSavedMemoryScreen key={memoryOwner} api={memoryApi} colors={colors} locale={locale.effectiveLocale}
      pending={state.pending.some(item => item.kind === "memory-settings")} onBack={() => setMemoryOwner(undefined)} />;
  }
  if (activeImportApi && importOwner) {
    return <MobileSessionImportSheet key={importOwner.ownerKey} api={activeImportApi} colors={colors} locale={locale.effectiveLocale}
      online={online} onBack={() => setImportOwner(undefined)}
      onOpenSession={props.onOpenSession}
      onRefresh={() => client.refresh?.()} />;
  }
  if (accountsOpen && client.readProviderShares && state.taskSource?.kind !== "joined") {
    const profiles = state.saved.filter(row => row.profileId && !["missing", "unreadable", "unavailable", "identity-conflict"].includes(row.credentialState)
      && !(row.profileId === state.activeProfileId && state.status === "revoked")
      && state.saved.filter(other => other.profileId === row.profileId).length === 1);
    const scope = JSON.stringify([foreground, state.status, state.activeProfileId, state.owner?.generation.toString(),
      current?.ownerKey, profiles.map(usageRoute)]);
    return <MobileProviderSharingSettings key={scope} profiles={foreground ? profiles : []} client={client} colors={colors}
      zh={locale.effectiveLocale === "zh-CN"} onBack={() => setAccountsOpen(false)} />;
  }
  if (usageOpen && client.readComputerUsage && state.taskSource?.kind !== "joined") {
    const scope = JSON.stringify([foreground, state.status, state.activeProfileId, state.owner?.generation.toString(),
      current?.ownerKey, current?.profile.entryId, current?.device.version?.revision?.value.toString()]);
    return <ComputerUsageSettings key={scope} client={client} state={state} foreground={foreground} colors={colors}
      language={locale.effectiveLocale} onBack={() => setUsageOpen(false)} />;
  }
  if (piReleasesOpen && client.readPiReleaseSettings && state.taskSource?.kind !== "joined") {
    const profiles = foreground ? state.saved.filter(row => row.profileId && !["missing", "unreadable", "unavailable", "identity-conflict"].includes(row.credentialState)
      && !(row.profileId === state.activeProfileId && state.status === "revoked")
      && state.saved.filter(other => other.profileId === row.profileId).length === 1) : [];
    const scope = JSON.stringify([foreground, state.activeProfileId, state.owner?.generation.toString(), current?.ownerKey, profiles.map(usageRoute)]);
    return <PiReleasesScreen key={scope} profiles={profiles} client={client} colors={colors}
      language={locale.effectiveLocale} onBack={() => setPiReleasesOpen(false)} />;
  }

  if (speakerOpen && current !== undefined) return <MobileSpeakerFilterScreen key={current.ownerKey} owner={current.profile.profileId}
    colors={colors} locale={locale.effectiveLocale} foreground={foreground} onBack={() => setSpeakerOpen(false)} />;

  if (readOnlyOpen) return <MobileVoiceDictionaryReadOnlyScreen colors={colors} locale={locale.effectiveLocale}
    foreground={foreground} controller={props.readOnlyDictionary} backLabel={t(voiceOpen ? "settings.voice.title" : "settings.title")}
    onBack={() => setReadOnlyOpen(false)} />;

  if (voiceOpen) return <MobileVoiceDictionaryScreen key={currentOwnerKey ?? "unavailable"}
    colors={colors} locale={locale.effectiveLocale}
    state={voiceDictionary} onBack={() => setVoiceOpen(false)} onRetry={onVoiceDictionaryRetry}
    serviceTransport={foreground ? props.voiceServiceTransport : undefined} serviceDraftCache={voiceServiceDraft}
    onSetRecognitionContext={props.onVoiceRecognitionContextChange}
    onReset={onVoiceDictionaryReset}
    onSetInstructions={onVoiceInstructionsChange} onSetAutoLearning={onVoiceAutoLearningChange}
    onReadOnlyDictionary={() => setReadOnlyOpen(true)} />;

  if (editor) {
    const editable = canRename && editor.ownerKey === currentOwnerKey;
    return <ScrollView contentContainerStyle={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}
      keyboardShouldPersistTaps="handled">
      <BackButton label={t("settings.title")} language={locale.effectiveLocale}
        disabled={savingName} onPress={requestCloseEditor} colors={colors} />
      <Text style={[styles.title, readingLabelStyle, { color: colors.ink }]}>{t("settings.rename.title")}</Text>
      <Text style={[styles.description, { color: colors.muted }]}>
        {t("settings.rename.description")}
      </Text>
      {!online && <Notice colors={colors} text={foreground
        ? t("settings.rename.reconnect")
        : t("settings.rename.foreground")} />}
      <View style={styles.field}>
        <Text style={[styles.caption, { color: colors.muted }]}>{t("settings.rename.title")}</Text>
        <TextInput accessibilityLabel={t("settings.rename.title")} value={editor.draft} editable={editable}
          onChangeText={(draft) => setEditor((value) => value ? { ...value, draft } : value)}
          maxLength={128} autoCorrect={false} placeholder={t("settings.rename.title")} placeholderTextColor={colors.muted}
          style={[styles.input, !editable && styles.disabled,
            { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]} />
      </View>
      <Text style={[styles.caption, { color: colors.muted }]}>{editor.draft.trim().length}/128</Text>
      {(localError || state.error) && <ErrorNotice colors={colors} text={localError || state.error || ""} />}
      {notice && <Notice colors={colors} text={notice} />}
      <View style={styles.actionRow}>
        <Button label={t("common.cancel")} colors={colors} disabled={savingName} onPress={requestCloseEditor} />
        <Button label={savingName ? t("settings.rename.saving") : t("settings.rename.save")} colors={colors}
          disabled={!editable || !validMobileDeviceName(editor.draft)
            || editor.draft.trim() === current?.device.manualDisplayName}
          onPress={() => void saveName()} />
        <Button label={t("settings.rename.restore")} colors={colors}
          disabled={!editable || current?.device.manualDisplayName === undefined}
          onPress={() => void resetName()} />
      </View>
    </ScrollView>;
  }

  return <ScrollView key={developerOpen ? "developer" : "settings"} testID={developerOpen ? undefined : "settings.main"}
    contentContainerStyle={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <BackButton label={developerOpen ? t("settings.title") : "Joko"} language={locale.effectiveLocale}
      onPress={developerOpen ? () => setDeveloperOpen(false) : onBack} colors={colors} />
    <Text style={[styles.title, readingLabelStyle, { color: colors.ink }]}>{t(developerOpen ? "settings.developer.title" : "settings.title")}</Text>
    {!developerOpen && <>
    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.appearance")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      {(["system", "light", "dark"] as const).map((preference) => <ThemeChoice key={preference}
        preference={preference} selected={theme.preference === preference} colors={colors} language={locale.effectiveLocale}
        disabled={theme.status === "loading" || theme.saving}
        onPress={() => void changeTheme(preference)} />)}
    </View>
    {theme.error && <ErrorNotice colors={colors} text={t("settings.theme.error")} />}
    <MobileAppIconSettings foreground={foreground} colors={colors} language={locale.effectiveLocale} />
    <MobileWallpaperSettings wallpaper={props.wallpaper} colors={colors} foreground={foreground} locale={locale.effectiveLocale} />

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.language")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      {(["system", ...MOBILE_UI_LOCALES] as const).map((preference) => <LanguageChoice key={preference}
        preference={preference} selected={locale.preference === preference} effective={locale.effectiveLocale}
        language={locale.effectiveLocale} colors={colors} disabled={locale.status === "loading" || locale.saving}
        onPress={() => void changeLocale(preference)} />)}
    </View>
    {locale.error && <ErrorNotice colors={colors} text={t("settings.language.error")} />}

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.voice.title")}</Text>
    <NavigationRow label={t("settings.voice.title")} description={t("settings.voice.navigation")}
      colors={colors} onPress={() => { setLocalError(""); setNotice(""); setVoiceOpen(true); }} />
    <NavigationRow label={t("settings.voiceReadonly.title")} description={t("settings.voiceReadonly.navigation")}
      colors={colors} onPress={() => { setLocalError(""); setNotice(""); setReadOnlyOpen(true); }} />
    {current !== undefined && <NavigationRow
      label={mobileSpeakerMessage(locale.effectiveLocale, "title")} description={mobileSpeakerMessage(locale.effectiveLocale, "navigation")}
      colors={colors} onPress={() => setSpeakerOpen(true)} />}
    <MobileHandheldSettingsSection colors={colors} locale={locale.effectiveLocale} foreground={foreground} />
    {memoryApi && <NavigationRow label={locale.effectiveLocale === "zh-CN" ? "记忆设置" : "Memory settings"}
      description={locale.effectiveLocale === "zh-CN" ? "管理此节点上的个人与项目记忆" : "Manage personal and project memories on this node"}
      colors={colors} onPress={() => setMemoryOwner(memoryApi.ownerKey)} />}
    {liveImportApi && current && <NavigationRow label={locale.effectiveLocale === "zh-CN" ? "导入其他 AI 工具历史" : "Import from other AI tools"}
      description={locale.effectiveLocale === "zh-CN" ? "跨项目扫描并批量导入 21 款编码工具的任务" : "Scan across projects and batch import tasks from 21 coding tools"}
      colors={colors} onPress={() => setImportOwner({ ownerKey: liveImportApi.ownerKey, deviceOwnerKey: current.ownerKey })} />}

    {props.onTaskSharing && <>
      <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.sharing.title")}</Text>
      <NavigationRow label={t("settings.sharing.title")} description={t("settings.sharing.description")}
        colors={colors} onPress={props.onTaskSharing} />
    </>}

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.currentNode")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <InformationRow label={t("common.name")} value={state.node?.displayName || t("common.unavailable")} colors={colors} />
      <InformationRow label={t("common.address")} value={state.origin || t("common.unavailable")} colors={colors} selectable />
      <InformationRow label={t("common.status")} value={connectionLabel(state.status, foreground, locale.effectiveLocale)} colors={colors} />
      <InformationRow label={t("settings.nodeVersion")} value={state.node?.version || t("common.unknown")} colors={colors} />
      <InformationRow label={t("common.apiVersion")} value={state.node?.apiVersion || t("common.unknown")} colors={colors} />
    </View>
    <NavigationRow label={t("settings.connectionSettings")} description={t("settings.connectionSettingsDescription")}
      colors={colors} onPress={onConnections} />
    {client.readComputerUsage && state.taskSource?.kind !== "joined" && <NavigationRow label={usageLabels.title}
      description={usageLabels.choose} colors={colors} onPress={() => setUsageOpen(true)} />}
    {client.readProviderShares && state.taskSource?.kind !== "joined" && <NavigationRow colors={colors}
      label={locale.effectiveLocale === "zh-CN" ? "账号共享" : "Account sharing"}
      description={locale.effectiveLocale === "zh-CN" ? "选择配对电脑，邀请、审批和管理成员" : "Choose a paired computer, invite people and review access"}
      onPress={() => setAccountsOpen(true)} />}
    {client.readPiReleaseSettings && state.taskSource?.kind !== "joined" && <NavigationRow colors={colors}
      label={locale.effectiveLocale === "zh-CN" ? "Pi 版本" : "Pi versions"}
      description={locale.effectiveLocale === "zh-CN" ? "在所选电脑上检查、安装或切换 Pi" : "Check, install, or switch Pi on a paired computer"}
      onPress={() => setPiReleasesOpen(true)} />}

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.thisPhone")}</Text>
    {current ? <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <InformationRow label={t("common.name")} value={current.device.displayName} colors={colors} />
      <InformationRow label={t("common.platform")} value={current.device.platform || platformLabel()} colors={colors} />
      <InformationRow label={t("settings.appVersion")} value={current.device.appVersion || t("common.unknown")} colors={colors} />
      <InformationRow label={t("settings.deviceId")} value={current.device.deviceId} colors={colors} selectable />
      <View style={styles.actionRow}>
        <Button label={t("settings.copyDeviceId")} colors={colors} onPress={() => {
          void Clipboard.setStringAsync(current.device.deviceId).then(() => setNotice(t("settings.deviceIdCopied")))
            .catch((error) => setLocalError(errorText(error, locale.effectiveLocale)));
        }} />
        <Button label={t("settings.renamePhone")} colors={colors} disabled={!canRename} onPress={() => {
          setLocalError("");
          setNotice("");
          setRenameUnknown(undefined);
          unknownReceiptSeen.current = false;
          setEditor({ ownerKey: current.ownerKey, original: current.device.displayName, draft: current.device.displayName });
        }} />
      </View>
    </View> : <Notice colors={colors}
      text={t("settings.deviceMismatch")} />}
    {!online && current && <Notice colors={colors} text={foreground
      ? t("settings.identityReconnect")
      : t("settings.identityBackground")} />}
    {current && online && client.serverAccess && <MobileServerAccessSettings key={`access:${current.ownerKey}`}
      getApi={() => client.serverAccess!()} colors={colors} locale={locale.effectiveLocale} />}
    {current && online && client.deviceAuthorizationOwner && <MobileDeviceAuthorizationSettings key={current.ownerKey}
      getApi={() => client.deviceAuthorizationOwner!()} colors={colors} locale={locale.effectiveLocale} route={current.profile} node={`${current.profile.displayName} · ${current.profile.origin}`} />}
    {current && client.authorizeNewDevice && client.cancelDevicePairing && <MobileDevicePairingInvitation
      client={{ authorizeNewDevice: client.authorizeNewDevice.bind(client), cancelDevicePairing: client.cancelDevicePairing.bind(client) }}
      owner={current.ownerKey} colors={colors} locale={locale.effectiveLocale} iroh={current.profile.transportKind === 'iroh'} />}
    <NavigationRow label={t("settings.allDevices")} description={t("settings.allDevicesDescription")}
      colors={colors} onPress={onDevices} />

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.notifications.title")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.description, { color: colors.ink }]}>{t("settings.notifications.description")}</Text>
      <View style={styles.toggleRow}>
        <View style={styles.fill}>
          <Text style={[styles.label, { color: colors.ink }]}>{t("settings.notifications.toggle")}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{push.direct && push.status === "registered" ? backgroundCopy.direct : t(pushStatusMessage(push))}</Text>
        </View>
        <Switch accessibilityLabel={t("settings.notifications.toggle")} value={push.enabled}
          disabled={push.status === "loading" || push.status === "unsupported-platform" || push.saving}
          trackColor={{ false: colors.border, true: colors.accent }} thumbColor={colors.surface}
          onValueChange={(value) => {
            setLocalError("");
            setNotice("");
            void onPushEnabledChange(value).catch(() => setLocalError(t("settings.notifications.error")));
          }} />
      </View>
      {push.backgroundMode && <View accessibilityRole="radiogroup" accessibilityLabel={backgroundCopy.title}>
        <Text style={[styles.label, { color: colors.ink }]}>{backgroundCopy.title}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{backgroundCopy.description}</Text>
        {(["auto", "on", "off"] as const).map(mode => {
          const selected = mode === push.backgroundMode;
          const disabled = push.saving || push.status === "loading";
          const label = backgroundCopy[mode];
          return <Pressable key={mode} testID={"settings.notifications." + mode} accessibilityRole="radio" accessibilityLabel={label} disabled={disabled}
            accessibilityState={{ selected, disabled }} style={[styles.choice, disabled && styles.disabled]}
            onPress={() => {
              setLocalError("");
              void onPushBackgroundModeChange(mode).catch(() => setLocalError(t("settings.notifications.error")));
            }}>
            <View style={[styles.radio, { borderColor: selected ? colors.accent : colors.border }]}>
              {selected && <View style={[styles.radioDot, { backgroundColor: colors.accent }]} />}
            </View>
            <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
          </Pressable>;
        })}
      </View>}
      {push.status !== "unsupported-platform" && (!push.backgroundMode || push.direct) && <View style={styles.toggleRow}>
        <View style={styles.fill}>
          <Text style={[styles.label, { color: colors.ink }]}>{t("settings.notifications.preview")}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{t("settings.notifications.previewDescription")}</Text>
        </View>
        <Switch accessibilityLabel={t("settings.notifications.preview")} value={push.previewEnabled === true}
          disabled={!push.enabled || push.status === "loading" || push.saving}
          trackColor={{ false: colors.border, true: colors.accent }} thumbColor={colors.surface}
          onValueChange={(value) => {
            setLocalError("");
            setNotice("");
            void onPushPreviewEnabledChange(value).catch(() => setLocalError(t("settings.notifications.error")));
          }} />
      </View>}
      {push.status !== "unsupported-platform" && <View style={styles.toggleRow}>
        <View style={styles.fill}>
          <Text style={[styles.label, { color: colors.ink }]}>{groupPreviewCopy(locale.effectiveLocale).label}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{groupPreviewCopy(locale.effectiveLocale).detail}</Text>
        </View>
        <Switch accessibilityLabel={groupPreviewCopy(locale.effectiveLocale).label} value={push.groupPreviewEnabled === true}
          disabled={!push.enabled || push.status === "loading" || push.saving}
          trackColor={{ false: colors.border, true: colors.accent }} thumbColor={colors.surface}
          onValueChange={(value) => {
            setLocalError("");
            setNotice("");
            void onPushPreviewEnabledChange(value, "group").catch(() => setLocalError(t("settings.notifications.error")));
          }} />
      </View>}
      {push.error && <ErrorNotice colors={colors} text={t(push.error === "retirement"
        ? "settings.notifications.retirement" : "settings.notifications.error")} />}
    </View>

    {pendingRename && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.warning, { color: colors.negative }]}>
        {pendingRename.state === "unknown" ? t("settings.receipt.unknown") : t("settings.receipt.awaiting")}
        {` · ${pendingRename.operationId}`}
      </Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{t("settings.receipt.noReplay")}</Text>
      <View style={styles.actionRow}>
        <Button label={t("settings.receipt.check")} colors={colors} disabled={!online || state.busy}
          onPress={() => void runReceiptAction(() => client.reconcile())} />
        {pendingRename.state === "unknown" && <Button label={t("settings.receipt.verify")} colors={colors}
          disabled={!online || state.busy} onPress={() => Alert.alert(
            t("settings.receipt.clearTitle"),
            t("settings.receipt.clearBody"),
            [
              { text: t("settings.receipt.keepChecking"), style: "cancel" },
              { text: t("settings.receipt.verify"), onPress: () => void runReceiptAction(
                () => client.dismissUnconfirmed(pendingRename.operationId)
              ) }
            ]
          )} />}
      </View>
    </View>}

    <MobileUpdateSettingsSection colors={colors} locale={locale.effectiveLocale}
      state={updates} actions={updateActions} />

    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("common.about")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <InformationRow label={t("settings.jokoApp")} value={resolvedAppVersion} colors={colors} />
      <InformationRow label={t("common.platform")} value={platformLabel()} colors={colors} />
      <InformationRow label={t("common.node")} value={state.node?.version || t("common.unknown")} colors={colors} />
      <InformationRow label={t("common.api")} value={state.node?.apiVersion || t("common.unknown")} colors={colors} />
    </View>
    <NavigationRow label={t("settings.developer.title")} description={t("settings.developer.description")}
      colors={colors} onPress={() => { setLocalError(""); setNotice(""); setDeveloperOpen(true); }} />
    </>}
    {developerOpen && <>
    <Text style={[styles.caption, readingLabelStyle, { color: colors.muted }]}>{t("settings.developer.description")}</Text>
    <Text style={[styles.section, readingLabelStyle, { color: colors.muted }]}>{t("settings.diagnostics")}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={t("settings.diagnostics.local")}
      accessibilityState={{ expanded: diagnosticsExpanded }}
      onPress={() => setDiagnosticsExpanded((value) => !value)}
      style={[styles.navigationRow, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={styles.fill}>
        <Text style={[styles.label, { color: colors.ink }]}>{t("settings.diagnostics.local")}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>
          {diagnostics.enabled ? t("settings.diagnostics.on", { count: diagnostics.eventCount }) : t("settings.diagnostics.off")}
        </Text>
      </View>
      <Text style={[styles.chevron, { color: colors.muted }]}>{diagnosticsExpanded ? "⌃" : "⌄"}</Text>
    </Pressable>
    {diagnosticsExpanded && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.description, { color: colors.ink }]}>{t("settings.diagnostics.recordingTitle")}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>
        {t("settings.diagnostics.privacy")}
      </Text>
      <View style={styles.toggleRow}>
        <View style={styles.fill}>
          <Text style={[styles.label, { color: colors.ink }]}>{t("settings.diagnostics.record")}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>
            {diagnostics.status === "loading" ? t("settings.diagnostics.loading")
              : diagnostics.enabled ? t("settings.diagnostics.recording") : t("settings.diagnostics.notRecording")}
          </Text>
        </View>
        <Switch accessibilityLabel={t("settings.diagnostics.record")} value={diagnostics.enabled}
          disabled={diagnostics.status === "loading" || diagnostics.saving || diagnostics.exporting}
          trackColor={{ false: colors.border, true: colors.accent }} thumbColor={colors.surface}
          onValueChange={(value) => void runDiagnosticsAction(
            () => onDiagnosticsEnabledChange(value),
            value ? t("settings.diagnostics.enabled") : t("settings.diagnostics.disabled")
          )} />
      </View>
      <InformationRow label={t("settings.diagnostics.retained")}
        value={t("settings.diagnostics.retainedValue", { count: diagnostics.eventCount })} colors={colors} />
      <InformationRow label={t("settings.diagnostics.retention")} value={t("settings.diagnostics.retentionValue")} colors={colors} />
      <View style={styles.actionRow}>
        <Button label={diagnostics.exporting ? t("settings.diagnostics.exporting") : t("settings.diagnostics.export")} colors={colors}
          disabled={diagnostics.status === "loading" || diagnostics.saving || diagnostics.exporting}
          onPress={() => void runDiagnosticsAction(onDiagnosticsExport, t("settings.diagnostics.exported"))} />
        <Button label={t("settings.diagnostics.clear")} colors={colors}
          disabled={diagnostics.status === "loading" || diagnostics.saving || diagnostics.exporting
            || diagnostics.eventCount === 0 && diagnostics.status === "ready"}
          onPress={() => Alert.alert(
            t("settings.diagnostics.clearTitle"),
            t("settings.diagnostics.clearBody"),
            [
              { text: t("common.cancel"), style: "cancel" },
              { text: t("common.clear"), style: "destructive", onPress: () => void runDiagnosticsAction(
                onDiagnosticsClear,
                t("settings.diagnostics.cleared")
              ) }
            ]
          )} />
      </View>
      {diagnostics.error && <ErrorNotice colors={colors} text={t("settings.diagnostics.error")} />}
    </View>}
    </>}
    {notice && <Text accessibilityLiveRegion="polite" style={[styles.noticeText, { color: colors.ink,
      backgroundColor: colors.brandBackground, borderColor: colors.accent }]}>{notice}</Text>}
    {(localError || state.error) && <ErrorNotice colors={colors} text={localError || state.error || ""} />}
  </ScrollView>;
}

function pushStatusMessage(state: MobilePushControllerState): MobileMessageKey {
  if (state.status === "loading") return "settings.notifications.loading";
  if (state.status === "disabled") return "settings.notifications.disabled";
  if (state.status === "waiting") return "settings.notifications.waiting";
  if (state.status === "syncing") return "settings.notifications.syncing";
  if (state.status === "registered") return "settings.notifications.registered";
  if (state.status === "permission-denied") return "settings.notifications.permissionDenied";
  if (state.status === "unsupported-platform") return "settings.notifications.unsupportedPlatform";
  if (state.status === "unsupported-node") return "settings.notifications.unsupportedNode";
  return state.error === "retirement" ? "settings.notifications.retirement" : "settings.notifications.error";
}

function ThemeChoice({ preference, selected, disabled, colors, language, onPress }: {
  readonly preference: MobileThemePreference;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly colors: MobileSettingsColors;
  readonly language: MobileSupportedLocale;
  readonly onPress: () => void;
}) {
  const t = (key: MobileMessageKey, variables?: Readonly<Record<string, string | number>>): string =>
    mobileMessage(language, key, variables);
  const label = t(preference === "system" ? "settings.theme.system"
    : preference === "light" ? "settings.theme.light" : "settings.theme.dark");
  const description = t(preference === "system" ? "settings.theme.systemDescription"
    : preference === "light" ? "settings.theme.lightDescription" : "settings.theme.darkDescription");
  return <Pressable accessibilityRole="radio" accessibilityLabel={t("settings.theme.accessibility", { label })}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={[styles.choice, disabled && styles.disabled]}>
    <View style={[styles.radio, { borderColor: selected ? colors.accent : colors.border }]}>
      {selected && <View style={[styles.radioDot, { backgroundColor: colors.accent }]} />}
    </View>
    <View style={styles.fill}>
      <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{description}</Text>
    </View>
  </Pressable>;
}

function LanguageChoice({ preference, selected, effective, disabled, colors, language, onPress }: {
  readonly preference: MobileLocalePreference;
  readonly selected: boolean;
  readonly effective: MobileLocalePreferenceState["effectiveLocale"];
  readonly disabled: boolean;
  readonly colors: MobileSettingsColors;
  readonly language: MobileSupportedLocale;
  readonly onPress: () => void;
}) {
  const t = (key: MobileMessageKey, variables?: Readonly<Record<string, string | number>>): string =>
    mobileMessage(language, key, variables);
  const label = mobileLocaleLabel(language, preference);
  const description = preference === "system"
    ? t("settings.language.systemDescription", { language: mobileLocaleLabel(language, effective) })
    : t("settings.language.explicitDescription", { language: label });
  return <Pressable accessibilityRole="radio" accessibilityLabel={label}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={[styles.choice, disabled && styles.disabled]}>
    <View style={[styles.radio, { borderColor: selected ? colors.accent : colors.border }]}>
      {selected && <View style={[styles.radioDot, { backgroundColor: colors.accent }]} />}
    </View>
    <View style={styles.fill}>
      <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{description}</Text>
    </View>
  </Pressable>;
}

function mobileLocaleLabel(language: MobileSupportedLocale, locale: MobileLocalePreference): string {
  return mobileMessage(language, `settings.language.${locale}`);
}

function usageCopy(locale: MobileSupportedLocale) {
  return locale === "zh-CN" ? {
    title: "用量与配额", choose: "选择已配对的电脑查看今日用量，不会切换当前连接。",
    automatic: "自动选择电脑", automaticHint: "比较已配对电脑近七天的用量和可用账户。常用电脑离线时，临时显示其他电脑。", away: "暂时代替",
    widgets: "用量与配额小组件", widgetCurrent: "跟随当前连接", widgetAuto: "允许小组件在这些电脑中自动选择", widgetPin: "小组件只使用这台电脑",
    widgetReset: "改为跟随当前连接", widgetNote: "小组件刷新时可读取已选电脑的当日用量和账户额度，并显示电脑名。自动选择会比较近七天用量。", widgetError: "无法保存小组件来源，请核对连接后重试。",
    all: "所有已配对电脑", singleLedger: "Token 只显示一台电脑最新的当日快照，不跨电脑相加。", offline: "电脑离线或暂时无法访问。",
    empty: "没有可用的配对电脑。", loading: "正在核对这台电脑的用量…", failed: "无法核实用量。请检查电脑是否在线且仍已配对。",
    source: "统计来源", tokens: "今日 Token", quota: "账户额度", unavailable: "暂无可用数据", partial: "部分账户额度暂不可用。",
    sharedQuota: "共享额度", unlimited: "不限额",
    byModel: "今日各模型用量", otherModels: "其他模型",
    cancel: "取消读取", retry: "重试", refresh: "快照已过期，请重新读取。"
  } : {
    title: "Usage and quotas", choose: "Choose paired computers to see today’s usage without switching your connection.",
    automatic: "Choose automatically", automaticHint: "Compare the last seven days of usage and available accounts across paired computers. If your usual computer is offline, show another one temporarily.", away: "Standing in for",
    widgets: "Usage and quota widgets", widgetCurrent: "Current connection", widgetAuto: "Let widgets choose among these computers", widgetPin: "Use only this computer for widgets",
    widgetReset: "Use current connection", widgetNote: "Widgets can refresh today’s usage and account limits on the selected computers and show the computer name. Automatic selection compares the last seven days.", widgetError: "Couldn’t save the widget source. Check your connection and retry.",
    all: "All paired computers", singleLedger: "Tokens come from one computer’s latest snapshot for today, not a sum.", offline: "Offline or unreachable.",
    empty: "No paired computers available.", loading: "Checking usage on this computer…", failed: "Couldn’t verify usage. Check that the computer is online and still paired.",
    source: "Source", tokens: "Today’s tokens", quota: "Account limits", unavailable: "Unavailable", partial: "Some account limits are unavailable.",
    sharedQuota: "Shared quota", unlimited: "Unlimited",
    byModel: "Today’s tokens by model", otherModels: "Other models",
    cancel: "Cancel read", retry: "Retry", refresh: "Snapshot expired. Read usage again."
  };
}

function usageRoute(profile: SavedMobileConnection) {
  return JSON.stringify([profile.profileId, profile.origin, profile.serverId, profile.connectionId, profile.deviceId,
    profile.entryId, profile.endpointPublicKey, profile.transportKind ?? "https", profile.credentialState]);
}

function ComputerUsageSettings({ client, state, foreground, colors, language, onBack }: {
  readonly client: MobileSettingsClient; readonly state: MobileState; readonly foreground: boolean;
  readonly colors: MobileSettingsColors; readonly language: MobileSupportedLocale; readonly onBack: () => void;
}) {
  type Result = Awaited<ReturnType<MobileClient["readComputerUsage"]>>;
  const copy = usageCopy(language);
  type Automatic = { previous?: UsageChoice };
  type Read = { client: MobileSettingsClient; route: string; all: boolean; automatic?: Automatic; controller: AbortController;
    result?: Result; error?: "failed" | "refresh" | "offline" };
  const controllers = useRef<AbortController[]>([]);
  const running = useRef(new Map<AbortController, string>());
  const started = useRef(new WeakSet<AbortController>());
  const remembered = useRef(new WeakMap<Automatic, UsageChoice>());
  const [widgetSave, setWidgetSave] = useState<{ client: MobileSettingsClient; owner: string; failed: boolean }>();
  const [reads, setReads] = useState<Read[]>([]);
  // Keep only host decisions for this foreground owner. Expiring or replacing
  // a computer's receipt must never make an older grant visible again.
  const [access, setAccess] = useState<{ client: MobileSettingsClient; decisions: MobileQuotaAccess }>();
  const profiles = state.saved.filter(row => row.profileId && !["missing", "unreadable", "identity-conflict", "unavailable"].includes(row.credentialState)
    && state.saved.filter(candidate => candidate.profileId === row.profileId).length === 1);
  const routes = new Map(profiles.map(profile => [usageRoute(profile), profile]));
  const now = Date.now();
  // Never paint a retired receipt while waiting for effect cleanup.
  const visible = reads.flatMap(read => {
    const profile = routes.get(read.route);
    if (!foreground || !profile || read.client !== client || read.controller.signal.aborted) return [];
    const result = read.result && read.result.expiresAt > now ? read.result : undefined;
    if (result && !result.isCurrent()) return [];
    return [{ read, profile, result }];
  });
  const automatic = visible[0]?.read.automatic;
  const waiting = automatic && visible.some(row => !row.read.result && !row.read.error);
  const selection = automatic && !waiting ? chooseUsageComputer(readUsageChoice(remembered.current.get(automatic) ?? automatic.previous, profiles),
    visible.flatMap(({ profile, result }) => result && (result.tokenCard || result.quotas.length || result.sharedQuota?.snapshot.shared?.length)
      ? [{ key: usageComputerKey(profile), receivedAt: result.receivedAt, tokens: result.weekTokens, accounts: result.quotas.length }] : []), now) : undefined;
  const usual = profiles.find(profile => usageComputerKey(profile) === selection?.choice.key);
  const displayed = automatic ? visible.filter(row => usageComputerKey(row.profile) === selection?.shown.key) : visible;
  useEffect(() => {
    if (!automatic || !selection || remembered.current.has(automatic)) return;
    remembered.current.set(automatic, selection.choice);
    client.rememberUsageChoice?.(selection.choice);
  }, [automatic, client, selection]);
  const widgetOwner = profiles.find(row => row.profileId === state.activeProfileId);
  const scope = usageWidgetScope(state);
  const widgetReady = foreground && client.setWidgetUsage && state.status === "connected" && widgetOwner;
  const widgetRequest = widgetOwner && widgetSave?.client === client && widgetSave.owner === widgetComputer(widgetOwner) ? widgetSave : undefined;
  const saveWidget = (preference?: WidgetUsagePreference) => {
    if (!widgetReady || !client.setWidgetUsage || widgetRequest && !widgetRequest.failed) return;
    const pending = { client, owner: widgetComputer(widgetReady), failed: false };
    setWidgetSave(pending);
    void client.setWidgetUsage(preference).then(
      () => setWidgetSave(value => value === pending ? undefined : value),
      () => setWidgetSave(value => value === pending ? { ...value, failed: true } : value)
    );
  };
  const tokenCard = mobileUsageTokenCard(displayed.map(row => row.result?.tokenCard), now);
  const tokenSource = displayed.find(row => row.result && row.profile.profileId === tokenCard?.profileId);
  const shareReceipts = displayed.flatMap(({ result }) => result?.sharedQuota ? [result.sharedQuota] : []);
  const { quotas: sharedQuotas } = mobileComputerUsage(shareReceipts.map(row => row.computer),
    new Map(shareReceipts.map(row => [row.computer.profileId, row.snapshot])), now, undefined,
    access?.client === client ? access.decisions : undefined);
  const tokens = <>
    <InformationRow label={copy.tokens} value={tokenCard
      ? tokenCard.totalTokens.toString() + " · " + tokenCard.day + " UTC" : copy.unavailable} colors={colors} />
    {tokenCard?.modelBreakdown && tokenCard.totalTokens > 0n && <>
      <Text accessibilityRole="header" style={[styles.label, { color: colors.ink }]}>{copy.byModel}</Text>
      {tokenCard.modelBreakdown.map(({ model, totalTokens }) => {
        const percent = (totalTokens * 100n + tokenCard.totalTokens / 2n) / tokenCard.totalTokens;
        const label = percent === 0n ? "<1%" : percent === 100n && totalTokens < tokenCard.totalTokens ? ">99%" : percent.toString() + "%";
        return <InformationRow key={model ? JSON.stringify([model.backendId, model.providerId, model.modelId]) : "other"}
          label={label} value={(model?.modelId ?? copy.otherModels) + " · " + totalTokens.toString()
            + (model ? "\n" + model.backendId + " · " + model.providerId : "")} colors={colors} />;
      })}
    </>}
  </>;

  // Only redraw the visible windows and credits. Their deadlines do not retire a computer's ledger.
  const [quotaTick, redrawQuota] = useState(0);
  let nextQuotaChange = Infinity;
  for (const { result } of visible) {
    if (!result) continue;
    const consider = (at?: number) => {
      if (at !== undefined && at > now && at < result.expiresAt) nextQuotaChange = Math.min(nextQuotaChange, at);
    };
    const sharedAccounts = sharedQuotas.filter(row => row.profileId === result.profileId).flatMap(row => row.accounts);
    for (const { usage } of [...result.quotas, ...sharedAccounts]) {
      for (const window of mobileAccountUsageWindows(usage, undefined, now)) consider(window.resetAt);
      const credits = usage?.resetCredits;
      if (credits && Number.isInteger(credits.availableCount) && credits.availableCount >= 0) consider(mobileUsageTimestamp(credits.earliestExpiryAt));
    }
  }
  useEffect(() => {
    if (!Number.isFinite(nextQuotaChange)) return;
    const timer = setTimeout(() => redrawQuota(tick => tick + 1), Math.max(1, nextQuotaChange - Date.now()));
    return () => clearTimeout(timer);
  }, [nextQuotaChange, quotaTick]); // Re-arm if a native timer fired before the wall-clock boundary.

  // Cancellation retires the receipt, not its transport slot. Only its own finally releases that origin.
  const stop = () => { for (const controller of controllers.current) controller.abort(); controllers.current = []; };
  useEffect(() => stop, [client]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { onBack(); return true; });
    return () => subscription.remove();
  }, [onBack]);

  // A click freezes route identities. Roster changes may retire rows, never enqueue replacements.
  const load = (selected: readonly SavedMobileConnection[], all: boolean, automatic?: Automatic) => {
    if (!foreground || !client.readComputerUsage) return;
    stop();
    setReads(selected.map(profile => {
      const controller = new AbortController();
      controllers.current.push(controller);
      return { client, route: usageRoute(profile), all, automatic, controller };
    }));
  };
  const cancel = (read: Read) => {
    read.controller.abort();
    setReads(previous => previous.filter(row => row.controller !== read.controller));
  };
  const retryUsage = (read: Read) => {
    if (!foreground || read.controller.signal.aborted || !controllers.current.includes(read.controller)) return;
    if (read.automatic) {
      load(visible.map(row => row.profile), false, { previous: remembered.current.get(read.automatic) ?? read.automatic.previous });
      return;
    }
    // Keep successful receipts and in-flight reads on other computers intact.
    read.controller.abort();
    const controller = new AbortController();
    controllers.current = controllers.current.map(item => item === read.controller ? controller : item);
    setReads(previous => previous.map(row => row.controller === read.controller
      ? { client, route: read.route, all: read.all, controller } : row));
  };

  useEffect(() => {
    for (const read of reads) if (!visible.some(row => row.read === read)) read.controller.abort();
    if (visible.length !== reads.length) setReads(previous => previous.filter(row => !row.controller.signal.aborted));
    const pending = visible.filter(({ read }) => !read.result && !read.error && !read.controller.signal.aborted);
    const busy = new Set(running.current.values());
    for (const { read, profile } of pending) {
      if (busy.size >= 2) break;
      if (busy.has(profile.origin) || started.current.has(read.controller)) continue;
      started.current.add(read.controller);
      busy.add(profile.origin);
      running.current.set(read.controller, profile.origin);
      const signal = read.controller.signal;
      const finish = (patch: Partial<Read>) => {
        if (!signal.aborted) setReads(previous => previous.map(row => row.controller === read.controller ? { ...row, ...patch } : row));
      };
      void (async () => {
        try {
          const value = read.automatic ? await client.readComputerUsage!(profile.profileId, signal, "automatic")
            : await client.readComputerUsage!(profile.profileId, signal);
          if (signal.aborted) return;
          const received = Date.now();
          if (value.profileId !== profile.profileId || value.tokenCard && value.tokenCard.profileId !== profile.profileId
            || !value.isCurrent() || value.expiresAt <= received) throw new Error("Usage source changed.");
          if (value.sharedQuota) {
            const { computer, snapshot } = value.sharedQuota;
            if (computer.profileId !== profile.profileId || !computer.source?.key || computer.source.key !== snapshot.sourceKey) {
              throw new Error("Usage source changed.");
            }
            setAccess(previous => ({ client, decisions: mobileQuotaAccess([computer], new Map([[profile.profileId, snapshot]]),
              received, previous?.client === client ? previous.decisions : undefined) }));
          }
          finish({ result: value });
          // Successful receipts still depend on this signal. Retire only this row at its own deadline.
          const timeout = setTimeout(() => finish({ result: undefined, error: "refresh" }), value.expiresAt - Date.now());
          signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
        } catch (error) {
          finish({ error: profile.credentialState === "offline" || (error as { code?: number })?.code === Code.Unavailable
            || error instanceof Error && error.name === "TimeoutError" ? "offline" : "failed" });
        } finally {
          // A cancelled transport can finish late. Do not start a second request to its origin until it settles.
          if (running.current.delete(read.controller) && signal.aborted && controllers.current.some(item => !item.signal.aborted)) {
            setReads(previous => [...previous]);
          }
        }
      })();
    }
  }, [client, reads, visible]);

  return <ScrollView contentContainerStyle={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <BackButton label={mobileMessage(language, "settings.title")} language={language} onPress={onBack} colors={colors} />
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{copy.title}</Text>
      <Text style={[styles.description, { color: colors.muted }]}>{profiles.length ? copy.choose : copy.empty}</Text>
    </View>
    {widgetReady && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <InformationRow label={copy.widgets} colors={colors} value={state.widgetUsage === null ? copy.unavailable : !scope ? copy.widgetCurrent
        : !scope.profiles.length ? copy.unavailable : scope.preference.mode === "automatic" ? copy.automatic + " · " + scope.profiles.length
        : scope.profiles[0]!.displayName + " · " + scope.profiles[0]!.origin} />
      {(scope || state.widgetUsage === null) && <Button label={copy.widgetReset} onPress={() => saveWidget()}
        disabled={widgetRequest?.failed === false} colors={colors} />}
      {widgetRequest?.failed && <ErrorNotice text={copy.widgetError} colors={colors} />}
    </View>}
    {foreground && profiles.length > 1 && <NavigationRow colors={colors} label={copy.automatic} description={copy.automaticHint}
      onPress={() => load(profiles, false, { previous: client.usageChoice })} />}
    {foreground && profiles.length > 1 && <NavigationRow colors={colors} label={copy.all} description={copy.singleLedger}
      onPress={() => load(profiles, true)} />}
    {foreground && profiles.map(profile => <NavigationRow key={profile.profileId} colors={colors}
      label={profile.displayName + " · " + profile.origin}
      description={profile.serverId}
      onPress={() => load([profile], false)} />)}
    {visible[0]?.read.all && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.label, { color: colors.ink }]}>{copy.all}</Text>
      {tokens}
      {tokenCard && tokenSource?.result && <InformationRow label={copy.source} value={tokenSource.result.name + " · "
        + tokenSource.profile.origin + " · " + new Date(tokenCard.generatedAt).toLocaleString(language)} colors={colors} />}
      <Text style={[styles.caption, { color: colors.muted }]}>{copy.singleLedger}</Text>
    </View>}
    {automatic && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.label, { color: colors.ink }]}>{copy.automatic}</Text>
      {waiting ? <>
        <Notice text={copy.loading} colors={colors} />
        <Button label={copy.cancel} onPress={() => { stop(); setReads([]); }} colors={colors} />
      </> : !selection ? <>
        <ErrorNotice text={visible.some(row => row.read.error === "refresh" || row.read.result && !row.result)
          ? copy.refresh : visible.every(row => row.read.error === "offline") ? copy.offline : copy.failed} colors={colors} />
        <Button label={copy.retry} onPress={() => retryUsage(visible[0]!.read)} colors={colors} />
      </>
        : usual && selection.shown.key !== selection.choice.key && <InformationRow label={copy.away}
          value={usual.displayName + " · " + usual.origin} colors={colors} />}
    </View>}
    {displayed.map(({ read, profile, result }) => {
      const label = (result?.name || profile.displayName) + " · " + profile.origin;
      const shares = sharedQuotas.filter(row => row.profileId === profile.profileId);
      return <View key={read.route} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <InformationRow label={copy.source} value={result ? label + " · " + new Date(result.receivedAt).toLocaleString(language) : label} colors={colors} />
        {!read.result && !read.error && <>
          <Notice text={copy.loading} colors={colors} />
          <Button label={copy.cancel} accessibilityLabel={read.all ? copy.cancel + " · " + label : copy.cancel}
            onPress={() => cancel(read)} colors={colors} />
        </>}
        {read.error && <ErrorNotice text={copy[read.error]} colors={colors} />}
        {read.result && !result && <ErrorNotice text={copy.refresh} colors={colors} />}
        {(read.error || read.result && !result) && <Button label={copy.retry}
          accessibilityLabel={read.all ? copy.retry + " · " + label : copy.retry}
          onPress={() => retryUsage(read)} colors={colors} />}
        {result && <>
          {!read.all && tokens}
          {!read.all && widgetReady && <>
            <Text style={[styles.caption, { color: colors.muted }]}>{copy.widgetNote}</Text>
            {automatic && visible.map(row => <Text style={[styles.caption, { color: colors.muted }]} key={row.read.route}>
              {row.profile.displayName + " · " + row.profile.origin}</Text>)}
            <Button label={automatic ? copy.widgetAuto : copy.widgetPin} colors={colors} disabled={widgetRequest?.failed === false}
              onPress={() => saveWidget({ owner: widgetComputer(widgetReady), mode: automatic ? "automatic" : "pinned",
                computers: visible.map(row => widgetComputer(row.profile)) })} />
          </>}
          {!result.quotas.length && !shares.length && <InformationRow label={copy.quota} value={copy.unavailable} colors={colors} />}
          {result.quotas.map(row => <MobileAccountUsageSummary key={JSON.stringify([profile.profileId, row.backendId, row.providerId])}
            capacity={row.usage?.providerId === row.providerId && !isProviderSharingBackendId(row.backendId) ? "settings" : undefined}
            snapshot={row.usage} providerName={row.name + " · " + row.backendId} now={now} colors={colors} locale={language} />)}
          {shares.map(row => {
            const name = (row.providerName ?? row.providerId) + " · " + copy.sharedQuota;
            return <Fragment key={JSON.stringify([row.backendId, row.providerId])}>
              {row.accounts.map((account, index) => account.usage
                ? <MobileAccountUsageSummary key={index} snapshot={account.usage} providerName={name} now={now} colors={colors} locale={language} />
                : <InformationRow key={index} label={name} value={account.state === "unlimited" ? copy.unlimited : copy.unavailable} colors={colors} />)}
            </Fragment>;
          })}
          {(result.partial || shares.some(row => row.partial)) && <Text style={{ color: colors.muted }}>{copy.partial}</Text>}
        </>}
      </View>;
    })}
  </ScrollView>;
}

function PiReleasesScreen({ client, profiles, colors, language, onBack }: {
  readonly client: MobileSettingsClient;
  readonly profiles: readonly SavedMobileConnection[];
  readonly colors: MobileSettingsColors;
  readonly language: MobileSupportedLocale;
  readonly onBack: () => void;
}) {
  const [route, setRoute] = useState<string>();
  const selected = profiles.find(row => usageRoute(row) === route);
  const back = () => { if (selected) setRoute(undefined); else onBack(); };
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { back(); return true; });
    return () => subscription.remove();
  });
  const zh = language === "zh-CN";
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <BackButton label={selected ? (zh ? "Pi 版本" : "Pi versions") : mobileMessage(language, "settings.title")} language={language} onPress={back} colors={colors} />
    <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{zh ? "Pi 版本" : "Pi versions"}</Text>
    {selected ? <PiReleaseForComputer key={usageRoute(selected)} profile={selected} client={client} colors={colors} zh={zh} />
      : profiles.map(profile => <NavigationRow key={profile.profileId} colors={colors} label={profile.displayName} description={profile.origin}
        onPress={() => setRoute(usageRoute(profile))} />)}
    {profiles.length === 0 && <Notice colors={colors} text={zh ? "当前没有可访问的配对电脑。" : "No paired computer is available."} />}
  </ScrollView>;
}

export function PiReleaseForComputer({ profile, client, colors, zh, targetDeviceId }: {
  readonly profile: SavedMobileConnection;
  readonly client: MobileSettingsClient;
  readonly colors: MobileSettingsColors;
  readonly zh: boolean;
  readonly targetDeviceId?: string;
}) {
  const [api, setApi] = useState<Awaited<ReturnType<MobileClient["readPiReleaseSettings"]>>>();
  const [state, setState] = useState<PiReleaseState>();
  const [version, setVersion] = useState("");
  const [confirm, setConfirm] = useState<{ version: string; revision: bigint }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadKey, reload] = useState(0);
  const owner = useRef<AbortController | undefined>(undefined);
  const pending = useRef(false);
  const text = (en: string, cn: string) => zh ? cn : en;

  useEffect(() => {
    const lifetime = new AbortController();
    owner.current = lifetime;
    setApi(undefined); setState(undefined); setConfirm(undefined); setError("");
    const request = targetDeviceId === undefined ? client.readPiReleaseSettings?.(profile.profileId, lifetime.signal)
      : client.readPiReleaseSettings?.(profile.profileId, lifetime.signal, targetDeviceId);
    void request?.then(result => {
      if (lifetime.signal.aborted || !result.isCurrent()) return;
      setApi(result);
      setState(result.state);
      setVersion(result.state.selectedVersion);
    }).catch(() => {
      if (!lifetime.signal.aborted) setError(zh ? "此电脑的 Pi 版本不可用。" : "Pi versions are unavailable on this computer.");
    });
    return () => lifetime.abort();
  }, [client, profile.profileId, targetDeviceId, loadKey, zh]);

  const run = async (label: string, effect: (signal: AbortSignal) => Promise<void>) => {
    const signal = owner.current?.signal;
    if (!signal || signal.aborted || !api?.isCurrent() || pending.current) return;
    pending.current = true;
    setBusy(true); setError("");
    try { await effect(signal); }
    catch { if (!signal.aborted) setError(label); }
    finally { pending.current = false; if (!signal.aborted) setBusy(false); }
  };
  const refresh = () => {
    if (!api?.isCurrent()) { reload(key => key + 1); return; }
    void run(text("Could not read the node’s Pi version.", "无法读取此节点的 Pi 版本。"), async signal => {
      const live = await api.refresh(signal);
      if (!signal.aborted) setState(live);
    });
  };
  const current = api?.isCurrent() ? state : undefined;
  const installing = current?.phase === PiReleasePhase.DOWNLOADING || current?.phase === PiReleasePhase.VERIFYING;
  const valid = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u.test(version);

  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <InformationRow label={text("Computer", "电脑")} value={profile.displayName} colors={colors} />
    {current?.currentVersion && <InformationRow label={text("Running", "当前运行")} value={current.currentVersion} colors={colors} />}
    {current?.restartRequired && <Notice colors={colors} text={text(`Restart the Joko service to use ${current.selectedVersion}.`, `重启 Joko 服务后使用 ${current.selectedVersion}。`)} />}
    {current?.selectionInvalid && <Notice colors={colors} text={text("The selected version is unavailable.", "所选版本已不可用。")} />}
    {current?.managedExternally && <Notice colors={colors} text={text("Pi is managed by this computer’s service configuration.", "Pi 由此电脑的服务配置管理。")} />}
    {error && <ErrorNotice text={error} colors={colors} />}
    {!current && !error && <Notice colors={colors} text={text("Reading the Pi version…", "正在读取 Pi 版本…")} />}
    {current && api && <>
      {installing && <Notice colors={colors} text={text(`Installing Pi ${current.installingVersion}…`, `正在安装 Pi ${current.installingVersion}…`)} />}
      {confirm ? <>
        <Notice colors={colors} text={text(`Select Pi ${confirm.version} for the next service restart?`, `下次服务重启时使用 Pi ${confirm.version}？`)} />
        <Button label={text("Cancel", "取消")} colors={colors} disabled={busy} onPress={() => setConfirm(undefined)} />
        <Button label={text("Install or switch", "安装或切换")} colors={colors} disabled={busy} onPress={() => {
          void run(text("The Pi version could not be confirmed.", "无法确认 Pi 版本。"), async signal => {
            try {
              const next = await api.select(confirm.version, confirm.revision, signal);
              if (!signal.aborted) { setState(next); setConfirm(undefined); }
            } catch (reason) {
              if (signal.aborted) return;
              const live = await api.refresh(signal).catch(() => undefined);
              if (signal.aborted) return;
              if (live) setState(live);
              setConfirm(undefined);
              if (live?.selectedVersion !== confirm.version || live.selectionInvalid) throw reason;
            }
          });
        }} />
      </> : <>
        <Button label={text("Check published versions", "检查发布版本")} colors={colors} disabled={busy} onPress={() => {
          void run(text("Could not check published Pi versions.", "无法检查已发布的 Pi 版本。"), async signal => {
            const releases = await api.check(signal);
            if (!signal.aborted && releases.latestVersion) setVersion(releases.latestVersion);
          });
        }} />
        {!current.managedExternally && <>
          <TextInput accessibilityLabel={text("Pi version", "Pi 版本")} autoCapitalize="none" autoCorrect={false} value={version}
            onChangeText={setVersion} editable={!busy && !installing} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
          <Button label={text("Select version", "选择版本")} disabled={!valid || busy || installing} colors={colors}
            onPress={() => setConfirm({ version, revision: current.selectionRevision })} />
          <Button label={text("Restore bundled version", "恢复内置版本")} disabled={busy || installing || current.bundledVersion === current.selectedVersion}
            colors={colors} onPress={() => setConfirm({ version: current.bundledVersion, revision: current.selectionRevision })} />
        </>}
      </>}
    </>}
    <Button label={text("Refresh status", "刷新状态")} disabled={busy} colors={colors} onPress={refresh} />
  </View>;
}

function NavigationRow({ label, description, colors, onPress }: {
  readonly label: string;
  readonly description: string;
  readonly colors: MobileSettingsColors;
  readonly onPress: () => void;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
    style={[styles.navigationRow, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <View style={styles.fill}>
      <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{description}</Text>
    </View>
    <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
  </Pressable>;
}

function BackButton({ label, language, disabled, onPress, colors }: {
  readonly label: string;
  readonly language: MobileSupportedLocale;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly colors: MobileSettingsColors;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(language, "common.backTo", { label })}
    accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={[styles.back, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, alignSelf: "flex-start" }, disabled && styles.disabled]}>
    <Text style={[styles.backText, { color: colors.accent }]}>‹  {label}</Text>
  </Pressable>;
}

export function MobileWallpaperSettings(props: {
  readonly wallpaper?: MobileWallpaperStore;
  readonly colors: MobileSettingsColors;
  readonly locale: MobileSupportedLocale;
  readonly foreground: boolean;
}) {
  const { colors, foreground, locale } = props;
  const [localError, setLocalError] = useState("");
  const t = (key: MobileMessageKey) => mobileMessage(locale, key);
  const partner = props.wallpaper?.partner;
  const [editingWallpaper, setEditingWallpaper] = useState(false);
  const [wallpaperDraft, setWallpaperDraft] = useState<Partial<WallpaperAppearance> | null>(null);
  const wallpaperInFlight = useRef(false);
  // Warm the native module only. Entering Settings never opens Photos,
  // asks for access or touches the wallpaper directory.
  const wallpaperPicker = useMemo(lazyWallpaperPicker, []);
  useEffect(() => {
    if (foreground && props.wallpaper?.supported) wallpaperPicker.preload();
  }, [foreground, props.wallpaper, wallpaperPicker]);
  const subscribeWallpaper = props.wallpaper?.subscribe ?? (() => () => {});
  const wallpaperSnapshot = useSyncExternalStore(subscribeWallpaper, () => props.wallpaper?.snapshot);
  const writingWallpaper = useSyncExternalStore(subscribeWallpaper, () => props.wallpaper?.saving ?? false);
  const savingWallpaper = editingWallpaper || writingWallpaper;
  // The system picker may return after another Settings page replaced the
  // original file. Even an off → on → off transition retires its old controls.
  const wallpaperOwner = useMemo(() => Symbol(), [props.wallpaper, wallpaperSnapshot]);
  const activeWallpaperOwner = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    activeWallpaperOwner.current = wallpaperOwner;
    setWallpaperDraft(null);
    return () => { activeWallpaperOwner.current = undefined; };
  }, [wallpaperOwner]);
  const ownsWallpaper = () => activeWallpaperOwner.current === wallpaperOwner
    && props.wallpaper?.snapshot === wallpaperSnapshot && !props.wallpaper?.saving;
  const wallpaperDark = colors.dark === true;
  const committedVisibility = wallpaperVisibility(
    wallpaperSnapshot?.appearance.visibility ?? null,
    wallpaperDark,
  );
  const committedBlur = wallpaperSnapshot?.appearance.blur ?? defaultWallpaperAppearance.blur;
  const effectiveVisibility = wallpaperDraft?.visibility ?? committedVisibility;
  const effectiveBlur = wallpaperDraft?.blur ?? committedBlur;
  const appearanceCustomized = (wallpaperSnapshot?.appearance.visibility ?? null) !== null
    || committedBlur !== defaultWallpaperAppearance.blur;
  const changeWallpaper = async (operation: () => Promise<void>) => {
    if (wallpaperInFlight.current || savingWallpaper || !ownsWallpaper()) return;
    wallpaperInFlight.current = true;
    setWallpaperDraft(null);
    setEditingWallpaper(true);
    setLocalError("");
    try { await operation(); }
    catch (error) { if (ownsWallpaper()) setLocalError(t(error instanceof Error && error.message === "WALLPAPER_TOO_LARGE"
      ? "settings.wallpaperSize" : "settings.wallpaperError")); }
    finally { wallpaperInFlight.current = false; setEditingWallpaper(false); }
  };
  if (!props.wallpaper?.supported || !wallpaperSnapshot) return null;
  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.section, { color: colors.muted }]}>{t(partner ? "settings.wallpaperPartner" : "settings.wallpaper")}</Text>
      {localError && <ErrorNotice colors={colors} text={localError} />}
      <View style={styles.actionRow}>
        {partner && <Button testID="settings.wallpaper.follow" colors={colors} label={t("settings.wallpaperFollow")}
          disabled={savingWallpaper || wallpaperSnapshot.followApp}
          onPress={() => void changeWallpaper(() => props.wallpaper!.followApp())} />}
        <Button label={t("settings.wallpaperPick")} colors={colors} disabled={savingWallpaper} onPress={() => void changeWallpaper(async () => {
          const picker = await wallpaperPicker();
          if (!ownsWallpaper()) return;
          const selection = picker.launchImageLibraryAsync({ mediaTypes: ["images", "videos"], quality: 1 });
          props.wallpaper!.preloadForPicker();
          const result = await selection;
          if (ownsWallpaper() && !result.canceled && result.assets[0]) await props.wallpaper!.importAsset(result.assets[0]);
        })} />
        {savingWallpaper && <ActivityIndicator testID="settings.wallpaper.saving" accessibilityRole="progressbar"
          accessibilityLabel={t("settings.wallpaperSaving")} color={colors.accent} />}
        {(partner || wallpaperSnapshot.file || wallpaperSnapshot.preset) && <>
          {(["off", "static", "dynamic"] as const).filter(mode =>
            mode === "off" || (!wallpaperSnapshot.followApp && (wallpaperSnapshot.preset || wallpaperSnapshot.file)
              && (mode === "static" || wallpaperSnapshot.preset || wallpaperSnapshot.file?.videoUri))).map(mode =>
            <Button key={mode} testID={`settings.wallpaper.mode.${mode}`} colors={colors} disabled={savingWallpaper || (!wallpaperSnapshot.followApp && wallpaperSnapshot.mode === mode)}
              label={t(mode === "off" ? "common.off" : mode === "static" ? "settings.wallpaperStatic" : "settings.wallpaperDynamic")}
              onPress={() => void changeWallpaper(() => props.wallpaper!.select(mode))} />)}
          {(wallpaperSnapshot.preset || wallpaperSnapshot.followApp || (partner && wallpaperSnapshot.mode === "off")) && wallpaperSnapshot.file
            && <Button testID="settings.wallpaper.custom" label={t("settings.wallpaperCustom")}
            colors={colors} disabled={savingWallpaper} onPress={() => void changeWallpaper(() => props.wallpaper!.selectCustom())} />}
          {wallpaperSnapshot.file &&
            <Button testID="settings.wallpaper.remove" label={t("common.remove")} colors={colors} disabled={savingWallpaper}
              onPress={() => void changeWallpaper(() => props.wallpaper!.remove())} />}
        </>}
      </View>
      <View style={styles.actionRow} accessibilityRole="radiogroup" accessibilityLabel={t("settings.wallpaperGallery")}>
        {animatedWallpaperPresets.map(preset => {
          const selected = wallpaperSnapshot?.preset === preset && wallpaperSnapshot.mode !== "off";
          const label = t(`settings.wallpaper.${preset}`);
          return <Pressable key={preset} testID={`settings.wallpaper.${preset}`} accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled: savingWallpaper }} accessibilityLabel={label}
            disabled={savingWallpaper} style={styles.wallpaperTile}
            onPress={() => void changeWallpaper(() => props.wallpaper!.selectPreset(preset))}>
            <View pointerEvents="none" style={[styles.wallpaperArt, { borderColor: selected ? colors.accent : colors.border }]}>
              <WallpaperScene preset={preset} />
            </View>
            <Text style={[styles.caption, { color: selected ? colors.ink : colors.muted }]}>{label}</Text>
          </Pressable>;
        })}
      </View>
      {!partner && (wallpaperSnapshot.file || wallpaperSnapshot.preset) && wallpaperSnapshot.mode !== "off"
        && <Fragment key={wallpaperSnapshot.preset ?? wallpaperSnapshot.file?.id}>
        <WallpaperSlider
          id="visibility"
          label={t("settings.wallpaperVisibility")}
          value={effectiveVisibility}
          max={100}
          valueText={`${effectiveVisibility}%`}
          colors={colors}
          disabled={savingWallpaper}
          onPreview={next => ownsWallpaper() && setWallpaperDraft(prev => next === null
            ? (prev?.blur !== undefined ? { blur: prev.blur } : null)
            : { ...prev, visibility: next })}
          onCommit={next => {
            if (!ownsWallpaper()) return;
            setWallpaperDraft(prev => prev?.blur !== undefined ? { blur: prev.blur } : null);
            void changeWallpaper(() => props.wallpaper!.setAppearance({ visibility: next }));
          }}
        />
        <WallpaperSlider
          id="blur"
          label={t("settings.wallpaperBlur")}
          value={effectiveBlur}
          max={20}
          valueText={String(effectiveBlur)}
          colors={colors}
          disabled={savingWallpaper || effectiveVisibility === 0}
          onPreview={next => ownsWallpaper() && setWallpaperDraft(prev => next === null
            ? (prev?.visibility !== undefined ? { visibility: prev.visibility } : null)
            : { ...prev, blur: next })}
          onCommit={next => {
            if (!ownsWallpaper()) return;
            setWallpaperDraft(prev => prev?.visibility !== undefined ? { visibility: prev.visibility } : null);
            void changeWallpaper(() => props.wallpaper!.setAppearance({ blur: next }));
          }}
        />
        <View style={styles.actionRow}>
          <Button
            label={t("settings.wallpaperReset")}
            accessibilityLabel={t("settings.wallpaperResetLabel")}
            colors={colors}
            disabled={savingWallpaper || !appearanceCustomized}
            onPress={() => {
              if (!ownsWallpaper()) return;
              setWallpaperDraft(null);
              void changeWallpaper(() => props.wallpaper!.resetAppearance());
            }}
          />
        </View>
      </Fragment>}
  </View>;
}

function WallpaperSlider({ id, label, value, max, valueText, colors, disabled = false, onPreview, onCommit }: {
  readonly id: "visibility" | "blur";
  readonly label: string;
  readonly value: number;
  readonly max: number;
  readonly valueText: string;
  readonly colors: MobileSettingsColors;
  readonly disabled?: boolean;
  readonly onPreview: (next: number | null) => void;
  readonly onCommit: (next: number) => void;
}) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const gestureOriginRef = useRef<{ readonly locationX: number; readonly pageX: number | undefined } | null>(null);
  useLayoutEffect(() => {
    if (disabled) gestureOriginRef.current = null;
    return () => { gestureOriginRef.current = null; };
  }, [disabled]);
  const thumbSize = 20;
  const effectiveWidth = measuredWidth > thumbSize ? measuredWidth : 220;
  const trackSpan = Math.max(1, effectiveWidth - thumbSize);
  const clamp = (next: number) => Math.max(0, Math.min(max, Math.round(next)));
  const valueAtX = (x: number) => clamp(((x - thumbSize / 2) / trackSpan) * max);
  const resolveTouchValue = (event: GestureResponderEvent, isStart = false): number => {
    const locX = typeof event.nativeEvent.locationX === "number" ? event.nativeEvent.locationX : 0;
    const pageX = typeof event.nativeEvent.pageX === "number" ? event.nativeEvent.pageX : undefined;
    if (isStart) gestureOriginRef.current = { locationX: locX, pageX };
    if (gestureOriginRef.current?.pageX === undefined || pageX === undefined) {
      return valueAtX(locX);
    }
    return valueAtX(gestureOriginRef.current.locationX + (pageX - gestureOriginRef.current.pageX));
  };
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const thumbLeft = measuredWidth > thumbSize ? trackSpan * ratio : `${ratio * 100}%` as const;

  return <View style={styles.sliderSection}>
    <View style={styles.sliderHeader}>
      <Text style={[styles.sliderLabel, { color: colors.ink }]}>{label}</Text>
      <Text style={[styles.sliderValue, { color: colors.muted }]}>{valueText}</Text>
    </View>
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      accessibilityValue={{ min: 0, max, now: value, text: valueText }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event: AccessibilityActionEvent) => {
        if (disabled) return;
        const actionName = event.nativeEvent.actionName;
        if (actionName === "increment" || actionName === "decrement") {
          onCommit(clamp(value + (actionName === "increment" ? 1 : -1)));
        }
      }}
      testID={`settings.wallpaper.${id}`}
      style={[styles.sliderTouch, disabled && styles.disabled]}
      onLayout={event => {
        const nextWidth = event.nativeEvent.layout.width;
        setMeasuredWidth(prev => (prev === nextWidth ? prev : nextWidth));
      }}
      onStartShouldSetResponder={() => !disabled}
      onMoveShouldSetResponder={() => !disabled}
      onResponderTerminationRequest={() => false}
      onResponderGrant={event => {
        if (disabled) return;
        onPreview(resolveTouchValue(event, true));
      }}
      onResponderMove={event => {
        if (disabled || !gestureOriginRef.current) return;
        onPreview(resolveTouchValue(event, false));
      }}
      onResponderRelease={event => {
        if (disabled || !gestureOriginRef.current) return;
        const committed = resolveTouchValue(event, false);
        gestureOriginRef.current = null;
        onCommit(committed);
        onPreview(null);
      }}
      onResponderTerminate={() => {
        gestureOriginRef.current = null;
        onPreview(null);
      }}
    >
      <View pointerEvents="none" style={[styles.sliderTrack, { marginHorizontal: thumbSize / 2, backgroundColor: colors.border }]}>
        <View
          pointerEvents="none"
          style={[
            styles.sliderFill,
            {
              width: `${ratio * 100}%`,
              backgroundColor: disabled ? colors.border : colors.accent,
            },
          ]}
        />
      </View>
      <View
        pointerEvents="none"
        testID={`settings.wallpaper.${id}.thumb`}
        style={[
          styles.sliderThumb,
          {
            width: thumbSize,
            height: thumbSize,
            borderRadius: thumbSize / 2,
            left: thumbLeft,
            marginLeft: measuredWidth > thumbSize ? 0 : -(thumbSize * ratio),
            backgroundColor: disabled ? colors.border : colors.accent,
            borderColor: disabled ? colors.muted : mobileAccentInk,
          },
        ]}
      />
    </View>
  </View>;
}

function Button({ label, accessibilityLabel, testID, disabled, onPress, colors }: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly colors: MobileSettingsColors;
}) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress}
    style={[styles.button, { backgroundColor: disabled ? colors.border : colors.accent }]}>
    <Text style={[styles.buttonText, { color: disabled ? colors.muted : mobileAccentInk }]}>{label}</Text>
  </Pressable>;
}

function InformationRow({ label, value, colors, selectable }: {
  readonly label: string;
  readonly value: string;
  readonly colors: MobileSettingsColors;
  readonly selectable?: boolean;
}) {
  return <View style={styles.infoRow}>
    <Text style={[styles.infoLabel, { color: colors.muted }]}>{label}</Text>
    <Text selectable={selectable} style={[styles.infoValue, { color: colors.ink }]}>{value}</Text>
  </View>;
}

function Notice({ text, colors }: { readonly text: string; readonly colors: MobileSettingsColors }) {
  return <Text style={[styles.noticeText, { color: colors.ink, backgroundColor: colors.brandBackground,
    borderColor: colors.accent }]}>{text}</Text>;
}

function ErrorNotice({ text, colors }: { readonly text: string; readonly colors: MobileSettingsColors }) {
  return <Text accessibilityRole="alert" style={[styles.error, { color: colors.negative }]}>{text}</Text>;
}

function connectionLabel(
  status: MobileState["status"],
  foreground: boolean,
  language: MobileSupportedLocale
): string {
  if (!foreground) return mobileMessage(language, "settings.connection.background");
  if (status === "connected") return mobileMessage(language, "settings.connection.connected");
  if (status === "connecting") return mobileMessage(language, "settings.connection.reconnecting");
  if (status === "revoked") return mobileMessage(language, "settings.connection.revoked");
  if (status === "offline") return mobileMessage(language, "settings.connection.offline");
  return mobileMessage(language, status === "starting" ? "settings.connection.starting" : "settings.connection.none");
}

function platformLabel(): string {
  return Platform.OS === "ios" ? "iOS" : Platform.OS === "android" ? "Android" : Platform.OS;
}

function errorText(error: unknown, language: MobileSupportedLocale): string {
  return error instanceof Error && error.message ? error.message : mobileMessage(language, "settings.error");
}

const styles = StyleSheet.create({
  screen: { flexGrow: 1, padding: 20, gap: 12, paddingBottom: 36 },
  fill: { flex: 1 },
  title: { fontSize: 26, fontWeight: "700" },
  description: { fontSize: 15, lineHeight: 22 },
  caption: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 16, fontWeight: "600" },
  section: { fontSize: 13, fontWeight: "700", marginTop: 12, textTransform: "uppercase" },
  card: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 16, gap: 8 },
  choice: { minHeight: 54, flexDirection: "row", alignItems: "center", gap: 12 },
  radio: { width: 24, height: 24, borderWidth: 2, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  radioDot: { width: 12, height: 12, borderRadius: 6 },
  navigationRow: { minHeight: 72, borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 16,
    paddingVertical: 16, flexDirection: "row", alignItems: "center", gap: 12 },
  chevron: { fontSize: 28 },
  infoRow: { minHeight: 38, flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 4 },
  infoLabel: { width: 96, fontSize: 13, lineHeight: 20, fontWeight: "600" },
  infoValue: { flex: 1, fontSize: 14, lineHeight: 20 },
  wallpaperTile: { flexBasis: 52, flexGrow: 1, maxWidth: 104, gap: 4 },
  wallpaperArt: { aspectRatio: 0.9, borderWidth: 2, overflow: "hidden" },
  actionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 6 },
  sliderSection: { gap: 4, paddingTop: 4 },
  sliderHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  sliderLabel: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  sliderValue: { fontSize: 13, lineHeight: 20, fontVariant: ["tabular-nums"] },
  sliderTouch: { minHeight: 44, height: 44, justifyContent: "center" },
  sliderTrack: { height: 4, borderRadius: 0, overflow: "hidden" },
  sliderFill: { height: "100%", borderRadius: 0 },
  sliderThumb: { position: "absolute", borderWidth: 2 },
  toggleRow: { minHeight: 54, flexDirection: "row", alignItems: "center", gap: 12 },
  button: { minHeight: 46, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center",
    paddingHorizontal: 16, paddingVertical: 9 },
  buttonText: { fontSize: 15, fontWeight: "700" },
  back: { minHeight: 44, justifyContent: "center" },
  backText: { fontSize: 16, fontWeight: "600" },
  field: { gap: 7 },
  input: { borderWidth: 1, borderRadius: mobileRadius.control, minHeight: 48, paddingHorizontal: 14, fontSize: 16 },
  disabled: { opacity: 0.55 },
  warning: { fontSize: 14, lineHeight: 20 },
  error: { paddingHorizontal: 4, paddingVertical: 8, fontSize: 14, lineHeight: 20 },
  noticeText: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 12, fontSize: 14, lineHeight: 20 }
});

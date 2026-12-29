import { useSidebarDiagnostics } from "../sidebar-diagnostics.js";
import { modelSelectionAliases } from "../model-selection-alias.js";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArtifactDownloadButton } from "./ArtifactDownloadButton.js";
import { ExtensionHostUiScope, ExtensionHostUiSlot, ExtensionSettingsSections } from "./ExtensionHostUi.js";
import { PiReleaseSettings } from "./PiReleaseSettings.js";
import { LocalBackendRuntimeSetup } from "./LocalBackendRuntimeSetup.js";
import { SetupMigrationSettings } from "./SetupMigrationSettings.js";
import { ReviewSetupBuiltinCredentials, ReviewSetupMcpCredentials, ReviewSetupProviderCredentials } from "./SetupCredentialTransfer.js";
import { UsageHistorySection } from "./UsageHistorySection.js";
import { ProviderAccountBalance } from "./ProviderAccountBalance.js";
import { ProviderAccountResets } from "./ProviderAccountResets.js";
import { NativeCatalogAdoptionRecovery } from "./NativeCatalogAdoptionRecovery.js";
import { ExternalSessionImportPanel } from "./ExternalSessionImportPanel.js";
import { importJobIdFromHash, importProjectIdFromHash, nativeImportProject, withoutImportProject, type NativeImportProject } from "./native-import-project.js";
import type { CSSProperties, JSX, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { capabilityNames, isPluginAcpBackend, projectDirectoryLabel, type ProviderModelWithdrawalReview, TOKENHUB_MEDIA_CAPABILITY, TASK_SETTINGS_PAGES,
  tokenHubMediaDirectory, type TokenHubMediaPurpose } from "@joko/contracts";
import {
  ArrowLeft,
  Bell,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CirclePlus,
  Database,
  ChartColumn,
  GitBranch,
  FolderOpen,
  Eye,
  EyeOff,
  FileInput,
  Info,
  KeyRound,
  Keyboard,
  ListOrdered,
  MessageCircleMore,
  Mic,
  Monitor,
  MonitorCog,
  MonitorUp,
  MoreHorizontal,
  MousePointerClick,
  Moon,
  Network,
  Pencil,
  Power,
  RotateCcw,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Shield,
  Sun,
  Sparkles,
  Trash2,
  UsersRound,
  Wrench,
  X
} from "lucide-react";
import { routeFromHash, type AppController, type AppRoute } from "../controller.js";
import { DEFAULT_UI_PREFERENCES, LINK_OPEN_DEFAULTS, type LinkOpenKind, type LinkOpenPreference } from "../local-state.js";
import { homeUsageDashboardEnabled } from "../usage-dashboard-preferences.js";
import { authenticatedConnectionKey, savedConnectionProfileKey } from "../connection-owner.js";
import { translate } from "../i18n.js";
import { clampCodeSize, clampUiSize } from "../appearance-settings.js";
import { DockIconSection, WallpaperSection } from "./WallpaperSection.js";
import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import { composerVoiceShortcutsConflict } from "../composer-voice-shortcut-conflict.js";
import { isConversationModel } from "../model-capabilities.js";
import { isModelVisible, modelPreferenceOwnerId, providerPreferenceKey, setModelVisible, setProviderDisplayOrder, useModelPickerOwnerPreferences } from "../model-picker-preferences.js";
import type { AppSnapshot, ArtifactStorageCleanupView, ArtifactStorageMaintenanceView, ArtifactStorageReconcileView, ArtifactStorageScanView, BackendView, CredentialDraft, Locale, LocalePreference, McpServerView, ModelInputModalityView, ModelView, NativeSessionCatalogEntryView, NativeSessionCatalogView, PermissionMode, ProviderConfigurationView, ProviderCredentialSurfaceView, ProviderDraft, ProviderLoginFlowView, ProviderLoginMethodView, ProviderModelConfigurationView, ProviderRuntimeView, RemoteConnectionView, ResourceDraft, TaskHistoryCleanupProgressView, TaskHistoryCleanupView, TaskHistoryMaintenanceSupportView, TaskHistoryRetentionView, TaskHistoryScanView, Theme } from "../model.js";
import { resolveLocalePreference } from "../system-locale.js";
import { emptyResourceAcquisitionDraft, normalizeResourceDraft, resourceDraftIsValid } from "../resource-draft.js";
import { resourceKindsForBackend } from "../resource-capabilities.js";
import type { RunAction, Translator } from "./types.js";
import { Button, ErrorBanner, IconButton, Modal, ModalBackButton, Pill, SegmentedControl, Spinner, StatusDot, Tip, cx, formatRelativeTime, CheckboxControl, SelectControl, SwitchControl } from "./ui.js";
import { ProviderLoginDialog } from "./ProviderLoginDialog.js";
import { PluginEngineAccounts } from "./PluginEngineAccounts.js";
import { PluginEnginePreferencesPanel } from "./PluginEnginePreferencesPanel.js";
import { ProviderAccountUsageDetails } from "./ProviderAccountUsage.js";
import { ProviderSharingOwnerSettings } from "./ProviderSharingOwnerSettings.js";
import { ProviderGroupOwnerSettings } from "./ProviderGroupOwnerSettings.js";
import { TaskModelGroupSettings } from "./TaskModelGroupSettings.js";
import { ProviderMark } from "./ProviderMark.js";
import { ProviderEditor } from "./ProviderEditor.js";
import { LocalProviderImportModal } from "./LocalProviderImportModal.js";
import { providerPresetLogin, providerPresetMatches, providerPresetName, providerPresets, supportsProviderPreset, type ProviderPreset } from "../provider-presets.js";
import { ProviderFlowBackButton, ProviderFlowFooter, ProviderWizardProgress } from "./ProviderFlow.js";
import { AppShortcutsSettings } from "./AppShortcutsSettings.js";
import { GamepadSettings } from "./GamepadSettings.js";
import { DedicatedHardwareSettings } from "./DedicatedHardwareSettings.js";
import { DesktopAutoRelaunchSetting } from "./DesktopAutoRelaunchSetting.js";
import { DesktopMainWindowCloseSetting } from "./DesktopMainWindowCloseSetting.js";
import { DesktopLoginItemSetting } from "./DesktopLoginItemSetting.js";
import { DesktopMenuBarSetting } from "./DesktopMenuBarSetting.js";
import { DesktopBetaChannelSetting } from "./DesktopBetaChannelSetting.js";
import { DesktopRemoteDesktopSettings } from "./DesktopRemoteDesktopSettings.js";
import { PersonalizationMemorySettings } from "./PersonalizationMemorySettings.js";
import { PromptRecommendationCell } from "./PromptRecommendationCell.js";
import { SilentEncryptedRetryCell } from "./SilentEncryptedRetryCell.js";
import { SessionRuntimeFallbackCell } from "./SessionRuntimeFallbackCell.js";
import { VisionBridgeSection } from "./VisionBridgeSection.js";
import { AuxiliaryTextModelSection } from "./AuxiliaryTextModelSection.js";
import { SubagentModelSection } from "./SubagentModelSection.js";
import { AutomationSettings } from "./AutomationSettings.js";
import { VoiceInputSettings } from "./VoiceInputSettings.js";
import { TerminalShellSettings } from "./TerminalShellSettings.js";
import { RuntimeProcessMonitor } from "./RuntimeProcessMonitor.js";
import { RemoteHostsSettings } from "./RemoteHostsSettings.js";
import { SshKeySettings } from "./SshKeySettings.js";
import { ContactsSettings } from "./ContactsSettings.js";
import { MessagingSettings } from "./MessagingSettings.js";
import { ModelPicker } from "./ModelPicker.js";
import { ModelPriceOverrideDialog, type ModelPriceVariant } from "./ModelPriceOverrideDialog.js";
import { ModelAdvancedButton, ModelAdvancedDrawer } from "./ModelAdvancedDrawer.js";
import { PiPackagesSection } from "./PiPackagesSection.js";
import { writeActivationClickPreference } from "../window-activation-click.js";
import { ManagedModelRuntimeSettings } from "./ManagedModelRuntimeSettings.js";
import { RuntimeGovernanceSettings } from "./RuntimeGovernanceSettings.js";
import { ToolPolicySettings } from "./ToolPolicySettings.js";
import { DeviceControlSettings } from "./DeviceControlSettings.js";
import { HostedAgentSettings } from "./HostedAgentSettings.js";
import { DesktopLocalAgentSettings } from "./DesktopLocalAgentSettings.js";
import { NativeTaskStatusSettings } from "./NativeTaskStatusSettings.js";
import { McpServerEditor } from "./McpServerEditor.js";
import { mcpInitializeMessage } from "./mcp-initialize-issue.js";
import { ProviderOrderList } from "./ProviderOrderList.js";
import { randomUuid, sha256Hex } from "../web-crypto.js";
import { moveTablistSelection } from "./tablist-navigation.js";
import { resolveNewSessionExecutionOptions } from "./new-session-options.js";
import { advertisedPermissionModes, planModeSupported } from "./backend-control-capabilities.js";
import { MorphPopover } from "./MorphPopover.js";
import { timelineCodeHighlight } from "./timeline-code-highlighting.js";
import { resetWindowLayout } from "../layout-reset-orchestration.js";
import { readVoiceInputPreferences } from "../voice-input-preferences.js";
import { SettingsSearchBox } from "./SettingsSearchBox.js";
import { HelpAssistant } from "./HelpAssistant.js";
import { DatabaseWarningSettings, useDatabaseWarningAvailable } from "./DatabaseWarning.js";
import { TaskArchiveSettings } from "./TaskArchive.js";
import { WorktreeRecycleSettings } from "./WorktreeRecycleSettings.js";
import { StorageCompositionBar } from "./StorageCompositionBar.js";
import { PersonalDevelopmentSettings } from "./PersonalDevelopmentSettings.js";
import { buildSettingsSearchDocuments, settingsSearchEntryFromHash, settingsSearchHash, type SettingsSearchEntry } from "./settings-search.js";
import { useWaylandVoice } from "./WaylandVoiceSettings.js";
import { useSettingsSearchTarget } from "./use-settings-search-target.js";
import { TaskSharingSettings } from "./TaskSharingSettings.js";
import { desktopRemoteDesktopApi } from "../desktop-remote-desktop.js";

export const SETTINGS_NAV_SECTION_IDS = TASK_SETTINGS_PAGES;
export type SettingsSection = typeof SETTINGS_NAV_SECTION_IDS[number];
export type SettingsSubsection = "appearance" | "policy" | "pi" | "backends" | "credentials" | "remoteDesktop" | "remoteHosts" | "mcp" | "diagnostics" | "runtime" | "worktreeRecycle" | "personalDevelopment";
interface SettingsLocation {
  readonly section: SettingsSection;
  readonly subsection?: SettingsSubsection;
}
export interface SettingsSuccessNotice { readonly id: number; readonly text: string }
export interface SettingsSuccessQueue {
  readonly active: readonly SettingsSuccessNotice[];
  readonly waiting: readonly SettingsSuccessNotice[];
}
const MAX_ACTIVE_SETTINGS_SUCCESS_NOTICES = 3;

export function enqueueSettingsSuccessNotice(
  current: SettingsSuccessQueue,
  notice: SettingsSuccessNotice
): SettingsSuccessQueue {
  return current.active.length < MAX_ACTIVE_SETTINGS_SUCCESS_NOTICES
    ? { ...current, active: [notice, ...current.active] }
    : { ...current, waiting: [...current.waiting, notice] };
}

export function finishSettingsSuccessNotice(current: SettingsSuccessQueue, id: number): SettingsSuccessQueue {
  if (!current.active.some((notice) => notice.id === id)) return current;
  const remaining = current.active.filter((notice) => notice.id !== id);
  const next = current.waiting[0];
  return next === undefined
    ? { active: remaining, waiting: current.waiting }
    : { active: [next, ...remaining], waiting: current.waiting.slice(1) };
}
const SETTINGS_SECTIONS = new Set<string>(SETTINGS_NAV_SECTION_IDS);
const SETTINGS_SUBSECTION_PARENTS: Readonly<Record<SettingsSubsection, SettingsSection>> = {
  appearance: "general",
  policy: "general",
  pi: "general",
  backends: "about",
  credentials: "providers",
  remoteDesktop: "connections",
  remoteHosts: "connections",
  mcp: "tools",
  diagnostics: "about",
  runtime: "about",
  worktreeRecycle: "about",
  personalDevelopment: "about"
};
const SETTINGS_SUBSECTIONS = new Set<string>(Object.keys(SETTINGS_SUBSECTION_PARENTS));

export function SettingsPage({ controller, snapshot, activeTargetId, returnRoute, locale, t, runAction, onImportPortableSession }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly activeTargetId?: string;
  readonly returnRoute?: AppRoute;
  readonly locale: Locale;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onImportPortableSession?: () => void;
}): JSX.Element {
  const [initialReturnRoute] = useState<AppRoute>(() => resolveInitialSettingsReturnRoute(returnRoute, controller.state));
  const nativeTaskStatusVisible = typeof window !== "undefined" && window.jokoDesktop?.capabilities.includes("native.taskStatus") === true;
  const dedicatedHardwareBridge = typeof window !== "undefined"
    && window.jokoDesktop?.capabilities.includes("hardware.dedicatedInput") === true
    ? window.jokoDesktop.dedicatedHardware
    : undefined;
  const [location, setLocation] = useState<SettingsLocation>(() => availableSettingsLocationFromHash(
    typeof window === "undefined" ? "" : window.location.hash,
    nativeTaskStatusVisible
  ));
  const { section, subsection } = location;
  const [navigationHash, setNavigationHash] = useState(() => typeof window === "undefined" ? "" : window.location.hash);
  const [searchActivation, setSearchActivation] = useState(0);
  const [compactSettings, setCompactSettings] = useState(() => settingsViewportIsCompact());
  const [mobileIndexOpen, setMobileIndexOpen] = useState(() => settingsViewportIsCompact() && settingsHashIsRoot(
    typeof window === "undefined" ? "" : window.location.hash
  ));
  const [successNotices, setSuccessNotices] = useState<SettingsSuccessQueue>({ active: [], waiting: [] });
  const successNoticeIdRef = useRef(0);
  useEffect(() => {
    const syncSectionFromLocation = (): void => {
      setLocation(availableSettingsLocationFromHash(window.location.hash, nativeTaskStatusVisible));
      setNavigationHash(window.location.hash);
      if (compactSettings) setMobileIndexOpen(settingsHashIsRoot(window.location.hash));
    };
    window.addEventListener("hashchange", syncSectionFromLocation);
    return () => window.removeEventListener("hashchange", syncSectionFromLocation);
  }, [compactSettings, nativeTaskStatusVisible]);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 720px)");
    const syncViewport = (): void => {
      setCompactSettings(media.matches);
      setMobileIndexOpen(media.matches && settingsHashIsRoot(window.location.hash));
    };
    media.addEventListener("change", syncViewport);
    return () => media.removeEventListener("change", syncViewport);
  }, []);
  const selectSection = (next: SettingsSection): void => {
    setLocation({ section: next });
    if (compactSettings) setMobileIndexOpen(false);
    const hash = `#/settings/${next}`;
    setNavigationHash(hash);
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", hash);
  };
  const clearImportProject = (): void => {
    const hash = withoutImportProject(window.location.hash);
    setNavigationHash(hash);
    window.history.replaceState(window.history.state, "", hash);
  };
  const selectSubsection = (next: SettingsSubsection): void => {
    const parent = SETTINGS_SUBSECTION_PARENTS[next];
    setLocation({ section: parent, subsection: next });
    const hash = `#/settings/${parent}/${next}`;
    setNavigationHash(hash);
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", hash);
  };
  const closeNestedSettings = (): void => {
    setLocation({ section: "general" });
    const hash = "#/settings/general";
    setNavigationHash(hash);
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", hash);
  };
  const showSuccess = useCallback((text: string): void => {
    successNoticeIdRef.current += 1;
    const notice = { id: successNoticeIdRef.current, text };
    setSuccessNotices((current) => enqueueSettingsSuccessNotice(current, notice));
  }, []);
  const finishSuccess = useCallback((id: number): void => {
    setSuccessNotices((current) => finishSettingsSuccessNotice(current, id));
  }, []);
  const personalizationRunAction = useCallback<RunAction>((key, action) => {
    runAction(key, async () => {
      await action();
      const message = personalizationSuccessMessage(key, t);
      if (message !== undefined) showSuccess(message);
    });
  }, [runAction, showSuccess, t]);
  const sections: readonly { id: SettingsSection; label: string; icon: JSX.Element }[] = [
    { id: "general", label: t("settings.general"), icon: <Bell /> },
    { id: "personalization", label: t("settings.personalization"), icon: <Sparkles /> },
    { id: "providers", label: t("settings.providers"), icon: <Server /> },
    { id: "voice", label: t("settings.voiceInput"), icon: <Mic /> },
    { id: "shortcuts", label: t("settings.shortcuts"), icon: <Keyboard /> },
    ...(nativeTaskStatusVisible ? [{ id: "taskStatus" as const, label: t("settings.nativeTaskStatus.title"), icon: <MonitorUp /> }] : []),
    { id: "import", label: t("portable.importTitle"), icon: <FileInput /> },
    { id: "contacts", label: t("contacts.title"), icon: <UsersRound /> },
    { id: "messaging", label: t("settings.messaging"), icon: <MessageCircleMore /> },
    { id: "connections", label: t("settings.connections"), icon: <Network /> },
    { id: "sharing", label: t("taskSharing.title"), icon: <UsersRound /> },
    { id: "tools", label: t("settings.toolPolicies.nav"), icon: <Wrench /> },
    { id: "automation", label: t("settings.automation"), icon: <MonitorCog /> },
    { id: "about", label: t("settings.about"), icon: <Info /> }
  ];
  const desktopCapabilityKey = (typeof window === "undefined" ? [] : window.jokoDesktop?.capabilities ?? []).join("\n");
  const awayAppearanceAvailable = typeof window !== "undefined" && window.jokoDesktop?.awayGuard?.setAppearance !== undefined;
  const waylandVoiceAvailable = useWaylandVoice() !== undefined;
  const databaseWarningAvailable = useDatabaseWarningAvailable();
  const searchDocuments = useMemo(() => buildSettingsSearchDocuments(t, {
    databaseWarningAvailable,
    visibleSections: SETTINGS_NAV_SECTION_IDS.filter((id) => id !== "taskStatus" || nativeTaskStatusVisible),
    desktopCapabilities: desktopCapabilityKey.split("\n"), awayAppearanceAvailable, waylandVoiceAvailable
  }), [t, nativeTaskStatusVisible, desktopCapabilityKey, awayAppearanceAvailable, waylandVoiceAvailable, databaseWarningAvailable]);
  const searchEntry = settingsSearchEntryFromHash(navigationHash, section, subsection, searchDocuments);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const content = contentRef.current;
    if (content === null || searchEntry !== undefined) return;
    if (subsection === undefined || subsection === "pi") {
      content.scrollTo?.({ top: 0 });
      return;
    }
    content.querySelector<HTMLElement>(`#settings-subsection-${subsection}`)?.scrollIntoView?.({ block: "start" });
  }, [section, subsection, searchEntry]);
  useSettingsSearchTarget(searchEntry, contentRef, `${navigationHash}:${searchActivation}`, t);
  const selectSearchResult = (entry: SettingsSearchEntry): void => {
    if (!searchDocuments.some((document) => document.entry === entry)) return;
    const hash = settingsSearchHash(entry);
    setLocation({ section: entry.section, ...(entry.subsection === undefined ? {} : { subsection: entry.subsection }) });
    setNavigationHash(hash);
    setSearchActivation((current) => current + 1);
    if (compactSettings) setMobileIndexOpen(false);
    window.history.replaceState(window.history.state, "", hash);
  };
  const leaveSettings = (): void => {
    if (compactSettings && !mobileIndexOpen) {
      setMobileIndexOpen(true);
      setNavigationHash("#/settings");
      window.history.replaceState(window.history.state, "", "#/settings");
      return;
    }
    controller.navigate(initialReturnRoute);
  };
  return (
    <main className={cx("route-page", "settings-page", compactSettings && (mobileIndexOpen ? "settings-page--mobile-index" : "settings-page--mobile-detail"))} data-mobile-mode={compactSettings ? mobileIndexOpen ? "index" : "detail" : undefined}>
      {successNotices.active.length > 0 && <div className="settings-success-notifications" aria-label={t("settings.sessionNotifications")}>
        {successNotices.active.map((notice) => <SettingsSuccessToast
          key={notice.id}
          notice={notice}
          onDone={() => finishSuccess(notice.id)}
        />)}
      </div>}
      <div className="settings-layout">
        <aside className="settings-sidebar">
          <header className="settings-sidebar__header">
            <IconButton className="settings-back" label={compactSettings && !mobileIndexOpen ? t("settings.mobileBackToList") : t("settings.back")} onClick={leaveSettings}><ArrowLeft aria-hidden="true" /></IconButton>
            <h1>{t("settings.title")}</h1>
          </header>
          <SettingsSearchBox key={`${controller.state.activeProfile?.id ?? "offline"}:${locale}`} documents={searchDocuments} onSelect={selectSearchResult} t={t} />
          <nav className="settings-nav" aria-label={t("settings.title")} role="tablist" aria-orientation="vertical">{sections.map((item) => <button type="button" role="tab" id={`settings-tab-${item.id}`} aria-controls={`settings-panel-${item.id}`} aria-selected={section === item.id} tabIndex={section === item.id ? 0 : -1} className={section === item.id ? "is-active" : ""} key={item.id} onClick={() => selectSection(item.id)} onKeyDown={(event) => moveTablistSelection(event, "vertical")}>{item.icon}<span>{item.label}</span></button>)}</nav>
          <HelpAssistant controller={controller} locale={locale} t={t} onNavigate={selectSection} />
        </aside>
        <div className={cx("settings-content-scroll", (section === "providers" || section === "import") && "settings-content-scroll--workbench")} ref={contentRef} key={section}>
          <div className={cx("settings-content", (section === "providers" || section === "import") && "settings-content--workbench")} id={`settings-panel-${section}`} role="tabpanel" aria-labelledby={`settings-tab-${section}`} tabIndex={0}>
            {section === "general" && (subsection === "pi"
              ? <SettingsPageSection id="pi"><SettingsNestedBack label={t("settings.general")} onClick={closeNestedSettings} /><PiSettings controller={controller} snapshot={snapshot} runAction={runAction} t={t} /></SettingsPageSection>
              : <>
                <SettingsHeading title={t("settings.general")} body={t("settings.generalBody")} />
                <SettingsPageSection id="appearance"><SettingsSectionHeading title={t("settings.appearance")} body={t("settings.appearanceBody")} /><AppearanceSettings controller={controller} locale={locale} theme={controller.state.preferences.theme} onSuccess={showSuccess} onOpenPi={() => selectSubsection("pi")} showHeading={false} t={t} /></SettingsPageSection>
                <SettingsPageSection id="general"><SettingsSectionHeading title={t("settings.applicationBehavior")} body={t("settings.applicationBehaviorBody")} /><GeneralSettings controller={controller} snapshot={snapshot} runAction={runAction} onSuccess={showSuccess} showHeading={false} t={t} /></SettingsPageSection>
                <SettingsPageSection id="policy"><SettingsSectionHeading title={t("settings.policy")} body={t("settings.policyBody")} /><PolicySettings controller={controller} snapshot={snapshot} runAction={runAction} showHeading={false} t={t} /></SettingsPageSection>
                {controller.setupMigration && <SetupMigrationSettings locale={controller.state.effectiveLocale} key={controller.setupMigration.owner} api={controller.setupMigration} t={t} />}
              </>)}
            {section === "personalization" && <SettingsPageSection id="personalization"><PersonalizationSettings controller={controller} snapshot={snapshot} runAction={personalizationRunAction} onSuccess={showSuccess} t={t} /></SettingsPageSection>}
            {section === "shortcuts" && <SettingsPageSection id="shortcuts"><AppShortcutsSettings controller={controller} overrides={controller.state.preferences.appShortcutOverrides} t={t} /><DedicatedHardwareSettings t={t} bridge={dedicatedHardwareBridge} listSkills={controller.listSkills} serverId={controller.state.activeProfile?.serverId} connected={controller.state.connectionState === "connected"} /><GamepadSettings t={t} listSkills={controller.listSkills} serverId={controller.state.activeProfile?.serverId} connected={controller.state.connectionState === "connected"} /></SettingsPageSection>}
            {section === "voice" && <SettingsPageSection id="voice"><VoiceInputSettings controller={controller} t={t} /></SettingsPageSection>}
            {section === "taskStatus" && <SettingsPageSection id="taskStatus"><SettingsHeading title={t("settings.nativeTaskStatus.title")} body={t("settings.nativeTaskStatus.body")} /><NativeTaskStatusSettings t={t} showHeading={false} /></SettingsPageSection>}
            {section === "connections" && <><SettingsHeading title={t("settings.connections")} body={t("settings.connectionsBody")} />{desktopRemoteDesktopApi() !== undefined && <SettingsPageSection id="remoteDesktop"><SettingsSectionHeading title={t("settings.remoteDesktop.title")} body={t("settings.remoteDesktop.body")} /><DesktopRemoteDesktopSettings t={t} /></SettingsPageSection>}<SettingsPageSection id="connections"><ConnectionSettings controller={controller} snapshot={snapshot} locale={locale} t={t} runAction={runAction} showHeading={false} /></SettingsPageSection><SettingsPageSection id="remoteHosts"><RemoteHostsSettings controller={controller} snapshot={snapshot} activeTargetId={activeTargetId} runAction={runAction} t={t} /></SettingsPageSection><div className="settings-page-section"><SshKeySettings controller={controller} t={t} /></div></>}
            {section === "providers" && <SettingsPageSection id="providers"><ProviderSettings key={searchEntry === undefined ? subsection : `${searchEntry.id}:${searchActivation}`} controller={controller} snapshot={snapshot} runAction={runAction} onSuccess={showSuccess} initialView={searchEntry?.providerView ?? (subsection === "credentials" ? "credentials" : undefined)} t={t} /></SettingsPageSection>}
            {section === "tools" && <><SettingsHeading title={t("settings.toolPolicies.nav")} body={t("settings.toolsBody")} /><SettingsPageSection id="tools"><SettingsSectionHeading title={t("settings.toolPolicies.title")} body={t("settings.toolPolicies.body")} /><ToolPolicySettings controller={controller} snapshot={snapshot} activeTargetId={activeTargetId} runAction={runAction} showHeading={false} t={t} /></SettingsPageSection><SettingsPageSection id="mcp"><McpSettings controller={controller} snapshot={snapshot} runAction={runAction} t={t} /></SettingsPageSection></>}
            {section === "tools" && <ExtensionHostUiScope controller={controller} t={t}>
              <ExtensionSettingsSections t={t} />
              <ExtensionHostUiSlot position="settings.section" t={t} />
            </ExtensionHostUiScope>}
            {section === "automation" && <SettingsPageSection id="automation"><AutomationSettings controller={controller} snapshot={snapshot} activeTargetId={activeTargetId} runAction={runAction} onSuccess={showSuccess} t={t} /></SettingsPageSection>}
            {section === "import" && <SettingsPageSection id="import">
              <TaskImportSettings controller={controller} snapshot={snapshot} onImportPortable={onImportPortableSession}
                projectId={importProjectIdFromHash(navigationHash)} externalJobId={importJobIdFromHash(navigationHash)} onClearProject={clearImportProject}
                runAction={runAction} onSuccess={showSuccess} t={t} />
            </SettingsPageSection>}
            {section === "contacts" && <SettingsPageSection id="contacts"><ContactsSettings key={controller.state.activeProfile?.id ?? "disconnected"} controller={controller} locale={locale} t={t} /></SettingsPageSection>}
            {section === "sharing" && <SettingsPageSection id="sharing"><ProviderSharingOwnerSettings key={`providers:${controller.state.activeProfile?.id}:${controller.state.connectionGeneration}`} controller={controller} /><TaskSharingSettings key={`${controller.state.activeProfile?.id}:${controller.state.connectionGeneration}`} controller={controller} t={t} /></SettingsPageSection>}
            {section === "messaging" && <SettingsPageSection id="messaging"><MessagingSettings key={controller.state.activeProfile?.id ?? "disconnected"} controller={controller} snapshot={snapshot} t={t} /></SettingsPageSection>}
            {section === "about" && <><SettingsPageSection id="about"><AboutSettings controller={controller} snapshot={snapshot} t={t} /></SettingsPageSection><SettingsPageSection id="backends"><SettingsSectionHeading title={t("settings.backends")} body={t("settings.backendsBody")} /><BackendSettings controller={controller} snapshot={snapshot} runAction={runAction} showHeading={false} t={t} /></SettingsPageSection><SettingsPageSection id="worktreeRecycle"><WorktreeRecycleSettings controller={controller} t={t} /></SettingsPageSection>{desktopCapabilityKey.split("\n").includes("development.personal") && <SettingsPageSection id="personalDevelopment"><PersonalDevelopmentSettings controller={controller} snapshot={snapshot} t={t} /></SettingsPageSection>}<SettingsPageSection id="diagnostics"><DiagnosticSettings controller={controller} snapshot={snapshot} runAction={runAction} t={t} /></SettingsPageSection><SettingsPageSection id="runtime"><RuntimeProcessMonitor controller={controller} snapshot={snapshot} runAction={runAction} t={t} /></SettingsPageSection></>}
          </div>
        </div>
      </div>
    </main>
  );
}

function SettingsPageSection({ id, children }: {
  readonly id: SettingsSection | SettingsSubsection;
  readonly children: ReactNode;
}): JSX.Element {
  return <div className="settings-page-section" id={`settings-subsection-${id}`}>{children}</div>;
}

function resolveInitialSettingsReturnRoute(
  returnRoute: AppRoute | undefined,
  state: AppController["state"] | undefined
): AppRoute {
  if (typeof window !== "undefined") {
    const historyState = window.history.state as { readonly returnTo?: unknown } | null;
    const rawReturnTo = historyState !== null && typeof historyState === "object" ? historyState.returnTo : undefined;
    if (typeof rawReturnTo === "string" && rawReturnTo.startsWith("#/")) {
      const parsed = routeFromHash(rawReturnTo);
      if (parsed.kind !== "settings") return parsed;
    } else if (rawReturnTo !== null && typeof rawReturnTo === "object" && "kind" in rawReturnTo) {
      const candidate = rawReturnTo as AppRoute;
      if (typeof candidate.kind === "string" && candidate.kind !== "settings") return candidate;
    }
  }
  if (returnRoute !== undefined && returnRoute.kind !== "settings") return returnRoute;
  const controllerRoute = state?.route;
  const fallbackSessionId = state?.snapshot?.sessions?.find((session) => !session.archived)?.id;
  if (controllerRoute !== undefined && controllerRoute.kind !== "settings") {
    return controllerRoute.kind === "session" && controllerRoute.sessionId === undefined && fallbackSessionId !== undefined
      ? { ...controllerRoute, sessionId: fallbackSessionId }
      : controllerRoute;
  }
  if (fallbackSessionId !== undefined) return { kind: "session", sessionId: fallbackSessionId };
  return { kind: "session" };
}

function SettingsNestedBack({ label, onClick }: { readonly label: string; readonly onClick: () => void }): JSX.Element {
  return <button type="button" className="settings-nested-back" onClick={onClick}><ArrowLeft aria-hidden="true" /><span>{label}</span></button>;
}

function SettingsSuccessToast({ notice, onDone }: {
  readonly notice: SettingsSuccessNotice;
  readonly onDone: () => void;
}): JSX.Element {
  const [mounted, setMounted] = useState(false);
  const [exiting, setExiting] = useState(false);
  const dismissTimer = useRef<number | undefined>(undefined);
  const removeTimer = useRef<number | undefined>(undefined);
  const expiresAt = useRef(0);
  const pausedRemaining = useRef<number | undefined>(undefined);
  const onDoneRef = useRef(onDone);
  useEffect(() => { onDoneRef.current = onDone; }, [onDone]);

  const startDismissTimer = useCallback((duration: number): void => {
    expiresAt.current = Date.now() + duration;
    dismissTimer.current = window.setTimeout(() => {
      dismissTimer.current = undefined;
      setExiting(true);
      removeTimer.current = window.setTimeout(() => onDoneRef.current(), 300);
    }, duration);
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setMounted(true));
    startDismissTimer(1_200);
    return () => {
      window.cancelAnimationFrame(frame);
      if (dismissTimer.current !== undefined) window.clearTimeout(dismissTimer.current);
      if (removeTimer.current !== undefined) window.clearTimeout(removeTimer.current);
    };
  }, [startDismissTimer]);

  const pause = (): void => {
    if (dismissTimer.current === undefined || exiting) return;
    window.clearTimeout(dismissTimer.current);
    dismissTimer.current = undefined;
    pausedRemaining.current = Math.max(expiresAt.current - Date.now(), 1_000);
  };
  const resume = (): void => {
    if (pausedRemaining.current === undefined || exiting) return;
    const remaining = pausedRemaining.current;
    pausedRemaining.current = undefined;
    startDismissTimer(remaining);
  };

  return <div
      className="settings-success-notification"
      role="status"
      aria-live="polite"
      data-state={exiting ? "exiting" : "entering"}
      data-visible={mounted && !exiting ? "true" : "false"}
      onMouseEnter={pause}
      onMouseLeave={resume}
    >
      <CircleCheck aria-hidden="true" />
      <span>{notice.text}</span>
  </div>;
}

/**
 * Native About must remain reachable even before a Orchestrator connection exists.
 * Keep this surface independent of controller-only settings so the desktop
 * application menu never falls through to a connection or recovery screen.
 */
export function StandaloneAboutPage({ snapshot, t }: {
  readonly snapshot: AppSnapshot;
  readonly t: Translator;
}): JSX.Element {
  return (
    <main id="main-content" className="route-page settings-page settings-page--standalone" tabIndex={-1}>
      <div className="settings-standalone-scroll">
        <div className="settings-content">
          <AboutSettings snapshot={snapshot} t={t} />
        </div>
      </div>
    </main>
  );
}

function SettingsHeading({ title, body }: { readonly title: string; readonly body: string }): JSX.Element {
  return <header className="settings-heading"><h2>{title}</h2><p>{body}</p></header>;
}

function SettingsSectionHeading({ title, body, actions }: { readonly title: string; readonly body?: string; readonly actions?: ReactNode }): JSX.Element {
  return <header className={cx("settings-section-heading", actions !== undefined && "settings-section-heading--with-actions")}><div className="settings-section-heading__copy"><h3>{title}</h3>{body !== undefined && <p>{body}</p>}</div>{actions !== undefined && <div className="settings-section-heading__actions">{actions}</div>}</header>;
}

interface SettingsSaveFeedback {
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly commit: (
    action: () => Promise<void>,
    messages: { readonly success: string; readonly failure: string }
  ) => Promise<void>;
  readonly dismissError: () => void;
}

function useSettingsSaveFeedback(onSuccess: (text: string) => void): SettingsSaveFeedback {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const generationRef = useRef(0);
  useEffect(() => () => { generationRef.current += 1; }, []);
  const commit = useCallback(async (
    action: () => Promise<void>,
    messages: { readonly success: string; readonly failure: string }
  ): Promise<void> => {
    const generation = ++generationRef.current;
    setPending(true);
    setError(undefined);
    try {
      await action();
      if (generationRef.current === generation) onSuccess(messages.success);
    } catch {
      if (generationRef.current === generation) setError(messages.failure);
    } finally {
      if (generationRef.current === generation) setPending(false);
    }
  }, [onSuccess]);
  const dismissError = useCallback(() => setError(undefined), []);
  return {
    pending,
    error,
    commit,
    dismissError
  };
}

export function AppearanceSettings({ controller, locale, theme, onSuccess, onOpenPi, showHeading = true, t }: { readonly controller: AppController; readonly locale: Locale; readonly theme: Theme; readonly onSuccess: (text: string) => void; readonly onOpenPi: () => void; readonly showHeading?: boolean; readonly t: Translator }): JSX.Element {
  const appearance = controller.state.preferences;
  const setTerminalSize = controller.setTerminalSize;
  const resetTerminalSize = useCallback(() => setTerminalSize(null), [setTerminalSize]);
  const localePreference = appearance.locale;
  const themeSave = useSettingsSaveFeedback(onSuccess);
  const layoutSave = useSettingsSaveFeedback(onSuccess);
  const setChatWidth = (mode: "standard" | "wide", percent: number) => layoutSave.commit(
    () => controller.setChatLayout(mode, percent), { success: t("settings.saved"), failure: t("settings.chatLayoutFailed") });
  const themePickerRef = useRef<HTMLDivElement>(null);
  const restoreThemeKeyboardFocusRef = useRef(false);
  const localeControllerAction = controller.setLocale;
  const localeOwner = useMemo(() => ({ action: localeControllerAction }), [localeControllerAction]);
  const committedLocaleOwnerRef = useRef<typeof localeOwner | undefined>(undefined);
  const localeFlightRef = useRef<{
    readonly owner: typeof localeOwner;
    readonly next: LocalePreference;
    readonly previous: LocalePreference;
    readonly nextEffective: Locale;
    readonly previousEffective: Locale;
    readonly reset: boolean;
    readonly focusSource: HTMLElement | null;
  } | undefined>(undefined);
  const localeFocusAfterSettleRef = useRef<typeof localeOwner | undefined>(undefined);
  const localeControlRef = useRef<HTMLDivElement>(null);
  const [localeFeedback, setLocaleFeedback] = useState<{
    readonly owner: typeof localeOwner;
    readonly pending: boolean;
    readonly preserveCustomized: boolean;
    readonly error?: string;
  }>({ owner: localeOwner, pending: false, preserveCustomized: false });
  const localePending = localeFeedback.owner === localeOwner && localeFeedback.pending;
  const localeError = localeFeedback.owner === localeOwner ? localeFeedback.error : undefined;
  const localeCustomized = localePreference !== DEFAULT_UI_PREFERENCES.locale
    || (localePending && localeFeedback.preserveCustomized);
  const [layoutResetBusy, setLayoutResetBusy] = useState(false);
  const [layoutResetError, setLayoutResetError] = useState<string>();
  const saveTheme = (next: Theme): void => {
    if (next === theme) return;
    void themeSave.commit(
      () => controller.setTheme(next),
      { success: t("settings.themeSaveSuccess"), failure: t("settings.themeSaveFailed") }
    );
  };
  const moveThemeSelection = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing || themeSave.pending) return;
    const picker = themePickerRef.current;
    const buttons = picker === null ? [] : [...picker.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    const currentIndex = buttons.indexOf(event.currentTarget);
    if (currentIndex < 0 || buttons.length === 0) return;
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? buttons.length - 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? (currentIndex - 1 + buttons.length) % buttons.length
          : event.key === "ArrowRight" || event.key === "ArrowDown"
            ? (currentIndex + 1) % buttons.length
            : undefined;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = buttons[nextIndex];
    restoreThemeKeyboardFocusRef.current = true;
    next?.focus();
    next?.click();
  };
  useEffect(() => {
    if (themeSave.pending || !restoreThemeKeyboardFocusRef.current) return;
    restoreThemeKeyboardFocusRef.current = false;
    themePickerRef.current?.querySelector<HTMLButtonElement>('button[role="radio"][aria-checked="true"]')?.focus();
  }, [theme, themeSave.error, themeSave.pending]);
  useLayoutEffect(() => {
    committedLocaleOwnerRef.current = localeOwner;
    return () => {
      if (committedLocaleOwnerRef.current === localeOwner) committedLocaleOwnerRef.current = undefined;
      if (localeFlightRef.current?.owner === localeOwner) localeFlightRef.current = undefined;
      if (localeFocusAfterSettleRef.current === localeOwner) localeFocusAfterSettleRef.current = undefined;
    };
  }, [localeOwner]);
  useLayoutEffect(() => {
    if (localePending || localeFocusAfterSettleRef.current !== localeOwner) return;
    localeFocusAfterSettleRef.current = undefined;
    localeControlRef.current?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus({ preventScroll: true });
  }, [localeCustomized, localeOwner, localePending]);
  const saveLocale = (next: LocalePreference, reset = false): void => {
    if (next === localePreference || localeFlightRef.current?.owner === localeOwner) return;
    const activeElement = localeControlRef.current?.ownerDocument.activeElement;
    const flight = {
      owner: localeOwner,
      next,
      previous: localePreference,
      nextEffective: resolveLocalePreference(next, controller.state.systemLocale),
      previousEffective: locale,
      reset,
      focusSource: reset && activeElement instanceof HTMLElement
        && activeElement.closest(".personalization-default-controls") !== null
        ? activeElement
        : null
    };
    localeFlightRef.current = flight;
    setLocaleFeedback({
      owner: localeOwner,
      pending: true,
      preserveCustomized: localePreference !== DEFAULT_UI_PREFERENCES.locale
        || next !== DEFAULT_UI_PREFERENCES.locale
    });
    const current = (): boolean => committedLocaleOwnerRef.current === localeOwner
      && localeFlightRef.current === flight;
    void (async () => {
      try {
        await localeOwner.action(next);
      } catch {
        if (!current()) return;
        localeFlightRef.current = undefined;
        setLocaleFeedback({
          owner: localeOwner,
          pending: false,
          preserveCustomized: false,
          error: translate(flight.previousEffective, "settings.localeSaveFailed")
        });
        return;
      }
      if (!current()) return;
      if (flight.reset && flight.focusSource !== null) {
        const activeElementAfterSave = flight.focusSource.ownerDocument.activeElement;
        if (activeElementAfterSave === flight.focusSource || activeElementAfterSave === flight.focusSource.ownerDocument.body) {
          localeFocusAfterSettleRef.current = localeOwner;
        }
      }
      localeFlightRef.current = undefined;
      setLocaleFeedback({ owner: localeOwner, pending: false, preserveCustomized: false });
      onSuccess(translate(flight.nextEffective, reset ? "settings.defaults.restored" : "settings.localeSaveSuccess"));
    })();
  };
  const resetLayout = async (): Promise<void> => {
    if (layoutResetBusy) return;
    setLayoutResetBusy(true);
    setLayoutResetError(undefined);
    try {
      const desktop = window.jokoDesktop;
      const failure = await resetWindowLayout({
        resetClient: controller.resetLayoutPreferences,
        ...(desktop?.capabilities.includes("layout.reset") === true
          ? { resetNative: () => desktop.layout.reset() }
          : {})
      });
      if (failure !== undefined) {
        const message = {
          native: "settings.layoutResetNativeFailed",
          client: "settings.layoutResetClientFailed",
          "client-and-native": "settings.layoutResetFailed",
          "inspector-retained": "settings.layoutResetInspectorRetained",
          "inspector-retained-and-native": "settings.layoutResetInspectorAndNative"
        } as const;
        setLayoutResetError(t(message[failure]));
        return;
      }
      onSuccess(t("settings.layoutResetSuccess"));
    } catch {
      setLayoutResetError(t("settings.layoutResetFailed"));
    } finally {
      setLayoutResetBusy(false);
    }
  };
  return (
    <>
      {showHeading && <SettingsHeading title={t("settings.appearance")} body={t("settings.appearanceBody")} />}
      <div className="settings-card-stack">
      <section className="settings-card">
        <div className="setting-row">
          <div><strong>{t("settings.theme")}</strong><span>{t("settings.themeBody")}</span>{themeSave.pending && <span role="status">{t("common.working")}</span>}</div>
          <div ref={themePickerRef} className="theme-picker" role="radiogroup" aria-label={t("settings.theme")} aria-busy={themeSave.pending}><ThemeButton value="system" current={theme} label={t("settings.system")} icon={<Monitor />} disabled={themeSave.pending} onChange={saveTheme} onKeyDown={moveThemeSelection} /><ThemeButton value="light" current={theme} label={t("settings.light")} icon={<Sun />} disabled={themeSave.pending} onChange={saveTheme} onKeyDown={moveThemeSelection} /><ThemeButton value="dark" current={theme} label={t("settings.dark")} icon={<Moon />} disabled={themeSave.pending} onChange={saveTheme} onKeyDown={moveThemeSelection} /></div>
        </div>
        {themeSave.error !== undefined && <ErrorBanner message={themeSave.error} dismissLabel={t("common.dismiss")} onClose={themeSave.dismissError} />}
        <div className="setting-row">
          <div><strong>{t("settings.locale")}</strong><span>{t("settings.localeBody")}</span>{localePending && <span role="status">{t("common.working")}</span>}</div>
          <div ref={localeControlRef} className="composer-send-shortcut-actions">
            <DefaultOverrideControls
              customized={localeCustomized}
              disabled={localePending}
              busy={localePending}
              t={t}
              onReset={() => saveLocale(DEFAULT_UI_PREFERENCES.locale, true)}
            />
            <SelectControl value={localePreference === "en-XA" ? "en" : localePreference}
              disabled={localePending} aria-busy={localePending} aria-label={t("settings.locale")}
              onChange={(event) => saveLocale(event.target.value as LocalePreference)}>
              <option value="system">{t("settings.system")}</option>
              <option value="en">{t("language.en")}</option>
              <option value="zh-CN">{t("language.zh-CN")}</option>
            </SelectControl>
          </div>
        </div>
        {localeError !== undefined && <ErrorBanner message={localeError} dismissLabel={t("common.dismiss")} onClose={() => setLocaleFeedback((current) => current.owner === localeOwner ? { ...current, error: undefined } : current)} />}
        <button type="button" className="setting-row settings-row-link" onClick={onOpenPi}>
          <div>
            <strong><Braces aria-hidden="true" />{t("settings.pi")}</strong>
            <span>{t("settings.piBody")}</span>
          </div>
          <ChevronRight aria-hidden="true" />
        </button>
      </section>
      <section className="settings-card appearance-font-card" aria-label={t("settings.appearance.fonts")}>
        <FontFamilySetting
          label={t("settings.appearance.uiFamily")}
          description={t("settings.appearance.uiFamilyBody")}
          value={appearance.uiFamily}
          presets={[
            { id: "default", label: t("settings.appearance.fontDefault"), family: "" },
            { id: "codexStyle", label: t("settings.appearance.fontCodexStyle"), family: '-apple-system, BlinkMacSystemFont, "Segoe UI"' },
            { id: "harmonyOS", label: t("settings.appearance.fontHarmonyOS"), family: '"HarmonyOS Sans SC"' }
          ]}
          preview={t("settings.appearance.uiPreview")}
          fallback="var(--app-font-ui-default)"
          onChange={controller.setUiFamily}
          onSuccess={onSuccess}
          t={t}
        />
        <FontSizeSetting
          label={t("settings.appearance.uiSize")}
          description={t("settings.appearance.uiSizeBody")}
          value={appearance.uiSize}
          min={12}
          max={24}
          defaultValue={14}
          normalize={clampUiSize}
          onChange={controller.setUiSize}
          onSuccess={onSuccess}
          t={t}
        />
        <FontFamilySetting
          label={t("settings.appearance.codeFamily")}
          description={t("settings.appearance.codeFamilyBody")}
          value={appearance.codeFamily}
          presets={[
            { id: "default", label: t("settings.appearance.fontDefault"), family: "" },
            { id: "jetbrainsMono", label: t("settings.appearance.fontJetBrains"), family: '"JetBrains Mono Variable", "JetBrains Mono"' }
          ]}
          preview={'// preview 0O 1lI\nconst greet = (name: string, n = 3): string =>\n  `Hello, ${name}!`.repeat(n);\nif (greet("AI", 0).length !== 0) throw new Error("oops");'}
          previewLanguage="typescript"
          fallback="var(--app-font-code-default)"
          onChange={controller.setCodeFamily}
          onSuccess={onSuccess}
          t={t}
        />
        <FontSizeSetting
          label={t("settings.appearance.codeSize")}
          description={t("settings.appearance.codeSizeBody")}
          value={appearance.codeSize}
          min={10}
          max={24}
          defaultValue={14}
          normalize={clampCodeSize}
          onChange={controller.setCodeSize}
          onSuccess={onSuccess}
          t={t}
        />
        <FontFamilySetting
          label={t("settings.appearance.terminalFamily")}
          description={t("settings.appearance.terminalFamilyBody")}
          value={appearance.terminalFamily}
          presets={[
            { id: "default", label: t("settings.appearance.terminalMatchCodeFont"), family: "" },
            { id: "jetbrainsMono", label: t("settings.appearance.fontJetBrains"), family: '"JetBrains Mono Variable", "JetBrains Mono"' }
          ]}
          preview={"$ git status --short\n M src/index.ts"}
          fallback="var(--font-mono)"
          onChange={controller.setTerminalFamily}
          onSuccess={onSuccess}
          t={t}
        />
        <FontSizeSetting
          label={t("settings.appearance.terminalSize")}
          description={t("settings.appearance.terminalSizeBody")}
          value={appearance.terminalSize ?? appearance.codeSize}
          min={10}
          max={24}
          defaultValue={appearance.codeSize}
          normalize={clampCodeSize}
          onChange={setTerminalSize}
          resetOverride={{ customized: appearance.terminalSize !== null, restore: resetTerminalSize }}
          onSuccess={onSuccess}
          t={t}
        />
      </section>
      <section className="settings-card">
        <div className="setting-row">
          <div><strong>{t("settings.chatLayout")}</strong>{layoutSave.pending && <span role="status">{t("common.working")}</span>}</div>
          <div className="composer-send-shortcut-actions">
            <DefaultOverrideControls
              customized={appearance.chatLayout !== DEFAULT_UI_PREFERENCES.chatLayout || appearance.chatWidthPercent !== DEFAULT_UI_PREFERENCES.chatWidthPercent}
              disabled={layoutSave.pending}
              busy={layoutSave.pending}
              t={t}
              onReset={() => void layoutSave.commit(
                () => controller.setChatLayout(DEFAULT_UI_PREFERENCES.chatLayout, DEFAULT_UI_PREFERENCES.chatWidthPercent),
                { success: t("settings.defaults.restored"), failure: t("settings.chatLayoutFailed") }
              )}
            />
            <select aria-label={t("settings.chatLayout")} value={appearance.chatLayout} disabled={layoutSave.pending} aria-busy={layoutSave.pending}
              onChange={event => void setChatWidth(event.target.value === "wide" ? "wide" : "standard", appearance.chatWidthPercent)}>
              <option value="standard">{t("settings.standard")}</option><option value="wide">{t("settings.chatWide")}</option>
            </select>
          </div>
        </div>
        {appearance.chatLayout === "wide" && <label className="setting-row"><strong>{t("settings.chatWidth")}</strong>
          <span><input type="range" aria-label={t("settings.chatWidth")} min="50" max="100" step="5" value={appearance.chatWidthPercent} disabled={layoutSave.pending} aria-valuetext={`${appearance.chatWidthPercent}%`}
            onChange={event => void setChatWidth("wide", Number(event.target.value))} /> {appearance.chatWidthPercent}%</span>
        </label>}
        {layoutSave.error && <ErrorBanner message={layoutSave.error} dismissLabel={t("common.dismiss")} onClose={layoutSave.dismissError} />}
      </section>
      <DockIconSection t={t} />
      <WallpaperSection t={t} />
      <section className="settings-card" aria-label={t("settings.layoutResetTitle")}>
        <div className="setting-row">
          <div><strong>{t("settings.layoutResetTitle")}</strong><span>{t("settings.layoutResetBody")}</span></div>
          <Button disabled={layoutResetBusy} onClick={() => void resetLayout()}><RotateCcw aria-hidden="true" />{layoutResetBusy ? t("common.working") : t("settings.layoutResetAction")}</Button>
        </div>
        {layoutResetError !== undefined && <ErrorBanner message={layoutResetError} dismissLabel={t("common.dismiss")} onClose={() => setLayoutResetError(undefined)} />}
      </section>
      </div>
    </>
  );
}

type KeepAwakeError = "load" | "save";

interface KeepAwakeOwner {
  readonly desktop: JokoDesktopApi;
  readonly generation: number;
  hintRevision: number;
}

interface KeepAwakeFlight {
  readonly owner: KeepAwakeOwner;
  readonly startingHintRevision: number;
}

function useDesktopKeepAwakeSetting(
  desktop: JokoDesktopApi | undefined,
  available: boolean
): {
  readonly enabled: boolean | undefined;
  readonly busy: boolean;
  readonly error: KeepAwakeError | undefined;
  readonly dismissError: () => void;
  readonly change: (enabled: boolean) => void;
} {
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<KeepAwakeError>();
  const generationRef = useRef(0);
  const ownerRef = useRef<KeepAwakeOwner | undefined>(undefined);
  const flightRef = useRef<KeepAwakeFlight | undefined>(undefined);

  useEffect(() => {
    const generation = ++generationRef.current;
    flightRef.current = undefined;
    setBusy(false);
    setError(undefined);
    if (!available || desktop === undefined) {
      ownerRef.current = undefined;
      setEnabled(undefined);
      return;
    }

    const owner: KeepAwakeOwner = { desktop, generation, hintRevision: 0 };
    ownerRef.current = owner;
    setEnabled(undefined);
    const current = (): boolean => ownerRef.current === owner && generationRef.current === generation;
    // Capture before subscribing so even a synchronous current-value push wins
    // over the initial read that is started after the listener is installed.
    const initialHintRevision = owner.hintRevision;
    const unsubscribe = desktop.power.onKeepAwakeChanged((settings) => {
      if (!current()) return;
      owner.hintRevision += 1;
      setEnabled(settings.enabled);
      setError((value) => value === "load" ? undefined : value);
    });
    void desktop.power.getKeepAwake().then((settings) => {
      if (!current() || owner.hintRevision !== initialHintRevision) return;
      setEnabled(settings.enabled);
    }).catch(() => {
      if (!current() || owner.hintRevision !== initialHintRevision) return;
      setEnabled(undefined);
      setError("load");
    });

    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
        flightRef.current = undefined;
      }
      unsubscribe();
    };
  }, [available, desktop]);

  const change = useCallback((next: boolean): void => {
    const owner = ownerRef.current;
    if (owner === undefined || flightRef.current?.owner === owner) return;
    const flight: KeepAwakeFlight = {
      owner,
      startingHintRevision: owner.hintRevision
    };
    flightRef.current = flight;
    setError(undefined);
    setBusy(true);
    setEnabled(next);
    const current = (): boolean => ownerRef.current === owner
      && generationRef.current === owner.generation
      && flightRef.current === flight;
    void (async () => {
      try {
        const confirmed = await owner.desktop.power.setKeepAwake(next);
        if (!current()) return;
        // A push received after this intent is a newer Main-owned projection.
        if (owner.hintRevision === flight.startingHintRevision) setEnabled(confirmed.enabled);
      } catch {
        if (!current()) return;
        const recoveryHintRevision = owner.hintRevision;
        try {
          const confirmed = await owner.desktop.power.getKeepAwake();
          if (!current()) return;
          if (owner.hintRevision === recoveryHintRevision) setEnabled(confirmed.enabled);
        } catch {
          if (!current()) return;
          // Do not preserve an optimistic value when Main cannot confirm it.
          if (owner.hintRevision === recoveryHintRevision) setEnabled(undefined);
        }
        if (!current()) return;
        setError("save");
      }
      if (!current()) return;
      flightRef.current = undefined;
      setBusy(false);
    })();
  }, []);
  const dismissError = useCallback(() => setError(undefined), []);

  return {
    enabled,
    busy,
    error,
    dismissError,
    change
  };
}

type ActivationClickError = "load" | "save";

interface ActivationClickOwner {
  readonly desktop: JokoDesktopApi;
  readonly generation: number;
  hintRevision: number;
  confirmed: boolean | undefined;
}

interface ActivationClickFlight {
  readonly owner: ActivationClickOwner;
  readonly startingHintRevision: number;
  readonly fallbackConfirmed: boolean;
}

function useDesktopActivationClickSetting(
  desktop: JokoDesktopApi | undefined,
  available: boolean
): {
  readonly enabled: boolean | undefined;
  readonly busy: boolean;
  readonly error: ActivationClickError | undefined;
  readonly dismissError: () => void;
  readonly change: (enabled: boolean) => void;
} {
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ActivationClickError>();
  const generationRef = useRef(0);
  const ownerRef = useRef<ActivationClickOwner | undefined>(undefined);
  const flightRef = useRef<ActivationClickFlight | undefined>(undefined);

  useEffect(() => {
    const generation = ++generationRef.current;
    flightRef.current = undefined;
    setBusy(false);
    setError(undefined);
    if (!available || desktop === undefined) {
      ownerRef.current = undefined;
      setEnabled(undefined);
      return;
    }

    const owner: ActivationClickOwner = {
      desktop,
      generation,
      hintRevision: 0,
      confirmed: undefined
    };
    ownerRef.current = owner;
    setEnabled(undefined);
    const current = (): boolean => ownerRef.current === owner && generationRef.current === generation;
    const applyConfirmed = (confirmed: boolean): void => {
      owner.confirmed = confirmed;
      setEnabled(confirmed);
      writeActivationClickPreference(confirmed);
    };
    const initialHintRevision = owner.hintRevision;
    const unsubscribe = desktop.windowInteraction.onChanged((settings) => {
      if (!current()) return;
      owner.hintRevision += 1;
      applyConfirmed(settings.swallowActivationClick);
      setError((value) => value === "load" ? undefined : value);
    });
    void desktop.windowInteraction.get().then((settings) => {
      if (!current() || owner.hintRevision !== initialHintRevision) return;
      applyConfirmed(settings.swallowActivationClick);
    }).catch(() => {
      if (!current() || owner.hintRevision !== initialHintRevision) return;
      owner.confirmed = undefined;
      setEnabled(undefined);
      setError("load");
    });

    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
        flightRef.current = undefined;
      }
      unsubscribe();
    };
  }, [available, desktop]);

  const change = useCallback((next: boolean): void => {
    const owner = ownerRef.current;
    if (owner === undefined || owner.confirmed === undefined || flightRef.current?.owner === owner) return;
    const flight: ActivationClickFlight = {
      owner,
      startingHintRevision: owner.hintRevision,
      fallbackConfirmed: owner.confirmed
    };
    flightRef.current = flight;
    setError(undefined);
    setBusy(true);
    setEnabled(next);
    writeActivationClickPreference(next);
    const current = (): boolean => ownerRef.current === owner
      && generationRef.current === owner.generation
      && flightRef.current === flight;
    const applyConfirmed = (confirmed: boolean): void => {
      owner.confirmed = confirmed;
      setEnabled(confirmed);
      writeActivationClickPreference(confirmed);
    };
    void (async () => {
      try {
        const confirmed = await owner.desktop.windowInteraction.setSwallowActivationClick(next);
        if (!current()) return;
        if (owner.hintRevision === flight.startingHintRevision) {
          applyConfirmed(confirmed.swallowActivationClick);
        }
      } catch {
        if (!current()) return;
        try {
          const confirmed = await owner.desktop.windowInteraction.get();
          if (!current()) return;
          if (owner.hintRevision === flight.startingHintRevision) {
            applyConfirmed(confirmed.swallowActivationClick);
          }
        } catch {
          if (!current()) return;
          if (owner.hintRevision === flight.startingHintRevision) {
            // The control is actionable only after a confirmed read or hint, so
            // this always removes the optimistic projection without guessing.
            applyConfirmed(flight.fallbackConfirmed);
          }
        }
        if (!current()) return;
        setError("save");
      }
      if (!current()) return;
      flightRef.current = undefined;
      setBusy(false);
    })();
  }, []);
  const dismissError = useCallback(() => setError(undefined), []);

  return {
    enabled,
    busy,
    error,
    dismissError,
    change
  };
}

type AwayGuardUiPreviewState = "idle" | "starting" | "permission" | "unavailable" | "checkFailed";

type DesktopAwayGuardApi = NonNullable<JokoDesktopApi["awayGuard"]>;
type DesktopAwayGuardState = Awaited<ReturnType<DesktopAwayGuardApi["get"]>>;

function useDesktopAwayGuardSetting(desktop: JokoDesktopApi | undefined, available: boolean) {
  const api = available ? desktop?.awayGuard : undefined;
  const [state, setState] = useState<DesktopAwayGuardState>();
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [preview, setPreview] = useState<AwayGuardUiPreviewState>("idle");
  const [invalidImage, setInvalidImage] = useState(false);
  const ownerRef = useRef<{
    api: DesktopAwayGuardApi;
    revision: number;
    reading: number;
    saving: boolean;
    previewing: boolean;
  } | undefined>(undefined);

  const refresh = useCallback(async () => {
    const owner = ownerRef.current;
    if (!owner) return;
    const revision = owner.revision;
    const read = ++owner.reading;
    const current = () => ownerRef.current === owner && owner.revision === revision && owner.reading === read;
    try {
      const next = await owner.api.get();
      if (!current()) return;
      setState(next);
      setReadFailed(false);
    } catch {
      if (current()) setReadFailed(true);
    }
  }, []);

  useEffect(() => {
    setState(undefined);
    setBusy(false);
    setReadFailed(false);
    setSaveFailed(false);
    setPreview("idle");
    setInvalidImage(false);
    if (!api) return;
    const owner = { api, revision: 0, reading: 0, saving: false, previewing: false };
    ownerRef.current = owner;
    const unsubscribe = api.onChanged((next) => {
      if (ownerRef.current !== owner) return;
      owner.revision++;
      setState(next);
      setReadFailed(false);
    });
    if (owner.revision === 0) void refresh();
    return () => {
      ownerRef.current = undefined;
      unsubscribe();
    };
  }, [api, refresh]);

  const save = async (write: (api: DesktopAwayGuardApi) => Promise<DesktopAwayGuardState | "invalidImage">) => {
    const owner = ownerRef.current;
    if (!owner || owner.saving) return;
    owner.saving = true;
    const revision = ++owner.revision;
    setBusy(true);
    setSaveFailed(false);
    setInvalidImage(false);
    try {
      const next = await write(owner.api);
      if (ownerRef.current === owner && owner.revision === revision) {
        if (next === "invalidImage") {
          setInvalidImage(true);
          return;
        }
        owner.revision++;
        setState(next);
        setReadFailed(false);
      }
    } catch {
      if (ownerRef.current !== owner) return;
      setSaveFailed(true);
      if (owner.revision === revision) await refresh();
    } finally {
      if (ownerRef.current === owner) {
        owner.saving = false;
        setBusy(false);
      }
    }
  };

  const setEnabled = (enabled: boolean) => {
    if (!ownerRef.current?.previewing) setPreview("idle");
    return save(api => api.setEnabled(enabled));
  };
  const setDelay = (delay: DesktopAwayGuardState["delaySeconds"]) => save(api => api.setDelay(delay));

  const startPreview = async () => {
    const owner = ownerRef.current;
    if (!owner || owner.previewing || !owner.api.preview) return;
    owner.previewing = true;
    setPreview("starting");
    try {
      const result = await owner.api.preview();
      if (ownerRef.current !== owner) return;
      setPreview(result.ok ? "idle" : result.reason);
      await refresh();
    } catch {
      if (ownerRef.current === owner) setPreview("unavailable");
    } finally {
      owner.previewing = false;
    }
  };

  const chooseImage = () => save(async current => {
    if (!current.chooseImage) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return current.chooseImage();
  });
  const clearImage = () => save(async current => {
    if (!current.clearImage) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return current.clearImage();
  });
  const setAppearance = (appearance: "default" | "black" | "custom") => save(async current => {
    if (!current.setAppearance) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return current.setAppearance(appearance);
  });
  return { state, busy, readFailed, saveFailed, invalidImage, preview, refresh, setEnabled, setDelay, setAppearance, startPreview, chooseImage, clearImage };
}

export function GeneralSettings({ controller, snapshot, runAction, onSuccess, showHeading = true, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runAction: RunAction;
  readonly onSuccess: (text: string) => void;
  readonly showHeading?: boolean;
  readonly t: Translator;
}): JSX.Element {
  const desktop = typeof window === "undefined" ? undefined : window.jokoDesktop;
  const notificationAvailable = desktop?.capabilities.includes("notifications.session") === true;
  const powerAvailable = desktop?.capabilities.includes("power.keepAwake") === true;
  const awayGuardAvailable = desktop?.capabilities.includes("away.guard") === true && desktop?.awayGuard !== undefined;
  const activationClickAvailable = desktop?.capabilities.includes("window.activationClick") === true &&
    (desktop.platform === "win32" || desktop.platform === "darwin");
  const keepAwake = useDesktopKeepAwakeSetting(desktop, powerAvailable);
  const awayGuard = useDesktopAwayGuardSetting(desktop, awayGuardAvailable);
  const awayGuardActive = awayGuard.state?.available === true && awayGuard.state.enabled === true;
  const activationClick = useDesktopActivationClickSetting(desktop, activationClickAvailable);
  const notificationControllerAction = controller.setSessionNotificationsEnabled;
  const notificationOwner = useMemo(() => ({ action: notificationControllerAction }), [notificationControllerAction]);
  const committedNotificationOwnerRef = useRef<typeof notificationOwner | undefined>(undefined);
  const notificationFlightRef = useRef<{
    readonly owner: typeof notificationOwner;
    readonly reset: boolean;
    readonly focusSource: HTMLElement | null;
  } | undefined>(undefined);
  const notificationFocusAfterSettleRef = useRef<typeof notificationOwner | undefined>(undefined);
  const notificationSwitchRef = useRef<HTMLButtonElement>(null);
  const [notificationFeedback, setNotificationFeedback] = useState<{
    readonly owner: typeof notificationOwner;
    readonly pending: boolean;
    readonly preserveCustomized: boolean;
    readonly error?: string;
  }>({ owner: notificationOwner, pending: false, preserveCustomized: false });
  const controllerShortcutAction = controller.setComposerSendShortcut;
  const shortcutOwner = useMemo(() => ({ action: controllerShortcutAction }), [controllerShortcutAction]);
  const committedShortcutOwnerRef = useRef<typeof shortcutOwner | undefined>(undefined);
  const shortcutFlightRef = useRef<typeof shortcutOwner | undefined>(undefined);
  const [shortcutFeedback, setShortcutFeedback] = useState<{
    readonly owner: typeof shortcutOwner;
    readonly pending: boolean;
    readonly preserveCustomized: boolean;
    readonly error?: string;
  }>({ owner: shortcutOwner, pending: false, preserveCustomized: false });
  const notificationPending = notificationFeedback.owner === notificationOwner && notificationFeedback.pending;
  const notificationError = notificationFeedback.owner === notificationOwner ? notificationFeedback.error : undefined;
  const notificationCustomized = controller.state.preferences.sessionNotificationsEnabled
    !== DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled
    || (notificationPending && notificationFeedback.preserveCustomized);
  const shortcutPending = shortcutFeedback.owner === shortcutOwner && shortcutFeedback.pending;
  const shortcutError = shortcutFeedback.owner === shortcutOwner ? shortcutFeedback.error : undefined;
  const shortcutCustomized = controller.state.preferences.composerSendShortcut !== DEFAULT_UI_PREFERENCES.composerSendShortcut
    || (shortcutPending && shortcutFeedback.preserveCustomized);
  const controllerFollowUpAction = controller.setComposerFollowUpBehavior;
  const followUpOwner = useMemo(() => ({ action: controllerFollowUpAction }), [controllerFollowUpAction]);
  const committedFollowUpOwnerRef = useRef<typeof followUpOwner | undefined>(undefined);
  const followUpFlightRef = useRef<typeof followUpOwner | undefined>(undefined);
  const [followUpFeedback, setFollowUpFeedback] = useState<{
    readonly owner: typeof followUpOwner;
    readonly pending: boolean;
    readonly preserveCustomized: boolean;
    readonly error?: string;
  }>({ owner: followUpOwner, pending: false, preserveCustomized: false });
  const followUpPending = followUpFeedback.owner === followUpOwner && followUpFeedback.pending;
  const followUpError = followUpFeedback.owner === followUpOwner ? followUpFeedback.error : undefined;
  const followUpCustomized = controller.state.preferences.composerFollowUpBehavior !== DEFAULT_UI_PREFERENCES.composerFollowUpBehavior
    || (followUpPending && followUpFeedback.preserveCustomized);

  useLayoutEffect(() => {
    committedNotificationOwnerRef.current = notificationOwner;
    return () => {
      if (committedNotificationOwnerRef.current === notificationOwner) {
        committedNotificationOwnerRef.current = undefined;
      }
      if (notificationFlightRef.current?.owner === notificationOwner) {
        notificationFlightRef.current = undefined;
      }
      if (notificationFocusAfterSettleRef.current === notificationOwner) {
        notificationFocusAfterSettleRef.current = undefined;
      }
    };
  }, [notificationOwner]);
  useLayoutEffect(() => {
    if (notificationPending || notificationFocusAfterSettleRef.current !== notificationOwner) return;
    notificationFocusAfterSettleRef.current = undefined;
    notificationSwitchRef.current?.focus({ preventScroll: true });
  }, [notificationOwner, notificationPending, notificationCustomized]);

  useLayoutEffect(() => {
    committedShortcutOwnerRef.current = shortcutOwner;
    return () => {
      if (committedShortcutOwnerRef.current === shortcutOwner) committedShortcutOwnerRef.current = undefined;
      if (shortcutFlightRef.current === shortcutOwner) shortcutFlightRef.current = undefined;
    };
  }, [shortcutOwner]);

  useLayoutEffect(() => {
    committedFollowUpOwnerRef.current = followUpOwner;
    return () => {
      if (committedFollowUpOwnerRef.current === followUpOwner) committedFollowUpOwnerRef.current = undefined;
      if (followUpFlightRef.current === followUpOwner) followUpFlightRef.current = undefined;
    };
  }, [followUpOwner]);

  const changeNotifications = (enabled: boolean, reset = false): void => {
    if (!notificationAvailable || notificationFlightRef.current?.owner === notificationOwner) return;
    const activeElement = notificationSwitchRef.current?.ownerDocument.activeElement;
    const flight = {
      owner: notificationOwner,
      reset,
      focusSource: reset && activeElement instanceof HTMLElement
        && activeElement.closest(".personalization-default-controls") !== null
        ? activeElement
        : null
    };
    notificationFlightRef.current = flight;
    setNotificationFeedback({
      owner: notificationOwner,
      pending: true,
      preserveCustomized: controller.state.preferences.sessionNotificationsEnabled
        !== DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled
        || enabled !== DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled
    });
    const current = (): boolean => committedNotificationOwnerRef.current === notificationOwner
      && notificationFlightRef.current === flight;
    void (async () => {
      try {
        await notificationOwner.action(enabled);
      } catch {
        if (!current()) return;
        notificationFlightRef.current = undefined;
        setNotificationFeedback({
          owner: notificationOwner,
          pending: false,
          preserveCustomized: false,
          error: t("settings.sessionNotificationsSaveFailed")
        });
        return;
      }
      if (!current()) return;
      if (flight.reset && flight.focusSource !== null) {
        const activeElement = flight.focusSource.ownerDocument.activeElement;
        if (activeElement === flight.focusSource || activeElement === flight.focusSource.ownerDocument.body) {
          notificationFocusAfterSettleRef.current = notificationOwner;
        }
      }
      notificationFlightRef.current = undefined;
      setNotificationFeedback({ owner: notificationOwner, pending: false, preserveCustomized: false });
      onSuccess(t(reset
        ? "settings.defaults.restored"
        : enabled
          ? "settings.sessionNotificationsEnabled"
          : "settings.sessionNotificationsDisabled"));
    })();
  };

  const changeComposerSendShortcut = (
    composerShortcut: "enter" | "smart" | "modifier-enter",
    reset = false
  ): void => {
    if (shortcutFlightRef.current === shortcutOwner) return;
    if (composerVoiceShortcutsConflict(
      composerShortcut,
      readVoiceInputPreferences().shortcut,
      currentAppShortcutPlatform()
    )) {
      setShortcutFeedback((current) => ({
        owner: shortcutOwner,
        pending: current.owner === shortcutOwner && current.pending,
        preserveCustomized: current.owner === shortcutOwner && current.preserveCustomized,
        error: t("settings.composerVoiceShortcutConflict")
      }));
      return;
    }
    const flight = shortcutOwner;
    shortcutFlightRef.current = flight;
    setShortcutFeedback({
      owner: flight,
      pending: true,
      preserveCustomized: controller.state.preferences.composerSendShortcut !== DEFAULT_UI_PREFERENCES.composerSendShortcut
    });
    const current = (): boolean => committedShortcutOwnerRef.current === flight && shortcutFlightRef.current === flight;
    void (async () => {
      try {
        await flight.action(composerShortcut);
      } catch {
        if (!current()) return;
        shortcutFlightRef.current = undefined;
        setShortcutFeedback({
          owner: flight,
          pending: false,
          preserveCustomized: false,
          error: t("settings.shortcuts.errors.saveFailed")
        });
        return;
      }
      if (!current()) return;
      shortcutFlightRef.current = undefined;
      setShortcutFeedback({ owner: flight, pending: false, preserveCustomized: false });
      onSuccess(t(reset ? "settings.defaults.restored" : "settings.saved"));
    })();
  };

  const changeComposerFollowUpBehavior = (
    behavior: "queue" | "steer",
    reset = false
  ): void => {
    if (followUpFlightRef.current === followUpOwner) return;
    const flight = followUpOwner;
    followUpFlightRef.current = flight;
    setFollowUpFeedback({
      owner: flight,
      pending: true,
      preserveCustomized: controller.state.preferences.composerFollowUpBehavior !== DEFAULT_UI_PREFERENCES.composerFollowUpBehavior
        || behavior !== DEFAULT_UI_PREFERENCES.composerFollowUpBehavior
    });
    const current = (): boolean => committedFollowUpOwnerRef.current === flight && followUpFlightRef.current === flight;
    void (async () => {
      try {
        await flight.action(behavior);
      } catch {
        if (!current()) return;
        followUpFlightRef.current = undefined;
        setFollowUpFeedback({
          owner: flight,
          pending: false,
          preserveCustomized: false,
          error: t("settings.composerFollowUpFailed")
        });
        return;
      }
      if (!current()) return;
      followUpFlightRef.current = undefined;
      setFollowUpFeedback({ owner: flight, pending: false, preserveCustomized: false });
      onSuccess(t(reset ? "settings.defaults.restored" : "settings.saved"));
    })();
  };

  return <>
    {showHeading && <SettingsHeading title={t("settings.general")} body={t("settings.generalBody")} />}
    {notificationError !== undefined && <ErrorBanner message={notificationError} onClose={() => setNotificationFeedback((current) => current.owner === notificationOwner
      ? { ...current, error: undefined }
      : current)} />}
    {shortcutError !== undefined && <ErrorBanner message={shortcutError} onClose={() => setShortcutFeedback((current) => current.owner === shortcutOwner
      ? { ...current, error: undefined }
      : current)} />}
    {followUpError !== undefined && <ErrorBanner message={followUpError} onClose={() => setFollowUpFeedback((current) => current.owner === followUpOwner
      ? { ...current, error: undefined }
      : current)} />}
    {keepAwake.error !== undefined && <ErrorBanner
      message={t(keepAwake.error === "load" ? "settings.keepAwakeLoadFailed" : "settings.keepAwakeSaveFailed")}
      onClose={keepAwake.dismissError}
    />}
    {activationClick.error !== undefined && <ErrorBanner
      message={t(activationClick.error === "load" ? "settings.activationClickLoadFailed" : "settings.activationClickSaveFailed")}
      onClose={activationClick.dismissError}
    />}
    <section className="settings-card desktop-behavior-settings">
      <div className="setting-row">
        <div>
          <strong><Bell aria-hidden="true" />{t("settings.sessionNotifications")}</strong>
          <span>{notificationAvailable ? t("settings.sessionNotificationsBody") : t("settings.desktopOnly")}</span>
          {notificationPending && <span role="status">{t("common.working")}</span>}
        </div>
        <div className="composer-send-shortcut-actions">
          <DefaultOverrideControls
            customized={notificationCustomized}
            disabled={!notificationAvailable || notificationPending}
            busy={notificationPending}
            t={t}
            onReset={() => changeNotifications(DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled, true)}
          />
          <SwitchControl
            controlRef={notificationSwitchRef}
            checked={controller.state.preferences.sessionNotificationsEnabled}
            disabled={!notificationAvailable || notificationPending}
            aria-busy={notificationPending}
            aria-label={t("settings.sessionNotifications")}
            onChange={(event) => changeNotifications(event.target.checked)}
          />
        </div>
      </div>
      <div className="setting-row">
        <div>
          <strong><Power aria-hidden="true" />{t("settings.keepAwake")}</strong>
          <span>{powerAvailable ? t(awayGuardActive ? "settings.keepAwakeIncludedByAwayGuard" : "settings.keepAwakeBody") : t("settings.desktopOnly")}</span>
          {keepAwake.busy && <span role="status">{t("common.working")}</span>}
        </div>
        <SwitchControl
            checked={keepAwake.enabled === true || awayGuardActive}
            disabled={!powerAvailable || awayGuardActive || keepAwake.enabled === undefined || keepAwake.busy}
            aria-busy={keepAwake.busy}
            aria-label={t("settings.keepAwake")}
            onChange={(event) => keepAwake.change(event.target.checked)}
          />
      </div>
      {(awayGuard.state?.available === true || awayGuard.readFailed) && (
        <>
          <div className="setting-row">
            <div>
              <strong id="away-guard-setting"><Shield aria-hidden="true" />{t("settings.awayGuard.title")}</strong>
              <span>{t(desktop?.platform === "linux" ? "settings.awayGuard.linuxBody" : "settings.awayGuard.body")}</span>
              {awayGuard.saveFailed && <span role="alert">{t("settings.awayGuard.saveFailed")}</span>}
              {(awayGuard.preview === "permission" || (awayGuard.preview === "idle" && !awayGuard.readFailed && awayGuardActive && awayGuard.state?.permission === "missing")) && (
                <div className="setting-row-actions" role="alert">
                  <span>{t("settings.awayGuard.permissionMissing")}</span>
                  {awayGuard.state?.permissionAppPath && <code>{awayGuard.state.permissionAppPath}</code>}
                  {desktop?.globalVoice?.openAccessibility && (
                    <Button type="button" tone="ghost" onClick={() => { void desktop.globalVoice?.openAccessibility().finally(() => void awayGuard.refresh()); }}>
                      {t("settings.awayGuard.openAccessibility")}
                    </Button>
                  )}
                </div>
              )}
              {(awayGuard.preview === "checkFailed" || (awayGuard.preview === "idle" && (awayGuard.readFailed || (awayGuardActive && awayGuard.state?.permission === "unknown")))) && (
                <div className="setting-row-actions" role="alert">
                  <span>{t("settings.awayGuard.checkFailed")}</span>
                  <Button type="button" tone="ghost" onClick={() => void awayGuard.refresh()}>
                    {t("settings.awayGuard.recheck")}
                  </Button>
                </div>
              )}
              {(awayGuard.preview === "unavailable" || (awayGuard.preview === "idle" && awayGuard.state?.backgroundFailure !== undefined)) && (
                <span role="alert">{t("settings.awayGuard.unavailable")}</span>
              )}
              {desktop?.awayGuard?.preview && <div className="setting-row-actions" aria-live="polite">
                <Button
                  type="button"
                  tone="ghost"
                  disabled={awayGuard.preview === "starting" || awayGuard.state?.available !== true}
                  onClick={() => void awayGuard.startPreview()}
                >
                  {t("settings.awayGuard.preview")}
                </Button>
                {awayGuard.preview === "starting" && <span>{t("settings.awayGuard.previewStarting")}</span>}
              </div>}
            </div>
            <SwitchControl
              checked={awayGuardActive}
              disabled={awayGuard.busy || awayGuard.state?.available !== true}
              aria-busy={awayGuard.busy}
              aria-label={t("settings.awayGuard.title")}
              onChange={(event) => void awayGuard.setEnabled(event.target.checked)}
            />
          </div>
          {awayGuardActive && awayGuard.state && (
            <div className="setting-row">
              <div>
                <strong id="away-guard-delay">{t("settings.awayGuard.delay")}</strong>
                <span>{t("settings.awayGuard.delayBody")}</span>
              </div>
              <SelectControl
                value={awayGuard.state.delaySeconds === null ? "system" : String(awayGuard.state.delaySeconds)}
                disabled={awayGuard.busy}
                aria-label={t("settings.awayGuard.delay")}
                onChange={(event) => {
                  const value = event.target.value;
                  const parsed = value === "system" ? null : Number(value);
                  void awayGuard.setDelay(
                    parsed === 30 || parsed === 60 || parsed === 120 || parsed === 300 ? parsed : null
                  );
                }}
              >
                <option value="system">{t(desktop?.platform === "linux" ? "settings.awayGuard.delayLinux" : "settings.awayGuard.delaySystem")}</option>
                <option value="30">{t("settings.awayGuard.delay30")}</option>
                <option value="60">{t("settings.awayGuard.delay60")}</option>
                <option value="120">{t("settings.awayGuard.delay120")}</option>
                <option value="300">{t("settings.awayGuard.delay300")}</option>
              </SelectControl>
            </div>
          )}
          {awayGuardActive && desktop?.awayGuard?.setAppearance && (
            <div className="setting-row">
              <div>
                <strong id="away-guard-appearance">{t("settings.awayGuard.appearance")}</strong>
                <span>{t("settings.awayGuard.appearanceBody")}</span>
                {awayGuard.invalidImage && <span role="alert">{t("settings.awayGuard.invalidImage")}</span>}
                {awayGuard.state?.appearance === "custom" && awayGuard.state.customImageDataUrl &&
                  <div className="setting-row-actions">
                    <img width="96" height="54" style={{ objectFit: "cover" }} alt={t("settings.awayGuard.customPreview")}
                      src={awayGuard.state.customImageDataUrl} />
                    <Button type="button" tone="ghost" disabled={awayGuard.busy} onClick={() => void awayGuard.chooseImage()}>
                      {t("settings.awayGuard.changeImage")}
                    </Button>
                    <Button type="button" tone="ghost" disabled={awayGuard.busy} onClick={() => void awayGuard.clearImage()}>
                      {t("settings.awayGuard.removeImage")}
                    </Button>
                  </div>}
              </div>
              <SelectControl
                value={awayGuard.state?.appearance ?? "default"}
                disabled={awayGuard.busy}
                aria-label={t("settings.awayGuard.appearance")}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "custom" && !awayGuard.state?.customImageDataUrl) void awayGuard.chooseImage();
                  else if (value === "default" || value === "black" || value === "custom") void awayGuard.setAppearance(value);
                }}
              >
                <option value="default">{t("settings.awayGuard.appearanceDefault")}</option>
                <option value="black">{t("settings.awayGuard.appearanceBlack")}</option>
                {desktop.awayGuard.chooseImage && desktop.awayGuard.clearImage &&
                  <option value="custom">{t("settings.awayGuard.appearanceCustom")}</option>}
              </SelectControl>
            </div>
          )}
        </>
      )}
      <DesktopMainWindowCloseSetting t={t} />
      <DesktopLoginItemSetting t={t} />
      <DesktopMenuBarSetting t={t} />
      {activationClickAvailable && <div className="setting-row">
        <div>
          <strong><MousePointerClick aria-hidden="true" />{t("settings.activationClick")}</strong>
          <span>{t("settings.activationClickBody")}</span>
          {desktop?.platform === "darwin" && <span>{t("settings.activationClickRestart")}</span>}
        </div>
        <SwitchControl
            checked={activationClick.enabled === true}
            disabled={activationClick.enabled === undefined || activationClick.busy}
            aria-busy={activationClick.busy}
            aria-label={t("settings.activationClick")}
            onChange={(event) => activationClick.change(event.target.checked)}
          />
      </div>}
      <div className="setting-row">
        <div><strong>{t("settings.sendShortcut")}</strong><span>{t(controller.state.preferences.composerSendShortcut === "smart" ? "settings.sendShortcutSmartBody" : "settings.sendShortcutBody")}</span>{shortcutPending && <span role="status">{t("common.working")}</span>}</div>
        <div className="composer-send-shortcut-actions">
          <DefaultOverrideControls
            customized={shortcutCustomized}
            disabled={shortcutPending}
            busy={shortcutPending}
            t={t}
            onReset={() => changeComposerSendShortcut(DEFAULT_UI_PREFERENCES.composerSendShortcut, true)}
          />
          <SelectControl
            value={controller.state.preferences.composerSendShortcut}
            disabled={shortcutPending}
            aria-busy={shortcutPending}
            onChange={(event) => changeComposerSendShortcut(event.target.value as "enter" | "smart" | "modifier-enter")}
            aria-label={t("settings.sendShortcut")}
          >
            <option value="enter">{t("settings.sendShortcutEnter")}</option>
            <option value="smart">{t("settings.sendShortcutSmart")}</option>
            <option value="modifier-enter">{t("settings.sendShortcutModifierEnter")}</option>
          </SelectControl>
        </div>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.composerFollowUp")}</strong><span>{t("settings.composerFollowUpBody")}</span>{followUpPending && <span role="status">{t("common.working")}</span>}</div>
        <div className="composer-send-shortcut-actions">
          <DefaultOverrideControls
            customized={followUpCustomized}
            disabled={followUpPending}
            busy={followUpPending}
            t={t}
            onReset={() => changeComposerFollowUpBehavior(DEFAULT_UI_PREFERENCES.composerFollowUpBehavior, true)}
          />
          <SelectControl
            value={controller.state.preferences.composerFollowUpBehavior}
            disabled={followUpPending}
            aria-busy={followUpPending}
            aria-label={t("settings.composerFollowUp")}
            onChange={event => changeComposerFollowUpBehavior(event.target.value === "steer" ? "steer" : "queue")}
          >
            <option value="queue">{t("composer.followUp")}</option>
            <option value="steer">{t("composer.steer")}</option>
          </SelectControl>
        </div>
      </div>
    </section>
    <RuntimeGovernanceSettings controller={controller} snapshot={snapshot} runAction={runAction} t={t} />
    <LanguageToolSettings controller={controller} snapshot={snapshot} runAction={runAction} onSuccess={onSuccess} t={t} />
  </>;
}

interface NativeImportItem {
  readonly key: string;
  readonly backendId: string;
  readonly backendName: string;
  readonly importEnabled: boolean;
  readonly candidate: NativeSessionCatalogEntryView;
}

interface NativeImportScan {
  readonly items: readonly NativeImportItem[];
  readonly failedSources: ReadonlySet<string>;
  readonly sourceResults: ReadonlyMap<string, NativeImportSourceResult>;
  readonly rejectedCount: number;
  readonly existingCount: number;
  readonly scannedAt: number;
}

interface NativeImportSourceResult {
  readonly items: readonly NativeImportItem[];
  readonly rejectedCount: number;
  readonly existingCount: number;
  readonly snapshotToken: string;
}

interface NativeImportSource {
  readonly backend: BackendView;
}

interface NativeImportBatch {
  readonly controller: AppController;
  readonly scan: NativeImportScan;
  readonly selection: ReadonlySet<string>;
  readonly items: readonly NativeImportItem[];
  readonly retryKey?: string;
  readonly hiddenCount: number;
  readonly size: NativeImportSize;
  readonly increased?: boolean;
  readonly isCurrentOwner: () => boolean;
}

type NativeImportIssue = "scanSourceFailed" | "changed" | "item.workspace" | "item.move"
  | "item.conflict" | "item.unavailable" | "item.error";
type NativeImportOutcome = "success" | { readonly issue: NativeImportIssue; readonly canRetryPreflight?: () => boolean };

// Only public catalog codes from task creation identify a native failure.
// Text (including transport errors) can contain private paths and references.
function nativeImportIssue(stage: "workspace" | "move" | "create", error: unknown): NativeImportIssue {
  if (stage === "workspace") return "item.workspace";
  if (stage === "move") return "item.move";
  switch (error instanceof Error && "code" in error ? error.code : undefined) {
    case "CODEX_CATALOG_SOURCE_CHANGED":
    case "CATALOG_SOURCE_CHANGED": return "changed";
    case "CODEX_CATALOG_TARGET_CONFLICT": return "item.conflict";
    case "CODEX_CATALOG_MATERIALIZATION_UNAVAILABLE": return "item.unavailable";
    default: return "item.error";
  }
}

function nativeImportScanOwner(state: AppController["state"]): string {
  return state.activeProfile === undefined
    ? "disconnected"
    : JSON.stringify([savedConnectionProfileKey(state.activeProfile), authenticatedConnectionKey(state)]);
}

interface NativeImportScanFlight {
  readonly version: number;
  readonly abort: AbortController;
  readonly promise: Promise<NativeImportScan>;
}

const nativeImportScanCache = new Map<string, NativeImportScan>();
const nativeImportScanFlights = new Map<string, NativeImportScanFlight>();
const nativeImportScanVersions = new Map<string, number>();
const MAXIMUM_NATIVE_IMPORT_SCAN_CACHE_ENTRIES = 16;
const NATIVE_IMPORT_DAY_MS = 86_400_000;
const NATIVE_IMPORT_REVIEW_THRESHOLD = 50;
const NATIVE_IMPORT_REVIEW_BYTES = 1_073_741_824n;

interface NativeImportSize {
  readonly count: number;
  readonly knownBytes: bigint;
  readonly unknownCount: number;
}

function nativeImportSize(sizes: readonly (bigint | undefined)[]): NativeImportSize {
  let knownBytes = 0n;
  let unknownCount = 0;
  for (const size of sizes) {
    if (size === undefined) unknownCount += 1;
    else knownBytes += size;
  }
  return { count: sizes.length, knownBytes, unknownCount };
}

function nativeImportSizeLabel(size: NativeImportSize, locale: Locale, t: Translator): string {
  const count = size.unknownCount;
  if (count === size.count) return t("settings.sessionImport.unknownSizes", { count });
  const bytes = size.knownBytes.toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US");
  return count > 0
    ? t("settings.sessionImport.partialSize", { bytes, count })
    : t("settings.sessionImport.sourceSize", { bytes });
}

function needsNativeImportReview(size: NativeImportSize): boolean {
  return size.count > NATIVE_IMPORT_REVIEW_THRESHOLD || size.knownBytes > NATIVE_IMPORT_REVIEW_BYTES;
}

function nativeImportItemKey(backendId: string, candidate: NativeSessionCatalogEntryView): string {
  return `${backendId}\u0000${candidate.reference}\u0000${candidate.placement}`;
}

async function collectNativeImportScan(
  controller: AppController,
  sources: readonly NativeImportSource[],
  force: boolean,
  signal: AbortSignal,
  previous: NativeImportScan | undefined
): Promise<NativeImportScan> {
  const results = await Promise.all(sources.map(async ({ backend }) => {
    try {
      const result = await controller.scanNativeSessionCatalog(backend.id, { force, signal });
      return { backend, result } as const;
    } catch {
      return { backend, result: undefined } as const;
    }
  }));
  const failedSources = new Set<string>();
  const sourceResults = new Map<string, NativeImportSourceResult>();
  for (const result of results) {
    if (result.result === undefined) {
      failedSources.add(result.backend.id);
      const previousResult = previous?.sourceResults.get(result.backend.id);
      if (previousResult !== undefined) sourceResults.set(result.backend.id, previousResult);
      continue;
    }
    sourceResults.set(result.backend.id, {
      items: result.result.entries.map((candidate) => ({
        key: nativeImportItemKey(result.backend.id, candidate),
        backendId: result.backend.id,
        backendName: result.backend.name,
        importEnabled: true,
        candidate
      })),
      rejectedCount: result.result.rejectedCount,
      existingCount: result.result.existingCount,
      snapshotToken: result.result.snapshotToken
    });
  }
  const items = sources.flatMap(({ backend }) => sourceResults.get(backend.id)?.items ?? [])
    .sort((left, right) => right.candidate.modifiedAt - left.candidate.modifiedAt);
  return {
    items,
    failedSources,
    sourceResults,
    rejectedCount: [...sourceResults.values()].reduce((total, result) => total + result.rejectedCount, 0),
    existingCount: [...sourceResults.values()].reduce((total, result) => total + result.existingCount, 0),
    scannedAt: Date.now()
  };
}

function beginNativeImportScan(
  cacheKey: string,
  controller: AppController,
  sources: readonly NativeImportSource[],
  force: boolean
): Promise<NativeImportScan> {
  const current = nativeImportScanFlights.get(cacheKey);
  if (!force && current !== undefined) return current.promise;
  if (force) current?.abort.abort();
  const version = (nativeImportScanVersions.get(cacheKey) ?? 0) + 1;
  nativeImportScanVersions.set(cacheKey, version);
  const abort = new AbortController();
  const promise = collectNativeImportScan(
    controller,
    sources,
    force,
    abort.signal,
    nativeImportScanCache.get(cacheKey)
  )
    .then((scan) => {
      if (nativeImportScanVersions.get(cacheKey) === version) {
        if (!nativeImportScanCache.has(cacheKey)
          && nativeImportScanCache.size >= MAXIMUM_NATIVE_IMPORT_SCAN_CACHE_ENTRIES) {
          nativeImportScanCache.clear();
        }
        nativeImportScanCache.set(cacheKey, scan);
      }
      return scan;
    })
    .finally(() => {
      if (nativeImportScanFlights.get(cacheKey)?.version === version) nativeImportScanFlights.delete(cacheKey);
    });
  nativeImportScanFlights.set(cacheKey, { version, abort, promise });
  return promise;
}

type NativeImportListEntry = {
  readonly kind: "project";
  readonly key: string;
  readonly projectDirectory?: string;
  readonly items: readonly NativeImportItem[];
  readonly modifiedAt: number;
} | {
  readonly kind: "dialogue";
  readonly key: string;
  readonly item: NativeImportItem;
  readonly modifiedAt: number;
};

type NativeImportReceipt = Pick<AppSnapshot["sessions"][number], "id" | "backendId" | "targetId" | "projectId" | "generation">;

function matchesNativeImportReceipt(receipt: NativeImportReceipt, session: AppSnapshot["sessions"][number]): boolean {
  return !session.hidden && session.id === receipt.id && session.backendId === receipt.backendId
    && session.targetId === receipt.targetId && session.projectId === receipt.projectId && session.generation === receipt.generation;
}

interface TaskImportSettingsProps {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly onImportPortable?: () => void;
  readonly projectId?: string;
  readonly externalJobId?: string;
  readonly onClearProject?: () => void;
  readonly runAction: RunAction;
  readonly onSuccess: (text: string) => void;
  readonly t: Translator;
}

export function TaskImportSettings(props: TaskImportSettingsProps): JSX.Element {
  const { controller, projectId, snapshot, t, onClearProject } = props;
  const target = projectId === undefined ? undefined : snapshot.targets.find((candidate) => candidate.id === projectId);
  const project = target && nativeImportProject(target,
    snapshot.workspaces.find((workspace) => workspace.id === target.workspaceId),
    snapshot.backends.find((backend) => backend.id === target.backendId), controller.externalSessionImport !== undefined);
  if (projectId !== undefined && !project) return <div className="task-import-empty" role="status">
    <strong>{t("settings.sessionImport.projectUnavailable")}</strong>
    <Button onClick={onClearProject}>{t("settings.sessionImport.clearProject")}</Button>
  </div>;
  return <NativeImportWorkbench key={project?.scopeKey ?? "all"} {...props} project={project} />;
}

function NativeImportWorkbench({ controller, snapshot, onImportPortable, project, externalJobId, onClearProject, runAction, onSuccess, t }:
  TaskImportSettingsProps & { readonly project?: NativeImportProject }): JSX.Element {
  const sources = useMemo<readonly NativeImportSource[]>(() => snapshot.backends
    .filter((backend) => (!project || backend.id === project.backendId) && backend.capabilities.get("session.catalog")?.supported === true)
    .map((backend) => ({ backend })), [snapshot.backends, project?.backendId]);
  const scanOwnerKey = nativeImportScanOwner(controller.state);
  const sourceScanKey = sources.map(({ backend }) =>
    `${backend.id}\u0000${backend.instanceGeneration ?? 0}`).sort().join("\u0001");
  const scanCacheKey = `${scanOwnerKey}\u0002${sourceScanKey}\u0002${project?.scopeKey ?? "all"}`;
  const activeScope = useRef(false);
  useLayoutEffect(() => {
    activeScope.current = true;
    return () => { activeScope.current = false; };
  }, []);
  const controllerRef = useRef(controller);
  const sourcesRef = useRef(sources);
  const snapshotRef = useRef(snapshot);
  const tRef = useRef(t);
  controllerRef.current = controller;
  sourcesRef.current = sources;
  snapshotRef.current = snapshot;
  tRef.current = t;
  const refreshExternalImport = useCallback(async () => {
    const current = controllerRef.current;
    if (nativeImportScanOwner(current.state) === scanOwnerKey) await current.refresh();
  }, [scanOwnerKey]);
  const openExternalImport = (sessionId: string): void => {
    const isCurrent = () => activeScope.current && nativeImportScanOwner(controllerRef.current.state) === scanOwnerKey;
    if (!isCurrent()) return;
    runAction(`open-external-import:${sessionId}`, async () => {
      await controllerRef.current.refresh();
      if (isCurrent()) controllerRef.current.navigate({ kind: "session", sessionId }, { isCurrent });
    });
  };
  const [scanState, setScanState] = useState<{ readonly key: string; readonly value?: NativeImportScan }>(() => ({
    key: scanCacheKey,
    value: nativeImportScanCache.get(scanCacheKey)
  }));
  const scan = scanState.key === scanCacheKey ? scanState.value : nativeImportScanCache.get(scanCacheKey);
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const [scanning, setScanning] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [placementFilter, setPlacementFilter] = useState<"all" | "project" | "dialogue">("all");
  const [timeRange, setTimeRange] = useState<"all" | "7d" | "30d">("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedMatches, setCollapsedMatches] = useState<ReadonlySet<string>>(() => new Set());
  const [review, setReview] = useState<NativeImportBatch>();
  const [activeImport, setActiveImport] = useState<{
    readonly batch: NativeImportBatch;
    readonly scope: string;
    readonly settled?: number;
  }>();
  const importing = activeImport !== undefined;
  const progress = activeImport?.settled !== undefined && activeImport.scope === scanCacheKey && activeImport.batch.isCurrentOwner()
    ? { settled: activeImport.settled, total: activeImport.batch.items.length } : undefined;
  const [adoptionRefresh, setAdoptionRefresh] = useState(0);
  const [outcomes, setItemStates] = useState<ReadonlyMap<string, NativeImportOutcome>>(() => new Map());
  const itemStates = scanState.key === scanCacheKey ? outcomes : new Map<string, NativeImportOutcome>();
  const [results, setResults] = useState<{
    readonly scope: string;
    readonly receipts: readonly NativeImportReceipt[];
    readonly isCurrentOwner: () => boolean;
    readonly expanded?: boolean;
  }>();
  const batchGeneration = useRef(0);
  const importFlight = useRef<NativeImportBatch | undefined>(undefined);
  const scanGeneration = useRef(0);

  const runScan = useCallback(async (force: boolean): Promise<void> => {
    if (!activeScope.current || sourcesRef.current.length === 0) return;
    const generation = ++scanGeneration.current;
    setScanning(true);
    try {
      const next = await beginNativeImportScan(scanCacheKey, controllerRef.current, sourcesRef.current, force);
      if (!activeScope.current || generation !== scanGeneration.current) return;
      const previous = new Map(scanRef.current?.items.map((item) => [item.key, item.candidate] as const));
      const nextItems = new Map(next.items.map((item) => [item.key, item.candidate] as const));
      const unchanged = (key: string): boolean => {
        const before = previous.get(key);
        const after = nextItems.get(key);
        return before !== undefined && after !== undefined && sameNativeImportDestination(before, after);
      };
      setScanState({ key: scanCacheKey, value: next });
      setSelected((current) => new Set([...current].filter(unchanged)));
      setItemStates((current) => new Map([...current].filter(([key, outcome]) =>
        outcome === "success" ? nextItems.has(key) : unchanged(key))));
    } finally {
      if (generation === scanGeneration.current) setScanning(false);
    }
  }, [scanCacheKey]);

  useEffect(() => {
    setScanState({ key: scanCacheKey, value: nativeImportScanCache.get(scanCacheKey) });
    setScanning(false);
    setSourceFilter("all");
    setPlacementFilter("all");
    setTimeRange("all");
    setQuery("");
    setSelected(new Set());
    setExpandedGroups(new Set());
    setCollapsedMatches(new Set());
    setReview(undefined);
    setItemStates(new Map());
    setResults(undefined);
    if (sourcesRef.current.length > 0) void runScan(false);
    return () => {
      scanGeneration.current += 1;
    };
  }, [runScan, scanCacheKey]);

  useEffect(() => {
    if (review && (scanning || review.scan !== scan || review.selection !== selected || !review.isCurrentOwner())) {
      setReview(undefined);
    }
  }, [controller, review, scan, scanning, selected, snapshot.backends]);

  const currentItems = useMemo(() => {
    const backends = new Map(sources.map(({ backend }) => [backend.id, backend] as const));
    return (scan?.items ?? []).flatMap((item) => {
      const backend = backends.get(item.backendId);
      if (backend === undefined) return [];
      if (project && (item.candidate.placement !== "project" || item.candidate.projectTargetId !== project.id
        || item.candidate.projectDirectory === undefined
        || nativeImportProjectKey(item.candidate.projectDirectory) !== nativeImportProjectKey(project.directory))) return [];
      return [{
        ...item,
        backendName: backend.name,
        importEnabled: true
      }];
    });
  }, [scan?.items, sources, project?.id, project?.directory]);
  const sourceOptions = useMemo(() => {
    if (!scan || project) return [];
    // Count the listed catalog, not just selectable rows or matches of the current search.
    const options = sources.flatMap(({ backend }) => {
      const count = scan.sourceResults.get(backend.id)?.items.length;
      if (!count && sourceFilter !== backend.id) return [];
      const label = count === undefined || (count === 0 && scan.failedSources.has(backend.id))
        ? backend.name : `${backend.name} (${count})`;
      return [{ value: backend.id, label, count: count ?? 0 }];
    }).sort((left, right) => right.count - left.count);
    const all = t("settings.sessionImport.all");
    const label = currentItems.length === 0 && scan.failedSources.size > 0 ? all : `${all} (${currentItems.length})`;
    return [{ value: "all", label }, ...options];
  }, [currentItems.length, project, scan, sourceFilter, sources, t]);
  const keyword = query.trim().toLowerCase();
  const { visibleItems, recentCutoff } = useMemo(() => {
    const now = Date.now();
    const recentCutoff = now - 7 * NATIVE_IMPORT_DAY_MS;
    const cutoff = timeRange === "7d" ? recentCutoff : timeRange === "30d" ? now - 30 * NATIVE_IMPORT_DAY_MS : undefined;
    const visibleItems = currentItems.filter(({ backendId, candidate }) => {
      if (sourceFilter !== "all" && backendId !== sourceFilter) return false;
      if (placementFilter !== "all" && candidate.placement !== placementFilter) return false;
      if (cutoff !== undefined && candidate.modifiedAt < cutoff) return false;
      if (keyword === "") return true;
      return candidate.title?.toLowerCase().includes(keyword)
        || candidate.workingDirectory?.toLowerCase().includes(keyword)
        || (candidate.placement === "project" && candidate.projectDirectory?.toLowerCase().includes(keyword));
    });
    return { visibleItems, recentCutoff };
  }, [currentItems, keyword, placementFilter, sourceFilter, timeRange]);
  const listEntries = useMemo<readonly NativeImportListEntry[]>(() => {
    const byProject = new Map<string, { readonly projectDirectory?: string; readonly items: NativeImportItem[] }>();
    const entries: NativeImportListEntry[] = [];
    for (const item of visibleItems) {
      if (item.candidate.placement === "dialogue") {
        entries.push({ kind: "dialogue", key: `dialogue\u0000${item.key}`, item, modifiedAt: item.candidate.modifiedAt });
        continue;
      }
      const projectDirectory = item.candidate.projectDirectory ?? item.candidate.workingDirectory;
      const key = projectDirectory === undefined
        ? item.candidate.projectTargetId ?? item.key
        : nativeImportProjectKey(projectDirectory);
      const group = byProject.get(key);
      if (group === undefined) byProject.set(key, { projectDirectory, items: [item] });
      else group.items.push(item);
    }
    for (const [key, group] of byProject) {
      entries.push({
        kind: "project",
        key: `project\u0000${key}`,
        projectDirectory: group.projectDirectory,
        items: group.items,
        modifiedAt: group.items[0]?.candidate.modifiedAt ?? 0
      });
    }
    return entries.sort((left, right) => right.modifiedAt - left.modifiedAt);
  }, [visibleItems]);
  const canSelect = (item: NativeImportItem): boolean => itemStates.get(item.key) !== "success" && nativeImportItemSelectable(item);
  const canRetry = (item: NativeImportItem): boolean => {
    const outcome = itemStates.get(item.key);
    return typeof outcome === "object" && outcome.canRetryPreflight?.() === true && nativeImportItemSelectable(item);
  };
  const selectableVisibleItems = visibleItems.filter(canSelect);
  const recentVisibleItems = selectableVisibleItems.filter((item) => item.candidate.modifiedAt >= recentCutoff);
  const selectedItems = currentItems.filter((item) => selected.has(item.key) && canSelect(item));
  const selectedSize = nativeImportSize(selectedItems.map((item) => item.candidate.sourceSizeBytes));
  const visibleKeys = new Set(visibleItems.map((item) => item.key));
  const hiddenSelectedCount = selectedItems.filter((item) => !visibleKeys.has(item.key)).length;
  const allVisibleSelected = selectableVisibleItems.length > 0 && selectableVisibleItems.every((item) => selected.has(item.key));
  const someVisibleSelected = selectableVisibleItems.some((item) => selected.has(item.key));

  const toggleSelection = (keys: readonly string[], selectedNow?: boolean): void => {
    setSelected((current) => {
      const next = new Set(current);
      const shouldSelect = selectedNow ?? !keys.every((key) => next.has(key));
      for (const key of keys) shouldSelect ? next.add(key) : next.delete(key);
      return next;
    });
  };
  const requestImport = (retry?: NativeImportItem): void => {
    if (importFlight.current || importing || scanning || !scan || review) return;
    if (retry && (!canRetry(retry) || scanRef.current !== scan || !visibleItems.includes(retry)
      || currentItems.filter((item) => item.key === retry.key).length !== 1)) return;
    const items = retry ? [retry] : selectedItems;
    if (items.length === 0) return;
    const batchController = controllerRef.current;
    const authenticated = authenticatedConnectionKey(batchController.state) !== undefined;
    const batchConnectionGeneration = batchController.state.connectionGeneration;
    const batchConnectionState = batchController.state.connectionState;
    const batchBackendGenerations = new Map(items.map((item) => [
      item.backendId,
      snapshotRef.current.backends.find((backend) => backend.id === item.backendId)?.instanceGeneration
    ] as const));
    const isCurrentBatchOwner = (): boolean => {
      const current = controllerRef.current;
      // Ordinary snapshot updates recreate the controller, but not the authenticated connection.
      return activeScope.current && (authenticated || current === batchController)
        && nativeImportScanOwner(current.state) === scanOwnerKey
        && current.state.connectionGeneration === batchConnectionGeneration
        && current.state.connectionState === batchConnectionState
        && [...batchBackendGenerations].every(([backendId, generation]) => {
          const backend = snapshotRef.current.backends.find((item) => item.id === backendId);
          return backend !== undefined
            && backend.instanceGeneration === generation
            && backend.capabilities.get("session.catalog")?.supported === true;
        });
    };
    const batch: NativeImportBatch = {
      controller: batchController, scan, selection: selected, items, isCurrentOwner: isCurrentBatchOwner,
      ...(retry ? { retryKey: retry.key, hiddenCount: 0, size: nativeImportSize([retry.candidate.sourceSizeBytes]) }
        : { hiddenCount: hiddenSelectedCount, size: selectedSize })
    };
    if (needsNativeImportReview(batch.size)) setReview(batch);
    else startImport(batch);
  };
  const startImport = (batch: NativeImportBatch): void => {
    if (importFlight.current || importing || scanning || batch.scan !== scan || batch.selection !== selected || !batch.isCurrentOwner()) return;
    // Both the row action and the batch footer can fire before React commits the busy state.
    importFlight.current = batch;
    const { controller: batchController, items: batchItems, isCurrentOwner: isCurrentBatchOwner } = batch;
    const scanVersion = scanGeneration.current;
    const assertBatchOwner = (): void => {
      if (!isCurrentBatchOwner()) throw new Error(tRef.current("settings.sessionImport.ownerChanged"));
    };
    const active = { batch, scope: scanCacheKey };
    setActiveImport(active);
    runAction("import-native-sessions", async () => {
      try {
        assertBatchOwner();
        const preflightResults = new Map<string, NativeSessionCatalogView>();
        await Promise.all([...new Set(batchItems.map((item) => item.backendId))].map(async (backendId) => {
          try {
            preflightResults.set(
              backendId,
              await batchController.scanNativeSessionCatalog(backendId, { force: true })
            );
          } catch {
            // Missing preflight results fail each item of this source without submitting it.
          }
        }));
        assertBatchOwner();
        if (scanRef.current !== batch.scan || scanGeneration.current !== scanVersion) {
          throw new Error(tRef.current("settings.sessionImport.changed"));
        }
        // Check the whole frozen selection before any worker can create a target or change a task.
        // An ambiguous or changed source cannot substitute a different entry under the same ID.
        const freshEntries = new Map<string, NativeSessionCatalogEntryView | undefined>();
        for (const [backendId, result] of preflightResults) {
          for (const candidate of result.entries) {
            const key = nativeImportItemKey(backendId, candidate);
            freshEntries.set(key, freshEntries.has(key) ? undefined : candidate);
          }
        }
        const pending = batchItems.map((item) => {
          const fresh = freshEntries.get(item.key);
          const candidate = fresh && sameNativeImportDestination(item.candidate, fresh) ? fresh : undefined;
          return { item, candidate, preflight: preflightResults.get(item.backendId) };
        });
        const size = nativeImportSize(pending.map(({ candidate }) => candidate?.sourceSizeBytes));
        if (needsNativeImportReview(size) && size.knownBytes > batch.size.knownBytes) {
          // A new confirmation always starts a new preflight, never a saved snapshot token.
          setReview({ ...batch, size, increased: true });
          return;
        }
        const previous = batch.retryKey !== undefined && results?.scope === scanCacheKey && results.isCurrentOwner()
          ? results : undefined;
        const generation = ++batchGeneration.current;
        const isCurrentResultOwner = (): boolean => batchGeneration.current === generation && isCurrentBatchOwner();
        setResults(previous && { ...previous, isCurrentOwner: isCurrentResultOwner });
        // A preflight can still require another review. Start counting only the admitted batch.
        const settled = new Set<NativeImportItem>();
        setActiveImport({ ...active, settled: 0 });
        setItemStates((current) => {
          const next = new Map(current);
          for (const item of batchItems) next.delete(item.key);
          return next;
        });
        const failures = new Map<string, NativeImportIssue>();
        const settle = (item: NativeImportItem, outcome: NativeImportOutcome): void => {
          if (settled.has(item) || !isCurrentBatchOwner()) return;
          settled.add(item);
          setItemStates((current) => new Map(current).set(item.key, outcome));
          setActiveImport({ ...active, settled: settled.size });
        };
        const fail = (item: NativeImportItem, issue: NativeImportIssue, preflightOnly = false): void => {
          failures.set(item.key, issue);
          // A later failed scan cannot turn an uncertain write into a safe one-click retry.
          const retryable = preflightOnly && (!itemStates.has(item.key) || canRetry(item));
          settle(item, retryable ? { issue, canRetryPreflight: isCurrentBatchOwner } : { issue });
        };
        let cleanupFailed = false;
        let importedCount = 0;
        let updatedCount = 0;
        const completed = new Map<string, NativeImportReceipt>();
        const existingSessions = new Map(snapshotRef.current.sessions.map((session) => [session.id, session] as const));
        const targetPromises = new Map<string, Promise<{ readonly targetId: string; readonly created: boolean }>>();
        const createdTargetIds = new Set<string>();
        const visibleProjectTargetIds = new Set<string>();
        const resolveTarget = (backendId: string, path: string | undefined, existingTargetId?: string): Promise<{ readonly targetId: string; readonly created: boolean }> => {
          const key = path === undefined || path.trim() === ""
            ? `${backendId}\u0000target\u0000${existingTargetId ?? "missing"}`
            : nativeImportWorkspaceKey(backendId, path);
          const current = targetPromises.get(key);
          if (current !== undefined) return current;
          const promise = existingTargetId !== undefined
            ? Promise.resolve({ targetId: existingTargetId, created: false })
            : (async () => {
                assertBatchOwner();
                if (path === undefined || path.trim() === "") throw new Error(tRef.current("settings.sessionImport.missingWorkspace"));
                const targetId = await batchController.createTarget({
                  backendId,
                  name: nativeImportWorkspaceName(path),
                  workspaceKind: "userProject",
                  serverPath: path,
                  createIfMissing: false
                });
                createdTargetIds.add(targetId);
                return { targetId, created: true };
              })();
          targetPromises.set(key, promise);
          return promise;
        };
        const worker = async (): Promise<void> => {
          while (pending.length > 0) {
            if (!isCurrentBatchOwner()) return;
            const next = pending.shift();
            if (next === undefined) return;
            const { item, candidate, preflight } = next;
            if (preflight === undefined) {
              fail(item, "scanSourceFailed", true);
              continue;
            }
            if (candidate === undefined) {
              fail(item, "changed", true);
              continue;
            }
            let createdSessionId: string | undefined;
            let visibleProjectTargetId: string | undefined;
            let stage: "workspace" | "move" | "create" = "workspace";
            try {
              if (candidate.existingSessionId !== undefined) {
                const original = existingSessions.get(candidate.existingSessionId);
                if (candidate.placement === "project") {
                  const projectDirectory = candidate.projectDirectory ?? candidate.workingDirectory;
                  const projectTarget = await resolveTarget(
                    item.backendId,
                    projectDirectory,
                    candidate.projectTargetId
                  );
                  visibleProjectTargetId = projectTarget.targetId;
                }
                assertBatchOwner();
                stage = "move";
                await batchController.moveSessionProject(
                  candidate.existingSessionId,
                  visibleProjectTargetId,
                  {
                    archived: candidate.archived,
                    modifiedAt: candidate.modifiedAt,
                    snapshotToken: preflight.snapshotToken
                  }
                );
                if (visibleProjectTargetId !== undefined) visibleProjectTargetIds.add(visibleProjectTargetId);
                updatedCount += 1;
                if (original?.backendId === item.backendId) completed.set(item.key, {
                  id: original.id, backendId: item.backendId, targetId: original.targetId,
                  projectId: visibleProjectTargetId, generation: original.generation
                });
                settle(item, "success");
                continue;
              }
              const runtimeTarget = await resolveTarget(item.backendId, candidate.workingDirectory, candidate.targetId);
              const projectTarget = candidate.placement === "project"
                ? await resolveTarget(
                    item.backendId,
                    candidate.projectDirectory ?? candidate.workingDirectory,
                    candidate.projectTargetId
                  )
                : undefined;
              const activeSnapshot = snapshotRef.current;
              const backend = activeSnapshot.backends.find((candidate) => candidate.id === item.backendId);
              const defaults = activeSnapshot.settings.backendSettings.find((candidate) => candidate.backendId === backend?.id);
              const execution = resolveNewSessionExecutionOptions(backend, activeSnapshot.models, "");
              const desiredPermission = defaults?.permissionMode ?? activeSnapshot.settings.policy.defaultMode;
              assertBatchOwner();
              stage = "create";
              const { sessionId, generation: runtimeGeneration } = await batchController.createSession({
                targetId: runtimeTarget.targetId,
                name: candidate.title?.trim() || candidate.id,
                nativeStart: { kind: "attach", reference: candidate.reference },
                initialPlacement: candidate.placement,
                catalogImport: {
                  ...(projectTarget === undefined ? {} : { projectId: projectTarget.targetId }),
                  archived: candidate.archived,
                  createdAt: candidate.createdAt,
                  modifiedAt: candidate.modifiedAt,
                  snapshotToken: preflight.snapshotToken
                },
                providerId: "",
                modelId: "",
                fastMode: false,
                permissionMode: execution.permissionModes.includes(desiredPermission) ? desiredPermission : execution.permissionModes[0] ?? "ask",
                planMode: execution.planModeSupported && (defaults?.planMode ?? false)
              });
              createdSessionId = sessionId;
              visibleProjectTargetId = projectTarget?.targetId;
              if (visibleProjectTargetId !== undefined) visibleProjectTargetIds.add(visibleProjectTargetId);
              importedCount += 1;
              completed.set(item.key, {
                id: sessionId, backendId: item.backendId, targetId: runtimeTarget.targetId,
                projectId: visibleProjectTargetId, generation: runtimeGeneration
              });
              settle(item, "success");
            } catch (error) {
              if (createdSessionId !== undefined && isCurrentBatchOwner()) {
                try {
                  await batchController.deleteSession(createdSessionId, false);
                } catch {
                  cleanupFailed = true;
                }
              }
              fail(item, nativeImportIssue(stage, error));
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, batchItems.length) }, () => worker()));
        assertBatchOwner();
        try {
          await Promise.all([...createdTargetIds]
            .filter((targetId) => !visibleProjectTargetIds.has(targetId))
            .map((targetId) => {
              assertBatchOwner();
              return batchController.archiveTarget(targetId, true);
            }));
        } catch {
          cleanupFailed = true;
        }
        assertBatchOwner();
        let refreshFailed = false;
        try {
          await batchController.refresh();
          assertBatchOwner();
          await runScan(true);
        } catch {
          refreshFailed = true;
        }
        assertBatchOwner();
        setSelected((current) => new Set([...current].filter((key) =>
          failures.has(key) || (batch.retryKey !== undefined && key !== batch.retryKey))));
        if (importedCount > 0 || updatedCount > 0) {
          if (authenticatedConnectionKey(controllerRef.current.state) !== undefined) {
            const receipts = batchItems.flatMap((item) => completed.get(item.key) ?? []);
            setResults({ ...previous, scope: scanCacheKey, receipts: [...(previous?.receipts ?? []), ...receipts],
              isCurrentOwner: isCurrentResultOwner });
          }
          onSuccess(tRef.current("settings.sessionImport.importComplete", { imported: importedCount, updated: updatedCount }));
        }
        if (failures.size > 0 || cleanupFailed || refreshFailed) {
          const details = [...new Set(failures.values())].map((issue) => tRef.current(`settings.sessionImport.${issue}`));
          if (cleanupFailed) details.push(tRef.current("settings.sessionImport.cleanupFailed"));
          if (refreshFailed) details.push(tRef.current("settings.sessionImport.refreshFailed"));
          const summary = failures.size > 0
            ? tRef.current("settings.sessionImport.importFailed", { count: failures.size })
            : tRef.current("settings.sessionImport.followupFailed");
          throw new Error(`${summary} ${details.join(" ")}`);
        }
      } finally {
        if (importFlight.current === batch) importFlight.current = undefined;
        setActiveImport((current) => current?.batch === batch ? undefined : current);
        setAdoptionRefresh((value) => value + 1);
      }
    });
  };

  const ready = useMemo(() => {
    if (!results || results.scope !== scanCacheKey || importing) return [];
    const sessions = new Map(snapshot.sessions.map((session) => [session.id, session] as const));
    const seen = new Set<string>();
    return results.receipts.flatMap((receipt) => {
      const session = sessions.get(receipt.id);
      if (!session || seen.has(receipt.id) || !matchesNativeImportReceipt(receipt, session)) return [];
      seen.add(receipt.id);
      return [{ receipt, name: session.name }];
    });
  }, [importing, results, scanCacheKey, snapshot.sessions]);
  const resultsExpanded = results?.expanded ?? (ready.length <= 8);
  const openImportedTask = (receipt: NativeImportReceipt): void => {
    const isCurrent = (): boolean => results?.isCurrentOwner() === true
      && snapshotRef.current.sessions.some((session) => matchesNativeImportReceipt(receipt, session));
    if (isCurrent()) controllerRef.current.navigate({ kind: "session", sessionId: receipt.id }, { isCurrent });
  };
  const projectCount = currentItems.filter((item) => item.candidate.placement === "project").length;
  const dialogueCount = currentItems.length - projectCount;
  const showNativeCatalog = sources.length > 0 || !project || !controller.externalSessionImport;
  const failedWithoutResults = scan?.items.length === 0 && scan.failedSources.size === sources.length;
  const emptyCatalog = !project && scan?.items.length === 0 && scan.failedSources.size === 0;
  const renderItem = (item: NativeImportItem, direct = false): JSX.Element => {
    const retryKey = activeImport?.batch.retryKey;
    const pending = importing && (retryKey === undefined ? selected.has(item.key) : retryKey === item.key);
    return <NativeImportRow key={item.key} direct={direct} busy={importing} item={item}
      checked={canSelect(item) && selected.has(item.key)} state={itemStates.get(item.key) ?? (pending ? "importing" : undefined)}
      locale={controller.state.effectiveLocale} onChange={() => toggleSelection([item.key])}
      onRetry={!importing && !scanning && !review && canRetry(item) ? () => requestImport(item) : undefined} t={t} />;
  };
  return <div className="task-import-workbench">
    <header className="task-import-header">
      <SettingsHeading title={project ? t("settings.sessionImport.projectTitle", { name: project.name }) : t("settings.sessionImport.title")}
        body={t("settings.sessionImport.description")} />
      <div className="task-import-header__actions">
        {project
          ? <Button disabled={importing} onClick={onClearProject}>{t("settings.sessionImport.clearProject")}</Button>
          : <Button disabled={onImportPortable === undefined} title={onImportPortable === undefined ? t("portable.importUnavailable") : undefined} onClick={onImportPortable}><FileInput aria-hidden="true" />{t("settings.sessionImport.packageAction")}</Button>}
        {showNativeCatalog && <Button tone="primary" disabled={importing || scanning || sources.length === 0} onClick={() => void runScan(true)}><RefreshCw className={cx(scanning && "is-spinning")} aria-hidden="true" />{scanning ? t("settings.sessionImport.scanning") : t("settings.sessionImport.scan")}</Button>}
      </div>
    </header>
    {showNativeCatalog && <><NativeCatalogAdoptionRecovery controller={controller} t={t} refreshKey={adoptionRefresh} onResolved={() => {
      void controller.refresh().catch(() => undefined);
      void runScan(true).catch(() => undefined);
    }} />
    <section className="task-import-surface" aria-busy={scanning}>
      {sources.length === 0 ? <div className="task-import-empty"><FileInput aria-hidden="true" /><strong>{t("settings.sessionImport.unavailableTitle")}</strong><p>{t("settings.sessionImport.unavailableBody")}</p></div>
        : scan === undefined ? <div className="task-import-empty"><FileInput aria-hidden="true" /><strong>{t("settings.sessionImport.emptyTitle")}</strong><p>{t("settings.sessionImport.emptyBody")}</p></div>
          : <>
            <div className="task-import-controls">
              {project ? <div className="task-import-filter">
                <span>{sources[0]?.backend.name}</span>
                <span>{t("settings.sessionImport.taskCount", { count: currentItems.length })}</span>
              </div> : <div className="task-import-summary">
                <ImportSummaryCell label={t("settings.sessionImport.summary.total")} hint={t("settings.sessionImport.summary.totalHint")} value={currentItems.length} />
                <ImportSummaryCell label={t("settings.sessionImport.summary.projects")} hint={t("settings.sessionImport.summary.projectsHint")} value={projectCount} />
                <ImportSummaryCell label={t("settings.sessionImport.summary.dialogues")} hint={t("settings.sessionImport.summary.dialoguesHint")} value={dialogueCount} />
                <ImportSummaryCell label={t("settings.sessionImport.summary.skipped")} hint={t("settings.sessionImport.summary.skippedHint")} value={scan.rejectedCount + scan.existingCount} />
              </div>}
              <div className="task-import-filters">
                {!project && <>
                  <div className="task-import-filter">
                    <span>{t("settings.sessionImport.source")}</span>
                    <SegmentedControl label={t("settings.sessionImport.source")} value={sourceFilter} options={sourceOptions} onChange={setSourceFilter} />
                  </div>
                  <div className="task-import-filter"><span>{t("settings.sessionImport.placement")}</span><SegmentedControl label={t("settings.sessionImport.placement")} value={placementFilter} options={[{ value: "all", label: t("settings.sessionImport.all") }, { value: "project", label: t("settings.sessionImport.projects") }, { value: "dialogue", label: t("settings.sessionImport.dialogues") }]} onChange={setPlacementFilter} /></div>
                </>}
                <div className="task-import-filter">
                  <span>{t("settings.sessionImport.updated")}</span>
                  <SegmentedControl label={t("settings.sessionImport.updated")} value={timeRange} options={[
                    { value: "all", label: t("settings.sessionImport.anyTime") },
                    { value: "7d", label: t("settings.sessionImport.last7Days") },
                    { value: "30d", label: t("settings.sessionImport.last30Days") }
                  ]} onChange={setTimeRange} />
                </div>
                <input type="search" className="task-import-search" aria-label={t("settings.sessionImport.search")}
                  placeholder={t("settings.sessionImport.search")} value={query} onChange={(event) => {
                    setQuery(event.target.value);
                    setCollapsedMatches(new Set());
                  }} />
              </div>
              {scan.failedSources.size > 0 && <div className="task-import-source-errors" role="status">{[...scan.failedSources].map((backendId) => <p key={backendId}>{sources.find(({ backend }) => backend.id === backendId)?.backend.name ?? backendId}: {t("settings.sessionImport.scanSourceFailed")}</p>)}</div>}
            </div>
            {listEntries.length > 0 && <div className="task-import-selection">
              <label className="task-import-select-all">
                <CheckboxControl checked={allVisibleSelected} indeterminate={someVisibleSelected && !allVisibleSelected}
                  disabled={importing || selectableVisibleItems.length === 0}
                  onChange={() => toggleSelection(selectableVisibleItems.map((item) => item.key), !allVisibleSelected)} />
                <span>{t("settings.sessionImport.selectAll", { count: selectableVisibleItems.length })}</span>
              </label>
              {recentVisibleItems.length > 0 && <Button disabled={importing} onClick={() => setSelected(new Set(recentVisibleItems.map((item) => item.key)))}>
                {t("settings.sessionImport.selectRecent", { count: recentVisibleItems.length })}
              </Button>}
            </div>}
            <div className="task-import-list">
              {results && ready.length > 0 && <section className="task-import-results">
                <button type="button" aria-expanded={resultsExpanded} onClick={() => setResults({ ...results, expanded: !resultsExpanded })}>
                  <ChevronRight aria-hidden="true" />{t("settings.sessionImport.completedTasks", { count: ready.length })}
                </button>
                {resultsExpanded && ready.map(({ receipt, name }) => <button key={receipt.id} type="button"
                  aria-label={t("settings.sessionImport.openResult", { name })} onClick={() => openImportedTask(receipt)}>
                  <Check aria-hidden="true" /><span>{name}</span><ChevronRight aria-hidden="true" />
                </button>)}
              </section>}
              {listEntries.length === 0 && ready.length === 0 ? <div className="task-import-list__empty">
                <span role="status">{failedWithoutResults ? t("settings.sessionImport.scanFailed")
                  : emptyCatalog ? t("settings.sessionImport.noneFound") : t("settings.sessionImport.noCandidates")}</span>
                {(failedWithoutResults || emptyCatalog) && <Button disabled={importing || scanning} onClick={() => void runScan(true)}>
                  {t("settings.sessionImport.rescan")}
                </Button>}
              </div> : listEntries.map((entry) => {
                if (entry.kind === "dialogue") return renderItem(entry.item, true);
                const group = entry;
                const open = keyword === "" ? expandedGroups.has(group.key) : !collapsedMatches.has(group.key);
                const toggleGroup = (): void => {
                  const setGroups = keyword === "" ? setExpandedGroups : setCollapsedMatches;
                  setGroups((current) => {
                    const next = new Set(current);
                    next.has(group.key) ? next.delete(group.key) : next.add(group.key);
                    return next;
                  });
                };
                const selectable = group.items.filter(canSelect);
                const selectedCount = selectable.filter((item) => selected.has(item.key)).length;
                const failedCount = group.items.filter((item) => typeof itemStates.get(item.key) === "object").length;
                return <section className="task-import-group" key={group.key}>
                  <div className="task-import-group__header">
                    <CheckboxControl aria-label={t("settings.sessionImport.selectGroup")} checked={selectable.length > 0 && selectedCount === selectable.length} indeterminate={selectedCount > 0 && selectedCount < selectable.length} disabled={importing || selectable.length === 0} onChange={() => toggleSelection(selectable.map((item) => item.key))} />
                    <button type="button" aria-expanded={open} aria-label={open ? t("settings.sessionImport.collapse") : t("settings.sessionImport.expand")} onClick={toggleGroup}><ChevronRight aria-hidden="true" /></button>
                    <button type="button" className="task-import-group__identity" onClick={toggleGroup}>
                      <strong>{group.projectDirectory === undefined ? t("settings.sessionImport.noWorkspace") : nativeImportWorkspaceName(group.projectDirectory)}</strong>
                      <span>{group.projectDirectory === undefined ? t("settings.sessionImport.noWorkspace") : projectDirectoryLabel(group.projectDirectory)} · {t("settings.sessionImport.taskCount", { count: group.items.length })}</span>
                      {!open && failedCount > 0 && <span>{t("settings.sessionImport.needsReview", { count: failedCount })}</span>}
                    </button>
                    {selectedCount > 0 && <span className="task-import-group__selected">{selectedCount}/{group.items.length}</span>}
                    <time dateTime={new Date(group.modifiedAt).toISOString()} title={new Date(group.modifiedAt).toLocaleString(controller.state.effectiveLocale === "zh-CN" ? "zh-CN" : "en-US")}>{formatRelativeTime(group.modifiedAt, controller.state.effectiveLocale)}</time>
                  </div>
                  {open && <div className="task-import-group__items">{group.items.map((item) => renderItem(item))}</div>}
                </section>;
              })}
            </div>
            {progress && <div className="background-task-progress" role="progressbar"
              aria-label={t("settings.sessionImport.item.importing")} aria-valuemin={0}
              aria-valuemax={progress.total} aria-valuenow={progress.settled}>
              <span style={{ width: `${100 * progress.settled / progress.total}%` }} />
            </div>}
            <footer className="task-import-footer">
              {progress ? <p>{progress.settled} / {progress.total}</p> : <p>{t("settings.sessionImport.selected", { count: selectedItems.length })}
                {hiddenSelectedCount > 0 && ` · ${t("settings.sessionImport.selectedOutsideFilter", { count: hiddenSelectedCount })}`}
                {selectedItems.length > 0 && ` · ${nativeImportSizeLabel(selectedSize, controller.state.effectiveLocale, t)}`}
              </p>}
              <Button tone="primary" disabled={selectedItems.length === 0 || importing || scanning} onClick={() => requestImport()}>
                <Check aria-hidden="true" />{importing ? t("settings.sessionImport.importing") : t("settings.sessionImport.importSelected")}
              </Button>
            </footer>
          </>}
    </section></>}
    {controller.externalSessionImport && (
      <ExternalSessionImportPanel
        key={JSON.stringify([scanCacheKey, externalJobId])}
        dismissalScope={controller.state.activeProfile && JSON.stringify([controller.state.activeProfile.serverId, controller.state.activeProfile.deviceId])}
        getClient={controller.externalSessionImport}
        projectDirectory={project?.directory}
        initialJobId={externalJobId}
        locale={controller.state.effectiveLocale}
        onOpenSession={openExternalImport}
        onRefreshSessions={refreshExternalImport}
      />
    )}
    {review && <Modal open size="small" dialogRole="alertdialog"
      title={review.items.length === 1 ? t("settings.sessionImport.reviewOneTitle")
        : t("settings.sessionImport.reviewTitle", { count: review.items.length })}
      description={t("settings.sessionImport.reviewBody")}
      onClose={() => setReview(undefined)}>
      {review.increased && <p>{t("settings.sessionImport.reviewGrowth")}</p>}
      <p>{nativeImportSizeLabel(review.size, controller.state.effectiveLocale, t)}</p>
      {review.size.knownBytes > NATIVE_IMPORT_REVIEW_BYTES && <p>{t("settings.sessionImport.reviewOverSize")}</p>}
      {review.hiddenCount > 0 && <p>{t("settings.sessionImport.reviewHidden", { count: review.hiddenCount })}</p>}
      <div className="modal__actions">
        <Button onClick={() => setReview(undefined)}>{t("common.cancel")}</Button>
        <Button tone="primary" onClick={() => {
          setReview(undefined);
          startImport(review);
        }}>{review.items.length === 1 ? t("settings.sessionImport.reviewOneConfirm")
          : t("settings.sessionImport.reviewConfirm", { count: review.items.length })}</Button>
      </div>
    </Modal>}
  </div>;
}

function nativeImportWorkspaceKey(backendId: string, workspaceRoot: string): string {
  const normalized = nativeImportNormalizedPath(workspaceRoot);
  return `${backendId}\u0000${normalized}`;
}

function sameNativeImportDestination(scanned: NativeSessionCatalogEntryView, fresh: NativeSessionCatalogEntryView): boolean {
  return scanned.id === fresh.id
    && scanned.existingSessionId === fresh.existingSessionId
    && scanned.targetId === fresh.targetId
    && scanned.projectTargetId === fresh.projectTargetId
    && scanned.workingDirectory === fresh.workingDirectory
    && scanned.projectDirectory === fresh.projectDirectory;
}

function nativeImportItemSelectable(item: NativeImportItem): boolean {
  return item.importEnabled && (item.candidate.existingSessionId !== undefined
    || item.candidate.targetId !== undefined
    || (item.candidate.workingDirectory !== undefined && item.candidate.workingDirectory.trim() !== ""));
}

function nativeImportProjectKey(projectDirectory: string): string {
  return nativeImportNormalizedPath(projectDirectory);
}

function isWindowsPathLike(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\") || path.startsWith("//");
}

function nativeImportNormalizedPath(path: string): string {
  const isWin = isWindowsPathLike(path);
  const slashes = isWin ? path.replaceAll("\\", "/") : path;
  let end = slashes.length;
  while (end > 0 && slashes.charCodeAt(end - 1) === 47) end -= 1;
  const normalized = slashes.slice(0, end);
  return isWin ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function nativeImportWorkspaceName(workspaceRoot: string): string {
  const isWin = isWindowsPathLike(workspaceRoot);
  let end = workspaceRoot.length;
  while (end > 0 && (workspaceRoot.charCodeAt(end - 1) === 47 || (isWin && workspaceRoot.charCodeAt(end - 1) === 92))) end -= 1;
  const normalized = workspaceRoot.slice(0, end);
  return projectDirectoryLabel((isWin ? normalized.split(/[\\/]/u) : normalized.split("/")).at(-1) || workspaceRoot);
}

function ImportSummaryCell({ label, hint, value }: { readonly label: string; readonly hint: string; readonly value: number }): JSX.Element {
  return <div><strong>{value}</strong><span>{label}</span><small>{hint}</small></div>;
}

function NativeImportRow({ item, checked, direct = false, busy, state, locale, onChange, onRetry, t }: {
  readonly item: NativeImportItem;
  readonly checked: boolean;
  readonly direct?: boolean;
  readonly busy: boolean;
  readonly state?: "importing" | NativeImportOutcome;
  readonly locale: Locale;
  readonly onChange: () => void;
  readonly onRetry?: () => void;
  readonly t: Translator;
}): JSX.Element {
  const checkboxId = useId();
  const Row = onRetry ? "div" : "label";
  const selectable = nativeImportItemSelectable(item);
  const disabled = busy || !selectable || state === "importing" || state === "success";
  const status = !item.importEnabled
    ? t("settings.sessionImport.importUnavailable")
    : !selectable
      ? t("settings.sessionImport.missingWorkspace")
      : typeof state === "object" ? t(`settings.sessionImport.${state.issue}`)
      : state === undefined ? undefined : t(`settings.sessionImport.item.${state}`);
  const title = item.candidate.title?.trim() || t("settings.sessionImport.untitled");
  const absoluteTime = new Date(item.candidate.modifiedAt).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US");
  return <Row className={cx("task-import-row", direct && "task-import-row--direct", disabled && "is-disabled",
    typeof state === "object" ? "is-error" : state !== undefined && `is-${state}`)}>
    <CheckboxControl id={checkboxId} checked={checked} disabled={disabled} onChange={onChange} />
    <span><strong>{onRetry ? <label htmlFor={checkboxId}>{title}</label> : title}</strong><span className="task-import-row__badges"><b>{item.backendName}</b>{item.candidate.archived && <b>{t("settings.sessionImport.archived")}</b>}{item.candidate.placement === "dialogue" && <b>{t("settings.sessionImport.dialogueBadge")}</b>}</span><small title={item.candidate.workingDirectory || undefined}>{item.candidate.workingDirectory || t("settings.sessionImport.noWorkspace")}</small><small><time dateTime={new Date(item.candidate.modifiedAt).toISOString()} title={absoluteTime}>{formatRelativeTime(item.candidate.modifiedAt, locale)}</time></small></span>
    {onRetry && <Button aria-label={`${t("common.retry")}: ${title}`} onClick={onRetry}>{t("common.retry")}</Button>}
    {status !== undefined && <em>{status}</em>}
  </Row>;
}

function AboutSettings({ controller, snapshot, t }: { readonly controller?: AppController; readonly snapshot: AppSnapshot; readonly t: Translator }): JSX.Element {
  const [desktopInfo, setDesktopInfo] = useState<JokoDesktopAppInfo>();
  useEffect(() => {
    let active = true;
    const request = window.jokoDesktop?.appInfo?.get();
    if (request === undefined) return () => { active = false; };
    void request.then((info) => { if (active) setDesktopInfo(info); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return <>
    <SettingsHeading title={t("settings.about")} body={t("settings.aboutBody")} />
    <section className="settings-card">
      <div className="setting-row"><div><strong>{t("app.name")}</strong><span>{t("settings.aboutAppVersion")}</span></div><Pill tone="neutral">{desktopInfo?.version ?? t("settings.aboutWebClient")}</Pill></div>
      <DesktopAutoRelaunchSetting t={t} />
      {desktopInfo !== undefined && <div className="setting-row"><div><strong>{t("settings.aboutDesktopRuntime")}</strong><span>{desktopInfo.platform}</span></div><Pill tone="neutral">Electron {desktopInfo.electronVersion}</Pill></div>}
      <div className="setting-row"><div><strong>{snapshot.server.name}</strong><span>{t("settings.aboutOrchestratorVersion")}</span></div><Pill tone="neutral">{snapshot.server.version || t("common.unavailable")}</Pill></div>
      {snapshot.backends.map((backend) => <div className="setting-row" key={backend.id}><div><strong>{backend.name}</strong><span>{t("settings.aboutBackendVersion")}</span></div><Pill tone={backend.health === "healthy" ? "success" : "warning"}>{backend.version || t("common.unavailable")}</Pill></div>)}
      {controller?.piReleases && controller.state.connectionState === "connected" && controller.state.taskSource?.kind !== "joined" &&
        controller.state.sessionAccess?.role !== "guest" && <PiReleaseSettings key={settingsConnectionKey(controller.state)} api={controller.piReleases}
          chinese={controller.state.effectiveLocale === "zh-CN"} />}
      {controller?.state.activeProfile?.managedLocal === true && window.jokoDesktop?.productFeedback && <div className="setting-row">
        <div><strong>{controller.state.effectiveLocale === "zh-CN" ? "产品反馈" : "Product feedback"}</strong>
          <span>{controller.state.effectiveLocale === "zh-CN" ? "预览反馈并查看我的问题。" : "Review feedback and see your GitHub issues."}</span></div>
        <Button onClick={() => controller.navigate({ kind: "productFeedback" })}>{controller.state.effectiveLocale === "zh-CN" ? "打开反馈" : "Open feedback"}</Button>
      </div>}
    </section>
    {controller !== undefined && <DatabaseWarningSettings t={t} />}
    {controller !== undefined && <TaskArchiveSettings t={t} />}
    {controller !== undefined && <TaskHistoryMaintenanceCard controller={controller} t={t} />}
    {controller !== undefined && <ArtifactStorageSettingsCard controller={controller} snapshot={snapshot} t={t} />}
    <DesktopBetaChannelSetting t={t} />
  </>;
}

type TaskHistoryMaintenanceCardProps = {
  readonly controller: AppController;
  readonly t: Translator;
};

export function TaskHistoryMaintenanceCard(props: TaskHistoryMaintenanceCardProps): JSX.Element {
  return <TaskHistoryMaintenanceForConnection key={settingsConnectionKey(props.controller.state)} {...props} />;
}

function settingsConnectionKey(state: AppController["state"]): string {
  return authenticatedConnectionKey(state) ?? JSON.stringify([state.activeProfile?.id, state.connectionGeneration]);
}

function TaskHistoryMaintenanceForConnection({ controller, t }: TaskHistoryMaintenanceCardProps): JSX.Element {
  const [support, setSupport] = useState<TaskHistoryMaintenanceSupportView>();
  const [retention, setRetention] = useState<TaskHistoryRetentionView>("7-days");
  const [includeActiveTasks, setIncludeActiveTasks] = useState(false);
  const [backupEnabled, setBackupEnabled] = useState(true);
  const [activeConfirmationOpen, setActiveConfirmationOpen] = useState(false);
  const [phase, setPhase] = useState<"idle" | "scanning" | "report" | "executing">("idle");
  const [scan, setScan] = useState<TaskHistoryScanView>();
  const [cleanup, setCleanup] = useState<TaskHistoryCleanupView>();
  const [progress, setProgress] = useState<TaskHistoryCleanupProgressView>();
  const [error, setError] = useState<string>();
  const reportConfirmRef = useRef<HTMLButtonElement>(null);
  const activeConfirmRef = useRef<HTMLButtonElement>(null);
  const controllerRef = useRef(controller);
  const progressGenerationRef = useRef(0);
  controllerRef.current = controller;

  useEffect(() => {
    let mounted = true;
    void controllerRef.current.getTaskHistoryMaintenanceSupport().then((next) => {
      if (mounted) setSupport(next);
    }).catch(() => {
      if (mounted) setError(t("settings.taskHistoryLoadFailed"));
    });
    return () => { mounted = false; };
  }, [t]);

  useLayoutEffect(() => () => { progressGenerationRef.current += 1; }, []);

  useEffect(() => {
    if (scan === undefined || phase !== "report") return;
    const delay = Math.max(0, scan.expiresAt - Date.now());
    const timer = window.setTimeout(() => {
      setScan((current) => current?.scanId === scan.scanId ? undefined : current);
      setPhase((current) => current === "report" ? "idle" : current);
      setError(t("settings.taskHistoryScanExpired"));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [phase, scan, t]);

  const invalidateScan = (): void => {
    setScan(undefined);
    setCleanup(undefined);
    setProgress(undefined);
    setError(undefined);
    setPhase("idle");
  };

  const startScan = (): void => {
    if (phase !== "idle" || support?.supported !== true) return;
    setError(undefined);
    setCleanup(undefined);
    setProgress(undefined);
    setScan(undefined);
    setPhase("scanning");
    const generation = ++progressGenerationRef.current;
    void controllerRef.current.scanTaskHistory(retention, includeActiveTasks).then((next) => {
      if (generation !== progressGenerationRef.current) return;
      setScan(next);
      setPhase("report");
    }).catch(() => {
      if (generation !== progressGenerationRef.current) return;
      setPhase("idle");
      setError(t("settings.taskHistoryScanFailed"));
    });
  };

  const finishCleanupProgress = (next: Exclude<TaskHistoryCleanupProgressView, { readonly status: "running" }>): void => {
    setScan(undefined);
    setPhase("idle");
    if (next.status === "completed") setCleanup(next.result);
    if (next.status === "scanExpired") setError(t("settings.taskHistoryScanExpired"));
    if (next.status === "storageChanged") setError(t("settings.taskHistoryChanged"));
    if (next.status === "cancelled") setError(t("settings.taskHistoryCancelled"));
    if (next.status === "failed") setError(t("settings.taskHistoryCleanupFailed"));
  };

  const confirmCleanup = (): void => {
    const accepted = scan;
    if (phase !== "report" || accepted === undefined || accepted.expiresAt <= Date.now()) {
      setScan(undefined);
      setPhase("idle");
      setError(t("settings.taskHistoryScanExpired"));
      return;
    }
    setPhase("executing");
    setError(undefined);
    const generation = ++progressGenerationRef.current;
    void (async () => {
      try {
        let next = await controllerRef.current.beginTaskHistoryCleanup(accepted.scanId, backupEnabled);
        while (generation === progressGenerationRef.current) {
          setProgress(next);
          if (next.status !== "running") {
            finishCleanupProgress(next);
            return;
          }
          await new Promise<void>((resolveDelay) => window.setTimeout(resolveDelay, 250));
          if (generation !== progressGenerationRef.current) return;
          next = await controllerRef.current.getTaskHistoryCleanup(next.maintenanceId);
        }
      } catch {
        if (generation !== progressGenerationRef.current) return;
        setPhase("idle");
        setError(t("settings.taskHistoryCleanupFailed"));
      }
    })();
  };

  const cancelCleanup = (): void => {
    if (progress?.status !== "running" || !progress.cancellable) return;
    const generation = progressGenerationRef.current;
    void controllerRef.current.cancelTaskHistoryCleanup(progress.maintenanceId).then((next) => {
      if (generation !== progressGenerationRef.current) return;
      setProgress(next);
      if (next.status !== "running") {
        progressGenerationRef.current += 1;
        finishCleanupProgress(next);
      }
    }).catch(() => { if (generation === progressGenerationRef.current) setError(t("settings.taskHistoryCancelFailed")); });
  };

  const supported = support?.supported === true;
  const busy = phase === "scanning" || phase === "executing";
  const insufficientSpace = scan?.databaseVolumeFreeBytes !== undefined
    && scan.databaseVolumeFreeBytes < scan.temporaryBytesRequired;
  const totalCleanedTasks = cleanup?.outcome === "completed"
    ? cleanup.activeTaskCount + cleanup.deletedTaskCount + cleanup.archivedTaskCount
    : 0;

  return <>
    <SettingsSectionHeading title={t("settings.taskHistoryTitle")} body={t("settings.taskHistoryBody")} />
    {error !== undefined && <ErrorBanner message={error} onClose={() => setError(undefined)} />}
    <section className="settings-card task-history-card" aria-busy={busy || undefined}>
      <div className="setting-row">
        <div><strong><Database aria-hidden="true" />{t("settings.taskHistoryLabel")}</strong><span>{support === undefined
          ? t("common.loading")
          : supported ? t("settings.taskHistoryDescription") : support.reason ?? t("settings.taskHistoryUnavailable")}</span></div>
        <Button tone="primary" disabled={!supported || phase !== "idle"} onClick={startScan}>{t("settings.taskHistoryScan")}</Button>
      </div>
      <div className="task-history-options">
        <div className="setting-row">
          <div><strong>{t("settings.taskHistoryRetention")}</strong></div>
          <SelectControl
            aria-label={t("settings.taskHistoryRetention")}
            value={retention}
            disabled={phase !== "idle"}
            onChange={(event) => {
              setRetention(event.target.value as TaskHistoryRetentionView);
              invalidateScan();
            }}
          >
            <option value="7-days">{t("settings.taskHistoryRetention7Days")}</option>
            <option value="1-month">{t("settings.taskHistoryRetention1Month")}</option>
            <option value="3-months">{t("settings.taskHistoryRetention3Months")}</option>
            <option value="6-months">{t("settings.taskHistoryRetention6Months")}</option>
          </SelectControl>
        </div>
        <div className="setting-row">
          <div><strong>{t("settings.taskHistoryIncludeActive")}</strong><span>{t("settings.taskHistoryIncludeActiveBody")}</span></div>
          <SwitchControl
            aria-label={t("settings.taskHistoryIncludeActive")}
            checked={includeActiveTasks}
            disabled={phase !== "idle"}
            onChange={(event) => {
              if (event.target.checked) setActiveConfirmationOpen(true);
              else {
                setIncludeActiveTasks(false);
                invalidateScan();
              }
            }}
          />
        </div>
        <div className="setting-row">
          <div><strong>{t("settings.taskHistoryBackup")}</strong><span>{t("settings.taskHistoryBackupBody")}</span></div>
          <SwitchControl
            aria-label={t("settings.taskHistoryBackup")}
            checked={backupEnabled}
            disabled={phase !== "idle"}
            onChange={(event) => {
              setBackupEnabled(event.target.checked);
              invalidateScan();
            }}
          />
        </div>
      </div>
      <p className="storage-scan-notice">{t("settings.taskHistoryScanNotice")}</p>
      {cleanup?.outcome === "completed" && <div className="artifact-storage-report is-healthy task-history-result" role="status">
        <strong>{t("settings.taskHistoryComplete")}</strong>
        <span>{t("settings.taskHistoryCompleteSummary", {
          tasks: totalCleanedTasks,
          messages: cleanup.messageCount,
          bytes: formatArtifactBytes(cleanup.reclaimedBytes),
          skipped: cleanup.skippedTaskCount
        })}</span>
        <span>{cleanup.backupCreated ? t("settings.taskHistoryBackupCreated") : t("settings.taskHistoryNoBackupCreated")}</span>
      </div>}
    </section>

    <Modal
      danger
      open={activeConfirmationOpen}
      title={t("settings.taskHistoryActiveConfirmTitle")}
      description={t("settings.taskHistoryActiveConfirmBody")}
      onClose={() => setActiveConfirmationOpen(false)}
      dialogRole="alertdialog"
      dismissOnBackdrop
      size="medium"
      initialFocus={() => activeConfirmRef.current}
    >
      <div className="modal__actions">
        <Button onClick={() => setActiveConfirmationOpen(false)}>{t("settings.taskHistoryKeepActive")}</Button>
        <button
          ref={activeConfirmRef}
          type="button"
          className="button button--danger"
          onClick={() => {
            setIncludeActiveTasks(true);
            setActiveConfirmationOpen(false);
            invalidateScan();
          }}
        >{t("settings.taskHistoryConfirmActive")}</button>
      </div>
    </Modal>

    <Modal
      danger={phase === "report"}
      key={phase === "report" ? `report:${scan?.scanId ?? ""}` : phase}
      open={phase === "scanning" || phase === "report" || phase === "executing"}
      title={phase === "report" ? t("settings.taskHistoryReportTitle") : phase === "executing" ? t("settings.taskHistoryExecuting") : t("settings.taskHistoryScanning")}
      onClose={() => { if (phase === "report") invalidateScan(); }}
      dialogRole="alertdialog"
      dismissOnBackdrop={phase === "report"}
      size="large"
      className="task-history-modal"
      initialFocus={() => reportConfirmRef.current}
    >
      {busy && <div className="task-history-busy" role="status" aria-live="assertive">
        <Spinner label={phase === "executing" ? t("settings.taskHistoryExecuting") : t("settings.taskHistoryScanning")} />
        {phase === "executing" && progress?.status === "running" && <>
          <span>{t(`settings.taskHistoryPhase.${progress.phase}`)} · {progress.percent}%</span>
          <progress max={100} value={progress.percent} aria-label={t("settings.taskHistoryProgress", { percent: progress.percent })} />
          {progress.cancellable && <Button onClick={cancelCleanup}>{t("settings.taskHistoryCancel")}</Button>}
        </>}
      </div>}
      {phase === "report" && scan !== undefined && <>
        <div className="task-history-report">
          <p>{t("settings.taskHistoryReportTasksWithActive", {
            active: scan.activeTaskCount,
            deleted: scan.deletedTaskCount,
            archived: scan.archivedTaskCount
          })}</p>
          <p>{t("settings.taskHistoryReportMessages", { messages: scan.messageCount, bytes: formatArtifactBytes(scan.estimatedHistoryBytes) })}</p>
          <p>{t("settings.taskHistoryReportSpace", {
            database: formatArtifactBytes(scan.databaseBytes),
            temporary: formatArtifactBytes(scan.temporaryBytesRequired),
            free: scan.databaseVolumeFreeBytes === undefined ? t("settings.taskHistorySpaceUnknown") : formatArtifactBytes(scan.databaseVolumeFreeBytes)
          })}</p>
          {insufficientSpace && <p className="task-history-warning" role="alert">{t("settings.taskHistoryInsufficientSpace")}</p>}
          {scan.messageCount === 0 && <p>{t("settings.taskHistoryNothingToClean")}</p>}
          <p className="task-history-note">{backupEnabled ? t("settings.taskHistoryConfirmWithBackup") : t("settings.taskHistoryConfirmWithoutBackup")}</p>
          <p className="task-history-note">{t("settings.taskHistoryFilesRetained")}</p>
        </div>
        <div className="modal__actions">
          <Button onClick={invalidateScan}>{t("common.cancel")}</Button>
          <button
            ref={reportConfirmRef}
            type="button"
            className="button button--danger"
            disabled={insufficientSpace || scan.messageCount === 0}
            onClick={confirmCleanup}
          >{t("settings.taskHistoryConfirm")}</button>
        </div>
      </>}
    </Modal>
  </>;
}

interface ArtifactStorageSettingsProps {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly t: Translator;
}

export function ArtifactStorageSettingsCard(props: ArtifactStorageSettingsProps): JSX.Element {
  const { activeProfile, connectionGeneration } = props.controller.state;
  const storageKey = activeProfile && `joko.artifact-storage.maintenance-id.${JSON.stringify([activeProfile.serverId, activeProfile.deviceId])}`;
  return <ArtifactStorageMaintenance key={JSON.stringify([storageKey, activeProfile?.id, connectionGeneration])}
    {...props} storageKey={storageKey} />;
}

function ArtifactStorageMaintenance({ controller, snapshot, t, storageKey }: ArtifactStorageSettingsProps & {
  readonly storageKey: string | undefined;
}): JSX.Element {
  const [capability, setCapability] = useState<ArtifactStorageMaintenanceView>();
  const [scan, setScan] = useState<ArtifactStorageScanView>();
  const [reconcile, setReconcile] = useState<ArtifactStorageReconcileView>();
  const [cleanup, setCleanup] = useState<ArtifactStorageCleanupView>();
  const [busy, setBusy] = useState<"stats" | "scan" | "reconcile" | "cleanup">("stats");
  const [error, setError] = useState<string>();
  const activeOperation = useRef(false);
  const progressGenerationRef = useRef(0);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const controllerRef = useRef(controller);
  const snapshotRef = useRef(snapshot);
  controllerRef.current = controller;
  snapshotRef.current = snapshot;
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const pollCleanup = async (first: ArtifactStorageCleanupView): Promise<void> => {
    const generation = ++progressGenerationRef.current;
    let next = first;
    while (live.current && generation === progressGenerationRef.current) {
      setCleanup(next);
      if (next.status !== "running") {
        try {
          if (storageKey && window.sessionStorage.getItem(storageKey) === next.maintenanceId) window.sessionStorage.removeItem(storageKey);
        } catch { /* Storage may be unavailable. */ }
        if (next.status === "completed") await loadStats();
        if (next.status === "scanExpired") setError(t("settings.artifactStorageScanExpired"));
        if (next.status === "storageChanged") setError(t("settings.artifactStorageChanged"));
        if (next.status === "failed") setError(t("settings.artifactStorageCleanupFailed"));
        return;
      }
      await new Promise<void>((resolveDelay) => window.setTimeout(resolveDelay, 250));
      if (!live.current || generation !== progressGenerationRef.current) return;
      next = await controllerRef.current.getArtifactStorageCleanup(next.maintenanceId);
    }
  };

  const resumeCleanup = async (): Promise<boolean> => {
    if (!live.current || !storageKey) return false;
    let maintenanceId: string | null = null;
    try { maintenanceId = window.sessionStorage.getItem(storageKey); } catch { /* Storage may be unavailable. */ }
    if (maintenanceId === null || !/^[a-f0-9]{64}$/u.test(maintenanceId)) return false;
    await pollCleanup(await controllerRef.current.getArtifactStorageCleanup(maintenanceId));
    return true;
  };

  const loadStats = async (): Promise<void> => {
    setBusy("stats");
    setError(undefined);
    try {
      const protectedSha256 = await activeDraftAttachmentSha256(controllerRef.current, snapshotRef.current);
      if (!live.current) return;
      setCapability(await controllerRef.current.getArtifactStorageStats(protectedSha256));
    } catch {
      setError(t("settings.artifactStorageLoadFailed"));
    } finally {
      setBusy((current) => current === "stats" ? "scan" : current);
    }
  };

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const protectedSha256 = await activeDraftAttachmentSha256(controllerRef.current, snapshotRef.current);
        if (!mounted) return;
        const next = await controllerRef.current.getArtifactStorageStats(protectedSha256);
        if (mounted) setCapability(next);
      } catch {
        if (mounted) setError(t("settings.artifactStorageLoadFailed"));
      } finally {
        if (mounted) setBusy("scan");
      }
    })();
    return () => { mounted = false; };
  }, [t]);

  useEffect(() => {
    void resumeCleanup().catch(() => setError(t("settings.artifactStorageCleanupFailed")));
    return () => { progressGenerationRef.current += 1; };
  }, [t]);

  useEffect(() => {
    if (scan === undefined) return;
    const delay = Math.max(0, scan.expiresAt - Date.now());
    const timer = window.setTimeout(() => {
      setScan((current) => current?.token === scan.token ? undefined : current);
      setError(t("settings.artifactStorageScanExpired"));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [scan, t]);

  const runExclusive = async (operation: () => Promise<void>): Promise<void> => {
    if (activeOperation.current) return;
    activeOperation.current = true;
    setError(undefined);
    try {
      await operation();
    } finally {
      activeOperation.current = false;
    }
  };

  const startScan = (): void => {
    void runExclusive(async () => {
      try {
        const protectedSha256 = await activeDraftAttachmentSha256(controllerRef.current, snapshotRef.current);
        if (!live.current) return;
        setCleanup(undefined);
        setScan(await controllerRef.current.scanArtifactStorage(protectedSha256));
      } catch {
        setError(t("settings.artifactStorageScanFailed"));
      }
    });
  };

  const runReconcile = (): void => {
    void runExclusive(async () => {
      try {
        const protectedSha256 = await activeDraftAttachmentSha256(controllerRef.current, snapshotRef.current);
        if (!live.current) return;
        setReconcile(await controllerRef.current.reconcileArtifactStorage(protectedSha256));
      } catch {
        setError(t("settings.artifactStorageReconcileFailed"));
      }
    });
  };

  const confirmCleanup = (): void => {
    const accepted = scan;
    if (accepted === undefined || accepted.expiresAt <= Date.now()) {
      setScan(undefined);
      setError(t("settings.artifactStorageScanExpired"));
      return;
    }
    void runExclusive(async () => {
      try {
        const protectedSha256 = await activeDraftAttachmentSha256(controllerRef.current, snapshotRef.current);
        if (!live.current || !storageKey) return;
        try { window.sessionStorage.setItem(storageKey, accepted.token); } catch { /* Storage may be unavailable. */ }
        const result = await controllerRef.current.beginArtifactStorageCleanup(accepted.token, protectedSha256);
        setScan(undefined);
        await pollCleanup(result);
      } catch {
        try {
          if (!await resumeCleanup()) setError(t("settings.artifactStorageCleanupFailed"));
        } catch {
          setError(t("settings.artifactStorageCleanupFailed"));
        }
      }
    });
  };

  const supported = capability?.support === "supported" && capability.stats !== undefined;
  const stats = capability?.stats;
  return <>
    <SettingsSectionHeading title={t("settings.artifactStorageTitle")} body={t("settings.artifactStorageBody")} />
    {error !== undefined && <ErrorBanner message={error} onRetry={() => {
      void resumeCleanup().then((resumed) => { if (!resumed) void loadStats(); })
        .catch(() => setError(t("settings.artifactStorageCleanupFailed")));
    }} onClose={() => setError(undefined)} />}
    <section className="settings-card artifact-storage-card">
      <div className="setting-row">
        <div><strong><Database aria-hidden="true" />{t("settings.artifactStorageUsage")}</strong><span>{stats === undefined
          ? capability?.reason ?? t(busy === "stats" ? "common.loading" : "common.unavailable")
          : t("settings.artifactStorageUsageSummary", {
              blobs: stats.uniqueBlobCount,
              bytes: formatArtifactBytes(stats.totalBytes),
              references: stats.referenceCount
            })}</span></div>
        <div className="artifact-storage-header-actions">
          <IconButton label={t("common.refresh")} disabled={busy === "stats" || cleanup?.status === "running"} onClick={() => { void loadStats(); }}>
            <RefreshCw aria-hidden="true" />
          </IconButton>
          <Pill tone={supported ? "success" : "neutral"}>{supported ? t("common.available") : t("common.unavailable")}</Pill>
        </div>
      </div>
      {stats !== undefined && (() => {
        const retainedBytes = Math.max(0, stats.totalBytes - stats.cacheBytes);
        const compositionTotal = retainedBytes + stats.cacheBytes + stats.temporaryBytes;
        return <div className="artifact-storage-metrics">
          <StorageCompositionBar
            ariaLabel={t("settings.artifactStorageUsage")}
            emptyLabel={t("settings.artifactStorageCompositionEmpty")}
            totalBytes={compositionTotal}
            formattedTotal={formatArtifactBytes(compositionTotal)}
            segments={[
              { id: "retained", label: t("settings.artifactStorageRetained"), bytes: retainedBytes, formattedBytes: formatArtifactBytes(retainedBytes), tone: "retained" },
              { id: "cache", label: t("settings.artifactStorageCache"), bytes: stats.cacheBytes, formattedBytes: formatArtifactBytes(stats.cacheBytes), tone: "cache" },
              { id: "temporary", label: t("settings.artifactStorageTemporary"), bytes: stats.temporaryBytes, formattedBytes: formatArtifactBytes(stats.temporaryBytes), tone: "temporary" }
            ]}
          />
        </div>;
      })()}
      {reconcile !== undefined && <div className={cx("artifact-storage-report", reconcile.healthy ? "is-healthy" : "has-issues")} role="status">
        <strong>{reconcile.healthy ? t("settings.artifactStorageHealthy") : t("settings.artifactStorageIssues")}</strong>
        {!reconcile.healthy && <span>{t("settings.artifactStorageIssueSummary", {
          missing: reconcile.missingBlobCount,
          orphaned: reconcile.orphanBlobCount,
          unsafe: reconcile.unsafeEntryCount
        })}</span>}
      </div>}
      {cleanup?.status === "completed" && cleanup.result !== undefined && <div className="artifact-storage-report is-healthy" role="status">
        <strong>{t("settings.artifactStorageCleanupComplete")}</strong>
        <span>{t("settings.artifactStorageCleanupSummary", {
          bytes: formatArtifactBytes(cleanup.result.freedBytes),
          references: cleanup.result.expiredReferencesDeleted,
          blobs: cleanup.result.blobsRemoved,
          temporary: cleanup.result.temporaryFilesRemoved,
          skipped: cleanup.result.skipped
        })}</span>
      </div>}
      <div className="settings-toolbar artifact-storage-actions">
        <Button disabled={!supported || cleanup?.status === "running"} onClick={runReconcile}>{t("settings.artifactStorageReconcile")}</Button>
        <Button tone="primary" disabled={!supported || cleanup?.status === "running"} onClick={startScan}>{t("settings.artifactStorageScan")}</Button>
      </div>
    </section>
    <Modal
      danger={cleanup?.status !== "running"}
      key={cleanup?.status === "running" ? `cleanup:${cleanup.maintenanceId}` : `scan:${scan?.token ?? ""}`}
      open={scan !== undefined || cleanup?.status === "running"}
      title={cleanup?.status === "running" ? t("settings.artifactStorageExecuting") : t("settings.artifactStorageConfirmTitle")}
      description={cleanup?.status === "running" ? undefined : t("settings.artifactStorageConfirmBody")}
      onClose={() => { if (cleanup?.status !== "running") setScan(undefined); }}
      dialogRole="alertdialog"
      dismissOnBackdrop={cleanup?.status !== "running"}
      size="medium"
      initialFocus={() => confirmRef.current}
    >
      {scan !== undefined && cleanup?.status !== "running" && <>
        <div className="artifact-storage-report" role="status">
          <span>{t("settings.artifactStorageScanSummary", {
            bytes: formatArtifactBytes(scan.cleanableBytes), references: scan.expiredReferenceCount,
            blobs: scan.orphanBlobCount, temporary: scan.temporaryFileCount
          })}</span>
          {scan.protectedReferenceCount > 0 && <span>{t("settings.artifactStorageProtected", { count: scan.protectedReferenceCount })}</span>}
          {(scan.missingBlobCount > 0 || scan.unsafeEntryCount > 0) && <span className="artifact-storage-warning">{t("settings.artifactStorageScanWarnings", {
            missing: scan.missingBlobCount, unsafe: scan.unsafeEntryCount
          })}</span>}
        </div>
        <div className="modal__actions">
          <Button onClick={() => setScan(undefined)}>{t("common.cancel")}</Button>
          <button ref={confirmRef} type="button" className="button button--danger"
            disabled={scan.missingBlobCount > 0 || scan.unsafeEntryCount > 0}
            onClick={confirmCleanup}>{t("settings.artifactStorageConfirmCleanup", { bytes: formatArtifactBytes(scan.cleanableBytes) })}</button>
        </div>
      </>}
      {cleanup?.status === "running" && <div className="task-history-busy" role="status" aria-live="polite">
        <Spinner label={t("settings.artifactStorageExecuting")} />
        <span>{t(`settings.artifactStoragePhase.${cleanup.phase}`)} · {cleanup.percent}%</span>
        <progress max={100} value={cleanup.percent} aria-label={`${cleanup.percent}%`} />
      </div>}
    </Modal>
  </>;
}

export async function activeDraftAttachmentSha256(controller: AppController, snapshot: AppSnapshot): Promise<string[]> {
  const drafts = await Promise.all([
    ...snapshot.sessions.map((session) => controller.readDraft(session.id)),
    controller.readNewSessionDraft()
  ]);
  const files = drafts.flatMap((draft) => {
    if (draft === undefined) return [];
    const commentFiles = "browserComments" in draft
      ? (draft.browserComments ?? []).map((item) => item.screenshot.file)
      : [];
    return [...draft.attachments.map((attachment) => attachment.file), ...commentFiles];
  });
  if (files.length > 1_000) throw new Error("Too many active draft attachments.");
  return [...new Set(await Promise.all(files.map(async (file) => sha256Hex(await file.arrayBuffer()))))].sort();
}

function formatArtifactBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1_024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && value >= 1_024; index += 1) {
    value /= 1_024;
    unit = units[index]!;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

interface FontPreset {
  readonly id: string;
  readonly label: string;
  readonly family: string;
}

export function FontFamilySetting({ label, description, value, presets, preview, previewLanguage, fallback, onChange, onSuccess, t }: {
  readonly label: string;
  readonly description: string;
  readonly value: string;
  readonly presets: readonly FontPreset[];
  readonly preview: string;
  readonly previewLanguage?: string;
  readonly fallback: string;
  readonly onChange: (family: string) => Promise<void>;
  readonly onSuccess: (message: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [customValue, setCustomValue] = useState(value);
  const selectedPreset = presets.find((preset) => preset.family === value);
  const defaultFamily = presets.find((preset) => preset.id === "default")?.family ?? "";
  const [previewFamily, setPreviewFamily] = useState<string>();
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const resetRef = useRef<HTMLButtonElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const actionOwner = useMemo(() => ({ action: onChange }), [onChange]);
  const committedOwnerRef = useRef<typeof actionOwner | undefined>(undefined);
  const flightRef = useRef<{
    readonly owner: typeof actionOwner;
    readonly focusTarget: HTMLElement | null;
    readonly reset: boolean;
  } | undefined>(undefined);
  const focusAfterSettleRef = useRef<{
    readonly owner: typeof actionOwner;
    readonly target: HTMLElement | null;
  } | undefined>(undefined);
  const [feedback, setFeedback] = useState<{
    readonly owner: typeof actionOwner;
    readonly pending: boolean;
    readonly error?: string;
  }>({ owner: actionOwner, pending: false });
  const pending = feedback.owner === actionOwner && feedback.pending;
  const saveError = feedback.owner === actionOwner ? feedback.error : undefined;

  useLayoutEffect(() => {
    committedOwnerRef.current = actionOwner;
    return () => {
      if (committedOwnerRef.current === actionOwner) committedOwnerRef.current = undefined;
      if (flightRef.current?.owner === actionOwner) flightRef.current = undefined;
      if (focusAfterSettleRef.current?.owner === actionOwner) focusAfterSettleRef.current = undefined;
    };
  }, [actionOwner]);
  useLayoutEffect(() => {
    const request = focusAfterSettleRef.current;
    if (pending || request?.owner !== actionOwner) return;
    focusAfterSettleRef.current = undefined;
    const target = request.target;
    if (target?.isConnected === true && target.ownerDocument.defaultView?.closed !== true) {
      target.focus({ preventScroll: true });
    }
    setPreviewFamily(undefined);
  }, [actionOwner, pending, saveError, open]);
  useEffect(() => {
    if (!pending && saveError === undefined) setCustomValue(value);
  }, [actionOwner, pending, saveError, value]);
  useEffect(() => {
    if (!open) setPreviewFamily(undefined);
  }, [open]);
  const activeFamily = previewFamily ?? value;
  const activePreviewFamily = activeFamily.trim() ? `${activeFamily}, ${fallback}` : fallback;
  const previewTokens = useMemo(
    () => timelineCodeHighlight(preview, previewLanguage),
    [preview, previewLanguage]
  );
  const selectedLabel = selectedPreset?.label ?? (fontFamilyDisplayName(value) || t("settings.appearance.fontDefault"));
  const selectFamily = (family: string, reset: boolean, focusTarget: HTMLElement | null): void => {
    if (flightRef.current?.owner === actionOwner) return;
    const normalized = family.trim();
    if (normalized === value) {
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    const flight = { owner: actionOwner, focusTarget, reset };
    flightRef.current = flight;
    setFeedback({ owner: actionOwner, pending: true });
    const current = (): boolean => committedOwnerRef.current === actionOwner && flightRef.current === flight;
    void (async () => {
      try {
        await actionOwner.action(normalized);
      } catch {
        if (!current()) return;
        flightRef.current = undefined;
        focusAfterSettleRef.current = { owner: actionOwner, target: flight.focusTarget };
        setPreviewFamily(undefined);
        setFeedback({ owner: actionOwner, pending: false, error: t("settings.appearance.fontSaveFailed") });
        return;
      }
      if (!current()) return;
      flightRef.current = undefined;
      focusAfterSettleRef.current = { owner: actionOwner, target: triggerRef.current };
      setPreviewFamily(undefined);
      setFeedback({ owner: actionOwner, pending: false });
      setOpen(false);
      onSuccess(t(flight.reset ? "settings.defaults.restored" : "settings.saved"));
    })();
  };
  return (
    <div className="appearance-font-family">
      <div className="appearance-font-setting__heading">
        <div><strong>{label}</strong><span>{description}</span>{pending && <span role="status">{t("common.working")}</span>}</div>
        <IconButton
          label={t("settings.appearance.fontReset")}
          buttonRef={resetRef}
          disabled={pending || value === defaultFamily}
          aria-busy={pending}
          onClick={() => selectFamily(defaultFamily, true, resetRef.current)}
        ><RotateCcw aria-hidden="true" /></IconButton>
      </div>
      <MorphPopover
        open={open}
        onOpenChange={(next) => {
          if (!next && (pending || flightRef.current?.owner === actionOwner)) return;
          setOpen(next);
        }}
        label={label}
        trigger={<button
          ref={triggerRef}
          type="button"
          className="appearance-font-picker__trigger"
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-busy={pending}
          disabled={pending}
          onClick={() => {
            if (flightRef.current?.owner === actionOwner) return;
            setOpen((current) => !current);
          }}
        >
          <span>{selectedLabel}</span>
          <ChevronDown aria-hidden="true" />
        </button>}
        panelWidth={560}
        side="top"
        align="start"
        className="appearance-font-picker"
        panelClassName="appearance-font-picker__panel"
        panelElementRef={panelRef}
        additionalOwnedElementRef={resetRef}
        initialFocus={() => panelRef.current?.querySelector<HTMLElement>("[data-font-selected]") ?? null}
      >
        <div className="appearance-font-picker__content" aria-busy={pending} onMouseLeave={() => setPreviewFamily(undefined)}>
          <pre className="appearance-font-preview" style={{ fontFamily: activePreviewFamily }}><code>{fontPreviewContents(preview, previewTokens)}</code></pre>
          <div className="appearance-font-picker__group">
            <strong>{t("settings.appearance.fontPresets")}</strong>
            <div className="appearance-font-picker__options" role="listbox" aria-label={label} aria-busy={pending}>
              {presets.map((preset) => {
                const selected = preset.family === value;
                return <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-morph-autofocus={selected ? "" : undefined}
                  data-font-selected={selected ? "" : undefined}
                  className={selected ? "is-selected" : undefined}
                  key={preset.id}
                  disabled={pending}
                  aria-busy={pending}
                  onMouseEnter={() => setPreviewFamily(preset.family)}
                  onMouseLeave={() => setPreviewFamily(undefined)}
                  onFocus={() => setPreviewFamily(preset.family)}
                  onBlur={() => setPreviewFamily(undefined)}
                  onClick={(event) => selectFamily(preset.family, false, event.currentTarget)}
                >
                  <span style={{ fontFamily: preset.family.trim() ? `${preset.family}, ${fallback}` : fallback }}>{preset.label}</span>
                  {selected && <Check aria-hidden="true" />}
                </button>;
              })}
            </div>
          </div>
          <div className="appearance-font-picker__group appearance-font-picker__custom">
            <strong>{t("settings.appearance.fontCustom")}</strong>
            <div>
              <input
                ref={customInputRef}
                value={customValue}
                maxLength={256}
                aria-label={t("settings.appearance.fontCustom")}
                aria-busy={pending}
                disabled={pending}
                data-font-selected={selectedPreset === undefined ? "" : undefined}
                placeholder={t("settings.appearance.fontCustomPlaceholder")}
                onChange={(event) => {
                  setCustomValue(event.target.value);
                  setPreviewFamily(event.target.value);
                }}
                onFocus={() => setPreviewFamily(customValue)}
                onBlur={() => setPreviewFamily(undefined)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229
                    || customValue.trim() === "" || customValue.trim() === value || pending) return;
                  event.preventDefault();
                  selectFamily(customValue, false, event.currentTarget);
                }}
              />
              <Button
                disabled={pending || customValue.trim() === "" || customValue.trim() === value}
                aria-busy={pending}
                onClick={() => selectFamily(customValue, false, customInputRef.current)}
              >{t("settings.appearance.fontApply")}</Button>
            </div>
          </div>
        </div>
      </MorphPopover>
      {saveError !== undefined && <ErrorBanner message={saveError} />}
    </div>
  );
}

function fontPreviewContents(source: string, tokens: readonly { readonly from: number; readonly to: number; readonly className: string }[]): ReactNode {
  if (tokens.length === 0) return source;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  tokens.forEach((token, index) => {
    if (token.from > cursor) nodes.push(source.slice(cursor, token.from));
    nodes.push(<span className={token.className} key={`${token.from}:${token.to}:${index}`}>{source.slice(token.from, token.to)}</span>);
    cursor = token.to;
  });
  if (cursor < source.length) nodes.push(source.slice(cursor));
  return nodes;
}

function fontFamilyDisplayName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  return (quote === '"' || quote === "'") && trimmed.endsWith(quote)
    ? trimmed.slice(1, -1).replace(/\\(["'\\])/gu, "$1")
    : trimmed;
}

export function FontSizeSetting({ label, description, value, min, max, defaultValue, normalize, onChange, resetOverride, onSuccess, t }: {
  readonly label: string;
  readonly description: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number;
  readonly normalize: (size: number) => number;
  readonly onChange: (size: number) => Promise<void>;
  readonly resetOverride?: { readonly customized: boolean; readonly restore: () => Promise<void> };
  readonly onSuccess: (message: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  const [rangeValue, setRangeValue] = useState(value);
  const valueRef = useRef(value);
  const draftRef = useRef(draft);
  valueRef.current = value;
  draftRef.current = draft;
  const restoreDefault = resetOverride?.restore;
  const actionOwner = useMemo(() => ({ action: onChange, restore: restoreDefault }), [onChange, restoreDefault]);
  const committedOwnerRef = useRef<typeof actionOwner | undefined>(undefined);
  const nextIntentRef = useRef(0);
  const batchRef = useRef<{
    readonly owner: typeof actionOwner;
    readonly active: Set<number>;
    readonly outcomes: Map<number, "success" | "failure">;
    latest: { readonly id: number; readonly value: number; readonly reset: boolean };
  } | undefined>(undefined);
  const [feedback, setFeedback] = useState<{
    readonly owner: typeof actionOwner;
    readonly pending: boolean;
    readonly error?: string;
  }>({ owner: actionOwner, pending: false });
  const pending = feedback.owner === actionOwner && feedback.pending;
  const saveError = feedback.owner === actionOwner ? feedback.error : undefined;

  useLayoutEffect(() => {
    committedOwnerRef.current = actionOwner;
    return () => {
      if (committedOwnerRef.current === actionOwner) committedOwnerRef.current = undefined;
      if (batchRef.current?.owner === actionOwner) batchRef.current = undefined;
    };
  }, [actionOwner]);
  useEffect(() => {
    if (batchRef.current?.owner === actionOwner) return;
    const authoritative = String(value);
    draftRef.current = authoritative;
    setDraft(authoritative);
    setRangeValue(value);
  }, [actionOwner, value]);

  const updateDraft = (next: string): void => {
    draftRef.current = next;
    setDraft(next);
  };
  const settle = (
    batch: NonNullable<typeof batchRef.current>,
    intentId: number,
    outcome: "success" | "failure"
  ): void => {
    batch.active.delete(intentId);
    batch.outcomes.set(intentId, outcome);
    if (committedOwnerRef.current !== actionOwner || batchRef.current !== batch || batch.active.size > 0) return;
    batchRef.current = undefined;
    const latestOutcome = batch.outcomes.get(batch.latest.id);
    if (latestOutcome === "failure") {
      const authoritative = valueRef.current;
      updateDraft(String(authoritative));
      setRangeValue(authoritative);
      setFeedback({ owner: actionOwner, pending: false, error: t("settings.appearance.fontSaveFailed") });
      return;
    }
    updateDraft(String(batch.latest.value));
    setRangeValue(batch.latest.value);
    setFeedback({ owner: actionOwner, pending: false });
    onSuccess(t(batch.latest.reset ? "settings.defaults.restored" : "settings.saved"));
  };
  const persist = (requested: number, reset: boolean): void => {
    const normalized = normalize(requested);
    const existing = batchRef.current?.owner === actionOwner ? batchRef.current : undefined;
    const desired = existing?.latest.value ?? valueRef.current;
    const restore = reset ? actionOwner.restore : undefined;
    updateDraft(String(normalized));
    setRangeValue(normalized);
    if (normalized === desired && restore === undefined) return;
    const intent = { id: ++nextIntentRef.current, value: normalized, reset };
    const batch = existing ?? {
      owner: actionOwner,
      active: new Set<number>(),
      outcomes: new Map<number, "success" | "failure">(),
      latest: intent
    };
    batch.latest = intent;
    batch.active.add(intent.id);
    batchRef.current = batch;
    setFeedback({ owner: actionOwner, pending: true });
    void (restore === undefined ? actionOwner.action(normalized) : restore()).then(
      () => settle(batch, intent.id, "success"),
      () => settle(batch, intent.id, "failure")
    );
  };
  const commitDraft = (): void => {
    const candidate = draftRef.current.trim();
    const parsed = Number(candidate);
    if (candidate === "" || !Number.isFinite(parsed)) {
      const authoritative = valueRef.current;
      updateDraft(String(authoritative));
      setRangeValue(authoritative);
      return;
    }
    persist(parsed, false);
  };

  return (
    <div className="appearance-font-size">
      <div className="appearance-font-setting__heading">
        <div><strong>{label}</strong><span>{description}</span>{pending && <span role="status">{t("common.working")}</span>}</div>
        <IconButton
          label={t("settings.appearance.fontReset")}
          disabled={pending || !(resetOverride?.customized ?? (value !== defaultValue))}
          aria-busy={pending}
          onClick={() => persist(defaultValue, true)}
        ><RotateCcw aria-hidden="true" /></IconButton>
      </div>
      <div className="appearance-font-size__controls">
        <input
          type="range"
          min={min}
          max={max}
          step={1}
          value={rangeValue}
          aria-label={label}
          aria-busy={pending}
          onChange={(event) => persist(Number(event.target.value), false)}
        />
        <input
          type="number"
          min={min}
          max={max}
          step={1}
          value={draft}
          aria-label={`${label} · px`}
          aria-busy={pending}
          disabled={pending}
          onChange={(event) => updateDraft(event.target.value)}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            commitDraft();
            event.currentTarget.blur();
          }}
        />
      </div>
      {saveError !== undefined && <ErrorBanner message={saveError} />}
    </div>
  );
}

export function PersonalizationSettings({ controller, snapshot, runAction, onSuccess, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runAction: RunAction;
  readonly onSuccess: (text: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const settings = snapshot.settings.messageSearch;
  const savedPrompt = controller.getPersonalizationPrompt();
  const [promptDraft, setPromptDraft] = useState(savedPrompt);
  const [promptPending, setPromptPending] = useState(false);
  const [enabled, setEnabled] = useState(settings.semanticIndexEnabled);
  const [pending, setPending] = useState(false);
  const [streamFadeEnabled, setStreamFadeEnabled] = useState(controller.state.preferences.streamFadeEnabled);
  const [streamFadePending, setStreamFadePending] = useState(false);
  const [messageNavRailEnabled, setMessageNavRailEnabled] = useState(controller.state.preferences.messageNavRailEnabled);
  const [messageNavRailPending, setMessageNavRailPending] = useState(false);
  const piSettings = snapshot.settings.pi[0];
  const authoritativeThreshold = piSettings?.autoCompactionThresholdPercent ?? 75;
  const [threshold, setThreshold] = useState(authoritativeThreshold);
  const [thresholdSaving, setThresholdSaving] = useState(false);
  const thresholdTimer = useRef<number | undefined>(undefined);
  useEffect(() => setPromptDraft(savedPrompt), [savedPrompt]);
  useEffect(() => setEnabled(settings.semanticIndexEnabled), [settings.semanticIndexEnabled]);
  useEffect(() => setStreamFadeEnabled(controller.state.preferences.streamFadeEnabled), [controller.state.preferences.streamFadeEnabled]);
  useEffect(() => setMessageNavRailEnabled(controller.state.preferences.messageNavRailEnabled), [controller.state.preferences.messageNavRailEnabled]);
  useEffect(() => setThreshold(authoritativeThreshold), [authoritativeThreshold]);
  useEffect(() => () => {
    if (thresholdTimer.current !== undefined) window.clearTimeout(thresholdTimer.current);
  }, []);
  const available = settings.vectorAvailable && settings.embeddingProviderAvailable;
  const queued = settings.pendingCount + settings.runningCount;
  const status = !settings.vectorAvailable
    ? t("settings.chatEmbedding.vectorUnavailable")
    : !settings.embeddingProviderAvailable
      ? t("settings.chatEmbedding.providerUnavailable", { model: settings.modelId })
      : queued > 0
        ? t("settings.chatEmbedding.indexing", { count: queued })
        : settings.failedCount > 0
          ? t("settings.chatEmbedding.failed", { count: settings.failedCount })
          : t("settings.chatEmbedding.indexed", { count: settings.doneCount });
  const toggle = (next: boolean, feedback: "toggle" | "reset" = "toggle"): void => {
    const previous = enabled;
    setEnabled(next);
    setPending(true);
    runAction(`message-search-semantic-index:${feedback === "reset" ? "reset" : next ? "enabled" : "disabled"}`, async () => {
      try {
        if (feedback === "reset") await controller.resetMessageSearchSettings();
        else await controller.updateMessageSearchSettings(next);
      } catch (error) {
        setEnabled(previous);
        throw error;
      } finally {
        setPending(false);
      }
    });
  };
  const savePrompt = (): void => {
    if (promptPending || promptDraft.length > 8_000 || promptDraft === savedPrompt) return;
    setPromptPending(true);
    runAction("personalization-prompt", async () => {
      try {
        await controller.setPersonalizationPrompt(promptDraft);
      } finally {
        setPromptPending(false);
      }
    });
  };
  const resetPrompt = (): void => {
    if (promptPending || savedPrompt.length === 0) return;
    const previous = promptDraft;
    setPromptDraft("");
    setPromptPending(true);
    runAction("personalization-prompt:reset", async () => {
      try {
        await controller.resetPersonalizationPrompt();
      } catch (error) {
        setPromptDraft(previous);
        throw error;
      } finally {
        setPromptPending(false);
      }
    });
  };
  const updateThreshold = (next: number): void => {
    if (piSettings === undefined) return;
    const normalized = Math.max(50, Math.min(95, Math.round(next)));
    setThreshold(normalized);
    if (thresholdTimer.current !== undefined) window.clearTimeout(thresholdTimer.current);
    thresholdTimer.current = window.setTimeout(() => {
      thresholdTimer.current = undefined;
      setThresholdSaving(true);
      runAction("pi-auto-compact-threshold", async () => {
        try {
          await controller.updatePiSettings(piSettings.backendId, { autoCompactionThresholdPercent: normalized });
        } catch (error) {
          setThreshold(authoritativeThreshold);
          throw error;
        } finally {
          setThresholdSaving(false);
        }
      });
    }, 300);
  };
  const resetThreshold = (): void => {
    if (piSettings === undefined || thresholdSaving) return;
    if (thresholdTimer.current !== undefined) window.clearTimeout(thresholdTimer.current);
    thresholdTimer.current = undefined;
    setThreshold(75);
    setThresholdSaving(true);
    runAction("pi-auto-compact-threshold:reset", async () => {
      try {
        await controller.updatePiSettings(piSettings.backendId, { resetAutoCompactionThresholdPercent: true });
      } catch (error) {
        setThreshold(authoritativeThreshold);
        throw error;
      } finally {
        setThresholdSaving(false);
      }
    });
  };
  const updateStreamFade = (next: boolean, reset = false): void => {
    if (streamFadePending) return;
    const previous = streamFadeEnabled;
    setStreamFadeEnabled(next);
    setStreamFadePending(true);
    runAction(reset ? "stream-fade:reset" : `stream-fade:${next ? "enabled" : "disabled"}`, async () => {
      try {
        if (reset) await controller.resetStreamFadeEnabled();
        else await controller.setStreamFadeEnabled(next);
      } catch (error) {
        setStreamFadeEnabled(previous);
        throw error;
      } finally {
        setStreamFadePending(false);
      }
    });
  };
  const updateMessageNavRail = (next: boolean, reset = false): void => {
    if (messageNavRailPending) return;
    const previous = messageNavRailEnabled;
    setMessageNavRailEnabled(next);
    setMessageNavRailPending(true);
    runAction(reset ? "message-nav-rail:reset" : `message-nav-rail:${next ? "enabled" : "disabled"}`, async () => {
      try {
        if (reset) await controller.resetMessageNavRailEnabled();
        else await controller.setMessageNavRailEnabled(next);
      } catch (error) {
        setMessageNavRailEnabled(previous);
        throw error;
      } finally {
        setMessageNavRailPending(false);
      }
    });
  };
  const promptOverLimit = promptDraft.length > 8_000;
  const promptCanSave = promptDraft !== savedPrompt && !promptOverLimit && !promptPending;
  return (
    <div className="personalization-settings">
      <section className="personalization-section" aria-labelledby="personalization-prompt-heading">
        <div className="personalization-section__heading personalization-section__heading--actions"><h2 id="personalization-prompt-heading">{t("settings.personalization")}</h2><DefaultOverrideControls customized={savedPrompt.length > 0} disabled={promptPending} t={t} onReset={resetPrompt} /></div>
        <div className="personalization-card personalization-prompt-card">
          <div className="personalization-copy">
            <strong>{t("settings.personalization.promptSubtitle")}</strong>
            <p>{t("settings.personalization.promptDescription")}</p>
          </div>
          <textarea
            value={promptDraft}
            rows={7}
            aria-label={t("settings.personalization.promptAria")}
            placeholder={t("settings.personalization.promptPlaceholder")}
            onChange={(event) => setPromptDraft(event.target.value)}
          />
          <div className="personalization-prompt-card__footer">
            <p className={cx(promptOverLimit && "danger-text")} aria-live="polite">
              {promptDraft.length.toLocaleString()} / {Number(8_000).toLocaleString()}
              {promptOverLimit ? t("settings.personalization.promptOverLimit") : ""}
            </p>
            <Button tone="primary" aria-busy={promptPending} disabled={!promptCanSave} onClick={savePrompt}>{promptPending ? t("common.working") : t("common.save")}</Button>
          </div>
        </div>
      </section>

      <TerminalShellSettings controller={controller} t={t} />
      <PersonalizationMemorySettings controller={controller} snapshot={snapshot} runAction={runAction} onSuccess={onSuccess} t={t} />

      <VisionBridgeSection controller={controller} snapshot={snapshot} runAction={runAction} t={t} />

      <AuxiliaryTextModelSection controller={controller} snapshot={snapshot} t={t} />
      <SubagentModelSection controller={controller} snapshot={snapshot} t={t} />

      {piSettings !== undefined && <section className="personalization-section" aria-labelledby="personalization-compaction-heading">
        <div className="personalization-section__heading">
          <h2 id="personalization-compaction-heading">{t("settings.compaction.title")}</h2>
          <p>{t("settings.compaction.description")}</p>
        </div>
        <div className="personalization-card personalization-compaction-card">
          <div className="personalization-card__title-row">
            <strong>{t("settings.compaction.label")}</strong>
            <div className="personalization-card__title-actions">
              <span className="personalization-badge">Pi</span>
              <DefaultOverrideControls customized={piSettings.autoCompactionThresholdCustomized} disabled={thresholdSaving} t={t} onReset={resetThreshold} />
            </div>
          </div>
          <p>{t("settings.compaction.cardDescription")}</p>
          <div className="personalization-range">
            <div>
              <input
                type="range"
                min={50}
                max={95}
                step={1}
                value={threshold}
                disabled={thresholdSaving}
                aria-busy={thresholdSaving}
                aria-label={t("settings.compaction.sliderAria")}
                style={{ "--personalization-range-progress": `${(threshold - 50) / 45 * 100}%` } as CSSProperties}
                onChange={(event) => updateThreshold(Number(event.target.value))}
              />
              <span><small>50%</small><small>95%</small></span>
            </div>
            <output>{threshold}%</output>
          </div>
          <p>{t("settings.compaction.hint")}</p>
        </div>
      </section>}

      <section className="personalization-section" aria-labelledby="personalization-links-heading">
        <div className="personalization-section__heading">
          <h2 id="personalization-links-heading">{t("settings.linkOpen.title")}</h2>
          <p>{t("settings.linkOpen.description")}</p>
        </div>
        <div className="personalization-card personalization-link-card">
          <LinkOpenSettingRow kind="web" controller={controller} runAction={runAction} t={t} />
          <LinkOpenSettingRow kind="local" controller={controller} runAction={runAction} t={t} />
          <p>{t("settings.linkOpen.cardDescription")}</p>
        </div>
      </section>

      <section className="personalization-section" aria-labelledby="personalization-stream-heading">
        <h2 id="personalization-stream-heading">{t("settings.streamFade.title")}</h2>
        <div className="personalization-card personalization-stream-card">
          <div className="personalization-copy">
            <strong>{t("settings.streamFade.label")}</strong>
            <p>{t("settings.streamFade.hint")}</p>
          </div>
          <div className="personalization-row-actions"><DefaultOverrideControls customized={!streamFadeEnabled} disabled={streamFadePending} t={t} onReset={() => updateStreamFade(true, true)} /><SwitchControl checked={streamFadeEnabled} disabled={streamFadePending} aria-label={t("settings.streamFade.toggleAria")} onChange={(event) => updateStreamFade(event.target.checked)} /></div>
        </div>
      </section>

      <section className="personalization-section" aria-labelledby="personalization-tips-heading">
        <div className="personalization-section__heading">
          <h2 id="personalization-tips-heading">{t("settings.tips")}</h2>
          <p>{t("settings.tipsDescription")}</p>
        </div>
        <div className="personalization-card personalization-tips-card">
          <PromptRecommendationCell controller={controller} snapshot={snapshot} runAction={runAction} t={t} />
          <DisplayPreferenceRow field="worktreeModelNaming" controller={controller} runAction={runAction} t={t} />
          <DisplayPreferenceRow field="homeUsageDashboard" controller={controller} runAction={runAction} t={t} />
          <DisplayPreferenceRow field="showIgnoredDirectories" controller={controller} runAction={runAction} t={t} />
          <SilentEncryptedRetryCell controller={controller} snapshot={snapshot} runAction={runAction} t={t} />
          <SessionRuntimeFallbackCell controller={controller} snapshot={snapshot} runAction={runAction} t={t} />
          <div className="personalization-tip-row">
            <div className="personalization-tip-row__content">
              <span className="personalization-tip-row__icon"><Database aria-hidden="true" /></span>
              <span className="personalization-tip-row__copy">
                <strong>{t("settings.chatEmbedding.label")}</strong>
                <span>{t("settings.chatEmbedding.description", { model: settings.modelId })}</span>
                {(!available || queued > 0 || settings.failedCount > 0) && <small className={available ? undefined : "danger-text"}>{status}</small>}
              </span>
            </div>
            <div className="personalization-row-actions">
              <DefaultOverrideControls customized={settings.customized} disabled={pending} t={t} onReset={() => toggle(true, "reset")} />
              <SwitchControl checked={enabled} disabled={pending || (!available && !enabled)} aria-label={t("settings.chatEmbedding.toggleAria")} onChange={(event) => toggle(event.target.checked)} />
            </div>
          </div>
          <div className="personalization-tip-row">
            <div className="personalization-tip-row__content">
              <span className="personalization-tip-row__icon"><ListOrdered aria-hidden="true" /></span>
              <span className="personalization-tip-row__copy">
                <strong>{t("settings.messageNavRail.label")}</strong>
                <span>{t("settings.messageNavRail.description")}</span>
              </span>
            </div>
            <div className="personalization-row-actions">
              <DefaultOverrideControls customized={!messageNavRailEnabled} disabled={messageNavRailPending} t={t} onReset={() => updateMessageNavRail(true, true)} />
              <SwitchControl checked={messageNavRailEnabled} disabled={messageNavRailPending} aria-label={t("settings.messageNavRail.toggleAria")} onChange={(event) => updateMessageNavRail(event.target.checked)} />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

function DisplayPreferenceRow({ field, controller, runAction, t }: {
  readonly field: "showIgnoredDirectories" | "homeUsageDashboard" | "worktreeModelNaming";
  readonly controller: AppController;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  const [pending, setPending] = useState(false);
  const { activeProfile, preferences } = controller.state;
  const dashboard = field === "homeUsageDashboard";
  const ownerId = modelPreferenceOwnerId(activeProfile?.serverId);
  const enabled = dashboard ? homeUsageDashboardEnabled(preferences.homeUsageDashboardByOwner, ownerId)
    : preferences[field];
  const disabled = pending || dashboard && !ownerId;
  const save = (next: boolean) => {
    if (disabled) return;
    setPending(true);
    runAction(`display:${field}:${next}`, async () => {
      try {
        if (dashboard) await controller.setHomeUsageDashboard(next);
        else if (field === "worktreeModelNaming") await controller.setWorktreeModelNaming(next);
        else await controller.setShowIgnoredDirectories(next);
      } finally { setPending(false); }
    });
  };
  const Icon = dashboard ? ChartColumn : field === "worktreeModelNaming" ? GitBranch : FolderOpen;
  const label = t(`settings.${field}.label`);
  return <div className="personalization-tip-row" aria-busy={pending}>
    <div className="personalization-tip-row__content">
      <span className="personalization-tip-row__icon"><Icon aria-hidden="true" /></span>
      <span className="personalization-tip-row__copy">
        <strong>{label}</strong>
        <span>{t(`settings.${field}.description`)}</span>
      </span>
    </div>
    <div className="personalization-row-actions">
      <DefaultOverrideControls customized={enabled !== dashboard} disabled={disabled} t={t} onReset={() => save(dashboard)} />
      <SwitchControl checked={enabled} disabled={disabled} aria-label={label} onChange={event => save(event.target.checked)} />
    </div>
  </div>;
}

function LinkOpenSettingRow({ kind, controller, runAction, t }: {
  readonly kind: LinkOpenKind;
  readonly controller: AppController;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  const saved = kind === "web" ? controller.state.preferences.webLinkOpenPreference : controller.state.preferences.localLinkOpenPreference;
  const [preference, setPreference] = useState(saved);
  const [pending, setPending] = useState(false);
  useEffect(() => setPreference(saved), [saved]);
  const update = (next: LinkOpenPreference, reset = false): void => {
    if (pending) return;
    const previous = preference;
    setPreference(next);
    setPending(true);
    runAction(`link-open:${kind}:${reset ? "reset" : next}`, async () => {
      try {
        if (reset) await controller.resetLinkOpenPreference(kind);
        else await controller.setLinkOpenPreference(kind, next);
      } catch (error) {
        setPreference(previous);
        throw error;
      } finally {
        setPending(false);
      }
    });
  };
  return <div className="personalization-link-row" aria-busy={pending}>
    <div className="personalization-card__title-row">
      <strong>{t(`settings.linkOpen.${kind}.label`)}</strong>
      <DefaultOverrideControls customized={preference !== LINK_OPEN_DEFAULTS[kind]} disabled={pending} t={t} onReset={() => update(LINK_OPEN_DEFAULTS[kind], true)} />
    </div>
    <p>{t(`settings.linkOpen.${kind}.description`)}</p>
    <div className="personalization-segmented" role="radiogroup" aria-label={t(`settings.linkOpen.${kind}.aria`)}>
      {(["sidebar", "external"] as const).map((destination) => <button key={destination} type="button" role="radio" aria-checked={preference === destination} className={preference === destination ? "is-active" : ""} disabled={pending} onClick={() => update(destination)}>{t(`settings.linkOpen.${kind}.${destination}`)}</button>)}
    </div>
  </div>;
}

function DefaultOverrideControls({ customized, disabled, busy, t, onReset }: {
  readonly customized: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly t: Translator;
  readonly onReset: () => void;
}): JSX.Element | null {
  if (!customized) return null;
  return <div className="personalization-default-controls"><span>{t("settings.defaults.customized")}</span><IconButton label={t("settings.defaults.restore")} disabled={disabled} aria-busy={busy} onClick={onReset}><RotateCcw aria-hidden="true" /></IconButton></div>;
}

/** Emit success toasts only for persisted or explicitly reset settings. */
function personalizationSuccessMessage(action: string, t: Translator): string | undefined {
  if (action === "personalization-prompt") return t("settings.personalization.toast.saved");
  if (action === "personalization-prompt:reset"
    || action === "vision-bridge-target-reset"
    || action === "pi-auto-compact-threshold:reset"
    || action === "link-open:web:reset"
    || action === "link-open:local:reset"
    || action === "stream-fade:reset"
    || action === "message-nav-rail:reset"
    || action === "prompt-recommendation:reset"
    || action === "message-search-semantic-index:reset"
    || action === "silent-encrypted-retry-reset"
    || action === "session-runtime-fallback-reset"
    || action === "diagnostics-retention:reset") return t("settings.defaults.restored");
  if (action.startsWith("vision-bridge-")) return t("settings.visionBridge.toast.saved");
  if (action === "message-search-semantic-index:enabled") return t("settings.chatEmbedding.toast.enabled");
  if (action === "message-search-semantic-index:disabled") return t("settings.chatEmbedding.toast.disabled");
  if (action === "silent-encrypted-retry:enabled") return t("settings.silentEncryptedRetry.toast.enabled");
  if (action === "silent-encrypted-retry:disabled") return t("settings.silentEncryptedRetry.toast.disabled");
  if (action === "session-runtime-fallback:enabled") return t("settings.sessionRuntimeFallback.toast.enabled");
  if (action === "session-runtime-fallback:disabled") return t("settings.sessionRuntimeFallback.toast.disabled");
  return undefined;
}

function settingsViewportIsCompact(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 720px)").matches;
}

function settingsHashIsRoot(hash: string): boolean {
  const [path = ""] = hash.replace(/^#\/?/, "").split("?", 1);
  const parts = path.split("/").filter(Boolean);
  return parts.length === 1 && parts[0] === "settings";
}

export function settingsSectionFromHash(hash: string): SettingsSection {
  const [path = ""] = hash.replace(/^#\/?/, "").split("?", 1);
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "settings") return "general";
  const candidate = parts[1];
  return SETTINGS_SECTIONS.has(candidate ?? "") ? candidate as SettingsSection : "general";
}

export function settingsSubsectionFromHash(hash: string): SettingsSubsection | undefined {
  const [path = ""] = hash.replace(/^#\/?/, "").split("?", 1);
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 3 || parts[0] !== "settings") return undefined;
  const candidate = parts[2];
  if (candidate === undefined || !SETTINGS_SUBSECTIONS.has(candidate)) return undefined;
  const subsection = candidate as SettingsSubsection;
  return SETTINGS_SUBSECTION_PARENTS[subsection] === settingsSectionFromHash(hash) ? subsection : undefined;
}

function availableSettingsLocationFromHash(hash: string, nativeTaskStatusVisible: boolean): SettingsLocation {
  const section = settingsSectionFromHash(hash);
  if (section === "taskStatus" && !nativeTaskStatusVisible) return { section: "general" };
  const subsection = settingsSubsectionFromHash(hash);
  return { section, ...(subsection === undefined ? {} : { subsection }) };
}

export function availableSettingsSectionFromHash(hash: string, nativeTaskStatusVisible: boolean): SettingsSection {
  return availableSettingsLocationFromHash(hash, nativeTaskStatusVisible).section;
}

function ThemeButton({ value, current, label, icon, disabled, onChange, onKeyDown }: { readonly value: Theme; readonly current: Theme; readonly label: string; readonly icon: JSX.Element; readonly disabled: boolean; readonly onChange: (theme: Theme) => void; readonly onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void }): JSX.Element {
  const selected = current === value;
  return <button type="button" role="radio" aria-checked={selected} tabIndex={selected ? 0 : -1} disabled={disabled} className={cx(selected && "is-active")} onClick={() => { if (!selected) onChange(value); }} onKeyDown={onKeyDown}>{icon}<span>{label}</span>{selected && <Check aria-hidden="true" />}</button>;
}

function ConnectionSettings({ controller, snapshot, locale, t, runAction, showHeading = true }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly locale: string; readonly t: Translator; readonly runAction: RunAction; readonly showHeading?: boolean }): JSX.Element {
  const activeProfile = controller.state.activeProfile;
  const owner = authenticatedConnectionKey(controller.state);
  const [removal, setRemoval] = useState<({ kind: "forget"; profileKey: string } | { kind: "revoke" })
    & { id: string; name: string; owner: string | undefined }>();
  const confirmedTarget = removal && removal.owner === owner && (removal.kind === "forget"
    ? controller.state.profiles.some(profile => !profile.managedLocal && savedConnectionProfileKey(profile) === removal.profileKey)
    : snapshot.devices.some(device => device.id === removal.id && !device.revoked && device.id !== activeProfile?.deviceId))
    ? removal : undefined;
  useEffect(() => { if (removal && !confirmedTarget) setRemoval(undefined); }, [removal, confirmedTarget]);
  const activeConnections = activeRemoteConnections(snapshot.remoteConnections);
  const remoteConnections = logoutEligibleRemoteConnections(activeConnections, activeProfile?.id);
  const automaticTarget = controller.state.preferences.automaticConnectionTarget;
  const automaticConnectionAvailable = controller.state.automaticConnectionAvailable;
  const automaticProfile = automaticTarget?.kind === "managedLocal"
    ? controller.state.profiles.find((profile) => profile.managedLocal === true)
    : controller.state.profiles.find((profile) => profile.managedLocal !== true && profile.id === automaticTarget?.profileId);
  const automaticName = automaticProfile?.name ?? (automaticTarget?.kind === "managedLocal" ? t("connection.thisComputer") : t("settings.automaticConnectionMissing"));
  const automaticBody = !automaticConnectionAvailable
    ? automaticTarget === undefined
      ? t("settings.automaticConnectionUnavailable")
      : t("settings.automaticConnectionUnavailableTarget", { name: automaticName })
    : automaticTarget === undefined
      ? t("settings.automaticConnectionOffBody")
      : t("settings.automaticConnectionOnBody", { name: automaticName });
  return <>
    {showHeading && <SettingsHeading title={t("settings.connections")} body={t("settings.connectionsBody")} />}
    <section className={cx("settings-card", "automatic-connection-card", automaticTarget !== undefined && "is-enabled")}>
      <div className="setting-row">
        <div>
          <strong>{t("settings.automaticConnection")}</strong>
          <span>{automaticBody}</span>
        </div>
        <div className="automatic-connection-card__actions">
          <Pill tone={automaticTarget === undefined ? "neutral" : "success"}>{automaticTarget === undefined ? t("common.off") : automaticName}</Pill>
          <Button disabled={automaticTarget === undefined && !automaticConnectionAvailable} onClick={() => runAction("automatic-connection", () => controller.setAutomaticConnectionEnabled(automaticTarget === undefined))}>
            {automaticTarget === undefined ? t("settings.automaticConnectionUseCurrent") : t("settings.automaticConnectionTurnOff")}
          </Button>
        </div>
      </div>
    </section>
    <DeviceControlSettings controller={controller} snapshot={snapshot} locale={locale} runAction={runAction} t={t} />
    <HostedAgentSettings controller={controller} t={t} />
    <DesktopLocalAgentSettings t={t} />
    <ProviderGroupOwnerSettings controller={controller} t={t} />
    <h3 className="settings-subheading">{t("settings.savedClient")}</h3>
    <section className="settings-card settings-list">{controller.state.profiles.map((profile) => <article key={profile.id}><div><StatusDot state={activeProfile?.id === profile.id ? controller.state.connectionState : "muted"} label={activeProfile?.id === profile.id ? controller.state.connectionState : t("settings.saved")} /><span><strong>{profile.name}</strong><small>{profile.origin}{profile.lastConnectedAt === undefined ? "" : ` · ${formatRelativeTime(profile.lastConnectedAt, locale)}`}</small></span></div><div>{activeProfile?.id === profile.id && <Pill tone="success">{t("common.current")}</Pill>}{profile.managedLocal !== true && <IconButton label={`${t("common.remove")} ${profile.name}`} onClick={() => setRemoval({ kind: "forget", id: profile.id, name: profile.name, profileKey: savedConnectionProfileKey(profile), owner })}><Trash2 aria-hidden="true" /></IconButton>}</div></article>)}{controller.state.profiles.length === 0 && <p className="muted">{t("settings.noProfiles")}</p>}</section>
    <h3 className="settings-subheading">{t("settings.orchestratorDevices")}</h3>
    <section className="settings-card settings-list">{snapshot.devices.map((device) => {
    const connections = activeConnections.filter((connection) => connection.deviceId === device.id);
    const current = activeProfile?.deviceId === device.id;
    return <article key={device.id}><div><StatusDot state={device.revoked ? "revoked" : connections.some((connection) => connection.state === "connected") ? "connected" : "disconnected"} label={device.revoked ? "revoked" : "paired"} /><span><strong>{device.name}</strong><small>{device.kind} · {device.platform} · {device.appVersion}{device.lastSeenAt === undefined ? "" : ` · ${formatRelativeTime(device.lastSeenAt, locale)}`}</small></span></div><div>{current && <Pill tone="success">{t("common.current")}</Pill>}{!device.revoked && !current && <Button tone="ghost" className="danger-text" onClick={() => setRemoval({ kind: "revoke", id: device.id, name: device.name, owner })}>{t("connection.revoke")}</Button>}</div></article>;
  })}{snapshot.devices.length === 0 && <p className="muted">{t("settings.noDevices")}</p>}</section>
    <h3 className="settings-subheading">{t("settings.activeConnections")}</h3>
    <section className="settings-card settings-list">{remoteConnections.map((connection) => <article key={connection.id}><div><StatusDot state={connection.state} label={connection.state} /><span><strong>{connection.name}</strong><small>{connection.state}{connection.lastSeenAt === undefined ? "" : ` · ${formatRelativeTime(connection.lastSeenAt, locale)}`}</small></span></div><Button tone="ghost" onClick={() => runAction(`logout-connection:${connection.id}`, () => controller.logoutConnection(connection.id))}>{t("connection.logout")}</Button></article>)}{remoteConnections.length === 0 && <p className="muted">{t("settings.noActiveConnections")}</p>}</section>
    {activeProfile !== undefined && <div className="settings-danger-zone"><div><strong>{t("connection.logout")}</strong><p>{t("settings.localLogoutHelp")}</p></div><Button tone="danger" onClick={() => runAction(`logout-current:${activeProfile.id}`, () => logoutCurrentClient(controller, activeProfile.id))}>{t("connection.logout")}</Button></div>}
    {confirmedTarget && <Modal danger open size="small"
      title={t(confirmedTarget.kind === "forget" ? "settings.forgetProfileTitle" : "settings.revokeDeviceTitle", { name: confirmedTarget.name })}
      closeLabel={t("common.close")} onClose={() => setRemoval(undefined)}>
      <div className="modal__actions"><Button onClick={() => setRemoval(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" onClick={() => {
          setRemoval(undefined);
          if (confirmedTarget.kind === "forget") runAction(`forget-profile:${confirmedTarget.id}`, () => controller.forgetProfile(confirmedTarget.id));
          else runAction(`revoke-device:${confirmedTarget.id}`, () => controller.revokeDevice(confirmedTarget.id));
        }}>{t(confirmedTarget.kind === "forget" ? "common.remove" : "connection.revoke")}</Button></div>
    </Modal>}
  </>;
}

export async function logoutCurrentClient(
  controller: Pick<AppController, "logoutProfile">,
  connectionId: string
): Promise<void> {
  await controller.logoutProfile(connectionId);
}

export function activeRemoteConnections(connections: readonly RemoteConnectionView[]): readonly RemoteConnectionView[] {
  return connections.filter((connection) => connection.state === "connected");
}

export function logoutEligibleRemoteConnections(
  connections: readonly RemoteConnectionView[],
  currentConnectionId: string | undefined
): readonly RemoteConnectionView[] {
  return connections.filter((connection) => connection.state === "connected" && connection.id !== currentConnectionId);
}

function BackendSettings({ controller, snapshot, runAction, showHeading = true, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly showHeading?: boolean; readonly t: Translator }): JSX.Element {
  return <>
    {showHeading && <SettingsHeading title={t("settings.backends")} body={t("settings.backendsBody")} />}
    <section className="settings-card settings-list">{snapshot.backends.map((backend) => {
      const settings = snapshot.settings.backendSettings.find((candidate) => candidate.backendId === backend.id);
      const permissionCapability = backend.capabilities.get("permission.modes");
      const permissionModes = backendPermissionModes(backend, settings?.permissionMode);
      const permissionSupported = advertisedPermissionModes(backend).length > 0;
      const planSupported = planModeSupported(backend);
      const modelSupported = backend.capabilities.get(capabilityNames.modelSwitch)?.supported === true;
      const effortSupported = backend.capabilities.get(capabilityNames.modelEffort)?.supported === true;
      const fastSupported = backend.capabilities.get(capabilityNames.modelFastMode)?.supported === true;
      const backendModels = snapshot.models.filter((model) => model.backendId === backend.id && model.available);
      const selectedModel = settings?.model === undefined ? undefined : backendModels.find((model) =>
        model.providerId === settings.model?.providerId && model.modelId === settings.model.modelId);
      return <article className="backend-setting" key={backend.id}>
        <header className="backend-setting__header">
          <div className="backend-setting__identity"><StatusDot state={backend.health} label={backend.health} /><span><strong>{backend.name}</strong><small>v{backend.version} · {backend.id}</small><small>{backend.installationState ?? "unknown"} · {backend.authenticationState ?? "unknown"}{backend.instanceGeneration === undefined ? "" : ` · g${backend.instanceGeneration}`}</small>{backend.error === undefined ? null : <small className="danger-text">{backend.error}</small>}</span></div>
          <div className="backend-setting__actions"><Pill tone={backend.health === "healthy" ? "success" : backend.health === "degraded" ? "warning" : "danger"}>{backend.health}</Pill><Button onClick={() => runAction(`restart-backend:${backend.id}`, () => controller.restartBackend(backend.id))}>{t("common.restart")}</Button></div>
        </header>
        <LocalBackendRuntimeSetup backend={backend} controller={controller} t={t} />
        {settings !== undefined && <div className="backend-setting__controls">
          <div className="backend-setting__permission"><span>{t("settings.backendDefaultModel")}</span><ModelPicker
            models={backendModels}
            ownerId={modelPreferenceOwnerId(controller.state.activeProfile?.serverId)}
            favoriteSettings={snapshot.settings.modelFavorites}
            providerOrder={snapshot.settings.providerOrder?.keys}
            onMutateFavorite={controller.updateModelFavorites}
            value={selectedModel === undefined ? undefined : {
              backendId: selectedModel.backendId,
              providerId: selectedModel.providerId,
              modelId: selectedModel.modelId,
              ...(settings.model?.effort === undefined ? {} : { effort: settings.model.effort }),
              fastMode: settings.model?.fastMode ?? false
            }}
            allowDefault
            defaultLabel={t("settings.backendNativeDefault")}
            disabled={!modelSupported || backendModels.length === 0}
            disabledReason={!modelSupported ? backend.capabilities.get(capabilityNames.modelSwitch)?.reason : t("common.unavailable")}
            effortEnabled={effortSupported}
            fastEnabled={fastSupported}
            t={t}
            onSelect={(selection) => runAction(`backend-model:${backend.id}`, () => selection === undefined
              ? controller.updateBackendSettings(backend.id, { clearDefaultModel: true })
              : controller.updateBackendSettings(backend.id, {
                defaultModel: {
                  providerId: selection.providerId,
                  modelId: selection.modelId,
                  ...(effortSupported && selection.effort !== undefined ? { effort: selection.effort } : {}),
                  fastMode: fastSupported && selection.fastMode
                }
              }))}
          /></div>
          <label className="backend-setting__permission"><span>{t("settings.defaultPermission")}</span><SelectControl aria-label={t("settings.defaultPermission")} value={settings.permissionMode} disabled={!permissionSupported} title={permissionSupported ? undefined : permissionCapability?.reason} onChange={(event) => runAction(`backend-permission:${backend.id}`, () => controller.updateBackendSettings(backend.id, { permissionMode: event.target.value as typeof settings.permissionMode }))}>{permissionModes.map((mode) => <option key={mode} value={mode}>{permissionModeLabel(mode, t)}</option>)}</SelectControl></label>
          <label className="backend-setting__toggle"><span>{t("settings.planMode")}</span><SwitchControl aria-label={t("settings.planMode")} checked={settings.planMode} disabled={!planSupported} title={planSupported ? undefined : backend.capabilities.get("plan_mode")?.reason} onChange={(event) => runAction(`backend-plan:${backend.id}`, () => controller.updateBackendSettings(backend.id, { planMode: event.target.checked }))} /></label>
          <label className="backend-setting__toggle"><span>{t("common.enabled")}</span><SwitchControl aria-label={t("common.enabled")} checked={settings.enabled} onChange={(event) => runAction(`backend-enabled:${backend.id}`, () => controller.updateBackendSettings(backend.id, { enabled: event.target.checked }))} /></label>
        </div>}
        <details><summary>{t("settings.capabilityCount", { count: backend.capabilities.size })}</summary><ul>{[...backend.capabilities.values()].map((capability) => <li key={capability.name}><span>{capability.name}</span><Pill tone={capability.supported ? "success" : "neutral"}>{capability.supported ? t("common.supported") : capability.reason ?? t("common.unavailable")}</Pill></li>)}</ul></details>
      </article>;
    })}{snapshot.backends.length === 0 && <p className="muted">{t("settings.noBackends")}</p>}</section>
  </>;
}

export function backendPermissionModes(backend: BackendView, current: PermissionMode | undefined): readonly PermissionMode[] {
  const advertised = advertisedPermissionModes(backend);
  if (current === undefined || advertised.includes(current)) return advertised;
  return [current, ...advertised];
}

function permissionModeLabel(mode: PermissionMode, t: Translator): string {
  if (mode === "acceptEdits") return t("permission.edits");
  if (mode === "ask") return t("permission.ask");
  if (mode === "auto") return t("permission.auto");
  return t("permission.full");
}

type ProviderSettingsProps = { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction;
  readonly onSuccess?: (text: string) => void; readonly initialView?: "credentials" | "usage"; readonly t: Translator };

export function ProviderSettings(props: ProviderSettingsProps): JSX.Element {
  return <ProviderSettingsForConnection key={settingsConnectionKey(props.controller.state)} {...props} />;
}

function ProviderSettingsForConnection({ controller, snapshot, runAction, onSuccess, initialView, t }: ProviderSettingsProps): JSX.Element {
  const [editor, setEditor] = useState<ProviderConfigurationView | { readonly definition: ProviderPreset; readonly name: string } | "new">();
  const presetEditor = typeof editor === "object" && "definition" in editor ? editor : undefined;
  const configurationEditor = typeof editor === "object" && "runtimes" in editor ? editor : undefined;
  const [addWizardOpen, setAddWizardOpen] = useState(false);
  const [localImportOpen, setLocalImportOpen] = useState(false);
  const [runtimeOnboardingId, setRuntimeOnboardingId] = useState<string>();
  const [runtimeAddError, setRuntimeAddError] = useState(false);
  const [runtimeAdding, setRuntimeAdding] = useState(false);
  const runtimeAddPending = useRef(false);
  const runtimeAddRequest = useRef<symbol | undefined>(undefined);
  const runtimeAddLifetime = useRef<AbortController | undefined>(undefined);
  const [loginTarget, setLoginTarget] = useState<ProviderSettingsEntry>();
  const [loginFromAddWizard, setLoginFromAddWizard] = useState(false);
  const [pendingProviderSelection, setPendingProviderSelection] = useState<string>();
  const [providerRemovalTarget, setProviderRemovalTarget] = useState<{
    readonly entry: ProviderSettingsEntry;
    readonly kind: "configuration" | "authorization";
  }>();
  const [removalReview, setRemovalReview] = useState<{ target: typeof providerRemovalTarget;
    result?: { busyCount: number; interruptionReviewId: string } }>();
  const needsRemovalReview = providerRemovalTarget?.entry.provider.runtimes.some(runtime => runtime.supportsImageGeneration
    && (providerRemovalTarget.kind === "configuration" || runtime.backendId === providerRemovalTarget.entry.runtime?.backendId));
  const removal = removalReview?.target === providerRemovalTarget ? removalReview : undefined;
  const revisionChanged = needsRemovalReview && snapshot.settings.providers.find(item => item.id === providerRemovalTarget?.entry.provider.id)
    ?.revision !== providerRemovalTarget?.entry.provider.revision;
  useEffect(() => {
    if (!needsRemovalReview || !providerRemovalTarget || revisionChanged) return;
    const owner = new AbortController();
    const { entry, kind } = providerRemovalTarget;
    const review = async () => {
      try {
        const result = await controller.reviewProviderRemoval?.(entry.provider.id,
          kind === "authorization" ? entry.runtime!.backendId : undefined, owner.signal);
        if (!owner.signal.aborted) setRemovalReview({ target: providerRemovalTarget,
          result: result && (!result.busyCount || result.interruptionReviewId) ? result : undefined });
      } catch {
        if (!owner.signal.aborted) setRemovalReview({ target: providerRemovalTarget });
      }
    };
    void review();
    return () => owner.abort();
  }, [providerRemovalTarget, needsRemovalReview, revisionChanged, controller.reviewProviderRemoval]);
  const [testingProviderKey, setTestingProviderKey] = useState<string>();
  const [connectionTestFeedback, setConnectionTestFeedback] = useState<{
    readonly providerKey: string;
    readonly ok: boolean;
    readonly code: string;
    readonly latencyMs: number;
    readonly detail: string;
  }>();
  const [credentialEditorOpen, setCredentialEditorOpen] = useState(false);
  const [priceModel, setPriceModel] = useState<ModelView>();
  const [advancedModel, setAdvancedModel] = useState<{ readonly ownerKey: string; readonly id: string }>();
  const [advancedPriceRevision, setAdvancedPriceRevision] = useState(0);
  const [modelQuery, setModelQuery] = useState("");
  const [selectedItem, setSelectedItem] = useState(() => {
    const catalog = providerSettingsEntries(snapshot);
    const first = catalog.configured[0];
    if (initialView !== undefined) return initialView;
    return first === undefined ? "" : `provider:${first.id}`;
  });
  const [mobileDetailOpen, setMobileDetailOpen] = useState(() => settingsViewportIsCompact() && initialView !== undefined);
  const [refreshingProviderKey, setRefreshingProviderKey] = useState<string>();
  const [withdrawal, setWithdrawal] = useState<{ readonly ownerKey: string; readonly review: ProviderModelWithdrawalReview }>();
  const [modelRefreshFeedback, setModelRefreshFeedback] = useState<{
    readonly providerKey: string;
    readonly state: "success" | "error";
  }>();
  const autoRefreshRequestedRef = useRef(false);
  const accountUsageRefreshRequestedRef = useRef(new Set<string>());
  const observedProviderIdsRef = useRef<{ readonly ownerId: string | undefined; readonly ids: Set<string> }>({ ownerId: undefined, ids: new Set() });
  const providers = snapshot.settings.providers;
  const providerCatalog = useMemo(() => providerSettingsEntries(snapshot), [snapshot]);
  const configuredProviders = providerCatalog.configured;
  const availableProviders = providerCatalog.available;
  const availablePresets = useMemo(
    () => providerPresets.filter(preset => snapshot.backends.some(backend => supportsProviderPreset(preset, backend))),
    [snapshot.backends]
  );
  const availableModelRuntimes = useMemo(
    () => snapshot.managedModelRuntimes ?? [],
    [snapshot.managedModelRuntimes]
  );
  const pickerOwnerId = modelPreferenceOwnerId(controller.state.activeProfile?.serverId);
  const connection = authenticatedConnectionKey(controller.state);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useLayoutEffect(() => {
    const abort = new AbortController();
    runtimeAddLifetime.current = abort;
    runtimeAddPending.current = false;
    runtimeAddRequest.current = undefined;
    setRuntimeAdding(false);
    setRuntimeAddError(false);
    return () => abort.abort();
  }, [connection, pickerOwnerId]);
  const pickerPreferences = useModelPickerOwnerPreferences(pickerOwnerId);
  const savedProviderOrder = snapshot.settings.providerOrder;
  const displayOrder = savedProviderOrder?.keys.length ? savedProviderOrder.keys : pickerPreferences.providerOrder;
  const orderRequest = useRef<symbol | undefined>(undefined);
  const [orderFeedback, setOrderFeedback] = useState<"pending" | "failed">();
  useLayoutEffect(() => {
    setOrderFeedback(undefined);
    return () => { orderRequest.current = undefined; };
  }, [connection, pickerOwnerId]);
  const saveProviderOrder = useCallback(async (rows: readonly ProviderSettingsEntry[], appendOnly: boolean) => {
    if (!savedProviderOrder || pickerOwnerId === undefined || !rows.length) return false;
    const request = Symbol();
    orderRequest.current = request;
    setOrderFeedback("pending");
    try {
      await controllerRef.current.setProviderDisplayOrder(pickerOwnerId, savedProviderOrder.revision, rows.map(row => {
        if (!row.runtime) throw new Error("Missing Provider runtime.");
        return { backendId: row.runtime.backendId, providerId: row.runtime.id };
      }), appendOnly);
      if (orderRequest.current !== request) return false;
      setOrderFeedback(undefined);
      return true;
    } catch {
      if (orderRequest.current === request) setOrderFeedback("failed");
      return false;
    }
  }, [pickerOwnerId, savedProviderOrder]);
  const providerOrderingAvailable = configuredProviders.every((entry) => entry.runtime !== undefined);
  const orderedProviders = useMemo(
    () => providerOrderingAvailable
      ? orderProviderSettingsEntries(configuredProviders, displayOrder)
      : [...configuredProviders],
    [configuredProviders, displayOrder, providerOrderingAvailable]
  );
  const selectedProviderId = selectedItem.startsWith("provider:") ? selectedItem.slice("provider:".length) : undefined;
  const selectedProviderEntry = configuredProviders.find((entry) => entry.id === selectedProviderId);
  const loginApiKeyAlternative = loginTarget === undefined
    ? undefined
    : providerApiKeyAlternative(snapshot, availableProviders, loginTarget);
  const selectedProvider = selectedProviderEntry?.provider;
  const unavailableInterfaces = selectedProvider?.runtimes.flatMap(runtime =>
    runtime.models.filter(model => model.catalogInterfaceUnavailable).map(model => ({ runtime, model }))) ?? [];
  const hasTaskModelGroups = snapshot.settings.taskModelGroupsAvailable === true && controller.providerGroups?.taskModels !== undefined;
  const effectiveSelectedItem = selectedItem === "credentials"
      || selectedItem === "usage"
      || (selectedItem === "taskModelGroups" && hasTaskModelGroups)
      || selectedProviderEntry !== undefined
      || (selectedProviderId !== undefined && selectedProviderId === pendingProviderSelection)
    ? selectedItem
    : orderedProviders[0] === undefined ? "" : `provider:${orderedProviders[0].id}`;
  useEffect(() => {
    if (effectiveSelectedItem !== selectedItem) setSelectedItem(effectiveSelectedItem);
  }, [effectiveSelectedItem, selectedItem]);
  useEffect(() => {
    if (pendingProviderSelection !== undefined
      && configuredProviders.some((entry) => entry.id === pendingProviderSelection)) {
      setPendingProviderSelection(undefined);
    }
  }, [configuredProviders, pendingProviderSelection]);
  const selectProviderItem = (value: string, awaitProjection = false): void => {
    setPendingProviderSelection(awaitProjection && value.startsWith("provider:")
      ? value.slice("provider:".length)
      : undefined);
    setSelectedItem(value);
    setMobileDetailOpen(true);
    const hash = value === "credentials" ? "#/settings/providers/credentials" : "#/settings/providers";
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", hash);
  };
  const closeMobileProviderDetail = (): void => {
    setMobileDetailOpen(false);
    const hash = "#/settings/providers";
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", hash);
  };
  useEffect(() => {
    const observationOwner = JSON.stringify([pickerOwnerId, controller.state.activeProfile?.id, savedProviderOrder?.revision.toString()]);
    if (observedProviderIdsRef.current.ownerId !== observationOwner) {
      observedProviderIdsRef.current = { ownerId: observationOwner, ids: new Set() };
    }
    if (pickerOwnerId === undefined || !providerOrderingAvailable) return;
    const observed = observedProviderIdsRef.current.ids;
    const persisted = new Set(savedProviderOrder?.keys ?? pickerPreferences.providerOrder);
    const unrecorded = configuredProviders.filter(entry => !observed.has(entry.id) && !persisted.has(entry.id));
    for (const entry of configuredProviders) observed.add(entry.id);
    if (savedProviderOrder) {
      if (unrecorded.length) void saveProviderOrder(unrecorded, true);
    } else for (const entry of unrecorded) setProviderDisplayOrder(pickerOwnerId, [entry.id]);
  }, [configuredProviders, controller.state.activeProfile?.id, pickerOwnerId, pickerPreferences.providerOrder, providerOrderingAvailable, savedProviderOrder, saveProviderOrder]);
  useEffect(() => {
    if (autoRefreshRequestedRef.current) return;
    autoRefreshRequestedRef.current = true;
    const backendIds = new Set(snapshot.providers.filter((provider) => provider.ownerManaged).map((provider) => provider.backendId));
    void Promise.all([...backendIds].map((backendId) =>
      controller.refreshProviderModels(backendId, undefined, true))).catch(() => undefined);
  }, [controller, snapshot.providers]);
  useEffect(() => {
    const requested = accountUsageRefreshRequestedRef.current;
    const activeProviderIds = new Set(snapshot.providers.map((provider) => providerPreferenceKey(provider.backendId, provider.id)));
    for (const providerKey of requested) if (!activeProviderIds.has(providerKey)) requested.delete(providerKey);
    for (const runtime of snapshot.providers) {
      const providerKey = providerPreferenceKey(runtime.backendId, runtime.id);
      const eligible = runtime.authenticationState === "authenticated"
        && runtime.capabilities.has(capabilityNames.providerAccountUsage);
      if (!eligible) {
        requested.delete(providerKey);
        continue;
      }
      if (requested.has(providerKey)) continue;
      requested.add(providerKey);
      void controller.refreshProviderAccountUsage(runtime.backendId, runtime.id).catch(() => requested.delete(providerKey));
    }
  }, [controller, snapshot.providers]);
  const advancedOwnerKey = JSON.stringify([connection, pickerOwnerId, controller.state.activeProfile?.id, controller.state.connectionGeneration, selectedProviderEntry?.id]);
  const providerOwner = useRef(advancedOwnerKey);
  providerOwner.current = advancedOwnerKey;
  const refreshModels = useCallback(async (entry: ProviderSettingsEntry): Promise<void> => {
    if (refreshingProviderKey !== undefined) return;
    setRefreshingProviderKey(entry.id);
    setModelRefreshFeedback(undefined);
    setWithdrawal(undefined);
    try {
      const runtime = entry.runtime;
      if (runtime === undefined) throw new Error("Provider Backend ownership is unavailable.");
      const review = await controller.refreshProviderModels(runtime.backendId, entry.provider.id, false);
      if (providerOwner.current !== advancedOwnerKey) return;
      if (review) setWithdrawal({ ownerKey: advancedOwnerKey, review });
      setModelRefreshFeedback({ providerKey: entry.id, state: "success" });
    } catch {
      if (providerOwner.current === advancedOwnerKey) setModelRefreshFeedback({ providerKey: entry.id, state: "error" });
    } finally {
      setRefreshingProviderKey(undefined);
    }
  }, [controller, refreshingProviderKey, advancedOwnerKey]);
  const testSelectedProviderConnection = useCallback(async (entry: ProviderSettingsEntry): Promise<void> => {
    const runtime = entry.runtime;
    if (runtime === undefined || controller.testProviderConnection === undefined || testingProviderKey !== undefined) return;
    setTestingProviderKey(entry.id);
    setConnectionTestFeedback(undefined);
    try {
      const result = await controller.testProviderConnection(runtime.backendId, entry.provider.id);
      if (providerOwner.current === advancedOwnerKey) {
        setConnectionTestFeedback({
          providerKey: entry.id,
          ok: result.ok,
          code: result.code,
          latencyMs: result.latencyMs,
          detail: result.detail
        });
      }
    } catch (error) {
      if (providerOwner.current === advancedOwnerKey) {
        setConnectionTestFeedback({
          providerKey: entry.id,
          ok: false,
          code: "network_error",
          latencyMs: 0,
          detail: error instanceof Error ? error.message : String(error)
        });
      }
    } finally {
      setTestingProviderKey(undefined);
    }
  }, [controller, testingProviderKey, advancedOwnerKey]);
  const providerRuntime = selectedProviderEntry?.runtime;
  const relatedProviderRuntimes = selectedProvider === undefined || providerRuntime === undefined
    ? []
    : snapshot.providers.filter((runtime) => providerRuntimesRelated(providerRuntime, runtime));
  const relatedProviderRouteKeys = new Set(relatedProviderRuntimes.map((runtime) => providerPreferenceKey(runtime.backendId, runtime.id)));
  const speedPolicies = snapshot.settings.setupOverrides?.providerFastPolicy?.entries.filter(row =>
    relatedProviderRouteKeys.has(providerPreferenceKey(row.backendId, row.providerId))) ?? [];
  const selectedManagedRuntime = availableModelRuntimes.find((runtime) => runtime.providerRoutes?.some((route) => relatedProviderRouteKeys.has(providerPreferenceKey(route.backendId, route.providerId))));
  useEffect(() => { setPriceModel(undefined); setWithdrawal(undefined); }, [advancedOwnerKey]);
  const chooseManagedRuntime = (runtimeId: string): void => {
    const runtime = availableModelRuntimes.find((candidate) => candidate.id === runtimeId);
    if (runtime === undefined || runtimeAddPending.current) return;
    if (!runtime.capabilities.supportsRepositoryModels) { setAddWizardOpen(false); setRuntimeOnboardingId(runtimeId); return; }
    const configured = configuredProviders.find((entry) => entry.runtime !== undefined && runtime.providerRoutes?.some((route) => route.backendId === entry.runtime!.backendId && route.providerId === entry.provider.id));
    if (configured !== undefined) { setAddWizardOpen(false); selectProviderItem(`provider:${configured.id}`); return; }
    const signal = runtimeAddLifetime.current?.signal;
    const occurrence = Symbol();
    runtimeAddRequest.current = occurrence;
    runtimeAddPending.current = true;
    setRuntimeAdding(true);
    setRuntimeAddError(false);
    runAction(`ensure-managed-runtime-provider:${runtimeId}`, async () => {
      try {
        if (signal?.aborted || runtimeAddRequest.current !== occurrence) return;
        const ensured = await controllerRef.current.ensureManagedModelRuntimeProvider(runtimeId);
        if (signal?.aborted || runtimeAddRequest.current !== occurrence) return;
        await controllerRef.current.refresh();
        if (signal?.aborted || runtimeAddRequest.current !== occurrence) return;
        const route = ensured.providerRoutes?.[0];
        if (route === undefined) throw new Error("Managed Provider route is unavailable.");
        setAddWizardOpen(false);
        selectProviderItem(`provider:${providerPreferenceKey(route.backendId, route.providerId)}`, true);
      } catch { if (!signal?.aborted && runtimeAddRequest.current === occurrence) setRuntimeAddError(true); }
      finally { if (!signal?.aborted && runtimeAddRequest.current === occurrence) { runtimeAddPending.current = false; setRuntimeAdding(false); } }
    });
  };
  const providerModelRoutes = selectedProvider === undefined ? [] : snapshot.models.filter((model) =>
    relatedProviderRouteKeys.has(providerPreferenceKey(model.backendId, model.providerId)));
  const credentialSurfaceModels = providerRuntime === undefined ? [] : providerCredentialSurfaceModels(snapshot, providerRuntime);
  const listedRoutes = providerModelRoutes.filter(model => !restrictedEngineDefault(snapshot, model));
  const providerModels = uniqueModelsByRoute([...listedRoutes, ...credentialSurfaceModels,
    ...providerTokenHubModels(snapshot, selectedProviderEntry, controller.state.effectiveLocale)]);
  // An open editor must follow the full catalog, not search results or a copy of withdrawn routes.
  const logicalModels = providerLogicalModels(providerModels, pickerPreferences);
  const currentAdvancedModel = advancedModel !== undefined && advancedModel.ownerKey === advancedOwnerKey
    ? logicalModels.find(model => model.id === advancedModel.id || model.aliasIds?.includes(advancedModel.id))
    : undefined;
  const retireSelection = currentAdvancedModel === undefined && (advancedModel !== undefined || priceModel !== undefined);
  useLayoutEffect(() => {
    if (!retireSelection) return;
    setAdvancedModel(undefined);
    setPriceModel(undefined);
  }, [retireSelection]);
  const selectedImageCredentialSurfaces = providerRuntime?.credentialSurfaces.filter((surface) =>
    surface.capability === "imageGeneration") ?? [];
  const filteredProviderModels = providerModels.filter((model) => {
    const query = modelQuery.trim().toLocaleLowerCase();
    return query.length === 0 || model.name.toLocaleLowerCase().includes(query) || model.modelId.toLocaleLowerCase().includes(query);
  });
  const selectedProviderEnabled = selectedProviderEntry === undefined
    ? false
    : providerSettingsEntryEnabled(snapshot, selectedProviderEntry);
  const logicalProviderModelCount = logicalModels.length;
  const disabledProviderModelRoutes = relatedProviderRuntimes.flatMap((runtime) => {
    const access = snapshot.settings.backendSettings.find((settings) => settings.backendId === runtime.backendId)?.modelAccess;
    return (access?.disabledModels ?? [])
      .filter((model) => model.providerId === runtime.id)
      .map((model) => ({ backendId: runtime.backendId, providerId: model.providerId, modelId: model.modelId }));
  });
  const setSelectedProviderEnabled = async (enabled: boolean): Promise<void> => {
    if (selectedProviderEntry === undefined) return;
    const runtimes = relatedProviderRuntimes.length > 0
      ? relatedProviderRuntimes
      : selectedProviderEntry.runtime === undefined ? [] : [selectedProviderEntry.runtime];
    if (enabled && providerConfigurationEditable(selectedProviderEntry.provider) && !selectedProviderEntry.provider.enabled) {
      await controller.saveProvider({ ...selectedProviderEntry.provider, enabled: true });
    }
    if (runtimes.length > 0) {
      await Promise.all(runtimes.map((runtime) => controller.updateBackendSettings(runtime.backendId, {
        modelAccessUpdate: { providerId: runtime.id, enabled }
      })));
      return;
    }
    if (providerConfigurationEditable(selectedProviderEntry.provider)) {
      await controller.saveProvider({ ...selectedProviderEntry.provider, enabled });
    }
  };
  const priceVariants = useMemo<readonly ModelPriceVariant[]>(() => {
    if (priceModel === undefined) return [];
    const backendNames = new Map(snapshot.backends.map((backend) => [backend.id, backend.name] as const));
    const displayedRouteKeys = new Set(providerModels.map((model) => providerPreferenceKey(model.backendId, model.providerId)));
    const matches = snapshot.models.filter((candidate) => displayedRouteKeys.has(providerPreferenceKey(candidate.backendId, candidate.providerId))
      && (candidate.modelId === priceModel.modelId || candidate.name === priceModel.name));
    return matches.map((candidate) => ({
      model: candidate,
      label: backendNames.get(candidate.backendId) ?? candidate.backendId
    }));
  }, [priceModel, selectedProviderEntry?.id, snapshot.backends, snapshot.models, snapshot.providers]);
  const authState = providerRuntime?.authenticationState ?? (selectedProvider !== undefined && selectedProvider.runtimes.length > 0 && selectedProvider.runtimes.every((runtime) => runtime.keyless) ? "notRequired" : "unknown");
  return <div className="provider-settings-page">
    <SettingsHeading title={t("settings.providers")} body={t("settings.providersBody")} />
    {controller.setupMigration?.providerCredentialReviews && <ReviewSetupProviderCredentials key={controller.setupMigration.owner}
      api={controller.setupMigration.providerCredentialReviews} t={t} />}
    {controller.setupMigration?.builtinCredentialReviews && <ReviewSetupBuiltinCredentials key={controller.setupMigration.owner + ":builtin"}
      api={controller.setupMigration.builtinCredentialReviews} t={t} />}
    <section className={cx("provider-workbench", mobileDetailOpen && "provider-workbench--mobile-detail")}>
      <aside className="provider-master" aria-label={t("settings.providers")}>
        <div className="provider-master__list">
          {orderedProviders.length > 1 && <p className="provider-master__hint">{t("settings.providerOrderHint")}</p>}
          {orderedProviders.length > 0 && <ProviderOrderList
            items={orderedProviders}
            disabled={pickerOwnerId === undefined || orderedProviders.length < 2 || !providerOrderingAvailable || orderFeedback === "pending"}
            labels={{
              list: t("settings.providerOrder"),
              reorder: (name) => t("settings.providerOrderReorder", { name }),
              moved: (name, position, total) => t("settings.providerOrderMoved", { name, position, total }),
              changed: t("settings.providerOrderChanged")
            }}
            onReorder={(ids) => {
              const visible = providerIdsForSettingsOrder(orderedProviders, ids);
              if (!savedProviderOrder) return setProviderDisplayOrder(pickerOwnerId, visible);
              const byId = new Map(orderedProviders.map(entry => [entry.id, entry]));
              return saveProviderOrder(visible.map(id => byId.get(id)!), false);
            }}
            renderItem={(entry) => {
              const provider = entry.provider;
              const runtime = entry.runtime;
              const state = runtime?.authenticationState ?? (provider.runtimes.length > 0 && provider.runtimes.every((item) => item.keyless) ? "notRequired" : "unknown");
              const enabled = providerSettingsEntryEnabled(snapshot, entry);
              return <button type="button" className={cx("provider-master-row", selectedProviderEntry?.id === entry.id && "is-active", !enabled && "is-disabled")} aria-current={selectedProviderEntry?.id === entry.id ? "true" : undefined} onClick={() => selectProviderItem(`provider:${entry.id}`)} onDoubleClick={providerConfigurationEditable(provider) ? () => setEditor(provider) : undefined}>
                <span className="provider-master-row__icon" aria-hidden="true"><ProviderMark providerId={provider.id} name={provider.name} /></span>
                <span className="provider-master-row__copy"><strong>{provider.name}</strong><small>{enabled ? providerModelCountLabel(providerSettingsModelCount(snapshot, entry, pickerPreferences), t) : t("settings.providerDisabled")}</small></span>
                <span className={cx("provider-master-row__state", providerStatusTone(state, enabled) === "healthy" && "is-ready")} aria-label={t(`providerAuth.${state}`)} />
              </button>;
            }}
          />}
          {(snapshot.settings.credentials.length > 0 || selectedItem === "credentials") && <>
            <p className="provider-master__group-label">{t("settings.credentials")}</p>
            <button type="button" className={cx("provider-master-row", selectedItem === "credentials" && "is-active")} aria-current={selectedItem === "credentials" ? "true" : undefined} onClick={() => selectProviderItem("credentials")}><span className="provider-master-row__icon"><KeyRound aria-hidden="true" /></span><span><strong>{t("settings.credentials")}</strong><small>{t("settings.credentialCount", { count: snapshot.settings.credentials.length })}</small></span><ChevronRight aria-hidden="true" /></button>
          </>}
          <button type="button" className={cx("provider-master-row", selectedItem === "usage" && "is-active")} aria-current={selectedItem === "usage" ? "true" : undefined} onClick={() => selectProviderItem("usage")}><span className="provider-master-row__icon"><Database aria-hidden="true" /></span><span><strong>{t("usage.title")}</strong></span><ChevronRight aria-hidden="true" /></button>
          {hasTaskModelGroups && <button type="button" className={cx("provider-master-row", selectedItem === "taskModelGroups" && "is-active")} aria-current={selectedItem === "taskModelGroups" ? "true" : undefined} onClick={() => selectProviderItem("taskModelGroups")}><span className="provider-master-row__icon"><Settings2 aria-hidden="true" /></span><span><strong>{t("modelGroups.title")}</strong></span><ChevronRight aria-hidden="true" /></button>}
          {orderedProviders.length === 0 && <p className="provider-master__empty">{t("settings.noProviders")}</p>}
        </div>
        {orderedProviders.length > 0 && pickerOwnerId === undefined && <p className="provider-master__warning" role="status">{t("settings.providerOrderUnavailable")}</p>}
        {orderFeedback === "failed" && <p className="provider-master__warning" role="alert">{t("settings.providerOrderSaveFailed")}</p>}
        <div className="provider-master__footer">
          <Button onClick={() => setAddWizardOpen(true)}><CirclePlus aria-hidden="true" />{t("settings.addProvider")}</Button>
          {controller.localProviderImport !== undefined && <Button data-testid="local-provider-import-open" onClick={() => setLocalImportOpen(true)}><Monitor aria-hidden="true" />{t("settings.localProviderImportAction")}</Button>}
        </div>
      </aside>
      <div className="provider-detail">
        <button type="button" className="provider-detail__mobile-back" onClick={closeMobileProviderDetail}><ArrowLeft aria-hidden="true" />{t("settings.providersBack")}</button>
        {selectedItem === "taskModelGroups" && hasTaskModelGroups ? <div className="provider-detail__scroll provider-detail__scroll--runtime"><TaskModelGroupSettings controller={controller} t={t} /></div> : selectedItem === "usage" ? <UsageHistorySection controller={controller} t={t} /> : selectedItem === "credentials" ? <CredentialVaultPanel controller={controller} snapshot={snapshot} runAction={runAction} onAdd={() => setCredentialEditorOpen(true)} t={t} /> : selectedProvider !== undefined ? <>
          <header className={cx("provider-detail__header", selectedImageCredentialSurfaces.length > 0 && "has-detail")}>
            <div className="provider-detail__top-row">
              <div className="provider-detail__identity"><span className="provider-detail__icon" aria-hidden="true"><ProviderMark providerId={selectedProvider.id} name={selectedProvider.name} /></span><span><span className="provider-detail__title"><strong>{selectedProvider.name}</strong><Pill className="provider-detail__model-count">{providerModelCountLabel(logicalProviderModelCount, t)}</Pill>{providerRuntime?.kind === "subscription" && <Pill className="provider-detail__tag">{t("settings.providerSubscription", { product: providerRuntime.accessProduct ?? selectedProvider.name })}</Pill>}{!selectedProviderEnabled && <Pill className="provider-detail__tag">{t("settings.providerDisabled")}</Pill>}{providerConfigurationEditable(selectedProvider) && <Pill className="provider-detail__tag">{t("settings.customEndpoint")}</Pill>}</span><small>{providerDetailSubtitle(selectedProviderEntry!, t)}</small></span></div>
              <div className="provider-detail__actions">
                {providerRuntime?.supportsLogin === true && providerRuntime.loginMethods.length > 0 && authState !== "authenticated" && <Button tone="primary" onClick={() => { setLoginFromAddWizard(false); setLoginTarget(selectedProviderEntry!); }}>{t("providerLogin.signIn")}</Button>}
                {authState === "authenticated" && <Pill tone="success"><Check aria-hidden="true" />{t("settings.providerConnected")}</Pill>}
                {authState === "authenticated" && providerRuntime?.supportsLogin && providerRuntime.loginMethods.includes("setupToken") &&
                  <Button onClick={() => {
                    setLoginFromAddWizard(false);
                    setLoginTarget({ ...selectedProviderEntry!, runtime: { ...providerRuntime, loginMethods: ["setupToken"] } });
                  }}>{t("providerLogin.setupTokenMethod")}</Button>}
                {providerRuntime !== undefined && controller.testProviderConnection !== undefined && (providerRuntime.supportsModelRefresh === true || providerConfigurationEditable(selectedProvider)) && <Button data-testid="provider-test-connection" disabled={testingProviderKey !== undefined} onClick={() => void testSelectedProviderConnection(selectedProviderEntry!)}>{testingProviderKey === selectedProviderEntry!.id ? t("settings.testingConnection") : t("settings.testConnection")}</Button>}
                {providerAuthorizationRemovable(selectedProvider, providerRuntime) && <Button aria-label={`${t("settings.removeProviderAuthorization")} ${selectedProvider.name}`} onClick={() => setProviderRemovalTarget({ entry: selectedProviderEntry!, kind: "authorization" })}>{t("settings.providerDisconnect")}</Button>}
                <ProviderDetailMenu
                  providerName={selectedProvider.name}
                  runtime={providerRuntime}
                  locale={controller.state.effectiveLocale}
                  onRefresh={providerRuntime?.supportsRefresh === true ? () => runAction(`refresh-provider:${selectedProvider.id}`, () => controller.refreshProviderCredential(providerRuntime.backendId, selectedProvider.id)) : undefined}
                  onEdit={providerConfigurationEditable(selectedProvider) ? () => setEditor(selectedProvider) : undefined}
                  onDelete={providerConfigurationEditable(selectedProvider) || selectedManagedRuntime !== undefined ? () => setProviderRemovalTarget({ entry: selectedProviderEntry!, kind: "configuration" }) : undefined}
                  enabled={selectedProviderEnabled}
                  onSetEnabled={(enabled) => runAction(`${enabled ? "enable" : "disable"}-provider:${selectedProviderEntry!.id}`, () => setSelectedProviderEnabled(enabled))}
                  t={t}
                />
              </div>
            </div>
            {speedPolicies.map(({ backendId, providerId, allowFast }) => {
              const label = t("settings.allowProviderFast", { backend: `${backendId} / ${providerId}` });
              const key = providerPreferenceKey(backendId, providerId);
              return <label className="setting-row" key={key}>
                <span>{label}<small>{t("settings.providerFastHint")}</small></span>
                <SwitchControl aria-label={label} checked={allowFast ?? true} onChange={event => {
                  const checked = event.target.checked;
                  runAction(`provider-fast:${key}`, () => controller.updateBackendSettings(backendId, { providerFastPolicy: { providerId, allowFast: checked } }));
                }} />
              </label>;
            })}
            {providerRuntime !== undefined && selectedImageCredentialSurfaces.map((surface) => <ProviderImageApiKeyRow
              key={surface.id}
              controller={controller}
              runtime={providerRuntime}
              surface={surface}
              runAction={runAction}
              onSuccess={onSuccess}
              t={t}
            />)}
          </header>
          {!selectedProviderEnabled && <div className="provider-detail__banner"><span>{t("settings.providerDisabledBody")}</span><Button onClick={() => runAction(`enable-provider:${selectedProviderEntry!.id}`, () => setSelectedProviderEnabled(true))}>{t("settings.providerEnableAction")}</Button></div>}
          {unavailableInterfaces.length > 0 && <div className="provider-detail__banner" role="status">
            <ul>{unavailableInterfaces.map(({ runtime, model }) => <li key={`${runtime.backendId}:${model.modelId}`}>
              {t("settings.modelAdvanced.interfaceUnavailable", { model: model.name, backend: snapshot.backends.find(backend => backend.id === runtime.backendId)?.name ?? runtime.backendId })}
            </li>)}</ul>
            {providerConfigurationEditable(selectedProvider) && <Button onClick={() => setEditor(selectedProvider)}>{t("settings.editProvider", { name: selectedProvider.name })}</Button>}
          </div>}
          {connectionTestFeedback?.providerKey === selectedProviderEntry!.id && <div className={cx("provider-detail__banner", !connectionTestFeedback.ok && "provider-detail__banner--error")} role={connectionTestFeedback.ok ? "status" : "alert"}><span>{connectionTestFeedback.ok ? t("settings.connectionTestPassed", { ms: connectionTestFeedback.latencyMs }) : t("settings.connectionTestFailed", { code: connectionTestFeedback.code, detail: connectionTestFeedback.detail || connectionTestFeedback.code })}</span></div>}
          {selectedProviderEnabled && providerRuntime?.error !== undefined && <div className="provider-detail__banner provider-detail__banner--error" role="alert"><span>{providerRuntime.error}</span>{providerRuntime.supportsModelRefresh === true && <Button disabled={refreshingProviderKey !== undefined} onClick={() => void refreshModels(selectedProviderEntry!)}>{t("common.retry")}</Button>}</div>}
          {selectedProviderEnabled && <div className="provider-detail__scroll">
            {relatedProviderRuntimes.filter(runtime => runtime.id === runtime.backendId).map(runtime => {
              const engine = snapshot.settings.backendSettings.find(item => item.backendId === runtime.backendId)?.pluginEngine;
              return engine?.editToken && <PluginEnginePreferencesPanel key={JSON.stringify([settingsConnectionKey(controller.state), runtime.backendId])}
                backendId={runtime.backendId} engine={engine} models={snapshot.models} t={t}
                update={pluginEngine => controller.updateBackendSettings(runtime.backendId, { pluginEngine })} />;
            })}
            {relatedProviderRuntimes.filter(runtime => runtime.capabilities.has("provider.engine_accounts")).map(runtime => <section key={`engine:${runtime.backendId}`} className="provider-detail-section">
              <PluginEngineAccounts controller={controller} runtime={runtime} t={t} />
            </section>)}
            {relatedProviderRuntimes.filter(runtime => runtime.capabilities.has("provider.account_resets")).map(runtime => <section key={`resets:${runtime.backendId}`} className="provider-detail-section">
              <ProviderAccountResets controller={controller} runtime={runtime} locale={controller.state.effectiveLocale} t={t} />
            </section>)}
            {relatedProviderRuntimes.filter(runtime => runtime.capabilities.has("provider.account_balance")).map(runtime => <section key={runtime.backendId} className="provider-detail-section">
              <strong>{snapshot.backends.find(backend => backend.id === runtime.backendId)?.name ?? runtime.backendId}</strong>
              <ProviderAccountBalance controller={controller} runtime={runtime} t={t} />
            </section>)}
            {selectedManagedRuntime !== undefined && <ManagedModelRuntimeSettings controller={controller} runtimes={[selectedManagedRuntime]} runAction={runAction} />}
            <section className="provider-detail-section provider-models" aria-label={t("settings.modelCatalog")}>
              {(refreshingProviderKey === selectedProviderEntry!.id || modelRefreshFeedback?.providerKey === selectedProviderEntry!.id) && <div className={cx("provider-model-feedback", modelRefreshFeedback?.state === "error" && "danger-text")} role={modelRefreshFeedback?.state === "error" ? "alert" : "status"}>{refreshingProviderKey === selectedProviderEntry!.id ? t("settings.refreshingModels") : modelRefreshFeedback?.state === "success" ? t("settings.modelsRefreshed") : t("settings.modelsRefreshFailed")}</div>}
              {listedRoutes.length !== providerModelRoutes.length && <p className="provider-model-feedback" role="status">{t("settings.restrictedEngineDefault")}</p>}
              <ProviderModelCatalog
                models={providerModels}
                filteredModels={filteredProviderModels}
                disabledAccessRoutes={disabledProviderModelRoutes}
                runtimes={relatedProviderRuntimes}
                backends={snapshot.backends}
                query={modelQuery}
                onQueryChange={setModelQuery}
                pickerOwnerId={pickerOwnerId}
                pickerPreferences={pickerPreferences}
                refreshing={refreshingProviderKey !== undefined}
                refreshActive={refreshingProviderKey === selectedProviderEntry!.id}
                onRefresh={providerRuntime?.supportsModelRefresh === true ? () => void refreshModels(selectedProviderEntry!) : undefined}
                onAdvanced={(model) => setAdvancedModel({ ownerKey: advancedOwnerKey, id: model.id })}
                onSetModelEnabled={(routes, enabled) => runAction(`${enabled ? "enable" : "disable"}-model:${routes.map((route) => `${route.backendId}:${route.providerId}:${route.modelId}`).join(",")}`, () => Promise.all(routes.map((route) => controller.updateBackendSettings(route.backendId, { modelAccessUpdate: { providerId: route.providerId, modelId: route.modelId, enabled } }))).then(() => undefined))}
                t={t}
              />
            </section>
          </div>}
        </> : <div className="provider-detail-empty provider-detail-empty--page"><Server aria-hidden="true" /><strong>{t("settings.noProviders")}</strong><span>{t("settings.providerEmptyBody")}</span><Button tone="primary" onClick={() => setAddWizardOpen(true)}>{t("settings.addProvider")}</Button></div>}
      </div>
    </section>
    <ProviderAddWizard open={addWizardOpen} providers={availableProviders} presets={availablePresets} locale={controller.state.effectiveLocale}
      runtimes={availableModelRuntimes} runtimePending={runtimeAdding} runtimeError={runtimeAddError} t={t}
      onClose={() => { runtimeAddRequest.current = undefined; runtimeAddPending.current = false; setRuntimeAdding(false); setAddWizardOpen(false); }}
      onChoose={(entry) => { setAddWizardOpen(false); selectProviderItem(`provider:${entry.id}`); setLoginFromAddWizard(true); setLoginTarget(entry); }}
      onChoosePreset={(definition, name) => { setAddWizardOpen(false); setEditor({ definition, name }); }}
      onChooseRuntime={chooseManagedRuntime} onCustom={() => { setAddWizardOpen(false); setEditor("new"); }} />
    <ProviderEditor open={editor !== undefined} provider={configurationEditor} preset={presetEditor} locale={controller.state.effectiveLocale}
      credentials={snapshot.settings.credentials} providerIds={[...providers.map(item => item.id), ...snapshot.providers.map(item => item.id)]}
      backends={snapshot.backends} saveCredential={controller.saveCredential} saveProvider={controller.saveProvider} previewProviderModels={controller.previewProviderModels}
      reviewProviderUpdate={controller.reviewProviderUpdate}
      testProviderDraftConnection={controller.testProviderDraftConnection} t={t}
      onClose={() => setEditor(undefined)} onBack={configurationEditor === undefined ? () => { setEditor(undefined); setAddWizardOpen(true); } : undefined}
      onSaved={() => setEditor(undefined)} />
    <Modal
      open={runtimeOnboardingId !== undefined}
      title={t("settings.providerWizard.titleWith", { name: snapshot.managedModelRuntimes?.find((runtime) => runtime.id === runtimeOnboardingId)?.name ?? t("settings.localModelRuntime") })}
      size="large"
      className="provider-flow-modal provider-runtime-modal"
      onClose={() => setRuntimeOnboardingId(undefined)}
      headerLeading={<ProviderFlowBackButton onBack={() => { setRuntimeOnboardingId(undefined); setAddWizardOpen(true); }} t={t} />}
      headerTrailing={<ProviderWizardProgress activeStep={2} t={t} />}
    ><div className="provider-runtime-onboarding">{snapshot.managedModelRuntimes?.find((runtime) => runtime.id === runtimeOnboardingId) !== undefined && <ManagedModelRuntimeSettings controller={controller} runtimes={[snapshot.managedModelRuntimes!.find((runtime) => runtime.id === runtimeOnboardingId)!]} runAction={runAction} />}</div></Modal>
    <Modal danger open={providerRemovalTarget !== undefined} title={providerRemovalTarget?.kind === "authorization" ? t("settings.removeProviderAuthorizationTitle", { name: providerRemovalTarget.entry.provider.name }) : t("settings.deleteProviderTitle", { name: providerRemovalTarget?.entry.provider.name ?? "" })} description={providerRemovalTarget?.kind === "authorization" ? (providerConfigurationEditable(providerRemovalTarget.entry.provider) ? t("settings.clearProviderCredentialsBody") : t("settings.removeProviderAuthorizationBody")) : t("settings.deleteProviderBody")} size="small" onClose={() => setProviderRemovalTarget(undefined)} headerLeading={<ModalBackButton label={t("common.back")} onClick={() => setProviderRemovalTarget(undefined)} />}>
      {needsRemovalReview && (revisionChanged || removal && !removal.result
        ? <p role="alert">{t("settings.runtimeEditor.removalReviewFailed")}</p>
        : removal === undefined ? <p role="status">{t("common.loading")}</p>
          : removal.result?.busyCount ? <p role="alert">{t("settings.runtimeEditor.removalInterrupt", { count: removal.result.busyCount })}</p> : null)}
      <div className="modal__actions">
        <Button tone="danger" disabled={needsRemovalReview && (revisionChanged || !removal?.result)} onClick={() => {
          const target = providerRemovalTarget;
          if (!target || needsRemovalReview && (revisionChanged || !removal?.result)) return;
          const confirmation = removal?.result?.interruptionReviewId;
          setProviderRemovalTarget(undefined);
          const { provider, runtime } = target.entry;
          if (target.kind === "authorization") {
            if (runtime) runAction(`remove-provider-authorization:${target.entry.id}`, () => confirmation
              ? controller.logoutProvider(runtime.backendId, provider.id, confirmation) : controller.logoutProvider(runtime.backendId, provider.id));
          } else runAction(`delete-provider:${provider.id}`, () => confirmation
            ? controller.deleteProvider(provider.id, confirmation) : controller.deleteProvider(provider.id));
        }}>{providerRemovalTarget?.kind === "authorization" ? t("settings.removeProviderAuthorizationConfirm") : t("common.delete")}</Button>
      </div>
    </Modal>
    <CredentialEditor open={credentialEditorOpen} initialProviderId={selectedProvider?.id} providers={snapshot.settings.providers} t={t} onClose={() => setCredentialEditorOpen(false)} onSave={(draft) => { setCredentialEditorOpen(false); runAction(`save-credential:${draft.id}`, () => controller.saveCredential(draft)); }} />
    {controller.localProviderImport !== undefined && <LocalProviderImportModal
      open={localImportOpen}
      api={controller.localProviderImport}
      onClose={() => setLocalImportOpen(false)}
      onImported={(count) => onSuccess?.(t("settings.localProviderImportImported", { count }))}
      t={t}
    />}
    {withdrawal !== undefined && withdrawal.ownerKey === advancedOwnerKey && <ProviderModelWithdrawalDialog
      key={withdrawal.review.reviewId} review={withdrawal.review} controller={controller} t={t}
      backend={snapshot.backends.find(backend => backend.id === withdrawal.review.backendId)?.name ?? withdrawal.review.backendId}
      onClose={() => setWithdrawal(current => current === withdrawal ? undefined : current)} />}
    {currentAdvancedModel !== undefined && <ModelPriceOverrideDialog controller={controller} model={priceModel} variants={priceVariants} t={t} onClose={() => { setPriceModel(undefined); setAdvancedPriceRevision(value => value + 1); }} />}
    {currentAdvancedModel !== undefined && <ModelAdvancedDrawer
      key={`${advancedOwnerKey}:${advancedModel!.id}`}
      controller={controller} snapshot={snapshot}
      routes={currentAdvancedModel.aliasIds ? currentAdvancedModel.routes.filter(route => route.modelId === advancedModel!.id) : currentAdvancedModel.routes}
      aliasMembers={currentAdvancedModel.aliasIds ? currentAdvancedModel.routes : undefined}
      onSelectMember={id => { setPriceModel(undefined); setAdvancedModel({ ownerKey: advancedOwnerKey, id }); }}
      configuration={snapshot.settings.providers.find((provider) => provider.id === selectedProvider?.id && selectedProviderEntry?.runtime?.ownerManaged === true)}
      ownerId={pickerOwnerId} ownerKey={advancedOwnerKey} priceRevision={advancedPriceRevision} t={t}
      onClose={() => setAdvancedModel(undefined)}
      onEditPrice={setPriceModel}
      onSetEnabled={(routes, enabled) => Promise.all(routes.map((route) => controller.updateBackendSettings(route.backendId, { modelAccessUpdate: { providerId: route.providerId, modelId: route.modelId, enabled } }))).then(() => undefined)}
    />}
    <ProviderLoginDialog
      controller={controller}
      backendId={loginTarget?.runtime?.backendId}
      provider={loginTarget?.provider}
      loginMethods={loginTarget?.runtime?.loginMethods}
      t={t}
      onClose={() => {
        if (loginFromAddWizard) {
          setPendingProviderSelection(undefined);
          setSelectedItem("");
        }
        setLoginTarget(undefined);
        setLoginFromAddWizard(false);
      }}
      onCompleted={({ backendId, providerId }) => {
        selectProviderItem(`provider:${providerPreferenceKey(backendId, providerId)}`, true);
        setLoginTarget(undefined);
        setLoginFromAddWizard(false);
      }}
      onBack={loginFromAddWizard ? () => {
        setPendingProviderSelection(undefined);
        setSelectedItem("");
        setLoginTarget(undefined);
        setLoginFromAddWizard(false);
        setAddWizardOpen(true);
      } : undefined}
      onUseApiKey={loginTarget?.loginPreset !== undefined ? () => {
        setPendingProviderSelection(undefined);
        setSelectedItem("");
        setLoginTarget(undefined);
        setLoginFromAddWizard(false);
        setEditor(loginTarget.loginPreset);
      } : loginApiKeyAlternative === undefined ? undefined : () => {
        setLoginFromAddWizard(true);
        setLoginTarget(loginApiKeyAlternative);
      }}
    />
  </div>;
}

interface ProviderSettingsEntry {
  readonly id: string;
  readonly name: string;
  readonly provider: ProviderConfigurationView;
  readonly runtime?: ProviderRuntimeView;
  readonly backendName?: string;
  readonly loginPreset?: { readonly definition: ProviderPreset; readonly name: string };
}

function ProviderModelWithdrawalDialog({ review, backend, controller, t, onClose }: {
  readonly review: ProviderModelWithdrawalReview;
  readonly backend: string;
  readonly controller: AppController;
  readonly t: Translator;
  readonly onClose: () => void;
}): JSX.Element {
  const [selected, setSelected] = useState(() => new Set(review.suspicious ? [] : review.models.map(model => model.modelId)));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const attempt = useRef<{ fingerprint: string; id: string } | undefined>(undefined);

  async function confirm(): Promise<void> {
    if (busy || selected.size === 0) return;
    const modelIds = review.models.filter(model => selected.has(model.modelId)).map(model => model.modelId);
    const fingerprint = JSON.stringify(modelIds);
    if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, id: randomUuid() };
    setBusy(true);
    setFailed(false);
    try {
      await controller.confirmProviderModelWithdrawals(review, modelIds, attempt.current.id);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <Modal open size="small" title={t("settings.modelWithdrawalTitle")}
    description={t("settings.modelWithdrawalDescription", { provider: review.providerName, backend })}
    onClose={() => { if (!busy) onClose(); }}>
    {review.suspicious && <p role="note">{t("settings.modelWithdrawalSuspicious")}</p>}
    <ul className="provider-editor__model-list">
      {review.models.map(model => <li key={model.modelId}>
        <label className="task-import-select-all">
          <CheckboxControl checked={selected.has(model.modelId)} disabled={busy} onChange={event => {
            const checked = event.currentTarget.checked;
            setSelected(previous => {
              const next = new Set(previous);
              if (checked) next.add(model.modelId);
              else next.delete(model.modelId);
              return next;
            });
          }} />
          <span>{model.displayName === model.modelId ? model.modelId : `${model.displayName} (${model.modelId})`}</span>
        </label>
      </li>)}
    </ul>
    {failed && <p role="alert" className="danger-text">{t("settings.modelWithdrawalFailed")}</p>}
    <div className="modal__actions">
      <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button tone="danger" disabled={busy || selected.size === 0} onClick={() => void confirm()}>
        {t("settings.modelWithdrawalConfirm", { count: selected.size })}
      </Button>
    </div>
  </Modal>;
}

function ProviderImageApiKeyRow({ controller, runtime, surface, runAction, onSuccess, t }: {
  readonly controller: AppController;
  readonly runtime: ProviderRuntimeView;
  readonly surface: ProviderCredentialSurfaceView;
  readonly runAction: RunAction;
  readonly onSuccess?: (text: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const [draftKey, setDraftKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraftKey("");
    setRevealed(false);
  }, [surface.configured, surface.id]);

  const save = (): void => {
    let secret = draftKey.trim();
    if (secret.length === 0 || busy) return;
    setBusy(true);
    runAction(`save-provider-surface:${runtime.backendId}:${runtime.id}:${surface.id}`, async () => {
      try {
        await controller.saveProviderCredentialSurface(runtime.backendId, runtime.id, surface.id, secret);
        secret = "";
        setDraftKey("");
        onSuccess?.(t("settings.imageApiKeySaved"));
      } finally {
        secret = "";
        setBusy(false);
      }
    });
  };

  const clear = (): void => {
    if (busy) return;
    setBusy(true);
    runAction(`clear-provider-surface:${runtime.backendId}:${runtime.id}:${surface.id}`, async () => {
      try {
        await controller.clearProviderCredentialSurface(runtime.backendId, runtime.id, surface.id);
        onSuccess?.(t("settings.imageApiKeyCleared"));
      } finally {
        setBusy(false);
      }
    });
  };

  return <form className="provider-image-api-key" onSubmit={(event) => { event.preventDefault(); save(); }}>
    <span className="provider-image-api-key__label">{t("settings.imageApiKey")}</span>
    {surface.configured ? <>
      <span className="provider-image-api-key__mask" aria-label={t("settings.imageApiKeyConfigured")}>••••••••</span>
      <Button type="button" disabled={busy} onClick={clear}>{t("settings.imageApiKeyClear")}</Button>
    </> : <>
      <span className="provider-image-api-key__field">
        <input
          type={revealed ? "text" : "password"}
          value={draftKey}
          aria-label={t("settings.imageApiKey")}
          placeholder={t("settings.imageApiKeyPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setDraftKey(event.target.value)}
        />
        <button
          type="button"
          className="provider-image-api-key__reveal"
          aria-label={t(revealed ? "settings.imageApiKeyHide" : "settings.imageApiKeyShow")}
          disabled={busy}
          onClick={() => setRevealed((value) => !value)}
        >{revealed ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}</button>
      </span>
      <Button type="submit" disabled={busy || draftKey.trim().length === 0}>{t("common.save")}</Button>
    </>}
  </form>;
}

export function providerSettingsEntries(snapshot: AppSnapshot): {
  readonly configured: readonly ProviderSettingsEntry[];
  readonly available: readonly ProviderSettingsEntry[];
  readonly detected: readonly ProviderSettingsEntry[];
  readonly supplemental: readonly ProviderSettingsEntry[];
} {
  const backendNames = new Map(snapshot.backends.map((backend) => [backend.id, backend.name] as const));
  // An installed engine can be editable without owning credentials. Keep its
  // root visible here even when the owner hid it from new task pickers.
  const editableEngines = new Set(snapshot.settings.backendSettings.filter(item => item.pluginEngine?.editToken).map(item => item.backendId));
  const editableRoot = (runtime?: ProviderRuntimeView) => runtime !== undefined && !runtime.ownerManaged
    && runtime.id === runtime.backendId && editableEngines.has(runtime.backendId);
  const entries: ProviderSettingsEntry[] = [];
  for (const provider of snapshot.settings.providers) {
    const runtimes = snapshot.providers.filter((runtime) => runtime.ownerManaged && runtime.id === provider.id);
    if (runtimes.length === 0) {
      entries.push({ id: `settings:${provider.id}`, name: provider.name, provider });
      continue;
    }
    for (const runtime of runtimes) entries.push(providerSettingsEntry(provider, runtime, backendNames.get(runtime.backendId)));
  }
  for (const runtime of snapshot.providers) {
    if (runtime.ownerManaged || !editableRoot(runtime) && isAccountlessLocalKeylessPluginHarness(runtime, snapshot.backends)) continue;
    entries.push(providerSettingsEntry(nativeProviderConfiguration(runtime, snapshot.models), runtime, backendNames.get(runtime.backendId)));
  }
  const primaryEntries = entries;
  const configuredForSettings = (entry: ProviderSettingsEntry) => editableRoot(entry.runtime) || providerSettingsEntryConfigured(entry);
  const configured = deduplicateConfiguredProviderEntries(primaryEntries.filter(configuredForSettings));
  return {
    configured,
    available: primaryEntries.filter((entry) => !configuredForSettings(entry)
      && entry.runtime?.supportsLogin === true
      && entry.runtime.loginMethods.length > 0),
    detected: [],
    supplemental: []
  };
}

export function isAccountlessLocalKeylessPluginHarness(
  runtime: Pick<ProviderRuntimeView, "backendId" | "kind" | "ownerManaged" | "capabilities" | "credentialSurfaces" | "supportsLogin" | "supportsLogout">,
  backends?: readonly Pick<BackendView, "id" | "capabilities">[]
): boolean {
  if (runtime.ownerManaged || runtime.kind !== "localKeyless") return false;
  if (runtime.capabilities.has("provider.engine_accounts")) return false;
  if (backends?.find((backend) => backend.id === runtime.backendId)?.capabilities.get("provider.engine_accounts")?.supported === true) {
    return false;
  }
  return runtime.credentialSurfaces.length === 0 && !runtime.supportsLogin && !runtime.supportsLogout;
}

function deduplicateConfiguredProviderEntries(entries: readonly ProviderSettingsEntry[]): ProviderSettingsEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = entry.runtime === undefined
      ? entry.id
      : entry.runtime.ownerManaged
        ? `managed\u0000${entry.runtime.id}`
        : `native\u0000${entry.runtime.backendId}\u0000${entry.runtime.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function providerRuntimesRelated(left: ProviderRuntimeView, right: ProviderRuntimeView): boolean {
  if (left.ownerManaged !== right.ownerManaged) return false;
  if (left.id !== right.id) return false;
  return left.ownerManaged || left.backendId === right.backendId && left.compatibility === right.compatibility;
}

function providerApiKeyAlternative(
  snapshot: AppSnapshot,
  entries: readonly ProviderSettingsEntry[],
  target: ProviderSettingsEntry
): ProviderSettingsEntry | undefined {
  if (target.provider.kind === "apiKey" || target.runtime?.loginMethods.includes("apiKey") === true) return undefined;
  const candidates = entries.filter((entry) => entry.id !== target.id
    && entry.runtime?.ownerManaged === true
    && entry.runtime.loginMethods.includes("apiKey")
    && entry.provider.id === target.provider.id
    && entry.runtime.compatibility === target.runtime?.compatibility
    && providerSettingsModelRoutes(snapshot, entry).some(isConversationModel));
  return candidates.length === 1 ? candidates[0] : undefined;
}

// Only explicitly disabled rows get an Enable button. The engine default
// becomes selectable again when the last concrete restriction is lifted.
function restrictedEngineDefault(snapshot: AppSnapshot, model: ModelView): boolean {
  if (model.modelId !== "default" || !isPluginAcpBackend(model.backendId)) return false;
  const disabled = snapshot.settings.backendSettings.find(item => item.backendId === model.backendId)
    ?.modelAccess?.disabledModels.filter(item => item.providerId === model.providerId) ?? [];
  return disabled.length > 0 && !disabled.some(item => item.modelId === model.modelId);
}

function providerSettingsModelRoutes(snapshot: AppSnapshot, entry: ProviderSettingsEntry): ModelView[] {
  const runtime = entry.runtime;
  if (runtime === undefined) return [];
  const routeKeys = new Set(snapshot.providers
    .filter((candidate) => providerRuntimesRelated(runtime, candidate))
    .map((candidate) => providerPreferenceKey(candidate.backendId, candidate.id)));
  return snapshot.models.filter((model) => routeKeys.has(providerPreferenceKey(model.backendId, model.providerId))
    && !restrictedEngineDefault(snapshot, model));
}

type ProviderDirectoryModel = ModelView & { readonly tokenHubPurpose?: TokenHubMediaPurpose };

// Keep supplemental routes in Settings. They have no chat context, prices,
// picker visibility or editable model configuration.
function providerTokenHubModels(snapshot: AppSnapshot, entry: ProviderSettingsEntry | undefined, locale?: string): ProviderDirectoryModel[] {
  const selected = entry?.runtime;
  if (!selected?.ownerManaged) return [];
  return snapshot.providers.flatMap(runtime => {
    if (!providerRuntimesRelated(selected, runtime) || !runtime.capabilities.has(TOKENHUB_MEDIA_CAPABILITY)) return [];
    const config = snapshot.settings.providers.find(provider => provider.id === runtime.id)
      ?.runtimes.find(item => item.backendId === runtime.backendId);
    if (config?.catalogPresetId !== "tencent-tokenhub") return [];
    const access = snapshot.settings.backendSettings.find(item => item.backendId === runtime.backendId)?.modelAccess;
    const disabled = new Set(access?.disabledModels.filter(item => item.providerId === runtime.id).map(item => item.modelId));
    return tokenHubMediaDirectory(config.models.map(item => item.modelId)).map((model): ProviderDirectoryModel => ({
      backendId: runtime.backendId, providerId: runtime.id, providerName: runtime.name, providerAccessKind: runtime.kind,
      modelId: model.id, logicalId: "tokenhub-media:" + model.id,
      name: locale === "zh-CN" ? model.nameZh ?? model.name : model.name,
      available: runtime.authenticationState === "authenticated" && runtime.routingEnabled !== false,
      routingEnabled: !disabled.has(model.id), defaultVisible: false, tokenHubPurpose: model.purpose,
      supportsImages: model.supportsImages, inputModalities: model.supportsImages ? ["text", "image"] : ["text"],
      outputModalities: model.purpose === "image_generation" ? ["image"] : model.purpose === "audio_speech" ? ["audio"] : [],
      supportsFast: false, efforts: [], contextWindow: 0, maximumOutputTokens: 0, pricingKnown: false,
      inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
    }));
  });
}

function providerCredentialSurfaceModels(snapshot: AppSnapshot, runtime: ProviderRuntimeView): ModelView[] {
  const access = snapshot.settings.backendSettings
    .find((settings) => settings.backendId === runtime.backendId)?.modelAccess;
  const providerDisabled = access?.disabledProviderIds.includes(runtime.id) === true;
  const disabledModels = new Set((access?.disabledModels ?? [])
    .filter((model) => model.providerId === runtime.id)
    .map((model) => model.modelId));
  return runtime.credentialSurfaces.flatMap((surface) => surface.models.map((model) => ({
    backendId: runtime.backendId,
    providerId: runtime.id,
    providerName: runtime.name,
    providerAccessKind: runtime.kind,
    pricingKnown: false,
    modelId: model.modelId,
    logicalId: model.modelId,
    name: model.name,
    available: surface.configured,
    routingEnabled: runtime.routingEnabled !== false && !providerDisabled && !disabledModels.has(model.modelId),
    defaultVisible: false,
    supportsImages: false,
    inputModalities: ["text" as const],
    outputModalities: [surface.capability === "imageGeneration" ? "image" as const : "text" as const],
    supportsFast: false,
    efforts: [],
    contextWindow: 0,
    maximumOutputTokens: 0,
    inputCostMicrosPerMillion: 0,
    outputCostMicrosPerMillion: 0,
    currencyCode: "USD"
  })));
}

function uniqueModelsByRoute(models: readonly ModelView[]): ModelView[] {
  return [...new Map(models.map((model) => [modelRouteIdentity(model), model] as const)).values()];
}

function providerSettingsModelCount(
  snapshot: AppSnapshot,
  entry: ProviderSettingsEntry,
  preferences: ReturnType<typeof useModelPickerOwnerPreferences>
): number {
  if (entry.runtime === undefined) return new Set(entry.provider.runtimes.flatMap((runtime) => runtime.models.map((model) => model.modelId))).size;
  return providerLogicalModels(uniqueModelsByRoute([
    ...providerSettingsModelRoutes(snapshot, entry),
    ...providerCredentialSurfaceModels(snapshot, entry.runtime),
    ...providerTokenHubModels(snapshot, entry)
  ]), preferences).length;
}

function providerSettingsEntry(
  provider: ProviderConfigurationView,
  runtime: ProviderRuntimeView,
  backendName?: string
): ProviderSettingsEntry {
  return {
    id: providerPreferenceKey(runtime.backendId, runtime.id),
    name: provider.name,
    provider,
    runtime,
    ...(backendName === undefined ? {} : { backendName })
  };
}

function nativeProviderConfiguration(runtime: ProviderRuntimeView, models: readonly ModelView[]): ProviderConfigurationView {
  return {
    id: runtime.id,
    name: runtime.name,
    kind: runtime.kind,
    enabled: true,
    revision: 0n,
    runtimes: [{ backendId: runtime.backendId, compatibility: runtime.compatibility, endpoint: runtime.endpoint, credentialId: "", credentialOrigin: "",
      keyless: runtime.authenticationState === "notRequired", authHeader: false, environmentName: "", headers: [], models: [] }]
  };
}

function providerSettingsEntryConfigured(entry: ProviderSettingsEntry): boolean {
  if (entry.runtime?.ownerManaged !== false) return providerConfiguredForSettings(entry.provider, entry.runtime);
  return entry.runtime.credentialSurfaces.length > 0
    || (entry.runtime.authenticationState === "notRequired" && !isAccountlessLocalKeylessPluginHarness(entry.runtime))
    || entry.runtime.authenticationState === "authenticated"
    || nativeProviderAuthorizationRemovable(entry.provider, entry.runtime);
}

function providerSettingsEntryEnabled(snapshot: AppSnapshot, entry: ProviderSettingsEntry): boolean {
  if (!entry.provider.enabled) return false;
  const runtime = entry.runtime;
  if (runtime === undefined) return true;
  const related = snapshot.providers.filter((candidate) => providerRuntimesRelated(runtime, candidate));
  return related.length === 0 ? runtime.routingEnabled !== false : related.every((candidate) => candidate.routingEnabled !== false);
}

function orderProviderSettingsEntries(
  entries: readonly ProviderSettingsEntry[],
  providerOrder: readonly string[]
): ProviderSettingsEntry[] {
  const positions = new Map(providerOrder.map((id, index) => [id, index] as const));
  return entries.map((entry, index) => ({ entry, index })).sort((left, right) => {
    const leftPosition = positions.get(left.entry.id) ?? Number.MAX_SAFE_INTEGER;
    const rightPosition = positions.get(right.entry.id) ?? Number.MAX_SAFE_INTEGER;
    return leftPosition - rightPosition || left.index - right.index;
  }).map(({ entry }) => entry);
}

function providerIdsForSettingsOrder(
  entries: readonly ProviderSettingsEntry[],
  entryIds: readonly string[]
): readonly string[] {
  const available = new Set(entries.map((entry) => entry.id));
  return [...new Set(entryIds.filter((id) => available.has(id)))];
}

function providerDetailSubtitle(entry: ProviderSettingsEntry, t: Translator): string {
  const runtime = entry.runtime;
  const product = runtime?.accessProduct ?? entry.provider.name;
  const runtimeName = entry.backendName ?? t("settings.providerRuntimeGeneric");
  if (runtime?.kind === "subscription") {
    return t("settings.providerSubtitle.subscription", { product, runtime: runtimeName });
  }
  if (runtime?.kind === "apiKey") {
    return t("settings.providerSubtitle.apiKey", { runtime: runtimeName });
  }
  if (runtime?.kind === "oauth") {
    return t("settings.providerSubtitle.oauth", { runtime: runtimeName });
  }
  if (runtime?.kind === "localKeyless") return t("settings.providerSubtitle.local");
  return runtime?.endpoint || [...new Set(entry.provider.runtimes.map((item) => item.endpoint || item.compatibility))].join(" · ");
}

function ProviderDetailMenu({ providerName, runtime, locale, onRefresh, onEdit, onDelete, enabled, onSetEnabled, t }: {
  readonly providerName: string;
  readonly runtime?: ProviderRuntimeView;
  readonly locale: Locale;
  readonly onRefresh?: () => void;
  readonly onEdit?: () => void;
  readonly onDelete?: () => void;
  readonly enabled: boolean;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly t: Translator;
}): JSX.Element | null {
  const hasLocalUsage = runtime?.rateLimit !== undefined || runtime?.usage !== undefined;
  const hasAccountUsage = runtime?.capabilities.has(capabilityNames.providerAccountUsage) === true
    && runtime.accountUsage !== undefined;
  return <details className="provider-overflow-menu">
    <summary aria-label={t("common.more")} title={t("common.more")}><MoreHorizontal aria-hidden="true" /></summary>
    <div>
      {hasLocalUsage && <section className="provider-overflow-menu__account">
        <strong>{t("settings.localRunUsage")}</strong>
        {runtime?.rateLimit !== undefined && <span>{runtime.rateLimit.requestLimit > 0 ? t("settings.rateRemaining", { remaining: runtime.rateLimit.requestsRemaining, limit: runtime.rateLimit.requestLimit }) : t(runtime.rateLimit.limited ? "settings.rateLimited" : "settings.rateAvailable")}</span>}
        {runtime?.usage !== undefined && <span>{t("settings.providerUsage", { tokens: runtime.usage.inputTokens + runtime.usage.outputTokens, cost: runtime.usage.cost.toFixed(4), currency: runtime.usage.currency })}</span>}
      </section>}
      {hasAccountUsage && <section className="provider-overflow-menu__account"><strong>{t("settings.accountUsage")}</strong><ProviderAccountUsageDetails runtime={runtime!} locale={locale} t={t} /></section>}
      {onRefresh !== undefined && <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onRefresh(); }}><RotateCcw aria-hidden="true" />{t("settings.refreshCredential")}</button>}
      {onEdit !== undefined && <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onEdit(); }}><Pencil aria-hidden="true" />{t("common.edit")}</button>}
      <button type="button" className={enabled ? "is-danger" : undefined} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onSetEnabled(!enabled); }}><Power aria-hidden="true" />{enabled ? t("settings.providerDisableAction") : t("settings.providerEnableAction")}</button>
      {onDelete !== undefined && <button type="button" className="is-danger" aria-label={`${t("common.delete")} ${providerName}`} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onDelete(); }}><Trash2 aria-hidden="true" />{t("common.delete")}</button>}
    </div>
  </details>;
}

interface ProviderLogicalModel {
  readonly id: string;
  readonly aliasIds?: readonly string[];
  readonly name: string;
  readonly routes: readonly ProviderDirectoryModel[];
  readonly capability: ProviderModelGroupId;
}

interface ProviderModelRouteReference {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
}

type ProviderModelGroupId = "chat" | "image" | "video" | "audio";
const PROVIDER_MODEL_GROUP_COLLAPSE_STORAGE_KEY = "joko:provider-model-groups:v1";
const DEFAULT_COLLAPSED_PROVIDER_MODEL_GROUPS = new Set<ProviderModelGroupId>(["image", "video", "audio"]);

function ProviderModelCatalog({ models, filteredModels, disabledAccessRoutes, runtimes, backends, query, onQueryChange, pickerOwnerId, pickerPreferences, refreshing, refreshActive, onRefresh, onAdvanced, onSetModelEnabled, t }: {
  readonly models: readonly ModelView[];
  readonly filteredModels: readonly ModelView[];
  readonly disabledAccessRoutes: readonly ProviderModelRouteReference[];
  readonly runtimes: readonly ProviderRuntimeView[];
  readonly backends: readonly BackendView[];
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly pickerOwnerId?: string;
  readonly pickerPreferences: ReturnType<typeof useModelPickerOwnerPreferences>;
  readonly refreshing: boolean;
  readonly refreshActive: boolean;
  readonly onRefresh?: () => void;
  readonly onAdvanced: (model: ProviderLogicalModel) => void;
  readonly onSetModelEnabled: (routes: readonly ProviderModelRouteReference[], enabled: boolean) => void;
  readonly t: Translator;
}): JSX.Element {
  const [split, setSplit] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<ProviderModelGroupId>>(readCollapsedProviderModelGroups);
  const logicalModels = providerLogicalModels(models, pickerPreferences);
  const matchingRoutes = new Set(filteredModels.map(modelRouteIdentity));
  const filteredLogicalModels = logicalModels.filter((model) => model.routes.some((route) => matchingRoutes.has(modelRouteIdentity(route))));
  const dialogueModels = filteredLogicalModels.filter((model) => model.capability === "chat");
  const enabledModels = dialogueModels.filter((model) => model.routes.every((route) => route.routingEnabled !== false));
  const disabledModels = dialogueModels.filter((model) => model.routes.some((route) => route.routingEnabled === false));
  const capabilityRouteKeys = new Set(logicalModels
    .filter((model) => model.capability !== "chat")
    .flatMap((model) => model.routes.map(modelRouteIdentity)));
  const disabledDialogueAccessRoutes = disabledAccessRoutes.filter((route) => !capabilityRouteKeys.has(modelRouteIdentity(route)));
  const enableAllRoutes = uniqueProviderModelRoutes([
    ...disabledDialogueAccessRoutes,
    ...disabledModels.flatMap((model) => model.routes)
  ]);
  const disabledModelCount = disabledModels.length > 0
    ? disabledModels.length
    : new Set(disabledDialogueAccessRoutes.map((route) => route.modelId)).size;
  const chatModels = enabledModels;
  const imageModels = filteredLogicalModels.filter((model) => model.capability === "image");
  const videoModels = filteredLogicalModels.filter((model) => model.capability === "video");
  const audioModels = filteredLogicalModels.filter((model) => model.capability === "audio");
  const backendNames = new Map(backends.map((backend) => [backend.id, backend.name] as const));
  const backendIds = [...new Set([
    ...runtimes.map((runtime) => runtime.backendId),
    ...logicalModels.filter((model) => model.capability === "chat").flatMap((model) => model.routes.map((route) => route.backendId))
  ])];
  const splitAvailable = backendIds.length > 1;
  const toggleRoutes = chatModels.flatMap((model) => model.routes.filter((route) => route.routingEnabled !== false && route.available));
  const allVisible = toggleRoutes.length > 0 && toggleRoutes.every((model) => modelVisible(pickerPreferences, model));
  const groupName = runtimes[0]?.name ?? models[0]?.providerName ?? "";
  const showSearch = logicalModels.length > 8;
  const rowProps = { pickerOwnerId, pickerPreferences, onAdvanced, onSetModelEnabled, t };
  const modelGroups = [
    ...(chatModels.length > 0 ? [{ id: "chat" as const, title: groupName, models: chatModels, capability: false }] : []),
    ...(imageModels.length > 0 ? [{ id: "image" as const, title: t("settings.imageModels"), models: imageModels, capability: true }] : []),
    ...(videoModels.length > 0 ? [{ id: "video" as const, title: t("settings.videoModels"), models: videoModels, capability: true }] : []),
    ...(audioModels.length > 0 ? [{ id: "audio" as const, title: t("settings.audioModels"), models: audioModels, capability: true }] : [])
  ];
  const showGroupHeaders = modelGroups.length > 1 || modelGroups.some((group) => group.capability);
  const toggleGroup = (id: ProviderModelGroupId): void => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      next.has(id) ? next.delete(id) : next.add(id);
      writeCollapsedProviderModelGroups(next);
      return next;
    });
  };
  return <>
    <div className="provider-model-toolbar">
      <strong>{t("settings.modelsShownInPicker")}</strong>
      {showSearch && <label className="provider-model-search"><Search aria-hidden="true" /><input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder={t("settings.searchModels")} aria-label={t("settings.searchModels")} /></label>}
      {onRefresh !== undefined && <IconButton disabled={refreshing} aria-busy={refreshActive} label={`${t("settings.refreshModels")} ${groupName}`} onClick={onRefresh}><RefreshCw className={cx(refreshActive && "is-spinning")} aria-hidden="true" /></IconButton>}
      {splitAvailable && <button type="button" className="provider-model-toolbar__text-action" onClick={() => setSplit((value) => !value)}>{split ? t("settings.adjustTogether") : t("settings.adjustSeparately")}</button>}
      {toggleRoutes.length > 0 && <button type="button" className="provider-model-toolbar__text-action" disabled={pickerOwnerId === undefined} onClick={() => {
        for (const model of toggleRoutes) setModelVisible(pickerOwnerId, model.backendId, model.providerId, model.modelId, !allVisible, model.defaultVisible ?? true);
      }}>{allVisible ? t("settings.hideAllModels") : t("settings.showAllModels")}</button>}
    </div>
    {models.length === 0 && disabledModelCount === 0 ? <div className="provider-detail-empty">{t("settings.noProviderModels")}</div> : filteredLogicalModels.length === 0 && disabledModelCount === 0 ? <div className="provider-detail-empty">{t("settings.noMatchingModels")}</div> : <div className={cx("provider-model-groups", split && "is-split")}>
      {modelGroups.map((group) => {
        const collapsed = showGroupHeaders && query.trim().length === 0 && collapsedGroups.has(group.id);
        return <section className={cx("provider-model-group", group.capability && "provider-model-group--capability")} key={group.id}>
          {showGroupHeaders && <button type="button" className={cx("provider-model-group__heading", collapsed && "is-collapsed")} aria-expanded={!collapsed} onClick={() => toggleGroup(group.id)}>
            <ChevronDown aria-hidden="true" /><strong>{group.title}</strong><span>{group.models.length}</span>
          </button>}
          {group.capability && !collapsed && <p>{t("settings.capabilityModelsBody")}</p>}
          {!collapsed && <>
            {split && group.id === "chat" && <ProviderModelSplitHeader backendIds={backendIds} backendNames={backendNames} />}
            <div className="provider-model-list">{group.models.map((model) => group.id === "chat" && split
              ? <ProviderSplitModelRow key={model.id} model={model} backendIds={backendIds} backendNames={backendNames} {...rowProps} />
              : <ProviderUnifiedModelRow key={model.id} model={model} capability={group.capability} backendIds={backendIds} backendNames={backendNames} onAdjustSeparately={group.id === "chat" ? () => setSplit(true) : undefined} {...rowProps} />)}</div>
          </>}
        </section>;
      })}
      {disabledModelCount > 0 && <details className="provider-model-group provider-model-group--disabled" open>
        <summary><span><strong>{t("settings.disabledModels")}</strong><span>{disabledModelCount}</span></span><Button tone="ghost" onClick={(event) => { event.preventDefault(); onSetModelEnabled(enableAllRoutes, true); }}>{t("settings.enableAllModels")}</Button></summary>
        <div className="provider-model-list">{disabledModels.map((model) => <ProviderDisabledModelRow key={model.id} model={model} groupName={groupName} backendNames={backendNames} onAdvanced={onAdvanced} onSetModelEnabled={onSetModelEnabled} t={t} />)}</div>
      </details>}
    </div>}
  </>;
}

function readCollapsedProviderModelGroups(): ReadonlySet<ProviderModelGroupId> {
  if (typeof window === "undefined") return new Set(DEFAULT_COLLAPSED_PROVIDER_MODEL_GROUPS);
  try {
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_MODEL_GROUP_COLLAPSE_STORAGE_KEY) ?? "null") as unknown;
    if (!Array.isArray(stored)) return new Set(DEFAULT_COLLAPSED_PROVIDER_MODEL_GROUPS);
    return new Set(stored.filter((value): value is ProviderModelGroupId => value === "chat" || value === "image" || value === "video" || value === "audio"));
  } catch {
    return new Set(DEFAULT_COLLAPSED_PROVIDER_MODEL_GROUPS);
  }
}

function writeCollapsedProviderModelGroups(groups: ReadonlySet<ProviderModelGroupId>): void {
  try {
    window.localStorage.setItem(PROVIDER_MODEL_GROUP_COLLAPSE_STORAGE_KEY, JSON.stringify([...groups]));
  } catch {
    // The current view still owns the collapse state when browser storage is unavailable.
  }
}

function ProviderModelSplitHeader({ backendIds, backendNames }: {
  readonly backendIds: readonly string[];
  readonly backendNames: ReadonlyMap<string, string>;
}): JSX.Element {
  return <div className="provider-model-split-header" style={providerModelSplitStyle(backendIds.length)}><span />{backendIds.map((backendId) => <span key={backendId}>{backendNames.get(backendId) ?? backendId}</span>)}<span /></div>;
}

function ProviderModelCatalogWindow({ model, backendNames, t }: {
  readonly model: ProviderLogicalModel;
  readonly backendNames: ReadonlyMap<string, string>;
  readonly t: Translator;
}): JSX.Element {
  const chat = model.capability === "chat";
  const windows = model.routes.map(route => {
    const working = chat ? route.ownerWorkingContextTokens : undefined;
    const tokens = working ?? route.contextWindow;
    return { route, tokens: Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0, effective: working !== undefined };
  });
  const first = windows[0]?.tokens ?? 0;
  const hasEffective = windows.some(({ effective }) => effective);
  const heading = hasEffective ? t("settings.modelAdvanced.effectiveContext") : `${t("settings.modelCatalog")} · ${t("settings.contextWindow")}`;
  if (chat && windows.some(({ tokens }) => tokens !== first)) {
    const details = windows.map(({ route, tokens, effective }) => {
      const name = backendNames.get(route.backendId) ?? route.backendId;
      const engine = model.aliasIds ? `${name} · ${route.modelId}` : name;
      if (!tokens) return `${engine}: ${t("settings.modelAdvanced.undeclared")}`;
      const source = route.metadata?.contextWindowSource;
      const label = effective ? t("settings.modelAdvanced.effectiveContext")
        : t(source === "estimated" ? "settings.modelAdvanced.estimated" : source === "declared" ? "settings.modelAdvanced.declared" : "settings.modelAdvanced.sourceUnknown");
      return `${engine}: ${tokens.toLocaleString("en-US")} · ${label}`;
    });
    const title = [heading, ...details].join("\n");
    return <span className="provider-model-row__context" title={title}>—</span>;
  }
  const value = chat ? first : Math.max(0, ...windows.map(({ tokens }) => tokens));
  const title = hasEffective && value > 0 ? `${heading} · ${value.toLocaleString("en-US")}` : undefined;
  return <span className="provider-model-row__context" title={title}>{value === 0 ? "" : formatCompactTokenCount(value)}</span>;
}

function ProviderUnifiedModelRow({ model, capability = false, pickerOwnerId, pickerPreferences, backendIds, backendNames, onAdjustSeparately, onAdvanced, onSetModelEnabled, t }: {
  readonly model: ProviderLogicalModel;
  readonly capability?: boolean;
  readonly pickerOwnerId?: string;
  readonly pickerPreferences: ReturnType<typeof useModelPickerOwnerPreferences>;
  readonly backendIds?: readonly string[];
  readonly backendNames: ReadonlyMap<string, string>;
  readonly onAdjustSeparately?: () => void;
  readonly onAdvanced: (model: ProviderLogicalModel) => void;
  readonly onSetModelEnabled: (routes: readonly ProviderModelRouteReference[], enabled: boolean) => void;
  readonly t: Translator;
}): JSX.Element {
  const activeRoutes = model.routes.filter((route) => route.routingEnabled !== false && route.available);
  const visibleValues = activeRoutes.map((route) => modelVisible(pickerPreferences, route));
  const visible = visibleValues.some(Boolean);
  const differs = visible && visibleValues.some((value) => !value);
  const hiddenRuntimeNames = activeRoutes
    .filter((route) => !modelVisible(pickerPreferences, route))
    .map((route) => backendNames?.get(route.backendId) ?? route.backendId);
  const divergenceLabel = hiddenRuntimeNames.length === 0
    ? ""
    : t("settings.visibilityDiffers", { agents: hiddenRuntimeNames.join(" / ") });
  const unsupportedRuntimeNames = (backendIds ?? [])
    .filter((backendId) => !model.routes.some((route) => route.backendId === backendId && route.available))
    .map((backendId) => backendNames?.get(backendId) ?? backendId);
  const enabled = model.routes.every((route) => route.routingEnabled !== false);
  if (model.routes[0]?.tokenHubPurpose) {
    const action = enabled ? t("settings.disableModel") : t("settings.enableModel");
    return <article className={cx("provider-model-row", !enabled && "is-disabled")}>
      <span className="provider-model-row__name"><strong>{model.name}</strong><small>{model.routes[0].modelId}</small></span>
      <button type="button" className="provider-model-row__enable" aria-label={action + " " + model.name}
        onClick={() => onSetModelEnabled(model.routes, !enabled)}>{action}</button>
    </article>;
  }
  return <article className={cx("provider-model-row", !visible && !capability && "is-picker-hidden", capability && !enabled && "is-disabled", differs && "has-divergence")}>
    <span className="provider-model-row__name"><strong>{model.name}</strong>{!capability && unsupportedRuntimeNames.length > 0 && <small>{t("settings.modelUnsupportedBy", { agents: unsupportedRuntimeNames.join(" / ") })}</small>}</span>
    {differs && onAdjustSeparately !== undefined && <button type="button" className="provider-model-row__divergence" title={divergenceLabel} onClick={onAdjustSeparately}>{divergenceLabel}</button>}
    <ProviderModelCatalogWindow model={model} backendNames={backendNames} t={t} />
    <ModelAdvancedButton name={model.name} onClick={() => onAdvanced(model)} t={t} />
    {!capability && activeRoutes.length === 0 && <span className="provider-model-route-empty">—</span>}
    {!capability && activeRoutes.length > 0 && <Tip className="provider-model-row__toggle-tip" focusable={pickerOwnerId === undefined} text={pickerOwnerId === undefined ? t("settings.modelVisibilityBody") : undefined}><button type="button" role="switch" className="model-visibility-toggle" aria-checked={visible} aria-pressed={visible} aria-label={visible ? t("settings.hideModel", { name: model.name }) : t("settings.showModel", { name: model.name })} disabled={pickerOwnerId === undefined} onClick={() => {
      for (const route of activeRoutes) setModelVisible(pickerOwnerId, route.backendId, route.providerId, route.modelId, !visible, route.defaultVisible ?? true);
    }}><span /></button></Tip>}
  </article>;
}

function ProviderDisabledModelRow({ model, groupName, backendNames, onAdvanced, onSetModelEnabled, t }: {
  readonly model: ProviderLogicalModel;
  readonly groupName: string;
  readonly backendNames: ReadonlyMap<string, string>;
  readonly onAdvanced: (model: ProviderLogicalModel) => void;
  readonly onSetModelEnabled: (routes: readonly ProviderModelRouteReference[], enabled: boolean) => void;
  readonly t: Translator;
}): JSX.Element {
  const category = model.capability === "image"
    ? t("settings.imageModels")
    : model.capability === "audio" ? t("settings.audioModels") : groupName.toLocaleUpperCase();
  return <article className="provider-model-row is-disabled">
    <span className="provider-model-row__name"><strong>{model.name}</strong></span>
    <span className="provider-model-row__category">{category}</span>
    <ProviderModelCatalogWindow model={model} backendNames={backendNames} t={t} />
    <ModelAdvancedButton name={model.name} onClick={() => onAdvanced(model)} t={t} />
    <button type="button" className="provider-model-row__enable" onClick={() => onSetModelEnabled(model.routes, true)}>{t("settings.enableModel")}</button>
  </article>;
}

function ProviderSplitModelRow({ model, backendIds, backendNames, pickerOwnerId, pickerPreferences, onAdvanced, onSetModelEnabled, t }: {
  readonly model: ProviderLogicalModel;
  readonly backendIds: readonly string[];
  readonly backendNames: ReadonlyMap<string, string>;
  readonly pickerOwnerId?: string;
  readonly pickerPreferences: ReturnType<typeof useModelPickerOwnerPreferences>;
  readonly onAdvanced: (model: ProviderLogicalModel) => void;
  readonly onSetModelEnabled: (routes: readonly ProviderModelRouteReference[], enabled: boolean) => void;
  readonly t: Translator;
}): JSX.Element {
  return <article className="provider-model-row provider-model-row--split" style={providerModelSplitStyle(backendIds.length)}>
    <span className="provider-model-row__name"><strong>{model.name}</strong></span>
    {backendIds.map((backendId) => {
      const route = model.routes.find((candidate) => candidate.backendId === backendId && candidate.routingEnabled !== false && candidate.available);
      if (route === undefined) return <span className="provider-model-route-empty" key={backendId}>—</span>;
      const targets = model.aliasIds ? model.routes.filter(candidate => candidate.backendId === backendId) : [route];
      const visible = targets.some(candidate => modelVisible(pickerPreferences, candidate));
      const runtimeName = backendNames.get(backendId) ?? backendId;
      return <button key={backendId} type="button" role="switch" className="model-visibility-toggle" aria-checked={visible} aria-pressed={visible} aria-label={visible ? t("settings.hideModel", { name: `${model.name} · ${runtimeName}` }) : t("settings.showModel", { name: `${model.name} · ${runtimeName}` })} disabled={pickerOwnerId === undefined} onClick={() => {
        for (const target of targets) setModelVisible(pickerOwnerId, target.backendId, target.providerId, target.modelId, !visible, target.defaultVisible ?? true);
      }}><span /></button>;
    })}
    <ModelAdvancedButton name={model.name} onClick={() => onAdvanced(model)} t={t} />
  </article>;
}

function providerLogicalModels(models: readonly ProviderDirectoryModel[], prefs: ReturnType<typeof useModelPickerOwnerPreferences>): ProviderLogicalModel[] {
  const aliases = modelSelectionAliases(models, prefs);
  const groups = new Map<string, ProviderDirectoryModel[]>();
  for (const model of models) {
    const key = model.tokenHubPurpose ? providerModelLogicalId(model) : aliases.get(model)?.key ?? providerModelLogicalId(model);
    const current = groups.get(key) ?? [];
    current.push(model);
    groups.set(key, current);
  }
  return [...groups.entries()].map(([id, routes]) => {
    const outputModalities = new Set(routes.flatMap((route) => route.outputModalities));
    const capability: ProviderLogicalModel["capability"] = routes[0]?.tokenHubPurpose === "video_generation" ? "video" : outputModalities.has("text")
      ? "chat"
      : outputModalities.has("image") ? "image"
        : outputModalities.has("audio") ? "audio" : "chat";
    const grouped = routes[0] && aliases.get(routes[0]);
    if (grouped && grouped.members.length === routes.length) {
      return { id, name: grouped.members[0]!.name, routes: grouped.members, capability,
        aliasIds: [...new Set(grouped.members.map(member => member.modelId))] };
    }
    return { id, name: routes[0]?.name ?? id, routes, capability };
  });
}

function providerModelLogicalId(model: ModelView): string {
  return model.logicalId?.trim() || model.modelId;
}

function modelVisible(
  preferences: ReturnType<typeof useModelPickerOwnerPreferences>,
  model: ModelView
): boolean {
  return isModelVisible(preferences, model.backendId, model.providerId, model.modelId, model.defaultVisible ?? true);
}

function modelRouteIdentity(model: ProviderModelRouteReference): string {
  return `${model.backendId}\u0000${model.providerId}\u0000${model.modelId}`;
}

function uniqueProviderModelRoutes(routes: readonly ProviderModelRouteReference[]): ProviderModelRouteReference[] {
  return [...new Map(routes.map((route) => [modelRouteIdentity(route), route] as const)).values()];
}

function providerModelSplitStyle(columnCount: number): CSSProperties {
  return { gridTemplateColumns: `minmax(0, 1fr) repeat(${columnCount}, minmax(56px, 80px)) 44px` };
}

function providerModelCountLabel(count: number, t: Translator): string {
  return t(count === 1 ? "settings.modelCountOne" : "settings.modelCount", { count });
}

export function providerConfiguredForSettings(
  provider: ProviderConfigurationView,
  runtime?: AppSnapshot["providers"][number]
): boolean {
  // Pi can retain an enabled catalog entry after its native credential is gone.
  // Only an empty, signed-out login template can move back to Add provider.
  const [template] = provider.runtimes;
  if (runtime?.ownerManaged && runtime.authenticationState === "signedOut" && runtime.supportsLogin
    && runtime.loginMethods.length > 0 && runtime.credentialSurfaces.length === 0
    && (provider.kind === "apiKey" || provider.kind === "oauth" || provider.kind === "subscription")
    && provider.runtimes.length === 1 && template !== undefined && template.backendId === runtime.backendId
    && !template.keyless && template.models.length === 0 && !template.credentialId && !template.environmentName
    && template.headers.length === 0) return false;
  if (provider.enabled) return true;
  if (providerConfigurationEditable(provider) && runtime?.supportsLogin !== true) return true;
  return runtime?.authenticationState === "pending"
    || runtime?.authenticationState === "refreshing"
    || runtime?.authenticationState === "authenticated"
    || runtime?.authenticationState === "expired"
    || (runtime?.authenticationState === "error" && runtime.supportsLogout);
}

export function nativeProviderAuthorizationRemovable(
  provider: ProviderConfigurationView,
  runtime?: AppSnapshot["providers"][number]
): boolean {
  return !providerConfigurationEditable(provider)
    && runtime?.supportsLogout === true
    && (runtime.authenticationState === "authenticated"
      || runtime.authenticationState === "expired"
      || runtime.authenticationState === "error");
}

export function providerAuthorizationRemovable(
  provider: ProviderConfigurationView,
  runtime?: AppSnapshot["providers"][number]
): boolean {
  return nativeProviderAuthorizationRemovable(provider, runtime)
    || (providerConfigurationEditable(provider)
      && runtime?.supportsLogout === true
      && (runtime.authenticationState === "authenticated"
        || runtime.authenticationState === "expired"
        || runtime.authenticationState === "error"));
}

export function managedRuntimeConfiguredForSettings(runtime: NonNullable<AppSnapshot["managedModelRuntimes"]>[number]): boolean {
  return runtime.state !== "absent"
    || runtime.source !== "none"
    || runtime.installedModels.length > 0
    || runtime.transfers.length > 0;
}

function providerMonogram(name: string): string {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "·";
}

function formatCompactTokenCount(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}K`;
  return new Intl.NumberFormat().format(value);
}

function providerConnectionLabel(provider: ProviderConfigurationView, t: Translator): string {
  if (provider.kind === "apiKey") return t("settings.apiKey");
  if (provider.kind === "subscription") return t("providerLogin.subscriptionMethod");
  if (provider.kind === "oauth") return "OAuth";
  if (provider.kind === "localKeyless") return t("settings.localKeyless");
  return t("settings.managed");
}

function CredentialList({ credentials, controller, onDelete, emptyLabel, t }: {
  readonly credentials: AppSnapshot["settings"]["credentials"];
  readonly controller: AppController;
  readonly onDelete: (credential: AppSnapshot["settings"]["credentials"][number]) => void;
  readonly emptyLabel: string;
  readonly t: Translator;
}): JSX.Element {
  return credentials.length === 0 ? <p className="provider-detail-empty">{emptyLabel}</p> : <div className="provider-credential-list">{credentials.map((credential) => <article key={credential.id}><StatusDot state={credential.error !== undefined ? "error" : credential.configured ? "healthy" : "muted"} label={credential.configured ? t("settings.configured") : t("settings.missing")} /><span><strong>{credential.name}</strong><small>{credential.kind} · {credential.providerId || t("settings.unbound")}{credential.lastRefreshedAt === undefined ? "" : ` · ${formatRelativeTime(credential.lastRefreshedAt, controller.state.effectiveLocale)}`}</small></span><Pill tone={credential.configured ? "success" : "warning"}>{credential.configured ? t("settings.configured") : t("settings.missing")}</Pill><IconButton label={`${t("common.delete")} ${credential.name}`} onClick={() => onDelete(credential)}><Trash2 aria-hidden="true" /></IconButton></article>)}</div>;
}

function CredentialVaultPanel({ controller, snapshot, runAction, onAdd, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly onAdd: () => void; readonly t: Translator }): JSX.Element {
  const [removalTarget, setRemovalTarget] = useState<AppSnapshot["settings"]["credentials"][number]>();
  return <><div className="provider-detail__scroll provider-vault"><div className="provider-vault-header"><span><strong>{t("settings.credentials")}</strong><small>{t("settings.credentialsBody")}</small></span><Button tone="primary" onClick={onAdd}>{t("settings.addCredential")}</Button></div><CredentialList credentials={snapshot.settings.credentials} controller={controller} onDelete={setRemovalTarget} t={t} emptyLabel={t("settings.noCredentials")} /><section className="credential-assurance"><div className="credential-assurance__icon"><KeyRound aria-hidden="true" /></div><div><strong>{t("settings.secretAssurance")}</strong><p>{t("settings.secretAssuranceBody")}</p><ul><li><Check aria-hidden="true" />{t("settings.credentialProjection")}</li><li><Check aria-hidden="true" />{t("settings.ticketSafety")}</li><li><Check aria-hidden="true" />{t("settings.secretUnreadable")}</li></ul></div></section></div><Modal danger open={removalTarget !== undefined} title={t("settings.deleteCredentialTitle", { name: removalTarget?.name ?? "" })} description={t("settings.deleteCredentialBody")} size="small" onClose={() => setRemovalTarget(undefined)} headerLeading={<ModalBackButton label={t("common.back")} onClick={() => setRemovalTarget(undefined)} />}><div className="modal__actions"><Button tone="danger" onClick={() => { const target = removalTarget; if (target === undefined) return; setRemovalTarget(undefined); runAction(`delete-credential:${target.id}`, () => controller.deleteCredential(target.id)); }}>{t("common.delete")}</Button></div></Modal></>;
}

function presetLoginEntry(providers: readonly ProviderSettingsEntry[], definition: ProviderPreset, name: string): ProviderSettingsEntry | undefined {
  const login = providerPresetLogin(definition);
  if (!login) return undefined;
  const matches = providers.filter(({ provider, runtime }) => runtime?.ownerManaged === true
    && runtime.backendId === "pi" && runtime.id === login.providerId && provider.id === runtime.id
    && runtime.kind === (login.method === "subscription" ? "subscription" : "oauth")
    && runtime.supportsLogin && runtime.authenticationState === "signedOut" && runtime.loginMethods.includes(login.method));
  const entry = matches[0];
  if (matches.length !== 1 || !entry?.runtime) return undefined;
  return { ...entry, runtime: { ...entry.runtime, loginMethods: [login.method] }, loginPreset: { definition, name } };
}

function ProviderAddWizard({ open, providers, presets, locale, runtimes, runtimePending = false, runtimeError = false, onClose, onChoose, onChoosePreset, onChooseRuntime, onCustom, t }: {
  readonly open: boolean;
  readonly providers: readonly ProviderSettingsEntry[];
  readonly presets: readonly ProviderPreset[];
  readonly locale: string;
  readonly runtimes: NonNullable<AppSnapshot["managedModelRuntimes"]>;
  readonly runtimePending?: boolean;
  readonly runtimeError?: boolean;
  readonly onClose: () => void;
  readonly onChoose: (provider: ProviderSettingsEntry) => void;
  readonly onChoosePreset: (preset: ProviderPreset, name: string) => void;
  readonly onChooseRuntime: (runtimeId: string) => void;
  readonly onCustom: () => void;
  readonly t: Translator;
}): JSX.Element {
  const [query, setQuery] = useState("");
  useEffect(() => { if (open) setQuery(""); }, [open]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = providers.filter(({ provider, backendName }) => [provider.name, provider.id, backendName]
    .some(value => value?.toLocaleLowerCase().includes(normalizedQuery)));
  const filteredRuntimes = runtimes.filter((runtime) => normalizedQuery.length === 0 || runtime.name.toLocaleLowerCase().includes(normalizedQuery));
  const filteredPresets = presets.filter(preset => providerPresetMatches(preset, normalizedQuery));
  const groups = [
    { id: "local", label: t("settings.providerWizard.localGroup"), runtimes: filteredRuntimes, presets: filteredPresets.filter(preset => preset.authMethod === "none"), providers: [] as readonly ProviderSettingsEntry[] },
    { id: "account", label: t("settings.providerWizard.accountGroup"), providers: filtered.filter((entry) => entry.provider.kind === "oauth" || entry.provider.kind === "subscription" || entry.runtime?.loginMethods.some((method) => method !== "apiKey") === true) },
    { id: "api", label: t("settings.providerWizard.apiGroup"), presets: filteredPresets.filter(preset => preset.authMethod !== "none"), providers: filtered.filter((entry) => entry.runtime?.loginMethods.some((method) => method !== "apiKey") !== true && (entry.provider.kind === "apiKey" || entry.provider.kind === "managed" || entry.runtime?.loginMethods.includes("apiKey") === true)) }
  ].filter((group) => group.providers.length > 0 || (group.runtimes?.length ?? 0) > 0 || (group.presets?.length ?? 0) > 0);
  return <Modal open={open} title={t("settings.addProvider")} size="large" className="provider-flow-modal provider-add-wizard-modal" onClose={onClose} headerLeading={<ProviderFlowBackButton onBack={onClose} t={t} />} headerTrailing={<ProviderWizardProgress activeStep={1} t={t} />}><div className="provider-add-wizard">
    {runtimePending && <p role="status">{t("common.loading")}</p>}{runtimeError && <p className="danger-text" role="alert">{t("settings.localRuntime.actionFailed")}</p>}
    <label className="provider-add-wizard__search"><Search aria-hidden="true" /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("settings.providerWizard.search")} aria-label={t("settings.providerWizard.search")} /></label>
    <div className="provider-add-wizard__catalog">{groups.map((group) => <section key={group.id}><h3>{group.label}</h3>
      {group.runtimes?.map((runtime) => <button type="button" key={`runtime:${runtime.id}`} disabled={runtimePending} onClick={() => onChooseRuntime(runtime.id)}><span className="provider-catalog-icon" aria-hidden="true"><Server /></span><span><strong>{runtime.name}</strong><small>{t("settings.providerWizard.localSuggestion")}</small></span><Pill>BETA</Pill><ChevronRight aria-hidden="true" /></button>)}
      {group.providers.map((entry) => <button type="button" key={entry.id} disabled={runtimePending} onClick={() => onChoose(entry)}><span className="provider-catalog-icon" aria-hidden="true"><ProviderMark providerId={entry.provider.id} name={entry.provider.name} /></span><span><strong>{entry.provider.name}</strong><small>{[entry.backendName, providerConnectionLabel(entry.provider, t)].filter(Boolean).join(" · ")}</small></span><ChevronRight aria-hidden="true" /></button>)}
      {group.presets?.map(preset => {
        const name = providerPresetName(preset, locale);
        const login = presetLoginEntry(providers, preset, name);
        return <button type="button" key={`preset:${preset.id}`} disabled={runtimePending} onClick={() => login ? onChoose(login) : onChoosePreset(preset, name)}>
          <span className="provider-catalog-icon" aria-hidden="true"><ProviderMark providerId={preset.id} name={name} /></span>
          <span><strong>{name}</strong><small>{login && `${t("providerLogin.signIn")} · `}{t(preset.authMethod === "none" ? "settings.customProvider.noAuthentication" : "settings.apiKey")}</small></span>
          <ChevronRight aria-hidden="true" />
        </button>;
      })}
    </section>)}{groups.length === 0 && <p className="provider-add-wizard__empty">{t("settings.providerWizard.noMatches")}</p>}</div>
    <button type="button" className="provider-add-wizard__custom" disabled={runtimePending} onClick={onCustom}><span className="provider-catalog-icon"><CirclePlus aria-hidden="true" /></span><span><strong>{t("settings.providerWizard.customTitle")}</strong><small>{t("settings.providerWizard.customBody")}</small></span><ChevronRight aria-hidden="true" /></button><p className="provider-add-wizard__note">{t("settings.providerWizard.authNote")}</p></div></Modal>;
}

function providerStatusTone(state: AppSnapshot["providers"][number]["authenticationState"], enabled: boolean): string {
  if (!enabled) return "muted";
  if (state === "authenticated" || state === "notRequired") return "healthy";
  if (state === "error" || state === "expired") return "error";
  return state;
}

function providerAuthTone(state: AppSnapshot["providers"][number]["authenticationState"]): "success" | "warning" | "danger" | "neutral" {
  if (state === "authenticated" || state === "notRequired") return "success";
  if (state === "error" || state === "expired") return "danger";
  if (state === "pending" || state === "refreshing") return "warning";
  return "neutral";
}

function CredentialEditor({ open, initialProviderId = "", providers, t, onClose, onSave }: { readonly open: boolean; readonly initialProviderId?: string; readonly providers: AppSnapshot["settings"]["providers"]; readonly t: Translator; readonly onClose: () => void; readonly onSave: (draft: CredentialDraft) => void }): JSX.Element {
  const [draft, setDraft] = useState<CredentialDraft>(() => credentialDraft(initialProviderId));
  useEffect(() => { if (open) setDraft(credentialDraft(initialProviderId)); }, [initialProviderId, open]);
  const valid = draft.id.trim().length > 0 && draft.name.trim().length > 0 && draft.secret.length > 0;
  return <Modal open={open} title={t("settings.addCredential")} description={t("settings.credentialBody")} size="medium" className="provider-flow-modal credential-editor-modal" onClose={onClose} headerLeading={<ProviderFlowBackButton onBack={onClose} t={t} />}><form className="settings-form credential-editor-form" onSubmit={(event) => { event.preventDefault(); if (valid) onSave(draft); }}><div className="settings-form__grid"><label className="field"><span>{t("settings.referenceId")}</span><input required value={draft.id} onChange={(event) => setDraft((current) => ({ ...current, id: event.target.value }))} placeholder="cred_my_provider" /></label><label className="field"><span>{t("settings.displayName")}</span><input required value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label><label className="field"><span>{t("settings.kind")}</span><SelectControl value={draft.kind} onChange={(event) => setDraft((current) => ({ ...current, kind: event.target.value as CredentialDraft["kind"] }))}><option value="apiKey">{t("settings.apiKey")}</option><option value="headerSecret">{t("settings.headerSecret")}</option><option value="oauth">{t("settings.oauthToken")}</option><option value="subscription">{t("providerLogin.subscriptionMethod")}</option><option value="localKeyless">{t("settings.localKeyless")}</option></SelectControl></label><label className="field"><span>{t("settings.provider")}</span><SelectControl value={draft.providerId} onChange={(event) => setDraft((current) => ({ ...current, providerId: event.target.value }))}><option value="">{t("settings.unbound")}</option>{providers.filter(providerConfigurationEditable).map((provider) => <option value={provider.id} key={provider.id}>{provider.name}</option>)}</SelectControl></label><label className="field"><span>{t("settings.secretValue")}</span><input required type="password" autoComplete="off" value={draft.secret} onChange={(event) => setDraft((current) => ({ ...current, secret: event.target.value }))} /></label></div><ProviderFlowFooter className="credential-editor-form__footer"><Button type="submit" tone="primary" disabled={!valid}>{t("common.save")}</Button></ProviderFlowFooter></form></Modal>;
}

function credentialDraft(providerId = ""): CredentialDraft {
  return { id: "", name: "", kind: "apiKey", providerId, secret: "" };
}

function PolicySettings({ controller, snapshot, runAction, showHeading = true, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly showHeading?: boolean; readonly t: Translator }): JSX.Element {
  const counts = snapshot.sessions.reduce((result, session) => ({ ...result, [session.permissionMode]: result[session.permissionMode] + 1 }), { ask: 0, acceptEdits: 0, auto: 0, bypassPermissions: 0 });
  const policy = snapshot.settings.policy;
  return <>{showHeading && <SettingsHeading title={t("settings.policy")} body={t("settings.policyBody")} />}<section className="settings-card"><div className="setting-row"><div><strong>{t("settings.defaultPermission")}</strong><span>{t("settings.defaultPermissionBody")}</span></div><SelectControl aria-label={t("settings.defaultPermission")} value={policy.defaultMode} onChange={(event) => runAction("policy-default", () => controller.updatePolicy({ defaultMode: event.target.value as typeof policy.defaultMode }))}><option value="ask">{t("permission.ask")}</option><option value="acceptEdits">{t("permission.edits")}</option><option value="auto">{t("permission.auto")}</option><option value="bypassPermissions">{t("permission.full")}</option></SelectControl></div><PolicyToggle label={t("settings.requireTrust")} detail={t("settings.requireTrustBody")} checked={policy.projectTrustRequired} onChange={(value) => runAction("policy-trust", () => controller.updatePolicy({ projectTrustRequired: value }))} /><PolicyToggle label={t("settings.redactCredentials")} detail={t("settings.redactCredentialsBody")} checked={policy.redactCredentials} onChange={(value) => runAction("policy-redact", () => controller.updatePolicy({ redactCredentials: value }))} /><PolicyToggle label={t("settings.stripCredentials")} detail={t("settings.stripCredentialsBody")} checked={policy.stripChildProcessCredentials} onChange={(value) => runAction("policy-strip", () => controller.updatePolicy({ stripChildProcessCredentials: value }))} /></section><p className="muted">{t("settings.policyRulesPreserved", { count: policy.ruleCount })}</p><div className="policy-grid"><PolicyCard title={t("permission.ask")} body={t("permission.askHelp")} count={counts.ask} tone="neutral" t={t} /><PolicyCard title={t("permission.edits")} body={t("permission.editsHelp")} count={counts.acceptEdits} tone="neutral" t={t} /><PolicyCard title={t("permission.auto")} body={t("permission.autoHelp")} count={counts.auto} tone="accent" t={t} /><PolicyCard title={t("permission.full")} body={t("permission.fullHelp")} count={counts.bypassPermissions} tone="danger" t={t} /></div><section className="security-callout"><Shield aria-hidden="true" /><div><h3>{t("settings.projectTrust")}</h3><p>{t("settings.projectTrustBody")}</p></div></section></>;
}

function PolicyToggle({ label, detail, checked, onChange }: { readonly label: string; readonly detail: string; readonly checked: boolean; readonly onChange: (value: boolean) => void }): JSX.Element {
  return <div className="setting-row"><div><strong>{label}</strong><span>{detail}</span></div><SwitchControl aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} /></div>;
}

function PolicyCard({ title, body, count, tone, t }: { readonly title: string; readonly body: string; readonly count: number; readonly tone: "neutral" | "accent" | "danger"; readonly t: Translator }): JSX.Element {
  return <article className={cx("policy-card", `policy-card--${tone}`)}><header><Shield aria-hidden="true" /><Pill tone={tone === "danger" ? "danger" : tone === "accent" ? "accent" : "neutral"}>{t("settings.sessionCount", { count })}</Pill></header><h3>{title}</h3><p>{body}</p></article>;
}

export function McpSettings({ controller, snapshot, runAction, showHeading = true, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly showHeading?: boolean; readonly t: Translator }): JSX.Element {
  const [editor, setEditor] = useState<{ readonly id: number; readonly save: AppController["saveMcpServer"]; readonly returnFocus: HTMLElement; readonly server?: McpServerView } | null>(null);
  const [removal, setRemoval] = useState<{ server: McpServerView; owner: string | undefined }>();
  const owner = authenticatedConnectionKey(controller.state);
  const selectedRemoval = removal && removal.owner === owner ? snapshot.settings.mcpServers.find(server =>
    server.id === removal.server.id && server.revision === removal.server.revision && server.transport !== "loopback") : undefined;
  useEffect(() => { if (removal && !selectedRemoval) setRemoval(undefined); }, [removal, selectedRemoval]);
  const editorSequence = useRef(0);
  const currentSave = useRef(controller.saveMcpServer);
  currentSave.current = controller.saveMcpServer;
  const openEditor = (returnFocus: HTMLElement, server?: McpServerView): void => setEditor({ id: ++editorSequence.current, save: controller.saveMcpServer, returnFocus, ...(server === undefined ? {} : { server }) });
  return <>
    {showHeading && <SettingsSectionHeading title={t("settings.mcp")} body={t("settings.mcpBody")} actions={<Button tone="primary" onClick={(event) => openEditor(event.currentTarget)}>{t("settings.addMcp")}</Button>} />}
    <section className="settings-card settings-list">
      {snapshot.settings.mcpServers.map((server) => <article key={server.id}>
        <div><StatusDot state={server.state} label={server.state} /><span><strong>{server.name}</strong><small>{server.transport} · {server.endpoint || server.command || t("settings.managedLoopback")} · {t("settings.toolsGeneration", { tools: server.toolCount, generation: server.generation.toString() })}</small>
          {server.initializeIssue && <small role="status">{mcpInitializeMessage(server.initializeIssue, t)}</small>}</span></div>
        <div><Pill tone={server.state === "connected" ? "success" : server.state === "error" ? "danger" : "warning"}>{server.state}</Pill><Button disabled={!server.enabled} onClick={() => runAction(`restart-mcp:${server.id}`, () => controller.restartMcpServer(server.id))}>{t("common.restart")}</Button>{server.transport !== "loopback" && <><IconButton label={t("settings.editMcp", { name: server.name })} onClick={(event) => openEditor(event.currentTarget, server)}><Pencil aria-hidden="true" /></IconButton><IconButton label={`${t("common.delete")} ${server.name}`} onClick={() => setRemoval({ server, owner })}><Trash2 aria-hidden="true" /></IconButton></>}</div>
      </article>)}
      {snapshot.settings.mcpServers.length === 0 && <p className="muted">{t("settings.noMcp")}</p>}
    </section>
    <section className="security-callout"><Shield aria-hidden="true" /><div><h3>{t("settings.credentialReferences")}</h3><p>{t("settings.credentialReferencesBody")}</p></div></section>
    {controller.setupMigration?.mcpCredentialReviews && <ReviewSetupMcpCredentials key={controller.setupMigration.owner}
      api={controller.setupMigration.mcpCredentialReviews} t={t} />}
    {editor !== null && editor.save === controller.saveMcpServer && <McpServerEditor
      key={editor.id}
      returnFocus={editor.returnFocus}
      isCurrent={() => currentSave.current === editor.save}
      server={editor.server}
      credentials={snapshot.settings.credentials}
      t={t}
      onClose={() => setEditor((current) => current === editor ? null : current)}
      onSave={editor.save}
      onSaved={() => setEditor((current) => current === editor ? null : current)}
    />}
    {selectedRemoval && <Modal danger open size="small" title={t("settings.deleteMcpTitle", { name: selectedRemoval.name })}
      closeLabel={t("common.close")} onClose={() => setRemoval(undefined)}>
      <div className="modal__actions"><Button onClick={() => setRemoval(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" onClick={() => {
          setRemoval(undefined);
          runAction(`delete-mcp:${selectedRemoval.id}`, () => controller.deleteMcpServer(selectedRemoval.id));
        }}>{t("common.delete")}</Button></div>
    </Modal>}
  </>;
}

export function providerConfigurationEditable(provider: ProviderConfigurationView): boolean {
  // Orchestrator deliberately projects built-in Pi Providers without managed models;
  // their API semantics remain owned by Pi and authentication is the only
  // configurable surface. Managed/BYOM entries always carry at least one model.
  return provider.runtimes.some((runtime) => runtime.models.length > 0);
}

export function LanguageToolSettings({ controller, snapshot, runAction, onSuccess, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runAction: RunAction;
  readonly onSuccess: (text: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const authoritative = snapshot.settings.languageTools.enabled;
  const [enabled, setEnabled] = useState(authoritative);
  const [pending, setPending] = useState(false);
  useEffect(() => setEnabled(authoritative), [authoritative]);
  const toggle = (next: boolean): void => {
    if (pending) return;
    const previous = enabled;
    setEnabled(next);
    setPending(true);
    runAction(`language-tools:${next ? "enabled" : "disabled"}`, async () => {
      try {
        await controller.updateLanguageToolSettings(next);
        onSuccess(t(next ? "settings.languageTools.toast.enabled" : "settings.languageTools.toast.disabled"));
      } catch (error) {
        setEnabled(previous);
        throw error;
      } finally {
        setPending(false);
      }
    });
  };
  return <section className="experimental-settings" aria-labelledby="language-tools-heading">
    <div className="settings-section-heading"><h3 id="language-tools-heading">{t("settings.experimental")}</h3><p>{t("settings.experimentalBody")}</p></div>
    <div className="settings-card">
      <div className="setting-row">
        <div><strong>{t("settings.languageTools.title")}</strong><span>{t("settings.languageTools.body")}</span></div>
        <SwitchControl
          aria-label={t("settings.languageTools.toggleAria")}
          checked={enabled}
          disabled={pending}
          onChange={(event) => toggle(event.target.checked)}
        />
      </div>
    </div>
  </section>;
}

function PiSettings({ controller, snapshot, runAction, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly t: Translator }): JSX.Element {
  const [resourceEditorOpen, setResourceEditorOpen] = useState(false);
  const resourceBackendAvailable = snapshot.backends.some((backend) => resourceKindsForBackend(backend).length > 0);
  return <><SettingsHeading title={t("settings.pi")} body={t("settings.piBody")} />{snapshot.settings.pi.length > 0 && <div className="settings-card-stack">{snapshot.settings.pi.map((settings) => {
    const backend = snapshot.backends.find((candidate) => candidate.id === settings.backendId);
    return <section className="settings-card" key={settings.backendId}><div className="setting-row"><div><strong>{backend?.name ?? settings.backendId}</strong><span>{t("settings.piDefaults")}</span></div></div><div className="setting-row"><div><strong>{t("settings.autoCompaction")}</strong><span>{t("settings.autoCompactionBody")}</span></div><SwitchControl aria-label={t("settings.autoCompaction")} checked={settings.autoCompaction} onChange={(event) => runAction(`pi-compact:${settings.backendId}`, () => controller.updatePiSettings(settings.backendId, { autoCompaction: event.target.checked }))} /></div><div className="setting-row"><div><strong>{t("settings.autoRetry")}</strong><span>{t("settings.autoRetryBody")}</span></div><SwitchControl aria-label={t("settings.autoRetry")} checked={settings.autoRetry} onChange={(event) => runAction(`pi-retry:${settings.backendId}`, () => controller.updatePiSettings(settings.backendId, { autoRetry: event.target.checked }))} /></div><div className="setting-row"><div><strong>{t("settings.steeringQueue")}</strong><span>{t("settings.steeringQueueBody")}</span></div><SelectControl aria-label={t("settings.steeringQueue")} value={settings.steeringMode} onChange={(event) => runAction(`pi-steer:${settings.backendId}`, () => controller.updatePiSettings(settings.backendId, { steeringMode: event.target.value as "all" | "oneAtATime" }))}><option value="all">{t("settings.all")}</option><option value="oneAtATime">{t("settings.oneAtATime")}</option></SelectControl></div><div className="setting-row"><div><strong>{t("settings.followUpQueue")}</strong><span>{t("settings.followUpQueueBody")}</span></div><SelectControl aria-label={t("settings.followUpQueue")} value={settings.followUpMode} onChange={(event) => runAction(`pi-follow:${settings.backendId}`, () => controller.updatePiSettings(settings.backendId, { followUpMode: event.target.value as "all" | "oneAtATime" }))}><option value="all">{t("settings.all")}</option><option value="oneAtATime">{t("settings.oneAtATime")}</option></SelectControl></div></section>;
  })}</div>}<header className="settings-section-heading settings-section-heading--actions"><h3>{t("settings.managedResources")}</h3><Button tone="primary" disabled={!resourceBackendAvailable} title={!resourceBackendAvailable ? t("settings.resourceBackendUnavailable") : undefined} onClick={() => setResourceEditorOpen(true)}>{t("settings.addResource")}</Button></header>{!resourceBackendAvailable && <p className="muted settings-unavailable-hint" role="status">{t("settings.resourceBackendUnavailable")}</p>}<PiPackagesSection controller={controller} backends={snapshot.backends} resources={snapshot.resources} runAction={runAction} t={t} /><ResourceEditor open={resourceEditorOpen} snapshot={snapshot} t={t} onClose={() => setResourceEditorOpen(false)} onSave={(draft) => { setResourceEditorOpen(false); runAction("add-resource", () => controller.addResource(draft)); }} /></>;
}

function ResourceEditor({ open, snapshot, t, onClose, onSave }: { readonly open: boolean; readonly snapshot: AppSnapshot; readonly t: Translator; readonly onClose: () => void; readonly onSave: (draft: ResourceDraft) => void }): JSX.Element {
  const capableBackends = snapshot.backends.filter((backend) => resourceKindsForBackend(backend).length > 0);
  const initialBackendId = capableBackends[0]?.id ?? "";
  const initialKind = resourceKindsForBackend(capableBackends[0])[0] ?? "skill";
  const [draft, setDraft] = useState<ResourceDraft>(() => emptyResourceDraft(initialBackendId, initialKind));
  useEffect(() => {
    if (open) setDraft(emptyResourceDraft(initialBackendId, initialKind));
  }, [open, initialBackendId, initialKind]);
  const selectedBackend = capableBackends.find((backend) => backend.id === draft.backendId);
  const resourceKinds = resourceKindsForBackend(selectedBackend);
  const valid = resourceKinds.includes(draft.kind) && resourceDraftIsValid(draft);
  const setResourceBackend = (backendId: string): void => {
    const backend = capableBackends.find((candidate) => candidate.id === backendId);
    const kinds = resourceKindsForBackend(backend);
    setDraft((current) => ({
      ...current,
      backendId,
      kind: kinds.includes(current.kind) ? current.kind : kinds[0] ?? "skill",
      ...(kinds.includes(current.kind) || current.source.kind === "local"
        ? {}
        : { source: emptyResourceAcquisitionDraft("local") })
    }));
  };
  const setResourceKind = (kind: ResourceDraft["kind"]): void => setDraft((current) => ({
    ...current,
    kind,
    source: kind === "package" || current.source.kind === "local" ? current.source : emptyResourceAcquisitionDraft("local")
  }));
  return <Modal open={open} title={t("settings.addResource")} description={t("settings.addResourceBody")} size="large" onClose={onClose} headerLeading={<ModalBackButton label={t("common.back")} onClick={onClose} />}><form className="settings-form" onSubmit={(event) => { event.preventDefault(); const normalized = normalizeResourceDraft(draft); if (normalized !== undefined) onSave(normalized); }}><div className="settings-form__grid"><label className="field"><span>{t("controls.backend")}</span><SelectControl value={draft.backendId} onChange={(event) => setResourceBackend(event.target.value)}>{capableBackends.map((backend) => <option key={backend.id} value={backend.id}>{backend.name}</option>)}</SelectControl></label><label className="field"><span>{t("settings.resourceKind")}</span><SelectControl value={draft.kind} onChange={(event) => setResourceKind(event.target.value as ResourceDraft["kind"])}>{resourceKinds.map((kind) => <option key={kind} value={kind}>{resourceKindLabel(kind, t)}</option>)}</SelectControl></label><label className="field"><span>{t("settings.resourceScope")}</span><SelectControl value={draft.scope} onChange={(event) => setDraft((current) => ({ ...current, scope: event.target.value as ResourceDraft["scope"] }))}><option value="managed">{t("resource.scopeManaged")}</option><option value="user">{t("resource.scopeUser")}</option><option value="global">{t("resource.scopeGlobal")}</option></SelectControl></label><label className="field"><span>{t("settings.resourceSource")}</span><SelectControl value={draft.source.kind} onChange={(event) => setDraft((current) => ({ ...current, source: emptyResourceAcquisitionDraft(event.target.value as ResourceDraft["source"]["kind"]) }))}><option value="local">{t("settings.resourceSourceLocal")}</option><option value="npm" disabled={draft.kind !== "package"}>{t("settings.resourceSourceNpm")}</option><option value="git" disabled={draft.kind !== "package"}>{t("settings.resourceSourceGit")}</option></SelectControl></label><label className="field"><span>{t("settings.displayName")}</span><input value={draft.name} maxLength={120} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} placeholder={t("settings.resourceNameOptional")} /></label>{draft.source.kind === "local" && <label className="field settings-form__wide"><span>{t("projects.serverPath")}</span><input required value={draft.source.serverPath} onChange={(event) => setDraft((current) => ({ ...current, source: { kind: "local", serverPath: event.target.value } }))} placeholder={t("projects.serverPathPlaceholder")} /><small>{t("settings.resourcePathHelp")}</small></label>}{draft.source.kind === "npm" && <><label className="field settings-form__wide"><span>{t("settings.npmPackageName")}</span><input required value={draft.source.packageName} onChange={(event) => setDraft((current) => ({ ...current, source: current.source.kind === "npm" ? { ...current.source, packageName: event.target.value } : current.source }))} placeholder="@scope/package" /><small>{t("settings.npmPackageHelp")}</small></label><label className="field"><span>{t("settings.npmVersionSpec")}</span><input value={draft.source.versionSpec} maxLength={128} onChange={(event) => setDraft((current) => ({ ...current, source: current.source.kind === "npm" ? { ...current.source, versionSpec: event.target.value } : current.source }))} placeholder="^1.0.0" /></label></>}{draft.source.kind === "git" && <><label className="field settings-form__wide"><span>{t("settings.gitRepositoryUrl")}</span><input required type="url" value={draft.source.repositoryUrl} maxLength={2048} onChange={(event) => setDraft((current) => ({ ...current, source: current.source.kind === "git" ? { ...current.source, repositoryUrl: event.target.value } : current.source }))} placeholder="https://example.com/org/repository.git" /><small>{t("settings.gitRepositoryHelp")}</small></label><label className="field"><span>{t("settings.gitRef")}</span><input value={draft.source.ref} maxLength={256} onChange={(event) => setDraft((current) => ({ ...current, source: current.source.kind === "git" ? { ...current.source, ref: event.target.value } : current.source }))} placeholder="main" /></label><label className="field"><span>{t("settings.gitSubdirectory")}</span><input value={draft.source.subdirectory} maxLength={1024} onChange={(event) => setDraft((current) => ({ ...current, source: current.source.kind === "git" ? { ...current.source, subdirectory: event.target.value } : current.source }))} placeholder="packages/agent" /></label></>}<label className="field"><span>{t("settings.resourceVersion")}</span><input value={draft.version} onChange={(event) => setDraft((current) => ({ ...current, version: event.target.value }))} /></label></div><div className="modal__actions"><Button type="submit" tone="primary" disabled={!valid}>{t("common.add")}</Button></div></form></Modal>;
}

function resourceKindLabel(kind: ResourceDraft["kind"], t: Translator): string {
  switch (kind) {
    case "extension": return t("resource.kindExtension");
    case "skill": return t("resource.kindSkill");
    case "prompt": return t("resource.kindPrompt");
    case "theme": return t("resource.kindTheme");
    case "package": return t("resource.kindPackage");
  }
}

function emptyResourceDraft(backendId: string, kind: ResourceDraft["kind"] = "skill"): ResourceDraft {
  return { backendId, kind, scope: "managed", source: emptyResourceAcquisitionDraft("local"), name: "", version: "" };
}

export const DEFAULT_DIAGNOSTIC_RETENTION_SECONDS = 604_800;

export function DiagnosticSettings({ controller, snapshot, runAction, showHeading = true, t }: { readonly controller: AppController; readonly snapshot: AppSnapshot; readonly runAction: RunAction; readonly showHeading?: boolean; readonly t: Translator }): JSX.Element {
  const settings = snapshot.settings.diagnostics;
  const local = useSidebarDiagnostics(controller.state.activeProfile);
  const [retentionDraft, setRetentionDraft] = useState(String(settings.retentionSeconds));
  const [retentionPending, setRetentionPending] = useState(false);
  const authoritativeRetentionRef = useRef(settings.retentionSeconds);
  authoritativeRetentionRef.current = settings.retentionSeconds;

  useEffect(() => {
    setRetentionDraft(String(settings.retentionSeconds));
  }, [settings.retentionSeconds]);

  const commitRetention = (nextSeconds: number, reset = false): void => {
    if (retentionPending) return;
    setRetentionPending(true);
    setRetentionDraft(String(nextSeconds));
    runAction(reset ? "diagnostics-retention:reset" : "diagnostics-retention", async () => {
      try {
        await controller.updateDiagnostics({ retentionSeconds: nextSeconds });
      } catch (error) {
        setRetentionDraft(String(authoritativeRetentionRef.current));
        throw error;
      } finally {
        setRetentionPending(false);
      }
    });
  };

  const flushRetentionDraft = (): void => {
    const trimmed = retentionDraft.trim();
    const parsed = /^\d+$/u.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      setRetentionDraft(String(settings.retentionSeconds));
      return;
    }
    if (parsed === settings.retentionSeconds) {
      if (retentionDraft !== String(parsed)) setRetentionDraft(String(parsed));
      return;
    }
    commitRetention(parsed, false);
  };

  return <>
    {showHeading && <SettingsSectionHeading title={t("settings.diagnostics")} body={t("settings.diagnosticsHint")} actions={<ArtifactDownloadButton tone="primary" ownerKey="diagnostics" connectionOwner={controller.downloadArtifact} label={t("settings.createBundle")} errorLabel={t("workspace.downloadUnavailable")} action={async (context) => { const artifact = await controller.createDiagnosticsBundle(); context.signal.throwIfAborted(); return controller.downloadArtifact(artifact.blobId, artifact.fileName, context); }}>{t("settings.createBundle")}</ArtifactDownloadButton>} />}
    <section className="settings-card">
      <div className="setting-row"><div><strong>{t("settings.diagnosticLevel")}</strong><span>{t("settings.diagnosticLevelBody")}</span></div><SelectControl value={settings.level} onChange={(event) => runAction("diagnostics-level", () => controller.updateDiagnostics({ level: event.target.value as typeof settings.level }))}><option value="errors">{t("settings.errorsOnly")}</option><option value="standard">{t("settings.standard")}</option><option value="verbose">{t("settings.verbose")}</option></SelectControl></div>
      <div className="setting-row">
        <div><strong>{t("settings.retention")}</strong><span>{t("settings.retentionBody")}</span></div>
        <div className="composer-send-shortcut-actions">
          <DefaultOverrideControls
            customized={settings.retentionSeconds !== DEFAULT_DIAGNOSTIC_RETENTION_SECONDS}
            disabled={retentionPending}
            busy={retentionPending}
            t={t}
            onReset={() => commitRetention(DEFAULT_DIAGNOSTIC_RETENTION_SECONDS, true)}
          />
          <input
            type="number"
            min={0}
            aria-label={t("settings.retention")}
            disabled={retentionPending}
            aria-busy={retentionPending}
            value={retentionDraft}
            onChange={(event) => setRetentionDraft(event.target.value)}
            onBlur={flushRetentionDraft}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                setRetentionDraft(String(settings.retentionSeconds));
              } else if (event.key === "Enter") {
                event.preventDefault();
                flushRetentionDraft();
              }
            }}
          />
        </div>
      </div>
      <div className="setting-row"><div><strong>{t("settings.performanceMetrics")}</strong><span>{t("settings.performanceMetricsBody")}</span></div><SwitchControl aria-label={t("settings.performanceMetrics")} checked={settings.includePerformanceMetrics} onChange={(event) => runAction("diagnostics-metrics", () => controller.updateDiagnostics({ includePerformanceMetrics: event.target.checked }))} /></div>
      <div className="setting-row"><div><strong>{t("settings.backendPayloads")}</strong><span>{t("settings.backendPayloadsBody")}</span></div><SwitchControl aria-label={t("settings.backendPayloads")} checked={settings.includeSanitizedBackendPayloads} onChange={(event) => runAction("diagnostics-payloads", () => controller.updateDiagnostics({ includeSanitizedBackendPayloads: event.target.checked }))} /></div>
    </section>
    <section className="diagnostics-summary"><Database aria-hidden="true" /><div><h3>{t("settings.operationalDiagnostics")}</h3><p>{t("settings.revisionSummary", { snapshot: snapshot.revision.toString(), settings: snapshot.settings.revision.toString(), generation: snapshot.generation.toString(), cursor: snapshot.cursor.toString() })}</p></div><Pill tone={snapshot.diagnostics.length === 0 ? "success" : "warning"}>{t("settings.activeDiagnostics", { count: snapshot.diagnostics.length })}</Pill></section>
    {snapshot.diagnostics.length === 0 && local.failures.length === 0 ? <div className="clean-state"><Check aria-hidden="true" />{t("diagnostics.empty")}</div> : <div className="diagnostic-list">{snapshot.diagnostics.map((error, index) => <article key={`${error.code}:${index}`}><StatusDot state={error.severity} label={error.severity} /><div><strong>{error.code}</strong><p>{error.message}</p><small>{error.phase} · {error.severity}</small></div></article>)}</div>}
    {local.failures.length > 0 && <section className="settings-card">
      <div className="setting-row"><div><strong>{t("diagnostics.sidebar")}</strong><span>{t("diagnostics.thisWindow")}</span></div>
        <button type="button" className="button" onClick={local.dismiss}>{t("common.dismiss")}</button>
      </div>
      <div className="diagnostic-list">{local.failures.map(failure =>
        <article key={failure.component + failure.kind}>
          <StatusDot state="retryable" label={failure.kind} /><div>
            <strong>SIDEBAR_RENDER_FAILED</strong>
            <p>{failure.component} · {failure.kind} × {failure.count}</p>
            <small>{new Date(failure.at).toLocaleString(controller.state.effectiveLocale)}</small>
          </div>
        </article>)}</div>
    </section>}
  </>;
}

function uniqueModels(sessions: AppSnapshot["sessions"]): NonNullable<AppSnapshot["sessions"][number]["model"]>[] {
  const result = new Map<string, NonNullable<AppSnapshot["sessions"][number]["model"]>>();
  for (const session of sessions) if (session.model !== undefined) result.set(`${session.model.providerId}:${session.model.modelId}`, session.model);
  return [...result.values()];
}

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { ChevronDown, ChevronRight, Pencil, RotateCcw, Search, Trash2 } from "lucide-react";

import {
  SWITCH_SESSION_SHORTCUT_IDS,
  appShortcutCombosEqual,
  comboToElectronAccelerator,
  createAppShortcutComboFromEvent,
  currentAppShortcutPlatform,
  effectiveAppShortcutCombos,
  formatAppShortcutCombo,
  getAppShortcutDefinition,
  isAppShortcutAvailableOnPlatform,
  isPartnerShortcutId,
  matchesAppShortcutSearch,
  partnerShortcutId,
  tokenizeAppShortcutCombo,
  validateAppShortcutCombo,
  visibleAppShortcutDefinitions,
  type AppShortcutCombo,
  type AppShortcutDefinition,
  type AppShortcutId,
  type AppShortcutOverrideValue,
  type AppShortcutOverrides,
  type AppShortcutPlatform,
  type AppShortcutValidationIssue
} from "../app-shortcuts.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import { isExtensionApplicationWindow } from "../extension-window-navigation.js";
import { partnerApplicationWindowIdentity } from "../partner-window-navigation.js";
import { isSessionApplicationWindow } from "../session-window-navigation.js";
import { useAwayGuardShortcut } from "../use-away-guard-shortcut.js";
import { readVoiceInputPreferences, type VoiceInputShortcutPreference } from "../voice-input-preferences.js";
import type { Translator } from "./types.js";
import { Button, IconButton, SegmentedControl, SwitchControl } from "./ui.js";
import { useVimMode, writeVimMode } from "../vim-preferences.js";
import { useWaylandVoice, WaylandVoiceSettings } from "./WaylandVoiceSettings.js";

interface RecordingError {
  readonly id: AppShortcutId;
  readonly message: string;
}

const EMPTY_PARTNERS: readonly { readonly id: string; readonly displayName: string }[] = [];

export type AppShortcutFilterMode = "all" | "customized" | "unset";

export function ShortcutComboKeycaps({
  combos,
  platform,
  separator = "/"
}: {
  readonly combos: readonly AppShortcutCombo[];
  readonly platform: AppShortcutPlatform;
  readonly separator?: "/" | "–";
}): JSX.Element {
  return (
    <span className="shortcut-settings__binding">
      {combos.map((comboValue, comboIndex) => {
        const tokens = tokenizeAppShortcutCombo(comboValue, platform);
        const label = formatAppShortcutCombo(comboValue, platform);
        return (
          <Fragment key={`${comboValue.code}:${comboIndex}`}>
            {comboIndex > 0 && (
              <span className="shortcut-combo-separator" aria-hidden="true">
                {separator}
              </span>
            )}
            <span className="shortcut-combo-group" aria-label={label}>
              {tokens.map((token, tokenIndex) => (
                <kbd className="shortcut-keycap" key={`${token.id}:${tokenIndex}`}>
                  {token.label}
                </kbd>
              ))}
            </span>
          </Fragment>
        );
      })}
    </span>
  );
}

export function shortcutAvailableInWindow(id: AppShortcutId): boolean {
  if (id === "capture-region") return window.jokoDesktop?.regionCapture !== undefined;
  if (id === "away-guard") return window.jokoDesktop?.awayGuard?.configureShortcut !== undefined;
  if (id === "open-task-new-window" || id === "copy-session-link" || id === "rename-task" || id === "focus-composer") {
    const desktop = window.jokoDesktop;
    if (!desktop || isSessionApplicationWindow(window.location) || isExtensionApplicationWindow(window.location)
      || partnerApplicationWindowIdentity(window.location) !== undefined) return false;
    if (id === "rename-task" || id === "focus-composer") return true;
    return id === "copy-session-link" ? desktop.capabilities?.includes("navigation.deepLinks") === true
      : desktop.capabilities?.includes("session.windows") === true && typeof desktop.sessionWindows?.open === "function";
  }
  if (id === "toggle-right-sidebar" || id === "session-history-back" || id === "session-history-forward") return window.jokoDesktop !== undefined;
  return true;
}

/**
 * Shortcut bindings are limited to executable actions. The Wayland capture
 * notice has no binding, registration, or editing controls.
 */
export function AppShortcutsSettings({ controller, overrides, t, platform = currentAppShortcutPlatform() }: {
  readonly controller: AppController;
  readonly overrides: AppShortcutOverrides;
  readonly t: Translator;
  /** Explicit only for deterministic platform-surface tests. */
  readonly platform?: AppShortcutPlatform;
}): JSX.Element {
  const vimEnabled = useVimMode();
  const [vimSaveFailed, setVimSaveFailed] = useState(false);
  const capture = window.jokoDesktop?.regionCapture;
  const awayGuard = window.jokoDesktop?.awayGuard;
  const definitions = visibleAppShortcutDefinitions(platform).filter(item => shortcutAvailableInWindow(item.id));
  const quickSwitchDefinitions = SWITCH_SESSION_SHORTCUT_IDS
    .map((id) => getAppShortcutDefinition(id))
    .filter((item) => isAppShortcutAvailableOnPlatform(item.id, platform));

  const [recordingId, setRecordingId] = useState<AppShortcutId | null>(null);
  const [awayGuardRegistrationFailed, setAwayGuardRegistrationFailed] = useState(false);
  const [captureRegionRegistrationFailed, setCaptureRegionRegistrationFailed] = useState(false);
  const [partners, setPartners] = useState<readonly { readonly id: string; readonly displayName: string }[]>(EMPTY_PARTNERS);
  const [savingId, setSavingId] = useState<AppShortcutId | "all" | null>(null);
  const [error, setError] = useState<RecordingError | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const waylandVoice = useWaylandVoice();
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<AppShortcutFilterMode>("all");
  const [confirmingResetAll, setConfirmingResetAll] = useState(false);
  const [quickSwitchExpanded, setQuickSwitchExpanded] = useState(false);

  const mutationRequestIdRef = useRef(0);
  const editButtonsRef = useRef(new Map<AppShortcutId, HTMLButtonElement>());
  const latest = useRef({ controller, overrides, t });
  latest.current = { controller, overrides, t };

  const customizedCount = Object.keys(overrides).length;
  const hasAnyOverride = customizedCount > 0;

  useEffect(() => {
    if (!hasAnyOverride && confirmingResetAll) setConfirmingResetAll(false);
  }, [confirmingResetAll, hasAnyOverride]);

  const awayGuardCombos = useAwayGuardShortcut(overrides, platform);
  const awayGuardCombo = awayGuardCombos[0];
  const awayGuardAccelerator = awayGuardCombo === undefined ? null : comboToElectronAccelerator(awayGuardCombo, platform);
  useEffect(() => {
    if (!awayGuard?.configureShortcut || recordingId !== null) return;
    let revision = 0;
    const configure = () => {
      const current = ++revision;
      void awayGuard.configureShortcut?.(awayGuardAccelerator).catch(() => false).then(ok => {
        if (revision === current) setAwayGuardRegistrationFailed(awayGuardAccelerator !== null && !ok);
      });
    };
    const unsubscribe = awayGuard.onChanged?.(configure);
    configure();
    return () => { revision++; unsubscribe?.(); };
  }, [awayGuard, awayGuardAccelerator, recordingId]);

  const connectionOwner = controller.state?.snapshot !== undefined ? authenticatedConnectionKey(controller.state) : undefined;
  const captureRegionCombo = effectiveAppShortcutCombos("capture-region", overrides, platform)[0];
  const captureRegionAccelerator = captureRegionCombo === undefined ? null : comboToElectronAccelerator(captureRegionCombo, platform);
  useEffect(() => {
    if (!capture || recordingId !== null) return;
    let cancelled = false;
    void capture.configure(connectionOwner ?? null, captureRegionAccelerator).then((ok) => {
      if (!cancelled) setCaptureRegionRegistrationFailed(captureRegionAccelerator !== null && !ok);
    }).catch(() => {
      if (!cancelled) setCaptureRegionRegistrationFailed(captureRegionAccelerator !== null);
    });
    return () => { cancelled = true; };
  }, [capture, connectionOwner, captureRegionAccelerator, recordingId]);

  const connectedForPartners = controller.state?.connectionState === "connected";
  const partnerProfileId = controller.state?.activeProfile?.id;
  const partnerConnectionGeneration = controller.state?.connectionGeneration;
  useEffect(() => {
    const listPartners = latest.current.controller.listPartners;
    if (!connectedForPartners || typeof listPartners !== "function") {
      setPartners((current) => current.length === 0 ? current : EMPTY_PARTNERS);
      return;
    }
    let cancelled = false;
    void listPartners("active").then((result) => {
      if (cancelled) return;
      const next = result.partners
        .filter(item => item.lifecycle === "active")
        .map(item => ({ id: item.id, displayName: item.displayName }));
      setPartners(next.length === 0 ? EMPTY_PARTNERS : next);
    }).catch(() => {
      if (!cancelled) setPartners((current) => current.length === 0 ? current : EMPTY_PARTNERS);
    });
    return () => { cancelled = true; };
  }, [connectedForPartners, partnerProfileId, partnerConnectionGeneration]);

  const beginShortcutAction = useCallback((): number => {
    const requestId = ++mutationRequestIdRef.current;
    setError(null);
    setGlobalError(null);
    setSavingId(null);
    setConfirmingResetAll(false);
    return requestId;
  }, []);

  const focusEditButton = useCallback((id: AppShortcutId): void => {
    window.requestAnimationFrame(() => editButtonsRef.current.get(id)?.focus());
  }, []);

  const stopRecording = useCallback((restoreFocus: boolean): void => {
    const id = recordingId;
    setRecordingId(null);
    if (restoreFocus && id !== null) focusEditButton(id);
  }, [focusEditButton, recordingId]);

  const persistOverride = useCallback((id: AppShortcutId, value: AppShortcutOverrideValue | undefined): void => {
    const requestId = beginShortcutAction();
    setSavingId(id);
    void latest.current.controller.setAppShortcutOverride(id, value).then(() => {
      if (requestId === mutationRequestIdRef.current) focusEditButton(id);
    }).catch(() => {
      if (requestId === mutationRequestIdRef.current) {
        setError({ id, message: latest.current.t("settings.shortcuts.errors.saveFailed") });
      }
    }).finally(() => {
      if (requestId === mutationRequestIdRef.current) setSavingId(null);
    });
  }, [beginShortcutAction, focusEditButton]);

  useEffect(() => {
    if (recordingId === null) return;
    document.body.dataset.appShortcutRecording = "1";
    let active = true;
    let shortcutBindingSuspended = window.jokoDesktop === undefined;
    const shortcutBindingSuspension = window.jokoDesktop?.applicationMenu.configure({ shortcutRecording: true })
      ?? Promise.resolve();
    const cancelForBlur = (): void => stopRecording(false);
    const handleKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (!shortcutBindingSuspended) return;
      if (event.key === "Escape") {
        stopRecording(true);
        return;
      }
      const decision = appShortcutRecordingDecision(
        recordingId,
        event,
        latest.current.overrides,
        platform,
        readVoiceInputPreferences().shortcut
      );
      if (decision.kind === "wait") return;
      if (decision.kind === "unchanged") {
        stopRecording(true);
        return;
      }
      if (decision.kind === "reject") {
        beginShortcutAction();
        setError({ id: recordingId, message: appShortcutValidationMessage(decision.issue, latest.current.t) });
        stopRecording(true);
        return;
      }
      persistOverride(recordingId, decision.combo);
      stopRecording(true);
    };
    void shortcutBindingSuspension.then(() => {
      if (active) shortcutBindingSuspended = true;
    }).catch(() => {
      if (!active) return;
      setGlobalError(latest.current.t("settings.shortcuts.errors.saveFailed"));
      stopRecording(true);
    });
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", cancelForBlur);
    return () => {
      active = false;
      delete document.body.dataset.appShortcutRecording;
      void window.jokoDesktop?.applicationMenu.configure({ shortcutRecording: false }).catch(() => undefined);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", cancelForBlur);
    };
  }, [beginShortcutAction, persistOverride, platform, recordingId, stopRecording]);

  const executeResetAll = (): void => {
    const requestId = beginShortcutAction();
    setRecordingId(null);
    setSavingId("all");
    void controller.resetAppShortcutOverrides().then(() => {
      if (requestId !== mutationRequestIdRef.current) return;
      const firstEditable = definitions.find((definition) => definition.rebindable);
      if (firstEditable !== undefined) focusEditButton(firstEditable.id);
    }).catch(() => {
      if (requestId === mutationRequestIdRef.current) {
        setGlobalError(t("settings.shortcuts.errors.saveFailed"));
      }
    }).finally(() => {
      if (requestId === mutationRequestIdRef.current) setSavingId(null);
    });
  };

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const isFiltering = normalizedQuery.length > 0 || filterMode !== "all";

  const matchesDefinitionFilter = (definition: AppShortcutDefinition): boolean => {
    const customized = Object.prototype.hasOwnProperty.call(overrides, definition.id);
    const combos = definition.id === "away-guard" ? awayGuardCombos : effectiveAppShortcutCombos(definition.id, overrides, platform);
    if (filterMode === "customized" && !customized) return false;
    if (filterMode === "unset" && combos.length > 0) return false;
    if (normalizedQuery.length === 0) return true;
    return matchesAppShortcutSearch({
      label: t(definition.labelKey),
      description: t(definition.descriptionKey),
      combos,
      platform,
      query: searchQuery
    });
  };

  const filteredDefinitions = definitions.filter(matchesDefinitionFilter);
  const showWaylandCaptureNotice = platform === "linux" && waylandVoice !== undefined && !capture && filterMode === "all"
    && matchesAppShortcutSearch({
      label: t("settings.shortcuts.items.capture-region.label"),
      description: [t("settings.shortcuts.waylandCapture"), t("settings.shortcuts.unsupported"), "capture-region"].join(" "),
      combos: [], platform, query: searchQuery
    });
  const filteredPartners = partners.filter((partner) => {
    const id = partnerShortcutId(partner.id);
    const customized = Object.prototype.hasOwnProperty.call(overrides, id);
    const combos = effectiveAppShortcutCombos(id, overrides, platform);
    if (filterMode === "customized" && !customized) return false;
    if (filterMode === "unset" && combos.length > 0) return false;
    if (normalizedQuery.length === 0) return true;
    return matchesAppShortcutSearch({
      label: partner.displayName,
      description: t("settings.shortcuts.partnerDescription"),
      combos,
      platform,
      query: searchQuery
    });
  });
  const matchedQuickSwitchDefs = quickSwitchDefinitions.filter(matchesDefinitionFilter);
  const quickSwitchRangeLabel = t("settings.shortcuts.quickSwitchRange.label");
  const quickSwitchRangeDescription = t("settings.shortcuts.quickSwitchRange.description");
  const matchesQuickSwitchRange = filterMode === "all"
    && normalizedQuery.length > 0
    && `${quickSwitchRangeLabel} ${quickSwitchRangeDescription} quick switch 1-9 1–9`
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  const quickSwitchSlots = matchedQuickSwitchDefs.length === 0 && matchesQuickSwitchRange
    ? quickSwitchDefinitions
    : matchedQuickSwitchDefs;
  const showQuickSwitchRow = quickSwitchSlots.length > 0;
  const recordingQuickSwitch = recordingId !== null && (SWITCH_SESSION_SHORTCUT_IDS as readonly string[]).includes(recordingId);
  const quickSwitchOpen = quickSwitchExpanded || (isFiltering && matchedQuickSwitchDefs.length > 0) || recordingQuickSwitch;
  const quickSwitchCustomized = quickSwitchDefinitions.some((item) => Object.prototype.hasOwnProperty.call(overrides, item.id));

  const renderBindingDisplay = (isRecording: boolean, combos: readonly AppShortcutCombo[]): JSX.Element => {
    if (isRecording) {
      return <kbd className="shortcut-keycap is-recording">{t("settings.shortcuts.recording")}</kbd>;
    }
    if (combos.length === 0) {
      return <kbd className="shortcut-keycap is-empty">{t("settings.shortcuts.none")}</kbd>;
    }
    return <ShortcutComboKeycaps combos={combos} platform={platform} />;
  };

  const renderActions = (definition: AppShortcutDefinition, isRecording: boolean, combos: readonly AppShortcutCombo[], customized: boolean): JSX.Element => {
    if (isRecording) {
      return (
        <button type="button" className="shortcut-settings__cancel" onClick={() => stopRecording(true)}>
          {t("settings.shortcuts.cancel")}
        </button>
      );
    }
    const label = t(definition.labelKey);
    return (
      <div className="shortcut-settings__actions">
        <IconButton
          className="shortcut-settings__icon"
          disabled={!definition.rebindable}
          disabledReason={!definition.rebindable ? t("settings.shortcuts.edit") : undefined}
          buttonRef={(element) => {
            if (element === null) editButtonsRef.current.delete(definition.id);
            else editButtonsRef.current.set(definition.id, element);
          }}
          label={t("settings.shortcuts.editAria", { name: label })}
          tip={t("settings.shortcuts.edit")}
          onClick={() => {
            beginShortcutAction();
            setRecordingId(definition.id);
          }}
        >
          <Pencil aria-hidden="true" />
        </IconButton>
        {combos.length > 0 && (
          <IconButton
            className="shortcut-settings__icon"
            disabled={!definition.rebindable}
            disabledReason={!definition.rebindable ? t("settings.shortcuts.delete") : undefined}
            label={t("settings.shortcuts.deleteAria", { name: label })}
            tip={t("settings.shortcuts.delete")}
            onClick={() => persistOverride(definition.id, null)}
          >
            <Trash2 aria-hidden="true" />
          </IconButton>
        )}
        {customized && (
          <IconButton
            className="shortcut-settings__icon"
            label={t("settings.shortcuts.resetAria", { name: label })}
            tip={t("settings.shortcuts.reset")}
            onClick={() => persistOverride(definition.id, undefined)}
          >
            <RotateCcw aria-hidden="true" />
          </IconButton>
        )}
      </div>
    );
  };

  const firstQuickCombo = effectiveAppShortcutCombos("switch-session-1", overrides, platform)[0]
    ?? getAppShortcutDefinition("switch-session-1").defaultCombos(platform)[0];
  const lastQuickCombo = effectiveAppShortcutCombos("switch-session-9", overrides, platform)[0]
    ?? getAppShortcutDefinition("switch-session-9").defaultCombos(platform)[0];

  return (
    <div className="shortcut-settings">
      <header className="settings-heading shortcut-settings__heading">
        <div>
          <h2>{t("settings.shortcuts.title")}</h2>
          <p>{t("settings.shortcuts.body")}</p>
        </div>
        {hasAnyOverride && !confirmingResetAll && (
          <button
            type="button"
            className="shortcut-settings__reset-all"
            onClick={() => setConfirmingResetAll(true)}
          >
            {t("settings.shortcuts.resetAll")}
          </button>
        )}
      </header>
      <WaylandVoiceSettings status={waylandVoice} t={t} />
      <div className="shortcut-settings__vim">
        <div>
          <strong>{t("vim.setting")}</strong><p id="shortcuts-vim-description">{t("vim.settingBody")}</p>
          {vimSaveFailed && <p role="alert">{t("vim.settingUnavailable")}</p>}
        </div>
        <SwitchControl checked={vimEnabled} aria-label={t("vim.setting")} aria-describedby="shortcuts-vim-description"
          onChange={event => setVimSaveFailed(!writeVimMode(event.target.checked))} />
      </div>
      {hasAnyOverride && confirmingResetAll && (
        <div
          className="shortcut-settings__reset-confirm"
          role="region"
          aria-label={t("settings.shortcuts.resetAll")}
          data-shortcut-reset-confirm
        >
          <span>{t("settings.shortcuts.resetAllConfirmPrompt", { count: customizedCount })}</span>
          <div className="shortcut-settings__reset-confirm-actions">
            <Button onClick={() => setConfirmingResetAll(false)}>
              {t("settings.shortcuts.cancel")}
            </Button>
            <Button tone="danger" onClick={executeResetAll}>
              {t("settings.shortcuts.resetAllConfirm")}
            </Button>
          </div>
        </div>
      )}
      <div className="shortcut-settings__toolbar" data-settings-sticky-header>
        <label className="shortcut-settings__search">
          <Search aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            placeholder={t("settings.shortcuts.searchPlaceholder")}
            aria-label={t("settings.shortcuts.searchPlaceholder")}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
        </label>
        <SegmentedControl
          label={t("settings.shortcuts.filterLabel")}
          value={filterMode}
          onChange={setFilterMode}
          options={[
            { value: "all", label: t("settings.shortcuts.filter.all") },
            { value: "customized", label: t("settings.shortcuts.filter.customized") },
            { value: "unset", label: t("settings.shortcuts.filter.unset") }
          ]}
        />
      </div>
      <div className="shortcut-settings__live sr-only" role="status" aria-live="polite">
        {recordingId !== null
          ? t("settings.shortcuts.recording")
          : savingId !== null
            ? t("settings.shortcuts.saving")
            : globalError ?? error?.message ?? ""}
      </div>
      {globalError !== null && <p className="shortcut-settings__global-error" role="alert">{globalError}</p>}
      <section className="settings-card shortcut-settings__card" aria-label={t("settings.shortcuts.title")} aria-busy={savingId !== null}>
        {filteredDefinitions.map((definition) => {
          const isRecording = recordingId === definition.id;
          const customized = Object.prototype.hasOwnProperty.call(overrides, definition.id);
          const combos = definition.id === "away-guard" ? awayGuardCombos : effectiveAppShortcutCombos(definition.id, overrides, platform);
          const rowError = error?.id === definition.id
            ? error.message
            : (definition.id === "away-guard" && awayGuardRegistrationFailed)
              || (definition.id === "capture-region" && captureRegionRegistrationFailed)
              ? t("settings.shortcuts.errors.globalRegistrationFailed")
              : null;
          return (
            <div className="shortcut-settings__row" key={definition.id} id={`settings-shortcut-${definition.id}`} data-shortcut-id={definition.id}>
              <div className="shortcut-settings__copy">
                <div className="shortcut-settings__title-line">
                  <strong>{t(definition.labelKey)}</strong>
                  {customized && <span className="shortcut-settings__customized-badge">{t("settings.shortcuts.customizedBadge")}</span>}
                </div>
                <span>{t(definition.descriptionKey)}</span>
                {definition.id === "capture-region" && capture && <Button onClick={() => {
                  void capture.start().catch(() => setError({ id: definition.id, message: t("settings.shortcuts.errors.saveFailed") }));
                }}>{t("settings.shortcuts.captureRegionNow")}</Button>}
                {rowError !== null && !isRecording && <small className="shortcut-settings__error" role="alert">{rowError}</small>}
              </div>
              {renderBindingDisplay(isRecording, combos)}
              {renderActions(definition, isRecording, combos, customized)}
            </div>
          );
        })}
        {showWaylandCaptureNotice && (
          <div className="shortcut-settings__row" id="settings-shortcut-capture-region" data-shortcut-id="capture-region"
            role="group" aria-disabled="true" aria-label={t("settings.shortcuts.items.capture-region.label")}>
            <div className="shortcut-settings__copy">
              <strong>{t("settings.shortcuts.items.capture-region.label")}</strong>
              <span>{t("settings.shortcuts.waylandCapture")}</span>
            </div>
            <span className="shortcut-settings__binding">{t("settings.shortcuts.unsupported")}</span>
          </div>
        )}
        {showQuickSwitchRow && (
          <div className="shortcut-settings__range" data-shortcut-quick-switch-range>
            <button
              type="button"
              className="shortcut-settings__range-toggle"
              aria-expanded={quickSwitchOpen}
              aria-label={t(quickSwitchOpen ? "settings.shortcuts.quickSwitchRange.collapse" : "settings.shortcuts.quickSwitchRange.expand")}
              onClick={() => setQuickSwitchExpanded((current) => !current)}
            >
              <div className="shortcut-settings__copy">
                <div className="shortcut-settings__title-line">
                  <strong>{quickSwitchRangeLabel}</strong>
                  {quickSwitchCustomized && <span className="shortcut-settings__customized-badge">{t("settings.shortcuts.customizedBadge")}</span>}
                </div>
                <span>{quickSwitchRangeDescription}</span>
              </div>
              {firstQuickCombo !== undefined && lastQuickCombo !== undefined && (
                <ShortcutComboKeycaps combos={[firstQuickCombo, lastQuickCombo]} platform={platform} separator="–" />
              )}
              <span className="shortcut-settings__range-chevron" aria-hidden="true">
                {quickSwitchOpen ? <ChevronDown /> : <ChevronRight />}
              </span>
            </button>
            {quickSwitchOpen && (
              <div className="shortcut-settings__range-grid">
                {quickSwitchSlots.map((slotDef) => {
                  const isRecording = recordingId === slotDef.id;
                  const customized = Object.prototype.hasOwnProperty.call(overrides, slotDef.id);
                  const combos = effectiveAppShortcutCombos(slotDef.id, overrides, platform);
                  const rowError = error?.id === slotDef.id ? error.message : null;
                  return (
                    <div
                      className="shortcut-settings__slot"
                      key={slotDef.id}
                      id={`settings-shortcut-${slotDef.id}`}
                      data-shortcut-id={slotDef.id}
                    >
                      <div className="shortcut-settings__copy">
                        <div className="shortcut-settings__title-line">
                          <strong>{t(slotDef.labelKey)}</strong>
                          {customized && <span className="shortcut-settings__customized-badge">{t("settings.shortcuts.customizedBadge")}</span>}
                        </div>
                        {rowError !== null && !isRecording && <small className="shortcut-settings__error" role="alert">{rowError}</small>}
                      </div>
                      {renderBindingDisplay(isRecording, combos)}
                      {renderActions(slotDef, isRecording, combos, customized)}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {filteredPartners.map((partner) => {
          const id = partnerShortcutId(partner.id);
          const isRecording = recordingId === id;
          const customized = Object.prototype.hasOwnProperty.call(overrides, id);
          const combos = effectiveAppShortcutCombos(id, overrides, platform);
          const rowError = error?.id === id ? error.message : null;
          return (
            <div className="shortcut-settings__row" key={id} id={`settings-shortcut-${id}`} data-shortcut-id={id}>
              <div className="shortcut-settings__copy">
                <div className="shortcut-settings__title-line">
                  <strong>{partner.displayName}</strong>
                  {customized && <span className="shortcut-settings__customized-badge">{t("settings.shortcuts.customizedBadge")}</span>}
                </div>
                <span>{t("settings.shortcuts.partnerDescription")}</span>
                {rowError !== null && !isRecording && <small className="shortcut-settings__error" role="alert">{rowError}</small>}
              </div>
              {renderBindingDisplay(isRecording, combos)}
              {isRecording ? (
                <button type="button" className="shortcut-settings__cancel" onClick={() => stopRecording(true)}>
                  {t("settings.shortcuts.cancel")}
                </button>
              ) : (
                <div className="shortcut-settings__actions">
                  <IconButton
                    className="shortcut-settings__icon"
                    buttonRef={(element) => {
                      if (element === null) editButtonsRef.current.delete(id);
                      else editButtonsRef.current.set(id, element);
                    }}
                    label={t("settings.shortcuts.editAria", { name: partner.displayName })}
                    tip={t("settings.shortcuts.edit")}
                    onClick={() => {
                      beginShortcutAction();
                      setRecordingId(id);
                    }}
                  >
                    <Pencil aria-hidden="true" />
                  </IconButton>
                  {combos.length > 0 && (
                    <IconButton
                      className="shortcut-settings__icon"
                      label={t("settings.shortcuts.deleteAria", { name: partner.displayName })}
                      tip={t("settings.shortcuts.delete")}
                      onClick={() => persistOverride(id, null)}
                    >
                      <Trash2 aria-hidden="true" />
                    </IconButton>
                  )}
                  {customized && (
                    <IconButton
                      className="shortcut-settings__icon"
                      label={t("settings.shortcuts.resetAria", { name: partner.displayName })}
                      tip={t("settings.shortcuts.reset")}
                      onClick={() => persistOverride(id, undefined)}
                    >
                      <RotateCcw aria-hidden="true" />
                    </IconButton>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {filteredDefinitions.length === 0 && !showWaylandCaptureNotice && !showQuickSwitchRow && filteredPartners.length === 0 && (
          <div className="shortcut-settings__empty" role="status">
            <span>{t("settings.shortcuts.emptyFilter")}</span>
            {isFiltering && (
              <Button onClick={() => { setSearchQuery(""); setFilterMode("all"); }}>
                {t("settings.shortcuts.emptyFilterReset")}
              </Button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

export type AppShortcutRecordingIssue = AppShortcutValidationIssue | { readonly kind: "voice-conflict" };

export function appShortcutValidationMessage(issue: AppShortcutRecordingIssue, t: Translator): string {
  if (issue.kind === "not-bindable") return t("settings.shortcuts.errors.notBindable");
  if (issue.kind === "system-reserved") return t("settings.shortcuts.errors.systemReserved");
  if (issue.kind === "menu-inexpressible") return t("settings.shortcuts.errors.menuAccelerator");
  if (issue.kind === "voice-conflict") {
    return t("settings.shortcuts.errors.conflict", { name: t("settings.voiceInput") });
  }
  return t("settings.shortcuts.errors.conflict", {
    name: isPartnerShortcutId(issue.conflictingId)
      ? t("settings.shortcuts.partnerConflictLabel")
      : t(getAppShortcutDefinition(issue.conflictingId).labelKey)
  });
}

/** Testable recording decision for keyboard-only behavior and validation. */
export function appShortcutRecordingDecision(
  id: AppShortcutId,
  event: Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  overrides: AppShortcutOverrides,
  platform: AppShortcutPlatform,
  voiceShortcut?: VoiceInputShortcutPreference
):
  | { readonly kind: "wait" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "reject"; readonly issue: AppShortcutRecordingIssue }
  | { readonly kind: "commit"; readonly combo: AppShortcutCombo } {
  const combo = createAppShortcutComboFromEvent(event);
  if (combo === null) return { kind: "wait" };
  if (voiceShortcut !== undefined
    && voiceShortcut !== "disabled"
    && !voiceShortcut.fn
    && appShortcutCombosEqual(voiceShortcut, combo)) {
    return { kind: "reject", issue: { kind: "voice-conflict" } };
  }
  if (effectiveAppShortcutCombos(id, overrides, platform).some((candidate) => appShortcutCombosEqual(candidate, combo))) {
    return { kind: "unchanged" };
  }
  const issue = validateAppShortcutCombo(id, combo, overrides, platform);
  return issue === null ? { kind: "commit", combo } : { kind: "reject", issue };
}

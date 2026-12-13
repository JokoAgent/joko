import { useEffect, useMemo, useState } from "react";
import type { JSX } from "react";
import { RotateCcw, Sparkles } from "lucide-react";

import type { AppController } from "../controller.js";
import type { AppSnapshot } from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { Button, IconButton, Modal, ModalBackButton, CheckboxControl, SwitchControl } from "./ui.js";

import "./PersonalizationMemorySettings.css";
import { GlobalMemoryTidySettings } from "./GlobalMemoryTidySettings.js";
import { SavedMemoryDialog } from "./SavedMemoryDialog.js";
import type { SavedMemoryApi } from "../saved-memory.js";

type ResetTarget =
  | { readonly kind: "ordinary_local" }
  | { readonly kind: "backend"; readonly backendId: string; readonly backendName: string; readonly native: boolean };

function BackendMemoryMark({ native }: { readonly native: boolean }): JSX.Element {
  if (native) return <Sparkles />;
  return <svg viewBox="0 0 24 24" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.6 6.6h16.8" />
      <path d="M8.4 6.6v11.8" />
      <path d="M15.6 6.6v9.6c0 1.5.9 2.2 2.4 2.2" />
    </g>
  </svg>;
}

export function PersonalizationMemorySettings({ controller, snapshot, runAction, onSuccess, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runAction: RunAction;
  readonly onSuccess: (text: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const settings = snapshot.settings.memory;
  const [makerEnabled, setMakerEnabled] = useState(settings.makerEnabled);
  const [backendEnabled, setBackendEnabled] = useState<Readonly<Record<string, boolean>>>(() =>
    Object.fromEntries(settings.backends.map((backend) => [backend.backendId, backend.enabled])));
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [resetTarget, setResetTarget] = useState<ResetTarget>();
  const [saved, setSaved] = useState<{ owner: string; api: SavedMemoryApi }>();
  const owner = settings.savedEntriesAvailable ? JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.connectionGeneration]) : "";
  const zh = settings.savedEntriesAvailable && controller.state.effectiveLocale === "zh-CN";

  useEffect(() => setMakerEnabled(settings.makerEnabled), [settings.makerEnabled]);
  useEffect(() => {
    setBackendEnabled(Object.fromEntries(settings.backends.map((backend) => [backend.backendId, backend.enabled])));
  }, [settings.backends]);

  const backendNames = useMemo(() => new Map(snapshot.backends.map((backend) => [backend.id, backend.name])), [snapshot.backends]);
  const markPending = (key: string, value: boolean): void => {
    setPending((current) => {
      const next = new Set(current);
      if (value) next.add(key); else next.delete(key);
      return next;
    });
  };
  const toggleMaker = (next: boolean): void => {
    const previous = makerEnabled;
    setMakerEnabled(next);
    markPending("maker", true);
    runAction("memory-maker-toggle", async () => {
      try {
        await controller.updateMemorySettings({ makerEnabled: next });
        onSuccess(t(next ? "settings.memory.toast.makerEnabled" : "settings.memory.toast.makerDisabled"));
      } catch (error) {
        setMakerEnabled(previous);
        throw error;
      } finally {
        markPending("maker", false);
      }
    });
  };
  const toggleBackend = (
    backendId: string,
    backendName: string,
    next: boolean,
    updatesActiveLocalSessions: boolean
  ): void => {
    const previous = backendEnabled[backendId] ?? true;
    setBackendEnabled((current) => ({ ...current, [backendId]: next }));
    markPending(`backend:${backendId}`, true);
    runAction(`memory-backend-toggle:${backendId}`, async () => {
      try {
        await controller.updateMemorySettings({ backendId, backendEnabled: next });
        const key = updatesActiveLocalSessions
          ? next ? "settings.memory.toast.backendEnabledLive" : "settings.memory.toast.backendDisabledLive"
          : next ? "settings.memory.toast.backendEnabled" : "settings.memory.toast.backendDisabled";
        onSuccess(t(key, { backend: backendName }));
      } catch (error) {
        setBackendEnabled((current) => ({ ...current, [backendId]: previous }));
        if (error instanceof Error && "code" in error && error.code === "NATIVE_MEMORY_APPLICATION_PENDING") {
          throw new Error(t("settings.memory.nativeUpdatePending", { backend: backendName }), { cause: error });
        }
        throw error;
      } finally {
        markPending(`backend:${backendId}`, false);
      }
    });
  };
  const restoreDefaults = (): void => {
    markPending("defaults", true);
    runAction("memory-restore-defaults", async () => {
      try {
        await controller.restoreMemoryDefaults();
        onSuccess(t("settings.defaults.restored"));
      } finally {
        markPending("defaults", false);
      }
    });
  };
  const confirmReset = (): void => {
    const target = resetTarget;
    if (target === undefined) return;
    setResetTarget(undefined);
    const key = target.kind === "ordinary_local" ? "reset:ordinary-local" : `reset:${target.backendId}`;
    markPending(key, true);
    runAction(`memory-${key}`, async () => {
      try {
        const result = target.kind === "ordinary_local"
          ? await controller.resetMemory("ordinary_local")
          : await controller.resetMemory("backend", target.backendId);
        const count = result.removedEntries;
        if (target.kind === "backend" && count === undefined) {
          onSuccess(t("settings.memory.toast.backendResetGeneric", { backend: target.backendName }));
        } else {
          onSuccess(t(
            target.kind === "ordinary_local"
              ? count === 1 ? "settings.memory.toast.makerResetOne" : "settings.memory.toast.makerResetOther"
              : count === 1 ? "settings.memory.toast.backendResetOne" : "settings.memory.toast.backendResetOther",
            target.kind === "ordinary_local"
              ? { count: count ?? 0 }
              : { backend: target.backendName, count: count ?? 0 }
          ));
        }
      } finally {
        markPending(key, false);
      }
    });
  };
  const resetTitle = resetTarget?.kind === "backend"
    ? t("settings.memory.resetBackendTitle", { backend: resetTarget.backendName })
    : t("settings.memory.resetMakerTitle");
  const resetDescription = resetTarget?.kind === "backend"
    ? t(
        resetTarget.native
          ? "settings.memory.resetNativeBackendDescription"
          : "settings.memory.resetBackendDescription",
        { backend: resetTarget.backendName }
      )
    : t("settings.memory.resetMakerDescription");

  return (
    <section className="memory-settings" aria-labelledby="memory-settings-title">
      <header className="memory-settings__heading">
        <div>
          <h2 id="memory-settings-title">{t("settings.memory.title")}</h2>
          <p>{t("settings.memory.description")}</p>
        </div>
        {settings.customized && <div className="personalization-default-controls memory-settings__defaults">
          <span>{t("settings.defaults.customized")}</span>
          <IconButton
            label={t("settings.defaults.restore")}
            disabled={pending.has("defaults")}
            onClick={restoreDefaults}
          ><RotateCcw aria-hidden="true" /></IconButton>
        </div>}
      </header>

      <div className="memory-settings__card">
        <div className="memory-settings__row">
          <span className="memory-settings__icon memory-settings__icon--maker" aria-hidden="true"><Sparkles /></span>
          <span className="memory-settings__copy">
            <strong>{t("settings.memory.makerLabel")}</strong>
            <span>{t("settings.memory.makerDescription")}</span>
            {!settings.makerSupported && <small role="status">{settings.makerReason || t("common.unavailable")}</small>}
          </span>
          <span className="memory-settings__actions">
            <SwitchControl
                checked={makerEnabled}
                disabled={!settings.makerSupported || pending.has("maker")}
                aria-label={t("settings.memory.makerToggleAria")}
                onChange={(event) => toggleMaker(event.target.checked)}
              />
            <IconButton
              className="memory-settings__reset"
              label={t("settings.memory.resetMakerTitle")}
              disabled={pending.has("reset:ordinary-local")}
              onClick={() => setResetTarget({ kind: "ordinary_local" })}
            ><RotateCcw aria-hidden="true" /></IconButton>
          </span>
        </div>

        {settings.backends.map((backend) => {
          const backendName = backendNames.get(backend.backendId) ?? backend.backendId;
          const native = backend.kind === "native_auto_memory";
          const disabled = (native ? makerEnabled : !makerEnabled) || !settings.makerSupported || !backend.supported;
          return <div className="memory-settings__row memory-settings__row--backend" data-disabled={disabled || undefined} key={backend.backendId}>
            <span className="memory-settings__icon memory-settings__icon--backend" aria-hidden="true"><BackendMemoryMark native={native} /></span>
            <span className="memory-settings__copy">
              <strong>{t("settings.memory.backendLabel", { backend: backendName })}</strong>
              <span>{t(
                native && backend.updatesActiveLocalSessions
                  ? "settings.memory.nativeBackendLiveDescription"
                  : native
                    ? "settings.memory.nativeBackendDescription"
                    : "settings.memory.backendDescription",
                { backend: backendName }
              )}</span>
              {native && makerEnabled && <small role="status">{t("settings.memory.nativeBlocked")}</small>}
              {!backend.supported && <small role="status">{backend.reason || t("common.unavailable")}</small>}
              {native && backend.supported && backend.updatesActiveLocalSessions && backend.reason !== ""
                && <small role="status">{t("settings.memory.nativeStatusPending", { backend: backendName })}</small>}
            </span>
            <span className="memory-settings__actions">
              <SwitchControl
                  checked={backendEnabled[backend.backendId] ?? backend.enabled}
                  disabled={disabled || pending.has(`backend:${backend.backendId}`)}
                  aria-label={t("settings.memory.backendToggleAria", { backend: backendName })}
                  onChange={(event) => toggleBackend(
                    backend.backendId,
                    backendName,
                    event.target.checked,
                    backend.updatesActiveLocalSessions
                  )}
                />
              {backend.resettable && <IconButton
                className="memory-settings__reset"
                label={t("settings.memory.resetBackendTitle", { backend: backendName })}
                disabled={disabled || pending.has(`reset:${backend.backendId}`)}
                onClick={() => setResetTarget({ kind: "backend", backendId: backend.backendId, backendName, native })}
              ><RotateCcw aria-hidden="true" /></IconButton>}
            </span>
          </div>;
        })}
      </div>
      {settings.backends.length === 0 && settings.makerSupported && <p className="memory-settings__empty">{t("settings.memory.noBackends")}</p>}
      {settings.savedEntriesAvailable && controller.savedMemoryApi && controller.state.connectionState === "connected" && <>
        <Button onClick={() => setSaved({ owner, api: controller.savedMemoryApi!() })}>{zh ? "查看已保存的记忆" : "View saved memories"}</Button>
        {saved?.owner === owner && <SavedMemoryDialog key={owner} api={saved.api} zh={zh === true} enabled={makerEnabled} onClose={() => setSaved(undefined)} />}
      </>}
      {settings.globalTidy && controller.memoryTidy && <GlobalMemoryTidySettings key={controller.memoryTidy.owner}
        api={controller.memoryTidy} initial={settings.globalTidy} t={t} />}
      <Modal
        danger
        open={resetTarget !== undefined}
        title={resetTitle}
        description={resetDescription}
        size="small"
        className="memory-settings__confirm"
        dialogRole="alertdialog"
        dismissOnBackdrop={false}
        onClose={() => setResetTarget(undefined)}
        headerLeading={<ModalBackButton label={t("common.back")} onClick={() => setResetTarget(undefined)} />}
      >
        <div className="memory-settings__confirm-actions modal__actions">
          <Button tone="primary" onClick={confirmReset}>{t("settings.memory.resetConfirm")}</Button>
        </div>
      </Modal>
    </section>
  );
}

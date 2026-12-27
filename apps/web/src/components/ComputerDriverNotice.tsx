import { useEffect, useRef, useState, type JSX } from "react";
import { AlertTriangle, X } from "lucide-react";

import type { AppController, ControllerState } from "../controller.js";
import { desktopDeepLinkRouteHash } from "../desktop-deep-link-navigation.js";
import type { Translator } from "./types.js";
import { Button, IconButton } from "./ui.js";

function activeReceipt(state: ControllerState): JokoDesktopDriverNotice | undefined {
  const profile = state.activeProfile;
  const computer = state.snapshot.settings.computerAutomation;
  const receipt = computer?.lastAutoUpdate;
  if (!profile?.managedLocal || state.connectionState !== "connected" || state.sessionAccess
    || state.taskSource?.kind === "joined" || state.machineRouteHandoffPending
    || !receipt?.permissionsNeedAttention || !computer.enabled || !computer.installed || computer.updateInProgress
    || computer.platform !== "darwin" || !computer.daemonRunning || computer.ready
    || computer.driverVersion !== receipt.version) return undefined;
  return {
    profileId: profile.id, deviceId: profile.deviceId, serverId: profile.serverId, connectionGeneration: state.connectionGeneration ?? 0,
    serviceGeneration: String(state.snapshot.generation), version: receipt.version, at: receipt.at
  };
}

export function driverNoticeMatches(state: ControllerState, expected: JokoDesktopDriverNotice): boolean {
  const current = activeReceipt(state);
  return current !== undefined && current.profileId === expected.profileId && current.deviceId === expected.deviceId
    && current.serverId === expected.serverId
    && current.connectionGeneration === expected.connectionGeneration && current.serviceGeneration === expected.serviceGeneration
    && current.version === expected.version && current.at === expected.at;
}

export function ComputerDriverNotice({ controller, t }: {
  readonly controller: AppController;
  readonly t: Translator;
}): JSX.Element | null {
  const latest = useRef(controller);
  latest.current = controller;
  const driver = activeReceipt(controller.state);
  const key = driver && JSON.stringify(driver);
  const [dismissed, setDismissed] = useState<string>();
  const last = useRef(key);
  useEffect(() => {
    if (!driver || !key || last.current === key) return;
    last.current = key;
    const desktop = window.jokoDesktop;
    if (!desktop?.capabilities.includes("notifications.session") || !driverNoticeMatches(latest.current.state, driver)) return;
    void desktop.notify({
      title: t("settings.automationDriverPermissionNotice"),
      body: t("settings.automationDriverPermissionBody", { version: driver.version }),
      navigation: { kind: "settings", section: "automation", driver }
    }).catch(() => undefined);
  }, [key, driver, t]);

  if (!driver || !key || dismissed === key) return null;
  const navigation = { kind: "settings", section: "automation", driver } as const;
  const exactHash = desktopDeepLinkRouteHash(navigation);
  if (controller.state.route.kind === "settings" && window.location.hash === exactHash) return null;
  const isCurrent = () => driverNoticeMatches(latest.current.state, driver);
  return (
    <div className="offline-banner" role="status">
      <AlertTriangle aria-hidden="true" />
      <span>{t("settings.automationDriverPermissionBody", { version: driver.version })}</span>
      <Button tone="ghost" onClick={() => {
        if (isCurrent()) latest.current.navigate({ kind: "settings" }, { exactHash, isCurrent });
      }}>{t("settings.automationDriverPermissionAction")}</Button>
      <IconButton label={t("common.dismiss")} onClick={() => setDismissed(key)}><X aria-hidden="true" /></IconButton>
    </div>
  );
}

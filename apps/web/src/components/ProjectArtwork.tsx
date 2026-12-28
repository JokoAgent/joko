import { useEffect, useEffectEvent, useState, type JSX, type ReactNode } from "react";
import { projectInitialsIcon, type ProjectArtworkPreview } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { TargetView } from "../model.js";
import { ProjectIcon } from "./ProjectIcon.js";

export interface ProjectArtworkSource {
  readonly owner: string;
  readonly read: NonNullable<AppController["getProjectArtwork"]>;
}

export function projectArtworkSource(controller: AppController): ProjectArtworkSource | undefined {
  const { activeProfile, connectionState, connectionGeneration } = controller.state;
  if (!activeProfile || connectionState !== "connected" || !controller.getProjectArtwork) return;
  const { id, origin, serverId, deviceId } = activeProfile;
  return { owner: JSON.stringify([id, origin, serverId, deviceId, connectionGeneration]), read: controller.getProjectArtwork };
}

// Keep passive reads from starving interactive calls on an HTTP/1 connection.
// Queued requests are dropped when a shelf, project or connection goes away.
const pending = new Set<() => Promise<void>>();
let active = 0;
function pump() {
  while (active < 2 && pending.size) {
    const next = pending.values().next().value!;
    pending.delete(next);
    active++;
    void next().finally(() => { active--; pump(); });
  }
}

export function canReadProjectArtwork(target: TargetView) {
  return target.projectArtworkAvailable && target.trusted && !target.archived && target.remoteWorkspace?.kind !== "device_peer";
}

export function useProjectArtwork(target: TargetView | undefined, source?: ProjectArtworkSource): ProjectArtworkPreview | undefined {
  const id = target?.id, revision = target?.revision;
  const key = target && id && revision && canReadProjectArtwork(target) && source ? JSON.stringify([source.owner, id, revision.toString()]) : "";
  const [result, setResult] = useState<{ key: string; icon: ProjectArtworkPreview }>();
  const load = useEffectEvent(async (requested: string, signal: AbortSignal) => {
    if (!source || !id || !revision || requested !== key || signal.aborted) return;
    try {
      const icon = await source.read(id, revision, false, signal);
      if (!signal.aborted && (icon.kind === "none" || icon.kind === "local")) setResult({ key: requested, icon });
    } catch { /* Leave the project name visible if a workspace is offline. */ }
  });
  useEffect(() => {
    if (!key) { setResult(undefined); return; }
    const controller = new AbortController();
    const next = () => load(key, controller.signal);
    pending.add(next);
    pump();
    return () => { pending.delete(next); controller.abort(); };
  }, [key]);
  return result?.key === key ? result.icon : undefined;
}

export function useDisplayedProjectIcon(target: TargetView, source?: ProjectArtworkSource): string | undefined {
  const found = useProjectArtwork(target, target.projectIcon ? undefined : source);
  return target.projectIcon || (found?.kind === "local" ? found.image : target.projectNotificationsMuted !== undefined
    ? projectInitialsIcon(target.name) : undefined);
}

export function ProjectArtwork({ target, source, fallback }: {
  readonly target: TargetView;
  readonly source?: ProjectArtworkSource;
  readonly fallback?: ReactNode;
}): JSX.Element {
  return <ProjectIcon value={useDisplayedProjectIcon(target, source)} fallback={fallback} />;
}

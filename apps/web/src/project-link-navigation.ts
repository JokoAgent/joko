import { createContext, useEffect, useRef, useState, type RefObject } from "react";
import { buildPublicProjectLink, parsePublicProjectLink, type PublicProjectLink } from "@joko/contracts";
import { authenticatedConnectionKey, hasSavedConnectionOwner } from "./connection-owner.js";
import { appRouteHash, type AppController, type ControllerState } from "./controller.js";
import type { PaletteProjectNavigation } from "./components/command-palette-tasks.js";

export function projectLinkForClipboard(location: Pick<Location, "href">, project: PublicProjectLink,
  desktop: Pick<NonNullable<Window["jokoDesktop"]>, "capabilities"> | undefined): string {
  if (desktop) {
    if (!desktop.capabilities?.includes("navigation.deepLinks")) throw new Error("Desktop project links are unavailable.");
    return buildPublicProjectLink(project);
  }
  const url = new URL(location.href);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Invalid project entry.");
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = appRouteHash({ kind: "projects", projectId: project.projectId });
  return url.href;
}

export function visibleLinkedProject(state: ControllerState, link: PublicProjectLink) {
  if (!state.ready || state.sessionAccess || state.taskSource?.kind === "joined" || state.route.kind === "sharedTask"
    || !authenticatedConnectionKey(state) || state.activeProfile?.serverId !== link.serverId
    || !hasSavedConnectionOwner(state, state.activeProfile) || state.machinePresenceByProfile[state.activeProfile.id] !== "current") return;
  const matches = state.snapshot.targets.filter(target => target.id === link.projectId);
  return matches.length === 1 && !matches[0]!.archived ? matches[0] : undefined;
}

export const ProjectLinkContext = createContext<{
  readonly state: ControllerState;
  locate(href: string): Promise<void>;
} | undefined>(undefined);

interface ProjectFocus {
  readonly project: PublicProjectLink;
  readonly current: () => boolean;
  readonly destination?: { kind: "newSession" } | { kind: "session"; sessionId: string };
}

/** A link may reveal an existing sidebar row. It cannot grant access, create a task or select a workspace. */
export function useProjectLocation(controller: RefObject<AppController>, expand: () => void, unavailable: () => void) {
  const sidebar = useRef<PaletteProjectNavigation>(null);
  const latest = useRef<object | undefined>(undefined);
  const [focus, setFocus] = useState<ProjectFocus>();
  useEffect(() => () => { latest.current = undefined; }, []);
  useEffect(() => {
    if (!focus) return;
    setFocus(undefined);
    const { project, current, destination } = focus;
    const route = controller.current.state.route;
    if (!current() || (destination && route.kind !== destination.kind)
      || (destination?.kind === "session" && (route.kind !== "session" || route.sessionId !== destination.sessionId))) return;
    const navigation = sidebar.current;
    if (!navigation?.canReveal(project.projectId)) return unavailable();
    const revision = controller.current.state.navigationRevision;
    expand();
    navigation.reveal(project.projectId, () => current() && controller.current.state.navigationRevision === revision);
  }, [focus, controller, expand, unavailable]);

  const locate = async (href: string, signal?: AbortSignal) => {
    const project = parsePublicProjectLink(href);
    const request = latest.current = {};
    const source = controller.current.state;
    const owner = authenticatedConnectionKey(source);
    if (!project || !owner || !visibleLinkedProject(source, project)) throw new Error("Project unavailable.");
    const current = () => {
      const active = controller.current;
      return latest.current === request && !signal?.aborted && !active.isMachineRouteHandoffPending?.()
        && authenticatedConnectionKey(active.state) === owner && !!visibleLinkedProject(active.state, project);
    };
    const original = () => current() && controller.current.state.navigationRevision === source.navigationRevision;
    if (!original()) return;
    const route = source.route;
    if (route.kind !== "files" && route.kind !== "settings") {
      setFocus({ project, current: original });
      return;
    }
    // The controller owns the dirty-document prompt and any intervening navigation.
    const destination = route.kind === "files" ? { kind: "session" as const, sessionId: route.sessionId }
      : { kind: "newSession" as const };
    await new Promise<void>(resolve => controller.current.navigate(destination, {
      isCurrent: original, ...(signal ? { signal } : {}),
      onSettled: () => {
        if (current()) setFocus({ project, current, destination });
        resolve();
      }
    }));
  };
  return { sidebar, locate };
}

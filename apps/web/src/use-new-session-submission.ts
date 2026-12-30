import { useCallback, useLayoutEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { AppController, AppRoute } from "./controller.js";
import type { ComposerDraft } from "./model.js";
import {
  createDelayedSessionFromFirstInput,
  type DelayedNewSessionDraft,
  type FirstInputAcceptance,
  type NewSessionSubmissionOwner
} from "./new-session-flow.js";
import { composerCommandItems, taskExtensionCommands } from "./components/composer-palette.js";
import { recentProjectForTarget } from "./recent-projects.js";
import { contactsDraftOwnerMatches } from "./contacts-draft.js";
import { isSessionApplicationWindow } from "./session-window-navigation.js";
import { checkNewTaskTeam, invalidTeam, type TeamRun } from "./new-task-team.js";
import { continueTaskTeam, stageTeamRun } from "./new-task-team-run.js";

interface SubmissionView {
  observe(controller: AppController): void;
  retire(): void;
}

export interface NewSessionAcceptanceOwner {
  readonly serverId: string;
  readonly profileId: string;
  readonly connectionGeneration: number;
}

/** Keep accepted input on its original connection while presentation follows only its own navigation. */
export function useNewSessionSubmission(
  controller: AppController,
  setError: Dispatch<SetStateAction<string | undefined>>,
  setBusy: Dispatch<SetStateAction<string | undefined>>,
  describeError: (error: unknown) => string,
  onFirstInputAccepted?: (acceptance: FirstInputAcceptance, owner: NewSessionAcceptanceOwner) => void
): (draft: DelayedNewSessionDraft, input: ComposerDraft, owner: NewSessionSubmissionOwner) => Promise<void> {
  const currentController = useRef(controller);
  const acceptedObserver = useRef(onFirstInputAccepted);
  const activeView = useRef<SubmissionView | undefined>(undefined);
  const sequence = useRef(0);
  useLayoutEffect(() => {
    currentController.current = controller;
    acceptedObserver.current = onFirstInputAccepted;
    activeView.current?.observe(controller);
  });
  useLayoutEffect(() => () => activeView.current?.retire(), []);

  return useCallback(async (draft, input, owner) => {
    const original = currentController.current;
    const recentProject = draft.selection.kind === "target" && original.state.snapshot !== undefined
      ? recentProjectForTarget(original.state.snapshot, draft.selection.targetId)
      : undefined;
    const doc = owner.ownerDocument;
    const win = doc.defaultView;
    const sourceProfile = original.state.activeProfile;
    const sourceConnectionGeneration = original.state.connectionGeneration;
    owner.signal.throwIfAborted();
    if (!owner.isCurrent() || original.state.route.kind !== "newSession"
      || original.state.connectionState !== "connected" || sourceProfile === undefined
      || sourceConnectionGeneration === undefined || win === null || win.closed || win.document !== doc) {
      throw new DOMException("The initiating draft is no longer available.", "AbortError");
    }
    const contactsDraft = original.state.route.contactsDraft;
    const contactsRequestId = owner.contactsDialogueRequestId;
    if (contactsDraft !== undefined && (!contactsDraftOwnerMatches(contactsDraft, sourceProfile) || contactsRequestId === undefined
      || draft.selection.kind !== "dialogue" || draft.nativeStart.kind !== "fresh" || draft.worktree !== undefined
      || (input.extraDirectoryIds?.length ?? 0) > 0 || (owner.firstInputDisposition?.kind ?? "send") !== "send")) {
      throw new Error("Sending a Contacts draft requires explicit trust for its original managed dialogue workspace.");
    }
    const acceptanceOwner: NewSessionAcceptanceOwner = {
      serverId: sourceProfile.serverId,
      profileId: sourceProfile.id,
      connectionGeneration: sourceConnectionGeneration
    };
    activeView.current?.observe(original);
    if (activeView.current !== undefined) throw new Error("Task creation is already in progress.");
    const actionKey = `create-session:${++sequence.current}`;
    let live = true;
    let route: AppRoute = original.state.route;
    let navigationRevision = original.state.navigationRevision;
    let expectedSession: string | undefined;
    let revealed = false;
    const effectLifetime = new AbortController();
    const clearBusy = (): void => setBusy((value) => value === actionKey ? undefined : value);
    const view: SubmissionView = {
      retire() {
        if (!live) return;
        live = false;
        effectLifetime.abort();
        win.removeEventListener("pagehide", view.retire);
        owner.signal.removeEventListener("abort", sourceRetired);
        if (activeView.current === view) activeView.current = undefined;
        clearBusy();
      },
      observe(current) {
        if (!live) return;
        const currentProfile = current.state.activeProfile;
        if (current.send !== original.send || current.state.connectionState !== "connected"
          || currentProfile === undefined
          || currentProfile.id !== acceptanceOwner.profileId
          || currentProfile.serverId !== acceptanceOwner.serverId
          || current.state.connectionGeneration !== acceptanceOwner.connectionGeneration) {
          view.retire();
          return;
        }
        const next = current.state.route;
        if (next !== route || current.state.navigationRevision !== navigationRevision) {
          if (expectedSession !== undefined && next.kind === "session" && next.sessionId === expectedSession
            && (next.profileId === undefined || next.profileId === original.state.activeProfile?.id)) {
            route = next;
            navigationRevision = current.state.navigationRevision;
            expectedSession = undefined;
            revealed = true;
          } else view.retire();
        }
        if (!revealed && expectedSession === undefined && !owner.isCurrent()) view.retire();
      }
    };
    const sourceRetired = (): void => { if (!revealed && expectedSession === undefined) view.retire(); };
    const isCurrent = (): boolean => {
      view.observe(currentController.current);
      return live && !win.closed && win.document === doc && (revealed || owner.isCurrent());
    };
    activeView.current = view;
    win.addEventListener("pagehide", view.retire);
    owner.signal.addEventListener("abort", sourceRetired, { once: true });
    setError(undefined);
    setBusy(actionKey);
    const created = async (sessionId: string): Promise<void> => {
      // Session creation is durable even if its initiating view retired before the response.
      if (recentProject !== undefined && typeof original.recordRecentProject === "function") {
        try { void original.recordRecentProject(recentProject).catch(() => undefined); } catch { /* Local history must not block durable input. */ }
      }
      if (!isCurrent()) return;
      if (!owner.preserveSourceDraft) {
        try {
          await original.clearNewSessionDraft();
        } catch (error) {
          if (isCurrent()) setError(describeError(error));
        }
      }
      if (!isCurrent()) return;
      expectedSession = sessionId;
      const destination = { kind: "session" as const, sessionId };
      if (isSessionApplicationWindow(win.location)) {
        // The new task's draft slot is owned by this window's committed route.
        await new Promise<void>(resolve => original.navigate(destination, { signal: effectLifetime.signal, onSettled: resolve }));
      } else original.navigate(destination);
    };
    const accepted = (acceptance: FirstInputAcceptance): void => {
      try { owner.onFirstInputAccepted?.(acceptance); } catch { /* Usage history cannot block accepted-input presentation. */ }
      try { acceptedObserver.current?.(acceptance, acceptanceOwner); } catch { /* Shell presentation cannot undo accepted input. */ }
      if (acceptance.kind !== "learned" || !isCurrent()) return;
      const distillationSessionId = acceptance.run.distillationSessionId;
      expectedSession = distillationSessionId;
      original.navigate({ kind: "session", sessionId: distillationSessionId });
    };
    try {
      const { team } = owner;
      const leadTarget = draft.selection.kind === "target" ? draft.selection.targetId : undefined;
      let run: TeamRun | undefined;
      if (team) {
        if (!leadTarget || !original.taskTeams || owner.queueFirstInput || draft.importHistoryOnly
          || draft.nativeStart.kind !== "fresh" || !input.text.trim() || input.text.trim().length > 32_000) throw invalidTeam(original);
        await checkNewTaskTeam(original, leadTarget, team, effectLifetime.signal);
        if (!isCurrent()) throw new DOMException("The team draft changed.", "AbortError");
      }
      if (owner.queueFirstInput) {
        await owner.queueFirstInput({ signal: effectLifetime.signal, created, accepted: sessionId => accepted({ kind: "sent", sessionId }) });
        return;
      }
      // A one-shot Tools handoff can be edited before Send. Attribute only the final
      // command against this newly created runtime. Authored suggestions own their receipt.
      const command = !owner.beforeFirstInput && !owner.firstInputDisposition && !input.builtinSkillIntent && !contactsDraft
        ? /^\s*(\/\S+)(?:\s|$)/u.exec(input.text)?.[1] : undefined;
      let firstGeneration: bigint | undefined;
      await createDelayedSessionFromFirstInput(original, draft, input, created, undefined, {
        ...(team && leadTarget && {
          team: {
            stage: async (id, generation) => {
              run = stageTeamRun(id, generation, leadTarget, team, input.text);
              await original.taskTeams!.save(run);
            },
            prepare: async () => {
              run = await continueTaskTeam(() => currentController.current, run!, effectLifetime.signal);
            },
            dispatch: async () => {
              await continueTaskTeam(() => currentController.current, run!, effectLifetime.signal, true);
            }
          }
        }),
        beforeFirstInput: owner.beforeFirstInput
          ? sessionId => owner.beforeFirstInput!(sessionId)
          : command ? async (_id, generation) => { firstGeneration = generation; } : undefined,
        disposition: owner.firstInputDisposition,
        signal: effectLifetime.signal,
        ...(contactsDraft === undefined || contactsRequestId === undefined ? {} : {
          prepareDialogueTarget: async (target) => {
            if (!isCurrent()) throw new DOMException("The initiating Contacts draft is no longer available.", "AbortError");
            const prepared = await original.prepareContactsDialogue(target, contactsRequestId, effectLifetime.signal);
            if (!isCurrent()) throw new DOMException("The initiating Contacts draft is no longer available.", "AbortError");
            return prepared;
          }
        }),
        onAccepted: receipt => {
          accepted(receipt);
          const generation = firstGeneration;
          if (!command || generation === undefined || receipt.kind !== "sent" || !isCurrent()
            || !original.state.snapshot.extensions.some(entry => entry.enabled && entry.installed && entry.owner.kind === "resource")) return;
          const { sessionId } = receipt;
          void original.listCommands(sessionId).then(commands => {
            const current = currentController.current.state;
            if (current.connectionGeneration !== sourceConnectionGeneration || current.connectionState !== "connected"
              || current.activeProfile?.id !== sourceProfile.id || current.activeProfile.serverId !== sourceProfile.serverId) return;
            const entry = taskExtensionCommands(composerCommandItems(commands), commands, original.state.snapshot.extensions,
              { id: sessionId, generation }).owners.get(command);
            if (entry) return original.recordExtensionSuggestionUse(entry.id, entry.revision,
              entry.pendingRecommendation ? entry.addedAt : undefined);
          }).catch(() => undefined);
        }
      });
    } catch (error) {
      if (isCurrent()) setError(describeError(error));
      throw error;
    } finally {
      view.retire();
    }
  }, [setBusy, setError, describeError]);
}

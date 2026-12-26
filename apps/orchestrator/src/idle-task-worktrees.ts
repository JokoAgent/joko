import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { setImmediate as yieldToTasks } from "node:timers/promises";
import type { OperationalStore, StoredSession } from "@joko/store";
import { computeIdleDays, normalizeComparablePath } from "@joko/worktree";
import type { SessionHost } from "./session-host.js";
import type { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import type { TaskActivityRegistry } from "./task-activity.js";
import { taskInboxRetention } from "./task-inbox-completion.js";

const DAY = 86_400_000;
const STARTUP = 60_000;
const PERIOD = 6 * 3_600_000;
const RESCAN = 15_000;

interface Ports {
  readonly store: OperationalStore;
  readonly host: Pick<SessionHost, "isLocalWorktreeOwner" | "isSessionActive" | "hibernateTaskWorktree">;
  readonly activity: Pick<TaskActivityRegistry, "observeArchiveProtection" | "archiveProtection">;
  readonly worktrees: Pick<SessionWorktreeCoordinator, "getAutoCleanupPolicy" | "observeAutoCleanupPolicy">;
  readonly idleConversation: (sessionId: string) => boolean;
  readonly now?: () => number;
  readonly warn?: () => void;
}

function containsWorkingDirectory(path: string): boolean {
  const checkout = normalizeComparablePath(realpathSync(path));
  const cwd = normalizeComparablePath(realpathSync(process.cwd()));
  return cwd === checkout || cwd.startsWith(checkout + sep);
}

/** Live checkouts use only the exact, recoverable hibernation path. They
 * are never made eligible for the separate unowned-worktree sweep. */
export class IdleTaskWorktreeMaintenance {
  readonly #now: () => number;
  readonly #detach: (() => void)[];
  #ready = false;
  #closed = false;
  #timer?: ReturnType<typeof setTimeout>;
  #flight?: Promise<number>;
  #retry?: number;
  #controller = new AbortController();

  constructor(private readonly ports: Ports) {
    this.#now = ports.now ?? Date.now;
    const observe = () => {
      const ready = ports.activity.archiveProtection().ready;
      if (ready === this.#ready) return;
      this.#ready = ready;
      this.#reset(STARTUP);
    };
    this.#detach = [ports.worktrees.observeAutoCleanupPolicy(() => this.#reset(RESCAN)),
      ports.activity.observeArchiveProtection(observe)];
    observe();
  }

  #reset(delay: number) {
    this.#controller.abort();
    this.#controller = new AbortController();
    clearTimeout(this.#timer);
    if (this.#flight) this.#retry = delay;
    else this.#schedule(delay);
  }

  #schedule(delay: number) {
    if (!this.#ready || this.#closed) return;
    this.#timer = setTimeout(() => { void this.sweep(); }, delay);
    this.#timer.unref?.();
  }

  sweep(): Promise<number> {
    if (this.#closed || !this.#ready) return Promise.resolve(0);
    if (this.#flight) return this.#flight;
    clearTimeout(this.#timer);
    const signal = this.#controller.signal;
    this.#flight = this.#scan(signal).catch(() => {
      if (!signal.aborted) this.ports.warn?.();
      return 0;
    }).finally(() => {
      this.#flight = undefined;
      this.#schedule(this.#retry ?? PERIOD);
      this.#retry = undefined;
    });
    return this.#flight;
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#controller.abort();
    for (const detach of this.#detach) detach();
    await this.#flight;
  }

  async #scan(signal: AbortSignal) {
    const { store, worktrees, host, activity } = this.ports;
    const initial = worktrees.getAutoCleanupPolicy();
    if (!initial.enabled || !activity.archiveProtection().ready) return 0;
    const now = this.#now(), cutoff = now - initial.idleDays * DAY;
    let count = 0, afterId = "";
    while (!signal.aborted) {
      const page = store.listLiveTaskWorktreePage(afterId, cutoff);
      if (!page.length) break;
      for (const id of page) {
        afterId = id;
        if (signal.aborted) return count;
        try {
          const original = store.getSession(id);
          const binding = original.descriptor.worktree;
          if (!binding || binding.remote || binding.state !== "active") continue;
          const state = taskInboxRetention(store, original.descriptor);
          const messagingBinding = state.messagingBinding;
          if (!state.routable || !host.isLocalWorktreeOwner(original, messagingBinding)) continue;
          const protectedNow = () => {
            const protection = activity.archiveProtection();
            return !protection.ready || protection.drafts.has(id) || protection.viewed.has(id)
              || (messagingBinding ? !this.ports.idleConversation(id) : host.isSessionActive(id));
          };
          if (protectedNow() || !this.#eligible(original, cutoff, now, messagingBinding) || containsWorkingDirectory(binding.path)) continue;
          if (!messagingBinding && await computeIdleDays(binding.path, { now, minIdleDaysForGitCheck: initial.idleDays, signal }) < initial.idleDays) continue;
          let checked: bigint | undefined;
          const assertCurrent = () => {
            signal.throwIfAborted();
            if (protectedNow()) throw new Error("Task activity resumed.");
            const revision = store.readRevision();
            if (checked === revision) return;
            const current = store.getSession(id);
            const policy = worktrees.getAutoCleanupPolicy();
            if (!policy.enabled || policy.idleDays !== initial.idleDays || current.revision !== original.revision
              || !this.#eligible(current, cutoff, now, messagingBinding) || !host.isLocalWorktreeOwner(current, messagingBinding)) {
              throw new Error("Worktree ownership or retention changed.");
            }
            checked = revision;
          };
          assertCurrent();
          const result = await host.hibernateTaskWorktree(original, { requireClean: true, assertCurrent, signal,
            ...(messagingBinding ? { messagingBinding } : { lastFileActivityCutoff: cutoff }) });
          if (!result.alreadyHibernated) count++;
        } catch {
          // A single busy, dirty or unverifiable checkout cannot authorize a
          // forced cleanup or prevent later independent checks.
          if (signal.aborted) return count;
        }
        await yieldToTasks();
      }
      await yieldToTasks();
    }
    return count;
  }

  #eligible(row: StoredSession, cutoff: number, now: number, messagingBinding?: string) {
    const { store } = this.ports;
    const task = row.descriptor, { id, snooze } = task;
    if (task.archived || task.hidden || task.deletedAt !== undefined || task.pinned || task.remoteWorkspace || !task.worktree
      || snooze && (snooze.until === undefined || snooze.until > now)
      || store.findActiveCollaborationGoalByLeadSession(id) || store.hasWorktreeScheduleExecution(id)) return false;
    const guard = store.taskArchiveGuard(id);
    const objective = store.findObjective(id);
    if (guard.draft || objective && objective.status !== "complete") return false;
    const state = taskInboxRetention(store, task);
    if (!state.routable || state.messagingBinding !== messagingBinding) return false;
    const lastActivity = Math.max(task.createdAt, task.updatedAt, guard.restoredAt ?? 0,
      store.lastTaskRunActivity(id) ?? 0, store.findLatestVisibleUserMessageAt(id) ?? 0);
    if (messagingBinding) {
      return !!state.handledAt && lastActivity <= state.handledAt && state.handledAt <= cutoff;
    }
    return !!task.projectId && !task.derivationOrigin && !task.automationOrigin && !guard.partnerId
      && !store.listSchedules({ sessionId: id }).length && !store.listMessagingConversations({ sessionId: id }).length
      && Math.max(lastActivity, state.handledAt ?? 0) <= cutoff;
  }
}

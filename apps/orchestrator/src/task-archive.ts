import { randomUUID } from "node:crypto";
import { setImmediate as yieldToUI } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { TaskArchiveStateSchema, taskSnoozeDeadline, type ControlTaskArchiveRequest } from "@joko/contracts";
import { isTargetDeleted, type ConnectionRecord, type OperationalStore, type StoredSession } from "@joko/store";
import type { SessionHost } from "./session-host.js";
import type { TaskActivityRegistry } from "./task-activity.js";

const DAY = 86_400_000;
export const DEFAULT_TASK_ARCHIVE_SETTINGS = Object.freeze({ enabled: true, days: 7 });
const DEFAULTS = DEFAULT_TASK_ARCHIVE_SETTINGS;
const SCOPE = "task-management";
const KEY = "idle-archive";
const validDays = (days: unknown): days is number => typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 365;
interface Policy { enabled: boolean; days: number; revision: bigint }
interface Batch { expiresAt: number; entries: Map<string, bigint> }
interface Ports {
  store: OperationalStore;
  activity: TaskActivityRegistry;
  host: Pick<SessionHost, "canArchiveIdleTask" | "archiveIdleTask" | "prepareIdleTaskArchive" | "idleTaskArchiveBlocker">;
  hasTerminal(sessionId: string): boolean;
  activePartner(partnerId: string): boolean;
  now?: () => number;
  warn?: (error: unknown) => void;
}

/** One owner Store per service. Eligibility, scheduling and the undo window
 * stay on that service, independent of how many clients are connected. */
export class TaskArchiveManager {
  readonly #now: () => number;
  readonly #detach: () => void;
  readonly #batches = new Map<string, Batch>();
  #lastCheck?: number;
  #timer?: ReturnType<typeof setTimeout>;
  #flight?: Promise<void>;
  #ready = false;
  #closed = false;
  #notBefore = 0;
  #policyChanged = false;
  #protectionVersion = 0;
  #epoch = 0;

  constructor(private readonly ports: Ports) {
    this.#now = ports.now ?? Date.now;
    this.#detach = ports.activity.observeArchiveProtection(() => this.#readiness());
    this.#readiness();
  }

  #policy(): Policy {
    const row = this.ports.store.findSetting<{ enabled: boolean; days: number }>("service", SCOPE, KEY);
    if (!row) return { ...DEFAULTS, revision: 0n };
    const settings = row.value;
    if (typeof settings?.enabled !== "boolean" || !validDays(settings.days)) {
      return { enabled: false, days: DEFAULTS.days, revision: row.revision };
    }
    return { enabled: settings.enabled, days: settings.days, revision: row.revision };
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, batch] of this.#batches) if (batch.expiresAt <= now) this.#batches.delete(id);
  }

  state() {
    this.#prune();
    const { revision, enabled, days } = this.#policy();
    const batch = [...this.#batches].at(-1);
    return create(TaskArchiveStateSchema, { revision, settings: { enabled, days },
      ...(this.#lastCheck !== undefined && { lastCheckAtMs: BigInt(this.#lastCheck) }),
      ...(batch && { notice: { batchId: batch[0], count: batch[1].entries.size, expiresAtMs: BigInt(batch[1].expiresAt),
        remainingMs: Math.max(0, batch[1].expiresAt - this.#now()) } })
    });
  }

  /** Shared by the UI and owner-approved helper inside an authorized Store operation. */
  commitPolicy(settings: Pick<Policy, "enabled" | "days">, expectedRevision: bigint) {
    if (typeof settings.enabled !== "boolean" || !validDays(settings.days)) {
      throw new ConnectError("Invalid task archive request.", Code.InvalidArgument);
    }
    if (this.#policy().revision !== expectedRevision) throw new ConnectError("Task archive settings changed.", Code.Aborted);
    this.ports.store.setSetting("service", SCOPE, KEY, { enabled: settings.enabled, days: settings.days });
  }

  /** A replay must not reschedule the scanner or send another notification. */
  publishPolicyChange() {
    this.#epoch++;
    this.#schedule(true);
    this.ports.activity.storageSettingsChanged();
  }

  control(connection: ConnectionRecord, request: ControlTaskArchiveRequest) {
    const { action, requestId, expectedRevision } = request;
    if (!/^[a-zA-Z0-9._:-]{1,160}$/u.test(requestId) || !action.case
      || action.case === "update" && !validDays(action.value.days)
      || action.case === "reset" && !action.value
      || action.case === "undoBatchId" && !/^[a-f0-9-]{36}$/u.test(action.value)) {
      throw new ConnectError("Invalid task archive request.", Code.InvalidArgument);
    }
    const settings = action.case === "reset" ? DEFAULTS : action.case === "update"
      ? { enabled: action.value.enabled, days: action.value.days } : undefined;
    const batchId = action.case === "undoBatchId" ? action.value : undefined;
    const body = { action: action.case, settings, batchId, expectedRevision: settings && expectedRevision.toString(), generation: request.generation.toString() };
    this.#prune();
    const result = this.ports.store.runAuthorizedOperation(connection.id, connection.authKeyDigest,
      { id: requestId, kind: "control_task_archive", body }, store => {
        if (settings) {
          this.commitPolicy(settings, expectedRevision);
          return { restored: 0 };
        }
        let restored = 0;
        const batch = batchId && this.#batches.get(batchId);
        if (batch) {
          for (const [id, stamp] of batch.entries) {
            const row = store.findSession(id);
            if (!row?.descriptor.archived || row.revision !== stamp || row.descriptor.deletedAt !== undefined
              || row.descriptor.worktree || store.findPendingSessionLifecycleCleanup(id) || store.findPendingScheduleDeletionCleanupForSession(id)) continue;
            const target = store.getTarget(row.descriptor.targetId);
            if (!target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)) continue;
            store.updateSession(id, { archived: false, preserveActivityOnRestore: true }, stamp, this.#now());
            restored++;
          }
        }
        return { restored };
      });
    if (!result.replayed) {
      if (batchId) this.#batches.delete(batchId);
      if (settings) this.publishPolicyChange();
      else this.ports.activity.storageSettingsChanged();
    }
    return { state: this.state(), restored: result.value.restored };
  }

  /** A requested safe archive ignores retention age. Direct takeover and an
   * unresolved error at the end of the current branch still keep a task open. */
  #safeSkip(row: StoredSession | undefined, hostVerified = false): string | undefined {
    if (!row) return "not_found";
    const { id, archived, pinned, deletedAt } = row.descriptor;
    if (deletedAt !== undefined) return "deleted";
    if (archived) return "already_archived";
    if (pinned) return "pinned";
    const { store, activity, host, hasTerminal } = this.ports;
    const protection = activity.archiveProtection();
    if (protection.viewed.has(id)) return "viewed";
    if (protection.drafts.has(id) || store.taskArchiveGuard(id).draft) return "draft";
    if (hasTerminal(id)) return "running";
    const reason = !hostVerified && host.idleTaskArchiveBlocker(row);
    if (reason) return reason;
    if (!protection.ready || this.#closed) return "unknown";
    const tail = store.safeTaskArchiveHistory(id);
    return tail.errorTail ? "error" : tail.userEngaged ? "user_engaged" : undefined;
  }

  async archiveSafely(ids: readonly string[], assertCurrent: () => void) {
    const { store, host } = this.ports;
    const steps: Array<{ id: string; skip?: string; commit?: () => bigint | undefined }> = [];
    const idle = (task: StoredSession) => {
      assertCurrent();
      return this.#safeSkip(task, true) === undefined;
    };
    for (const id of ids) {
      assertCurrent();
      const row = store.findSession(id), skip = this.#safeSkip(row);
      if (!row || skip) { steps.push({ id, skip: skip ?? "not_found" }); continue; }
      const commit = await host.prepareIdleTaskArchive(row, idle);
      steps.push({ id, commit });
    }
    assertCurrent();
    return store.transaction(() => {
      const changed: StoredSession[] = [], skipped: { session_id: string; reason: string }[] = [];
      for (const step of steps) {
        assertCurrent();
        if (step.commit?.() !== undefined) changed.push(store.getSession(step.id));
        else skipped.push({ session_id: step.id, reason: step.skip ?? this.#safeSkip(store.findSession(step.id)) ?? "unknown" });
      }
      assertCurrent();
      return { changed, skipped };
    });
  }

  async preview(days: number | undefined, assertCurrent: () => void) {
    const policy = this.#policy();
    if (days !== undefined && !validDays(days)) throw new ConnectError("Choose 1 to 365 days.", Code.InvalidArgument);
    const epoch = this.#epoch, now = this.#now();
    let candidateCount = 0, total = 0, afterId = "";
    const protectionVersion = this.#protectionVersion;
    const protection = this.ports.activity.archiveProtection();
    const protectionReady = protection.ready;
    for (;;) {
      assertCurrent();
      if (this.#closed || epoch !== this.#epoch || this.#protectionVersion !== protectionVersion) {
        throw new ConnectError("Task archive preview changed.", Code.Aborted);
      }
      const rows = this.ports.store.listActiveTaskArchivePage(afterId);
      if (!rows.length) break;
      total += rows.length;
      for (const row of rows) {
        afterId = row.id;
        if (!policy.enabled || !protectionReady || now - row.updatedAt < DAY * Math.min(2, days ?? policy.days)) continue;
        try {
          const stored = this.ports.store.getSession(row.id);
          if (this.#eligible(stored, days ?? policy.days, now, protection) && this.ports.host.canArchiveIdleTask(stored)) candidateCount++;
        } catch { /* An unverifiable task stays active. The preview has no write effects. */ }
      }
      await yieldToUI();
    }
    if (!protectionReady) candidateCount = 0;
    return { state: this.state(), candidateCount, keptCount: total - candidateCount, protectionReady };
  }

  #eligible(row: StoredSession, days: number, now: number, protection: ReturnType<TaskActivityRegistry["archiveProtection"]>): boolean {
    const { id, updatedAt, archived, deletedAt, pinned, hidden, worktree, remoteWorkspace } = row.descriptor;
    // A live reminder protects against automatic archive only. Both paths still check for pending work.
    if (taskSnoozeDeadline(row.descriptor.snooze) > now) return false;
    if (!protection.ready || protection.viewed.has(id) || protection.drafts.has(id) || archived || deletedAt !== undefined || pinned || hidden || worktree
      || remoteWorkspace || !Number.isSafeInteger(updatedAt) || updatedAt < 0 || this.ports.hasTerminal(id)) return false;
    const guard = this.ports.store.taskArchiveGuard(id);
    if (guard.draft || guard.restoredAt !== undefined && now - guard.restoredAt < days * DAY) return false;
    const window = days > 2 && guard.partnerId && this.ports.activePartner(guard.partnerId) ? 2 : days;
    const cutoff = now - window * DAY;
    return updatedAt <= cutoff && (this.ports.store.latestSessionMessageAt(id) ?? updatedAt) <= cutoff;
  }

  #readiness(): void {
    this.#protectionVersion++;
    const ready = this.ports.activity.archiveProtection().ready;
    if (this.#closed || this.#ready === ready) return;
    this.#ready = ready;
    this.#epoch++;
    if (ready) this.#notBefore = this.#now() + 30_000;
    this.#schedule(false);
  }

  #schedule(force: boolean, retryAt = 0): void {
    clearTimeout(this.#timer);
    this.#policyChanged ||= force;
    if (!this.#ready || this.#closed || !this.#policy().enabled) return;
    const epoch = this.#epoch;
    const next = this.#policyChanged || this.#lastCheck === undefined ? 0 : this.#lastCheck + DAY;
    this.#timer = setTimeout(() => {
      const run = async () => {
        await this.#flight;
        if (this.#closed || epoch !== this.#epoch) return;
        const task = this.#scan(epoch).catch(error => this.ports.warn?.(error));
        this.#flight = task;
        await task;
        if (task === this.#flight) this.#flight = undefined;
        if (epoch === this.#epoch && !this.#closed) {
          // A failed pass must not spin on an already-due deadline.
          this.#schedule(false, this.#now() + DAY);
        }
      };
      void run().catch(error => this.ports.warn?.(error));
    }, Math.max(0, Math.max(next, this.#notBefore, retryAt) - this.#now()));
    this.#timer.unref?.();
  }

  async #scan(epoch: number): Promise<void> {
    const { store, activity, host } = this.ports;
    const policy = this.#policy();
    const current = () => !this.#closed && this.#ready && this.#epoch === epoch && policy.enabled && this.#policy().revision === policy.revision;
    const entries = new Map<string, bigint>();
    let afterId = "", writes = 0, started = this.#now();
    try {
      while (current()) {
        const rows = store.listActiveTaskArchivePage(afterId);
        if (!rows.length) { this.#lastCheck = this.#now(); this.#policyChanged = false; return; }
        for (const row of rows) {
          if (!current()) return;
          afterId = row.id;
          if (this.#now() - row.updatedAt < DAY * Math.min(policy.days, 2)) continue;
          try {
            const stored = store.findSession(row.id);
            const idle = (task: StoredSession) => current() && this.#eligible(task, policy.days, this.#now(), activity.archiveProtection());
            if (stored && idle(stored)) {
              const stamp = await host.archiveIdleTask(stored, idle);
              if (stamp !== undefined) { entries.set(row.id, stamp); writes++; }
            }
          } catch (error) { this.ports.warn?.(error); }
          if (writes >= 8 || this.#now() - started >= 16) {
            await yieldToUI(); started = this.#now(); writes = 0;
          }
        }
        await yieldToUI();
      }
    } finally {
      if (!this.#closed) {
        if (entries.size) this.#batches.set(randomUUID(), { entries, expiresAt: this.#now() + 60_000 });
        activity.storageSettingsChanged();
      }
    }
  }

  async settled(): Promise<void> { await this.#flight; }

  async close() {
    this.#closed = true; this.#epoch++;
    this.#detach(); clearTimeout(this.#timer);
    await this.#flight;
    this.#batches.clear();
  }
}

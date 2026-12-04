import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RoutineRun, RoutineState } from "@joko/core";
import { serializeJson } from "./serialization.js";
import { SensitiveDataError } from "./errors.js";
import type { OperationalStore } from "./operational-store.js";

const snapshotScope = "partner-routines";
const snapshotKey = "state.v1";
const snapshotBudget = 64 * 1024 * 1024;
const runIndex = "partner-routine-run-index";
const runSequences = "partner-routine-run-sequences";
const runHistoryScope = (routineId: string) => `partner-routine-runs:${routineId}`;
const runIdentityKey = (id: string) => `${id}.id`;
const isActiveRun = (run: RoutineRun) => run.status === "queued" || run.status === "running";

interface RoutineRunLocation {
  readonly routineId: string;
  readonly ordinal: string;
}

/** One node-owned current-v1 snapshot, with a legacy file reader for existing installations. */
export class PartnerRoutineStore {
  constructor(private readonly root: string, private readonly owner?: OperationalStore) {}

  async load(): Promise<RoutineState | null> {
    const owner = this.owner;
    const durable = owner === undefined ? undefined : this.#readSnapshot(owner);
    if (durable !== undefined) {
      if (durable.runs.every(run => isActiveRun(run) && this.findRunOwner(run.id) === run.routineId)) return durable;
      return owner!.transaction(store => this.#saveOwned(store, durable, durable));
    }
    const legacy = await this.#loadFile();
    if (owner === undefined) return legacy;
    if (legacy === null) return this.#readSnapshot(owner) ?? null;
    return owner.transaction(store => {
      const current = this.#readSnapshot(store);
      if (current !== undefined) return current;
      return this.#saveOwned(store, legacy);
    });
  }

  history(routineId: string, offset: number, limit: number): RoutineRun[] | undefined {
    return this.owner?.listSettingsPage<RoutineRun>("service", runHistoryScope(routineId), offset, limit)
      .map(row => row.value);
  }

  findRunOwner(runId: string): string | undefined {
    return this.owner?.findSetting<RoutineRunLocation>("service", runIndex, runIdentityKey(runId))?.value.routineId;
  }

  #readSnapshot(owner: OperationalStore): RoutineState | undefined {
    const saved = owner.findSetting("service", snapshotScope, snapshotKey);
    if (saved === undefined) return undefined;
    validatedSnapshot(saved.value);
    return saved.value as RoutineState;
  }

  async #loadFile(): Promise<RoutineState | null> {
    const path = join(this.root, "routines.json");
    try {
      if ((await stat(path)).size > snapshotBudget) throw new Error("Routine storage exceeds its read budget.");
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      assertState(value);
      validatedSnapshot(value);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async save(state: RoutineState): Promise<RoutineState> {
    const serialized = validatedSnapshot(state);
    if (this.owner !== undefined) {
      return this.owner.transaction(store => this.#saveOwned(store, JSON.parse(serialized) as RoutineState, this.#readSnapshot(store)));
    }
    await mkdir(this.root, { recursive: true });
    const temporary = join(this.root, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporary, join(this.root, "routines.json"));
    } finally {
      await rm(temporary, { force: true });
    }
    return state;
  }

  async commitEvent<T>(state: RoutineState | undefined, writeSchedules: (owner: OperationalStore) => T): Promise<T> {
    if (this.owner === undefined) throw new Error("Publishing a shared routine event requires its operational store.");
    const snapshot = state === undefined ? undefined : JSON.parse(validatedSnapshot(state)) as RoutineState;
    return this.owner.transaction(store => {
      const result = writeSchedules(store);
      if (snapshot !== undefined) this.#saveOwned(store, snapshot, this.#readSnapshot(store));
      return result;
    });
  }

  #saveOwned(store: OperationalStore, state: RoutineState, previous?: RoutineState): RoutineState {
    const retained = new Set(state.routines.map(routine => routine.id));
    const runs = state.runs.filter(run => retained.has(run.routineId));
    const sequences = new Map<string, number>();
    for (const run of runs) {
      const { id, routineId } = run;
      const key = runIdentityKey(id);
      let location = store.findSetting<RoutineRunLocation>("service", runIndex, key)?.value;
      if (location === undefined) {
        const sequenceKey = runIdentityKey(routineId);
        const previousSequence = sequences.get(routineId) ?? store.findSetting<number>("service", runSequences, sequenceKey)?.value ?? 0;
        const sequence = previousSequence + 1;
        if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Routine run history sequence is invalid.");
        sequences.set(routineId, sequence);
        location = { routineId, ordinal: String(sequence).padStart(16, "0") };
        store.setSetting("service", runIndex, key, location);
      }
      if (location.routineId !== routineId) throw new Error("The run request belongs to another routine");
      store.setSetting("service", runHistoryScope(routineId), location.ordinal, run);
    }
    for (const [id, sequence] of sequences) store.setSetting("service", runSequences, runIdentityKey(id), sequence);
    for (const routine of previous?.routines ?? []) {
      if (retained.has(routine.id)) continue;
      const scope = runHistoryScope(routine.id);
      for (let rows = store.listSettingsPage<RoutineRun>("service", scope, 0, 8); rows.length > 0;
        rows = store.listSettingsPage<RoutineRun>("service", scope, 0, 8)) {
        for (const row of rows) {
          store.deleteSetting("service", runIndex, runIdentityKey(row.value.id));
          store.deleteSetting("service", scope, row.key);
        }
      }
      store.deleteSetting("service", runSequences, runIdentityKey(routine.id));
    }
    const active = { ...state, runs: runs.filter(isActiveRun) };
    store.setSetting("service", snapshotScope, snapshotKey, active);
    return active;
  }
}

function validatedSnapshot(state: unknown): string {
  assertState(state);
  const raw: unknown = JSON.parse(JSON.stringify(state)); const safe = serializeJson(raw);
  if (!isDeepStrictEqual(raw, JSON.parse(safe))) throw new SensitiveDataError("Routine data must not contain credentials.");
  if (Buffer.byteLength(safe, "utf8") > snapshotBudget) throw new Error("Routine storage exceeds its write budget.");
  return safe;
}

function assertState(value: unknown): asserts value is RoutineState {
  const state = record(value);
  if (state.version !== 1 || !Array.isArray(state.routines) || !Array.isArray(state.runs)
    || !Array.isArray(state.pausedPartnerIds) || state.pausedPartnerIds.some(id => !identity(id))
    || !Array.isArray(state.retiredRoutineIds) || state.retiredRoutineIds.some(id => !identity(id))) invalid();
  timestamps(state.receipts); timestamps(state.next);
  const ids = new Set<string>();
  for (const raw of state.routines) {
    const routine = record(raw);
    if (!identity(routine.id) || ids.has(routine.id) || !identity(routine.partnerId)
      || !positive(routine.revision) || !time(routine.createdAt) || !time(routine.updatedAt)
      || typeof routine.name !== "string" || !routine.name.trim() || routine.name.length > 200
      || typeof routine.prompt !== "string" || !routine.prompt.trim() || routine.prompt.length > 100_000
      || typeof routine.enabled !== "boolean" || typeof routine.silentWhenIdle !== "boolean"
      || !Array.isArray(routine.triggers) || routine.triggers.length > 32
      || routine.enabled && routine.triggers.length === 0) invalid();
    ids.add(routine.id);
    if (routine.sessionMode !== undefined && routine.sessionMode !== "persistent" && routine.sessionMode !== "fresh") invalid();
    if (routine.modelOverride !== undefined && routine.modelOverride !== null) {
      const model = record(routine.modelOverride);
      if (!text(model.backendId, 256) || !text(model.providerId, 256) || !text(model.modelId, 256)
        || model.effort !== undefined && !text(model.effort, 128)
        || typeof model.fastMode !== "boolean" && model.fastMode !== "ultrafast") invalid();
    }
    if (routine.builtin !== undefined && routine.builtin !== "follow-up" && routine.builtin !== "todo-check" && routine.builtin !== "nightly-learning"
      || routine.builtinVersion !== undefined && (routine.builtin === undefined || !positive(routine.builtinVersion))) invalid();
    if (routine.preRunHook !== undefined) {
      const hook = record(routine.preRunHook);
      if (typeof hook.command !== "string" || !hook.command.trim() || hook.command.length > 32_000
        || hook.timeoutMs !== undefined && !positive(hook.timeoutMs)) invalid();
    }
    const triggerIds = new Set<string>();
    for (const rawTrigger of routine.triggers) {
      const trigger = record(rawTrigger);
      if (!identity(trigger.id) || triggerIds.has(trigger.id)) invalid();
      triggerIds.add(trigger.id);
      if (trigger.kind === "cron") {
        if (!text(trigger.expression, 128) || !text(trigger.timezone, 128)) invalid();
      } else if (trigger.kind === "interval") {
        if (!positive(trigger.intervalMs) || Number(trigger.intervalMs) < 60_000
          || trigger.anchorMs !== undefined && !time(trigger.anchorMs)) invalid();
      } else if (trigger.kind === "once") {
        if (!time(trigger.at)) invalid();
      } else if (trigger.kind === "event") {
        if (!text(trigger.sourceId, 200) || !text(trigger.eventType, 200) || !Array.isArray(trigger.filters)
          || trigger.filters.length > 16) invalid();
        for (const rawFilter of trigger.filters) {
          const filter = record(rawFilter);
          if (!text(filter.field, 128) || !text(filter.value, 2000)
            || !["equals", "contains", "not-equals"].includes(String(filter.operator))) invalid();
        }
      } else invalid();
    }
  }
  const runIds = new Set<string>();
  for (const raw of state.runs) {
    const run = record(raw);
    if (!identity(run.id) || runIds.has(run.id) || !identity(run.routineId) || !positive(run.revision)
      || !time(run.createdAt) || run.finishedAt !== undefined && !time(run.finishedAt)
      || !["queued", "running", "success", "failed", "interrupted", "cancelled", "skipped"].includes(String(run.status))
      || !Array.isArray(run.triggerIds) || run.triggerIds.some(id => !identity(id))
      || !Array.isArray(run.events) || run.events.length > 100) invalid();
    runIds.add(run.id);
    for (const rawEvent of run.events) {
      const item = record(rawEvent); const event = record(item.event); const data = record(event.data);
      if (!text(item.sourceId, 200) || !text(event.id, 256) || !text(event.type, 200) || !time(event.occurredAt)
        || event.subject !== undefined && !text(event.subject, 1000)
        || event.originRoutineId !== undefined && !identity(event.originRoutineId)
        || Object.keys(data).length > 64 || JSON.stringify(data).length > 32_000
        || Object.entries(data).some(([key, field]) => !text(key, 128)
          || !(typeof field === "string" && field.length <= 8000 || typeof field === "boolean"
            || typeof field === "number" && Number.isFinite(field)))) invalid();
    }
    for (const key of ["error", "resultText", "scheduleRunId", "sessionId"]) if (run[key] !== undefined && typeof run[key] !== "string") invalid();
  }
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function timestamps(value: unknown): void { if (Object.values(record(value)).some(timestamp => !time(timestamp))) invalid(); }
function text(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0"); }
function identity(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value); }
function time(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function positive(value: unknown): value is number { return time(value) && value > 0; }
function invalid(): never { throw new Error("Routine storage is not the current v1 shape. Rebuild incompatible development data explicitly."); }

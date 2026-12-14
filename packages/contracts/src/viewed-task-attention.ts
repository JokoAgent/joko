import { create, equals } from "@bufbuild/protobuf";
import { EntityKind } from "./gen/joko/v1/common_pb.js";
import { OperationMutationSchema, OperationState, SessionAttentionAcknowledgementIntent, type Operation } from "./gen/joko/v1/operation_pb.js";

export interface ViewedTaskAttention {
  readonly operationId: string;
  readonly sessionId: string;
  readonly backendId: string;
  readonly targetId: string;
  readonly runtimeGeneration: string;
  readonly serviceGeneration: string;
  readonly requireOrdinaryTask?: true;
  readonly cursor: { readonly generation: string; readonly sequence: string; readonly opaqueToken: string };
  readonly state: "queued" | "issued" | "accepted";
}

const prefix = "joko.viewed-task-attention.v1:";
const id = (value: unknown): value is string => typeof value === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/u.test(value);
const counter = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value) && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
const maximumEntries = 200;

export const viewedTaskAttentionProfilePrefix = (profileId: string) => `${prefix}[${JSON.stringify(profileId)},`;

function valid(value: unknown): value is ViewedTaskAttention {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ViewedTaskAttention>;
  return typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && id(row.sessionId) && id(row.backendId) && id(row.targetId)
    && counter(row.runtimeGeneration) && row.runtimeGeneration !== "0" && counter(row.serviceGeneration)
    && (row.requireOrdinaryTask === undefined || row.requireOrdinaryTask === true)
    && counter(row.cursor?.sequence) && row.cursor?.sequence !== "0" && counter(row.cursor?.generation)
    && typeof row.cursor?.opaqueToken === "string" && /^[a-z0-9_-]{1,256}$/iu.test(row.cursor.opaqueToken)
    && (row.state === "queued" || row.state === "issued" || row.state === "accepted");
}

export function viewedTaskAttentionMutation(row: ViewedTaskAttention) {
  return create(OperationMutationSchema, { payload: { case: "acknowledgeSessionAttention", value: {
    sessionId: row.sessionId, intent: SessionAttentionAcknowledgementIntent.VIEWED,
    requireOrdinaryTask: row.requireOrdinaryTask === true,
    throughCursor: { generation: BigInt(row.cursor.generation), sequence: BigInt(row.cursor.sequence), opaqueToken: row.cursor.opaqueToken }
  } }, preconditions: [{ entity: { kind: EntityKind.SESSION, id: row.sessionId }, expectedGeneration: BigInt(row.runtimeGeneration) }] });
}

export function viewedTaskAttentionReceipt(row: ViewedTaskAttention, connectionId: string, operation?: Operation): "accepted" | "rejected" | "pending" {
  if (operation?.operationId !== row.operationId || operation.connectionId !== connectionId || !operation.mutation
    || !equals(OperationMutationSchema, operation.mutation, viewedTaskAttentionMutation(row))) return "pending";
  if (operation.state === OperationState.SUCCEEDED) {
    const result = operation.result?.payload;
    const readThrough = result?.case === "sessionAttention" ? result.value.readThroughCursor : undefined;
    return readThrough?.generation === BigInt(row.cursor.generation) && readThrough.sequence >= BigInt(row.cursor.sequence)
      ? "accepted" : "pending";
  }
  return [OperationState.CANCELLED, OperationState.CONFLICT, OperationState.FAILED].includes(operation.state) ? "rejected" : "pending";
}

type Driver = { getItem(key: string): string | null | Promise<string | null>; setItem(key: string, value: string): void | Promise<void> };
type Lock = (key: string, action: () => Promise<void>) => Promise<void>;

export class ViewedTaskAttentionJournal {
  readonly key: string;

  constructor(private readonly driver: Driver, owner: readonly string[], private readonly lock: Lock) {
    this.key = prefix + JSON.stringify(owner);
  }

  async list(): Promise<ViewedTaskAttention[]> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 1_000_000) throw new Error("The saved task attention journal is too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumEntries || !rows.every(valid)
      || new Set(rows.map(row => row.sessionId)).size !== rows.length) throw new Error("The saved task attention journal is invalid.");
    return rows;
  }

  async queue(row: ViewedTaskAttention): Promise<boolean> {
    if (!valid(row) || row.state !== "queued") throw new Error("The original viewed task is unavailable.");
    return this.update(rows => {
      const current = rows.find(candidate => candidate.sessionId === row.sessionId);
      if (current && BigInt(current.serviceGeneration) > BigInt(row.serviceGeneration)) return;
      if (current && current.backendId === row.backendId && current.targetId === row.targetId
        && current.serviceGeneration === row.serviceGeneration) {
        if (BigInt(current.runtimeGeneration) > BigInt(row.runtimeGeneration)) return;
        if (current.runtimeGeneration === row.runtimeGeneration && (BigInt(current.cursor.generation) > BigInt(row.cursor.generation)
          || current.cursor.generation === row.cursor.generation && BigInt(current.cursor.sequence) >= BigInt(row.cursor.sequence))) return;
      }
      const next = rows.filter(candidate => candidate.sessionId !== row.sessionId);
      if (next.length >= maximumEntries) {
        const accepted = next.findIndex(candidate => candidate.state === "accepted");
        if (accepted < 0) throw new Error("The task attention journal is full.");
        next.splice(accepted, 1);
      }
      return [...next, row];
    });
  }

  change(row: ViewedTaskAttention, state: "issued" | "accepted" | "remove"): Promise<boolean> {
    return this.update(rows => {
      const current = rows.find(candidate => candidate.sessionId === row.sessionId);
      if (current?.operationId !== row.operationId || current.state !== row.state) return;
      if (state === "remove") return rows.filter(candidate => candidate !== current);
      return rows.map(candidate => candidate === current ? { ...current, state } : candidate);
    });
  }

  private async update(change: (rows: ViewedTaskAttention[]) => ViewedTaskAttention[] | undefined): Promise<boolean> {
    let updated = false;
    await this.lock(this.key, async () => {
      const next = change(await this.list());
      if (!next) return;
      await this.driver.setItem(this.key, JSON.stringify(next));
      updated = true;
    });
    return updated;
  }
}

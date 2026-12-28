import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { TaskActivityService, type DatabaseWarningState } from "@joko/contracts";

export interface DatabaseWarningPolicy { readonly thresholdGiB: number; readonly disabled: boolean }
export interface DatabaseWarningSnapshot extends DatabaseWarningPolicy {
  readonly revision: bigint;
  readonly bytes?: bigint;
}
export interface DatabaseWarningPort {
  measure(generation: bigint, signal: AbortSignal): Promise<DatabaseWarningSnapshot>;
  control(generation: bigint, expectedRevision: bigint, requestId: string, patch?: Partial<DatabaseWarningPolicy>):
    Promise<{ state: DatabaseWarningSnapshot; committedRevision: bigint; replayed: boolean }>;
}

export function databaseWarningSnapshot(state?: DatabaseWarningState): DatabaseWarningSnapshot | undefined {
  const values = state?.settings;
  if (!state || !values || typeof values.disabled !== "boolean" || values.thresholdGib === undefined
    || !Number.isFinite(values.thresholdGib) || values.thresholdGib < 1 || values.thresholdGib > 1024
    || state.revision < 0n || (state.databaseBytes !== undefined && state.databaseBytes < 0n)) return;
  return { thresholdGiB: values.thresholdGib, disabled: values.disabled, revision: state.revision, bytes: state.databaseBytes };
}

export function databaseWarningPort(transport: Transport, ownerSignal: AbortSignal, current: () => void): DatabaseWarningPort {
  const client = createClient(TaskActivityService, transport);
  const check = () => { ownerSignal.throwIfAborted(); current(); };
  return {
    async measure(generation, signal) {
      check(); signal.throwIfAborted();
      const result = await client.measureDatabaseWarning({ generation }, { signal: AbortSignal.any([ownerSignal, signal]) });
      check(); signal.throwIfAborted();
      const state = databaseWarningSnapshot(result.state);
      if (!state) throw new Error("Database warning settings unavailable.");
      return state;
    },
    async control(generation, expectedRevision, requestId, patch) {
      const action = patch === undefined ? { case: "reset" as const, value: true } :
        { case: "update" as const, value: { thresholdGib: patch.thresholdGiB, disabled: patch.disabled } };
      const send = async () => {
        check();
        return client.controlDatabaseWarning({ generation, expectedRevision, requestId, action }, { signal: ownerSignal });
      };
      // Retry an interrupted reply once, under the same connection and receipt.
      const result = await send().catch(error => {
        if (error instanceof ConnectError && error.code === Code.Unavailable) return send();
        throw error;
      });
      check();
      const state = databaseWarningSnapshot(result.state);
      if (!state || result.committedRevision <= expectedRevision || result.committedRevision > state.revision
        || result.committedRevision === state.revision && (
          (patch === undefined || patch.disabled !== undefined) && state.disabled !== (patch?.disabled ?? false)
          || (patch === undefined || patch.thresholdGiB !== undefined) && state.thresholdGiB !== (patch?.thresholdGiB ?? 10))) {
        throw new Error("Database warning change not confirmed.");
      }
      return { state, committedRevision: result.committedRevision, replayed: result.replayed };
    }
  };
}

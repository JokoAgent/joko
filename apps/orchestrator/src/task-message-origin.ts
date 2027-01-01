import { readTaskMessageSource } from "@joko/contracts";
import type { TaskMessageOrigin } from "@joko/core";
import { StoreError, type OperationalStore } from "@joko/store";

export function readTaskMessageOrigin(value: unknown): TaskMessageOrigin | undefined {
  if (value === undefined) return undefined;
  const source = readTaskMessageSource(value);
  if (!source) throw new StoreError("Task message provenance is invalid.");
  return source;
}

/** Pending and accepted messages share the sender recorded at admission. */
export function taskServiceInputOrigin(store: OperationalStore, sessionId: string, operationId: string): TaskMessageOrigin | undefined {
  const operation = store.findOperation(operationId);
  if (operation?.kind !== "service_send_input" || !operation.body || typeof operation.body !== "object" || Array.isArray(operation.body)) return undefined;
  const body = operation.body as Record<string, unknown>;
  if (body["source"] !== "system" || body["sessionId"] !== sessionId) return undefined;
  const origin = readTaskMessageOrigin(body["taskMessageOrigin"]);
  if (origin && (origin.groupReply ? body["originSessionId"] !== undefined || !/^group-reply-[a-f0-9]{64}$/u.test(operationId)
    : origin.senderDeviceId ? body["originSessionId"] !== undefined || !/^peer-message-[a-f0-9]{64}$/u.test(operationId)
    : origin.senderSessionId !== body["originSessionId"])) throw new StoreError("The task message source changed.");
  return origin;
}

import { createHash, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { DeviceKind, OperationMutationSchema, OperationState, PermissionMode,
  PhoneDiagnosticDecision, PhoneDiagnosticsService, RunState, TaskActivityService,
  encodeMobileDiagnosticJournal } from "@joko/contracts";
import { expect, it } from "vitest";

import { waitFor, type PairedClient } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it.each(["android", "ios"] as const)("asks the original phone viewing the task and admits one redacted attachment only after its consent (%s)", { timeout: 120_000 }, async platform => {
  const toolName = "mcp__joko_session_helper__call_tool";
  const purpose = "Find the cause of the last connection stall.";
  const purposes: string[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, providerResponder: ({ request }) => {
    const requested = purposes.shift();
    if (!requested) return { kind: "text", text: "Ready." };
    const tools = request.body["tools"] as readonly { function?: { name?: string } }[] | undefined;
    expect(tools?.some(definition => definition.function?.name === toolName)).toBe(true);
    return { kind: "tool", name: toolName, callId: `diagnostics-${randomUUID()}`,
      arguments: { name: "request_phone_diagnostic_logs", args: { purpose: requested } } };
  } });
  const streams: AbortController[] = [];
  try {
    const otherPlatform = platform === "android" ? "ios" : "android";
    const phone = await fixture.pair("Original diagnostics phone", DeviceKind.MOBILE, platform);
    const other = await fixture.pair("Other diagnostics phone", DeviceKind.MOBILE, otherPlatform);
    const task = sessionIdFrom(await submit(phone.clients.operation, phone.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Original diagnostics task",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const { store, connections } = fixture.application;
    const start = () => ({ sessionId: task, sessionGeneration: BigInt(store.getSession(task).descriptor.binding.generation) });
    const transport = (paired: PairedClient) => createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
    const api = createClient(PhoneDiagnosticsService, transport(phone));
    const bystander = createClient(PhoneDiagnosticsService, transport(other));
    const watch = async (paired: PairedClient, sessions: string[]) => {
      const abort = new AbortController();
      streams.push(abort);
      const iterator = createClient(TaskActivityService, transport(paired)).watchTaskActivity({ viewedSessionIds: sessions },
        { signal: abort.signal })[Symbol.asyncIterator]();
      expect((await iterator.next()).done).toBe(false);
      return () => { abort.abort(); void iterator.return?.().catch(() => undefined); };
    };
    const send = async (label: string, requested = [purpose]) => {
      purposes.push(...requested);
      const run = queueRunIdFrom(await submit(phone.clients.operation, phone.connectionId,
        sendInputMutation(task, start().sessionGeneration, label)));
      await waitFor(() => phone.clients.run.getRun({ runId: run }), value => value.run?.state === RunState.SUCCEEDED,
        "the original Pi tool turn", 25_000);
      expect(purposes).toEqual([]);
      return run;
    };
    await watch(other, [task]);
    const closeList = await watch(phone, []);
    await send("Request logs while my task list is open.");
    expect((await api.getPhoneDiagnosticRequest(start())).request).toBeUndefined();
    closeList();
    const closeTask = await watch(phone, [task]);
    await send("Request logs from my original phone while I view this task.");
    const opened = await api.getPhoneDiagnosticRequest(start());
    const pending = opened.request;
    expect(pending).toMatchObject({ ...start(), purpose, revision: 1n, supportsHoldInterruption: platform === "ios" });
    if (!pending) throw new Error("The original phone did not receive its diagnostic request.");
    expect((await bystander.getPhoneDiagnosticRequest(start())).request).toBeUndefined();
    const now = Date.now();
    const journal = (source: "android" | "ios") => encodeMobileDiagnosticJournal({ appVersion: "0.1.0", platform: source },
      [{ at: now - 1, name: "js.stall", fields: { elapsedMs: 1_234 } },
        ...(source === "ios" ? [{ at: now, name: "hold.interrupted" as const, fields: {
          source: "audioInterruption", tapMode: false, targetInWindow: true, nativeElapsedMs: 100, touchElapsedMs: 404, audioReason: 1
        } }, { at: now, name: "hold.interrupted" as const, fields: {
          source: "touchCancelled", tapMode: false, targetInWindow: true, nativeElapsedMs: 234, touchElapsedMs: 538, resumed: true,
          touchX: 47, touchY: 820, touchTravel: 13, touchRadius: 12, touchCount: 2, windowWidth: 430, windowHeight: 932
        } }] : [])], now);
    const bytes = journal(platform);
    if (platform === "ios") expect(JSON.parse(new TextDecoder().decode(bytes)).events[2].fields).toMatchObject({
      source: "touchCancelled", resumed: true, touchTravel: 13, touchCount: 2
    });
    const approve = { ...start(), requestId: pending.requestId, expectedRevision: pending.revision,
      decision: PhoneDiagnosticDecision.SHARE, diagnosticsJson: bytes };
    await expect(bystander.resolvePhoneDiagnosticRequest(approve)).rejects.toMatchObject({ code: Code.NotFound });
    await expect(api.resolvePhoneDiagnosticRequest({ ...approve, expectedRevision: 2n })).rejects.toMatchObject({ code: Code.NotFound });
    await expect(api.resolvePhoneDiagnosticRequest({ ...approve, diagnosticsJson: journal(otherPlatform) }))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(api.resolvePhoneDiagnosticRequest({ ...approve, diagnosticsJson: new TextEncoder().encode('{"private":"not a journal"}') }))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(store.listRuns({ sessionId: task })).toHaveLength(2);
    closeTask();
    await waitFor(async () => connections.taskActivity.hasConnectionTaskView(task, store.getConnection(phone.connectionId)), value => !value,
      "the original phone leaving its task");
    await expect(api.resolvePhoneDiagnosticRequest(approve)).rejects.toMatchObject({ code: Code.NotFound });
    await watch(phone, [task]);
    const [receipt, duplicate] = await Promise.all([api.resolvePhoneDiagnosticRequest(approve), api.resolvePhoneDiagnosticRequest(approve)]);
    expect(receipt).toEqual(duplicate);
    expect(receipt.queueItemId).toBeTruthy();
    const queued = store.getQueueItem(receipt.queueItemId!);
    expect(store.getOperation(queued.operationId).connectionId).toBe(phone.connectionId);
    expect(queued.body.files).toHaveLength(1);
    const blob = queued.body.files[0]!.blob;
    const artifact = await fixture.application.artifacts.get(blob.id);
    expect(artifact).toMatchObject({ fileName: "joko-mobile-diagnostics.json", mimeType: "application/json",
      sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(store.listRuns({ sessionId: task })).toHaveLength(3);
    expect((await api.getPhoneDiagnosticRequest(start())).request).toBeUndefined();
    await waitFor(() => phone.clients.run.getRun({ runId: queued.runId }), value => value.run?.state === RunState.SUCCEEDED,
      "the accepted user attachment", 25_000);
    const revised = "Check why the app stopped responding after reconnecting.";
    await send("Ask again on my next ordinary input.", [purpose, revised, revised]);
    const next = (await api.getPhoneDiagnosticRequest(start())).request!;
    expect(next.requestId).not.toBe(pending.requestId);
    expect(next).toMatchObject({ ...start(), purpose: revised, revision: 2n });
    await expect(api.resolvePhoneDiagnosticRequest({ ...approve, requestId: next.requestId, expectedRevision: 1n }))
      .rejects.toMatchObject({ code: Code.NotFound });
    expect((await api.getPhoneDiagnosticRequest(start())).request).toEqual(next);
    const declined = await api.resolvePhoneDiagnosticRequest({ ...start(), requestId: next.requestId, expectedRevision: next.revision,
      decision: PhoneDiagnosticDecision.DECLINE });
    expect(declined).toMatchObject({ requestId: next.requestId, revision: next.revision, decision: PhoneDiagnosticDecision.DECLINE });
    expect(declined.queueItemId).toBeUndefined();
    expect(store.listRuns({ sessionId: task })).toHaveLength(4);
    await send("Ask again before revoking this phone.");
    const retired = (await api.getPhoneDiagnosticRequest(start())).request!;
    const revoked = await submit(other.clients.operation, other.connectionId, create(OperationMutationSchema, {
      payload: { case: "revokeDevice", value: { deviceId: phone.deviceId, reason: "Retire the original diagnostics fixture phone" } }
    }));
    expect(revoked.state).toBe(OperationState.SUCCEEDED);
    await expect(api.resolvePhoneDiagnosticRequest({ ...approve, requestId: retired.requestId, expectedRevision: retired.revision }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(store.listRuns({ sessionId: task })).toHaveLength(5);
  } finally {
    for (const stream of streams) stream.abort();
    await fixture.close();
  }
});

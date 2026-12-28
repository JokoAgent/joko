import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
  BlobDisposition,
  CollaborationDispatchStatus,
  CollaborationGoalStatus,
  CollaborationSettingsPatchSchema,
  CollaborationWorkerStatus,
  InputPartSchema,
  OperationMutationSchema,
  OperationState,
  PermissionMode,
  QueueItemState,
  SetWorkspaceTrustMutationSchema,
  UpdateCollaborationSettingsMutationSchema,
  type CollaborationGoalTree,
  type CollaborationQueueEntry,
  type CollaborationWorker
} from "@joko/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { createSessionMutation, pauseQueueMutation, queueRunIdFrom, resolvePermissionMutation, resumeQueueMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  RealPiSystemFixture
} from "./real-pi-fixture.js";
import { waitFor } from "./fixture.js";

describe("Collaboration Goal production chain", () => {
  let fixture: RealPiSystemFixture | undefined;

  afterEach(async () => {
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
  });

  it("uses the installed native Worker's report receipts to edit, merge and withdraw before the Lead receives its result", { timeout: 150_000 }, async () => {
    const assignment = "Consolidate the local verification results.";
    const prefix = "mcp__joko_collaboration__";
    const calls = ["send_to_lead", "update_queued_report", "send_to_lead", "merge_queued_reports", "send_to_lead", "cancel_queued_report"];
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
      const history = messages.map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
      const workerId = /Your worker_id is [^a-z0-9]*(worker:[0-9a-f-]+)/u.exec(history)?.[1];
      if (!workerId || !history.includes(assignment)) return { kind: "text", text: "Received the verification result." };
      const results = messages.filter(message => message.role === "tool");
      const next = results.length, action = calls[next];
      if (!action) return { kind: "text", text: "Reports sent." };
      const idFrom = (index: number) => /\bqueue-[0-9a-f]{24}\b/u.exec(JSON.stringify(results[index]?.content))?.[0] ?? "missing-receipt";
      const args = next === 1 ? { queued_message_id: idFrom(0), message: "Corrected finding" }
        : next === 3 ? { queued_message_ids: [idFrom(0), idFrom(2)], message: "Consolidated findings" }
        : next === 5 ? { queued_message_id: idFrom(4) } : { message: ["First finding", "", "Second finding", "", "Duplicate finding"][next]!,
          ...(next === 0 && { delivery: "steer" }) };
      return { kind: "tool", name: prefix + action, callId: "local-report-" + next, arguments: { worker_id: workerId, ...args } };
    } });
    const real = fixture, store = real.application.store;
    const paired = await real.pair("Native local Worker reports");
    const trust = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId: "workspace-real-pi", trusted: true } }
    }));
    expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
    const leadSessionId = sessionIdFrom(await submit(paired.clients.operation, paired.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Report owner", providerId: REAL_PI_PROVIDER_ID,
      modelId: REAL_PI_MODEL_ID, effortId: "off", permissionMode: PermissionMode.AUTO
    })));
    const lead = (await paired.clients.session.getSession({ sessionId: leadSessionId })).session!;
    const goal = (await paired.clients.collaboration.createCollaborationGoal({ operationId: randomUUID(), leadSessionId,
      expectedSessionGeneration: lead.nativeBinding!.runtimeGeneration, title: "Verify reports", objective: "Verify local report delivery." })).tree!;
    const control = () => paired.clients.queue.getQueueControl({ sessionId: leadSessionId }).then(response => response.queueControl!);
    expect((await submit(paired.clients.operation, paired.connectionId, pauseQueueMutation(await control()))).state).toBe(OperationState.SUCCEEDED);
    const worker = (await createWorker(paired, goal, "Verifier", "review", assignment)).worker!;
    const workerSessionId = required(worker.sessionId, "native Worker Session");
    await waitFor(async () => {
      const approval = store.listInteractions({ sessionId: workerSessionId, status: "open" })[0];
      if (approval) {
        expect(approval.payload).toMatchObject({ kind: "permission", toolName: expect.stringMatching(/^mcp__joko_collaboration__/u) });
        const approved = await submit(paired.clients.operation, paired.connectionId, resolvePermissionMutation({
          connectionId: paired.connectionId, interactionId: approval.id, generation: BigInt(approval.generation)
        }));
        expect(approved.state, approved.error?.message).toBe(OperationState.SUCCEEDED);
      }
      const results = store.listEvents({ sessionId: workerSessionId, order: "asc", limit: 500 })
        .flatMap(event => event.payload.type === "tool_result" && event.payload.callId.startsWith("local-report-") ? [event.payload] : []);
      for (const result of results) expect(result.isError, result.output).toBe(false);
      return results.map(result => result.callId);
    }, receipts => receipts.length === calls.length, "all six native report receipts", 90_000);
    expect(JSON.stringify(real.providerRequests[0]?.body["tools"])).toContain(prefix + "merge_queued_reports");
    const queue = store.listQueueItems({ sessionId: leadSessionId });
    const survivor = queue.find(item => item.state === "accepted")!;
    expect(survivor.disposition).toBe("prompt");
    expect(queue).toHaveLength(3);
    expect(queue.filter(item => item.state === "cancelled")).toHaveLength(2);
    expect(survivor.body.text).toBe("[From Verifier]\nConsolidated findings");
    expect((await submit(paired.clients.operation, paired.connectionId, resumeQueueMutation(await control()))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => store.getQueueItem(survivor.id).state, state => state === "completed", "the Lead to accept the final Worker report");
    expect(real.providerRequests.some(request => JSON.stringify(request.body["messages"]).includes("[From Verifier]\\nConsolidated findings"))).toBe(true);
  });

  it("uses the installed native Worker's explicit steer only in the original running Lead turn", { timeout: 150_000 }, async () => {
    let finish!: () => void, holding = false;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    async function* foregroundText() {
      holding = true;
      yield "Reviewing. ";
      await gate;
    }
    const prompt = "Review the original foreground input.", finding = "Checked the foreground result.";
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
      const history = JSON.stringify(messages);
      const workerId = /Your worker_id is [^a-z0-9]*(worker:[0-9a-f-]+)/u.exec(history)?.[1];
      if (workerId && !messages.some(message => message.role === "tool")) return { kind: "tool", name: "mcp__joko_collaboration__send_to_lead",
        callId: "native-report-steer", arguments: { worker_id: workerId, message: finding, delivery: "steer" } };
      if (!workerId && !holding && history.includes(prompt)) {
        return { kind: "text", text: "Foreground response.", textDeltas: foregroundText() };
      }
      return { kind: "text", text: "Received the verification." };
    } });
    const real = fixture, store = real.application.store;
    try {
      const paired = await real.pair("Worker report delivery");
      expect((await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId: "workspace-real-pi", trusted: true } }
      }))).state).toBe(OperationState.SUCCEEDED);
      const sessionId = sessionIdFrom(await submit(paired.clients.operation, paired.connectionId, createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", displayName: "Report Lead", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
        effortId: "off", permissionMode: PermissionMode.AUTO
      })));
      const lead = (await paired.clients.session.getSession({ sessionId })).session!;
      const generation = lead.nativeBinding!.runtimeGeneration;
      const tree = (await paired.clients.collaboration.createCollaborationGoal({ operationId: "steer-report-goal", leadSessionId: sessionId,
        expectedSessionGeneration: generation, title: "Verify the original turn", objective: "Check same-turn report delivery." })).tree!;
      expect((await submit(paired.clients.operation, paired.connectionId, sendInputMutation(sessionId, generation, prompt))).state).toBe(OperationState.SUCCEEDED);
      const original = await waitFor(async () => store.listQueueItems({ sessionId })[0]!, item => holding && item?.state === "backend_accepted", "the Lead's original streaming Pi turn");
      const worker = (await createWorker(paired, tree, "Reporter", "review", "Send the checked result into the current Lead turn.")).worker!;
      const workerSession = required(worker.sessionId, "Worker Session");
      const delivered = await waitFor(async () => {
        const approval = store.listInteractions({ sessionId: workerSession, status: "open" })[0];
        if (approval) {
          expect(approval.payload).toMatchObject({ kind: "permission", toolName: expect.stringContaining("send_to_lead") });
          expect((await submit(paired.clients.operation, paired.connectionId, resolvePermissionMutation({
            connectionId: paired.connectionId, interactionId: approval.id, generation: BigInt(approval.generation)
          }))).state).toBe(OperationState.SUCCEEDED);
        }
        return store.listQueueItems({ sessionId }).find(item => item.body.text.includes(finding));
      }, item => item !== undefined && ["backend_accepted", "completed", "failed", "dispatch_unknown"].includes(item.state), "native receipt for the same-turn report", 50_000);
      expect(delivered).toMatchObject({ backendAcceptedAt: expect.any(Number), disposition: "steer", body: { nativeSteerTarget: {
        queueItemId: original.id, attemptId: original.attemptId, runId: original.runId, workerReport: true
      } } });
      expect(store.getQueueItem(original.id).state).toBe("backend_accepted");
      const toolReceipt = await waitFor(async () => store.listEvents({ sessionId: workerSession, limit: 500 })
        .flatMap(event => event.payload.type === "tool_result" && event.payload.callId === "native-report-steer" ? [event.payload] : [])[0],
        value => value !== undefined, "the native Worker's original tool receipt");
      expect(toolReceipt?.isError, toolReceipt?.output).toBe(false);
      expect(toolReceipt!.output).toContain(delivered!.id);
      expect(toolReceipt!.output).toContain("steered");
      finish();
      await waitFor(async () => store.getQueueItem(delivered!.id), row => row.state === "completed", "the Lead to settle its native steer");
      expect(store.listQueueItems({ sessionId })).toHaveLength(2);
      await waitFor(async () => real.providerRequests.some(request => JSON.stringify(request.body["messages"]).includes("[From Reporter]\\n" + finding)),
        Boolean, "the native model to receive the original same-turn report");
    } finally { finish(); }
  });

  it("uses the installed native Lead to correct the Worker's original assignment and retain a later message while paused", { timeout: 150_000 }, async () => {
    let release!: () => void, holding = false, workerId = "", selectedQueueId = "";
    const gate = new Promise<void>(resolve => { release = resolve; });
    const initial = "Inspect the first draft.", correction = "Check the revised draft instead.", later = "Verify the final paragraph.";
    async function* workerOutput() { holding = true; yield "Reading the draft. "; await gate; }
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
      if (JSON.stringify(messages).includes("Your worker_id is")) {
        if (!holding && JSON.stringify(messages).includes(initial)) return { kind: "text", text: "Draft reviewed.", textDeltas: workerOutput() };
      } else if (messages.at(-1)?.role === "user" && workerId) {
        const last = JSON.stringify(messages.at(-1)?.content);
        if (last.includes("Try the paused original.") || last.includes("Deliver the selected original.")) {
          return { kind: "tool", name: "mcp__joko_collaboration__call_tool", callId: last.includes("paused original") ? "lead-select-paused" : "lead-select-live",
            arguments: { name: "steer_queued_message", args: { worker_id: workerId, queued_message_id: selectedQueueId } } };
        }
        if (last.includes("Inspect the waiting work.") || last.includes("Move the selected work.")) {
          const inspect = last.includes("Inspect the waiting work.");
          return { kind: "tool", name: "mcp__joko_collaboration__call_tool", callId: inspect ? "lead-inspect" : "lead-move",
            arguments: { name: inspect ? "get_worker_queue_status" : "move_queued_message",
              args: inspect ? { worker_id: workerId } : { worker_id: workerId, queued_message_id: selectedQueueId, position: 10 } } };
        }
        const message = last.includes("Send the correction.") ? correction : last.includes("Send the paused note.") ? later : undefined;
        if (message) return { kind: "tool", name: "mcp__joko_collaboration__call_tool", callId: message === correction ? "lead-correction" : "lead-paused",
          arguments: { name: "send_to_worker", args: { worker_id: workerId, message, delivery: "steer" } } };
      }
      return { kind: "text", text: "Review recorded." };
    } });
    const real = fixture, store = real.application.store;
    try {
      const paired = await real.pair("Native Lead assignments");
      const send = (mutation: Parameters<typeof submit>[2]) => submit(paired.clients.operation, paired.connectionId, mutation);
      expect((await send(create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId: "workspace-real-pi", trusted: true } }
      }))).state).toBe(OperationState.SUCCEEDED);
      const leadId = sessionIdFrom(await send(createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", displayName: "Draft Lead",
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off", permissionMode: PermissionMode.AUTO })));
      const generation = (await paired.clients.session.getSession({ sessionId: leadId })).session!.nativeBinding!.runtimeGeneration;
      const tree = (await paired.clients.collaboration.createCollaborationGoal({ operationId: "native-correction-goal", leadSessionId: leadId,
        expectedSessionGeneration: generation, title: "Verify drafts", objective: "Review the original assignment." })).tree!;
      const worker = (await createWorker(paired, tree, "Reviewer", "review", initial)).worker!;
      workerId = worker.workerId;
      const sessionId = worker.sessionId!, attempt = await waitFor(async () => store.listQueueItems({ sessionId })[0]!,
        item => holding && item?.state === "backend_accepted", "the original Worker's streaming Pi turn");
      const control = () => paired.clients.queue.getQueueControl({ sessionId }).then(response => response.queueControl!);
      const receipt = (callId: string) => waitFor(async () => {
        const approval = store.listInteractions({ sessionId: leadId, status: "open" })[0];
        if (approval) {
          expect(approval.payload).toMatchObject({ kind: "permission", toolName: expect.stringContaining("call_tool") });
          expect((await send(resolvePermissionMutation({ connectionId: paired.connectionId, interactionId: approval.id,
            generation: BigInt(approval.generation) }))).state).toBe(OperationState.SUCCEEDED);
        }
        return store.listEvents({ sessionId: leadId, limit: 500 })
          .flatMap(event => event.payload.type === "tool_result" && event.payload.callId === callId ? [event.payload] : [])[0];
      }, value => value !== undefined, "the native Lead's " + callId + " receipt");
      expect((await send(sendInputMutation(leadId, generation, "Send the correction."))).state).toBe(OperationState.SUCCEEDED);
      const first = await receipt("lead-correction");
      expect(first?.isError, first?.output).toBe(false);
      const steered = store.listQueueItems({ sessionId }).find(item => item.body.text === correction)!;
      expect(first!.output).toContain(steered.id);
      expect(first!.output).toContain('"steered"');
      expect(steered.body.nativeSteerTarget).toMatchObject({ assignmentWorkerId: workerId, queueItemId: attempt.id, runId: attempt.runId, attemptId: attempt.attemptId });
      expect(store.getQueueItem(attempt.id).state).toBe("backend_accepted");
      expect((await send(pauseQueueMutation(await control()))).state).toBe(OperationState.SUCCEEDED);
      expect((await send(sendInputMutation(leadId, generation, "Send the paused note."))).state).toBe(OperationState.SUCCEEDED);
      const second = await receipt("lead-paused");
      expect(second?.isError, second?.output).toBe(false);
      const pending = store.listQueueItems({ sessionId }).find(item => item.body.text === later)!;
      expect(second!.output).toContain(pending.id);
      expect(second!.output).toMatch(/"delivery"\s*:\s*"queue"/u);
      expect(pending).toMatchObject({ state: "accepted", disposition: "prompt" });
      expect(pending.body.nativeSteerTarget).toBeUndefined();
      selectedQueueId = pending.id;
      const ownerText = "A separate note from the device owner.";
      expect((await send(sendInputMutation(sessionId, BigInt(store.getSession(sessionId).descriptor.binding.generation), ownerText))).state).toBe(OperationState.SUCCEEDED);
      expect((await send(sendInputMutation(leadId, generation, "Inspect the waiting work."))).state).toBe(OperationState.SUCCEEDED);
      const inspected = await receipt("lead-inspect");
      expect(inspected?.isError, inspected?.output).toBe(false);
      expect(inspected!.output).toContain(ownerText);
      expect(inspected!.output).toContain(pending.id);
      expect((await send(sendInputMutation(leadId, generation, "Move the selected work."))).state).toBe(OperationState.SUCCEEDED);
      const moved = await receipt("lead-move");
      expect(moved?.isError, moved?.output).toBe(false);
      expect(moved!.output).toContain(pending.id);
      expect(store.listQueueItems({ sessionId, states: ["accepted"] }).map(item => item.body.text)).toEqual([ownerText, later]);
      expect((await send(sendInputMutation(leadId, generation, "Try the paused original."))).state).toBe(OperationState.SUCCEEDED);
      const held = await receipt("lead-select-paused");
      expect(held?.isError, held?.output).toBe(false);
      expect(held!.output).toContain("INPUT_BOUNDARY_BUSY");
      expect(store.getQueueItem(pending.id)).toMatchObject({ state: "accepted", disposition: "prompt" });
      expect((await send(resumeQueueMutation(await control()))).state).toBe(OperationState.SUCCEEDED);
      expect((await send(sendInputMutation(leadId, generation, "Deliver the selected original."))).state).toBe(OperationState.SUCCEEDED);
      const selected = await receipt("lead-select-live");
      expect(selected?.isError, selected?.output).toBe(false);
      expect(selected!.output).toContain('"steered"');
      expect(selected!.output).toContain(pending.id);
      const delivered = store.getQueueItem(pending.id);
      expect(delivered).toMatchObject({ operationId: pending.operationId, runId: pending.runId, body: { text: later,
        nativeSteerTarget: { queueItemId: attempt.id, attemptId: attempt.attemptId, assignmentWorkerId: workerId, queueSelectionOperationId: expect.any(String) } } });
      expect(store.getOperation(pending.operationId).body).not.toHaveProperty("prompt.nativeSteerTarget");
      expect(store.listQueueItems({ sessionId, states: ["accepted"] }).map(item => item.body.text)).toEqual([ownerText]);
      release();
      await waitFor(async () => real.providerRequests.some(request => JSON.stringify(request.body["messages"]).includes(correction)
        && JSON.stringify(request.body["messages"]).includes("Your worker_id is")), Boolean, "the model to receive the same-turn correction");
      await waitFor(async () => store.listQueueItems({ sessionId }).find(item => item.body.text === ownerText)?.state,
        state => state === "completed", "the separate owner input to finish after the original turn");
      expect(store.listQueueItems({ sessionId })).toHaveLength(4);
    } finally { release(); }
  });

  it("uses the installed native Lead to attach original prompt and checkout images to local Workers", { timeout: 150_000 }, async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
    const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const forward = "Review both attached examples.";
    const turn = "Forward the two approved images.";
    const outsideTurn = "Try sending the file outside the checkout.";
    const createTurn = "Create a worker to inspect the checkout image.";
    const batchTurn = "Create a review pair with one prepared image.";
    const initial = "Inspect the first assignment's attached example.";
    let workerId = "", diskPath = "", outsidePath = "";
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerSupportsImages: true, providerResponder: ({ request }) => {
      const last = JSON.stringify((request.body["messages"] as Array<{ role: string; content: unknown }>).at(-1));
      if (last?.includes(createTurn)) return { kind: "tool", name: "mcp__joko_collaboration__create_worker", callId: "native-create-with-image",
        arguments: { label: "Initial image reviewer", role: "review", assignment: initial, images: [diskPath] } };
      if (last?.includes(batchTurn)) return { kind: "tool", name: "mcp__joko_collaboration__create_workers", callId: "native-batch-with-image",
        arguments: { workers: [{ label: "First in batch", role: "review", assignment: initial, images: [diskPath] },
          { label: "Second in batch", role: "verify" }] } };
      if (last?.includes(turn) || last?.includes(outsideTurn)) {
        const outside = last.includes(outsideTurn);
        return { kind: "tool", name: "mcp__joko_collaboration__send_to_worker", callId: outside ? "outside-checkout" : "native-forward-images",
          arguments: { worker_id: workerId, message: forward, images: outside ? [outsidePath] : ["input:1", diskPath] } };
      }
      return { kind: "text", text: "Examples reviewed." };
    } });
    const real = fixture, store = real.application.store;
    diskPath = join(real.workspaceDirectory, "second.gif");
    outsidePath = join(real.rootDirectory, "outside.gif");
    await Promise.all([writeFile(diskPath, gif), writeFile(outsidePath, gif)]);
    const paired = await real.pair("Original image owner");
    const send = (mutation: Parameters<typeof submit>[2]) => submit(paired.clients.operation, paired.connectionId, mutation);
    expect(await send(create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId: "workspace-real-pi", trusted: true } }
    }))).toMatchObject({ state: OperationState.SUCCEEDED });
    const leadId = sessionIdFrom(await send(createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", displayName: "Image Lead",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off", permissionMode: PermissionMode.AUTO })));
    const generation = (await paired.clients.session.getSession({ sessionId: leadId })).session!.nativeBinding!.runtimeGeneration;
    const tree = (await paired.clients.collaboration.createCollaborationGoal({ operationId: "native-images-goal", leadSessionId: leadId,
      expectedSessionGeneration: generation, title: "Verify images", objective: "Review the original attached examples." })).tree!;
    const worker = (await createWorker(paired, tree, "Image reviewer", "review", "")).worker!;
    workerId = worker.workerId;
    const sessionId = worker.sessionId!;
    const control = () => paired.clients.queue.getQueueControl({ sessionId }).then(response => response.queueControl!);
    expect(await send(pauseQueueMutation(await control()))).toMatchObject({ state: OperationState.SUCCEEDED });

    const upload = (await paired.clients.artifact.beginBlobUpload({ fileName: "first.png", mediaType: "image/png",
      byteSize: BigInt(png.length), sha256Hex: sha(png), disposition: BlobDisposition.ATTACHMENT })).upload!;
    expect((await fetch(new URL(upload.ticket!.relativeEndpoint, real.baseUrl), { method: "PUT",
      headers: { authorization: `Bearer ${paired.authKey}`, "content-type": "application/octet-stream" }, body: png })).status).toBe(201);
    const source = (await paired.clients.artifact.completeBlobUpload({ uploadId: upload.uploadId })).blob!;
    const withImage = sendInputMutation(leadId, generation, turn);
    if (withImage.payload.case !== "sendInput") throw new Error("Missing test input.");
    withImage.payload.value.input!.parts.push(create(InputPartSchema, { content: { case: "image", value: { blob: source } } }));
    const receipt = async (id: string, runId: string, tool = "send_to_worker") => waitFor(async () => {
      const open = store.listInteractions({ sessionId: leadId, status: "open" })[0];
      if (open) {
        expect(open.payload).toMatchObject({ kind: "permission", toolName: expect.stringContaining(tool) });
        expect(await send(resolvePermissionMutation({ connectionId: paired.connectionId, interactionId: open.id, generation: BigInt(open.generation) })))
          .toMatchObject({ state: OperationState.SUCCEEDED });
      }
      const observed = store.listEvents({ sessionId: leadId, order: "desc", limit: 150 })
        .flatMap(event => event.runId === runId && event.payload.type === "tool_result" && event.payload.callId === id ? [event.payload] : [])[0];
      if (!observed || store.getRun(runId).descriptor.endedAt === undefined) return undefined;
      return observed;
    }, event => event?.type === "tool_result", "the native image handoff and completed Lead turn " + id, 55_000);

    const originalRun = queueRunIdFrom(await send(withImage));
    const accepted = await receipt("native-forward-images", originalRun);
    expect(accepted, JSON.stringify(accepted)).toMatchObject({ isError: false });
    const [item] = store.listQueueItems({ sessionId, states: ["accepted"] });
    expect(item?.body.images.map(image => image.blob.sha256)).toEqual([sha(png), sha(gif)]);
    expect(item?.body.images[0]?.blob.id).not.toBe(source.blobId);
    for (const { blob } of item!.body.images) expect(store.findArtifact(blob.id)).toMatchObject({ runId: item!.runId, sessionId });
    expect(store.findQueueItemByRunId(leadId, originalRun)?.body.images).toMatchObject([{ blob: { id: source.blobId, sha256: sha(png) } }]);
    expect(store.findArtifact(source.blobId)?.sessionId).toBeUndefined();
    expect(accepted).toMatchObject({ output: expect.not.stringContaining(diskPath) });

    const refused = await receipt("outside-checkout", queueRunIdFrom(await send(sendInputMutation(leadId, generation, outsideTurn))));
    expect(refused).toMatchObject({ isError: true, output: expect.not.stringContaining(outsidePath) });
    expect(store.listQueueItems({ sessionId })).toHaveLength(1);
    const first = await receipt("native-create-with-image", queueRunIdFrom(await send(sendInputMutation(leadId, generation, createTurn))), "create_worker");
    const batch = await receipt("native-batch-with-image", queueRunIdFrom(await send(sendInputMutation(leadId, generation, batchTurn))), "create_workers");
    expect(first, first?.output).toMatchObject({ isError: false });
    expect(batch, batch?.output).toMatchObject({ isError: false });
    const workers = store.listCollaborationWorkers({ goalId: tree.goal!.goalId });
    for (const label of ["Initial image reviewer", "First in batch"]) {
      const created = workers.find(candidate => candidate.label === label)!;
      const [input] = store.listQueueItems({ sessionId: created.sessionId });
      expect(input?.body).toMatchObject({ text: initial, images: [{ blob: { sha256: sha(gif) } }] });
      expect(store.findArtifact(input!.body.images[0]!.blob.id)).toMatchObject({ sessionId: created.sessionId, runId: input!.runId });
    }
    expect(store.listQueueItems({ sessionId: workers.find(candidate => candidate.label === "Second in batch")!.sessionId })).toEqual([]);
    await writeFile(diskPath, "changed after the receiver accepted its image");
    expect(await send(resumeQueueMutation(await control()))).toMatchObject({ state: OperationState.SUCCEEDED });
    await waitFor(async () => store.getQueueItem(item!.id).state, state => state === "completed", "the exact queued image assignment to complete");
    expect(real.providerRequests.map(call => JSON.stringify(call.body["messages"])).some(body =>
      body.includes(forward) && body.includes(png.toString("base64")) && body.includes(gif.toString("base64")))).toBe(true);
  });

  it("persists limits, routed workers, contiguous Queue CAS, release/wake, completion, stop, archive, and restart recovery", { timeout: 180_000 }, async () => {
    fixture = await RealPiSystemFixture.start({
      keepRoot: true,
      enableInternalServer: true,
      providerResponder: ({ requestNumber }) => ({
        kind: "text",
        text: `COLLABORATION_E2E_SETTLED_${requestNumber}`
      })
    });
    const rootDirectory = fixture.rootDirectory;
    const port = Number(new URL(fixture.baseUrl).port);
    const internalPort = fixture.application.config.internalPort;
    const paired = await fixture.pair("Collaboration lifecycle E2E");

    const settings = await submit(
      paired.clients.operation,
      paired.connectionId,
      create(OperationMutationSchema, {
        payload: {
          case: "updateCollaborationSettings",
          value: create(UpdateCollaborationSettingsMutationSchema, {
            patch: create(CollaborationSettingsPatchSchema, {
              workerSoftLimit: 1,
              workerHardLimit: 2
            })
          })
        }
      }),
      "collaboration-e2e-settings"
    );
    expect(settings.state).toBe(OperationState.SUCCEEDED);

    const leadOperation = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Collaboration E2E lead",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off",
        permissionMode: PermissionMode.AUTO
      }),
      "collaboration-e2e-lead"
    );
    const leadSessionId = sessionIdFrom(leadOperation);
    const leadGeneration = BigInt(fixture.application.store.getSession(leadSessionId).descriptor.binding.generation);
    const createdGoal = await paired.clients.collaboration.createCollaborationGoal({
      operationId: "collaboration-e2e-goal-one",
      leadSessionId,
      expectedSessionGeneration: leadGeneration,
      title: "Durable collaboration E2E",
      objective: "Exercise every public collaboration lifecycle boundary.",
      maximumWorkers: 4
    });
    const goalId = required(createdGoal.tree?.goal?.goalId, "Goal ID");

    let tree = required(createdGoal.tree, "created Goal tree");
    const project = required((await paired.clients.workspace.getWorkspace({
      workspaceId: "workspace-real-pi"
    })).workspace, "worker project");
    expect(project).toMatchObject({
      workspaceId: "workspace-real-pi",
      targetId: "workspace-real-pi",
      serverPathDisplay: fixture.workspaceDirectory,
      trusted: false
    });
    const sessionCountBeforeTrust = fixture.application.store.listSessions({ includeArchived: true }).length;
    await expect(createWorker(paired, tree, "untrusted-worker", "Blocked", "This unapproved project must not execute."))
      .rejects.toMatchObject({ code: Code.Unauthenticated, rawMessage: "The worker project must be trusted." });
    const rejectedTree = required((await paired.clients.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: leadSessionId
    })).tree, "untrusted project Goal tree");
    expect(rejectedTree.goal?.revision).toEqual(tree.goal!.revision);
    expect(rejectedTree.workers).toEqual([]);
    expect(rejectedTree.queue).toEqual([]);
    expect(fixture.application.store.listSessions({ includeArchived: true })).toHaveLength(sessionCountBeforeTrust);

    const trust = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
      payload: {
        case: "setWorkspaceTrust",
        value: create(SetWorkspaceTrustMutationSchema, { workspaceId: project.workspaceId, trusted: true })
      }
    }), "collaboration-e2e-trust-project");
    expect(trust.state).toBe(OperationState.SUCCEEDED);
    expect((await paired.clients.workspace.getWorkspace({ workspaceId: project.workspaceId })).workspace).toMatchObject({
      workspaceId: project.workspaceId,
      targetId: project.targetId,
      serverPathDisplay: project.serverPathDisplay,
      trusted: true
    });
    const first = await createWorker(paired, tree, "worker-one", "Builder", "Build and report the first durable result.");
    tree = required(first.tree, "first worker tree");
    expect(first.worker).toMatchObject({
      softLimitWarning: true,
      route: {
        backendId: "pi",
        targetId: "workspace-real-pi",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effort: "off",
        permissionMode: PermissionMode.AUTO
      },
      workspace: { workingDirectory: project.serverPathDisplay }
    });
    const second = await createWorker(paired, tree, "worker-two", "Verifier", "");
    tree = required(second.tree, "second worker tree");
    expect(second.worker).toMatchObject({ assignment: "", status: CollaborationWorkerStatus.IDLE });
    expect(tree.queue.filter(entry => entry.dispatch?.workerId === second.worker!.workerId)).toEqual([]);
    const idleWorker = required(second.worker, "idle Worker");
    const idleSession = required(idleWorker.sessionId, "idle Worker Session");
    const readRuntime = async () => required((await paired.clients.session.getSessionRuntimeControl({ sessionId: idleSession })).control, "Worker runtime");
    const originalRuntime = await readRuntime();
    expect(originalRuntime.effective).toMatchObject({ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID });
    const stale = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
      payload: { case: "setSessionRuntime", value: { sessionId: idleSession, expectedRuntimeGeneration: originalRuntime.generation,
        backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effort: "off", fastMode: false,
        workerTarget: { goalId, leadSessionId, expectedGoalRevision: tree.goal!.revision!, workerId: idleWorker.workerId,
          expectedWorkerRevision: idleWorker.revision!, expectedSessionGeneration: required(idleWorker.sessionGeneration, "Worker generation") + 1n } } }
    }), "collaboration-e2e-stale-worker-runtime");
    expect(stale.state).toBe(OperationState.FAILED);
    expect(stale.error?.message).toContain("Worker or its team changed");
    expect(await readRuntime()).toEqual(originalRuntime);
    const explicitWork = await sendWorkerMessage(paired, tree, second.worker!.workerId, "Verify the second durable result.", "collaboration-e2e-explicit-first-work");
    expect(explicitWork.dispatch?.workerId).toBe(second.worker!.workerId);
    const sessionCountBeforeHardLimit = fixture.application.store.listSessions({ includeArchived: true }).length;
    await expect(createWorker(paired, tree, "worker-three", "Blocked", "This worker must never reach an external effect."))
      .rejects.toMatchObject({ code: Code.ResourceExhausted });
    expect(fixture.application.store.listSessions({ includeArchived: true })).toHaveLength(sessionCountBeforeHardLimit);

    const firstWorkerId = required(first.worker?.workerId, "first worker ID");
    const firstWorkerSessionId = required(first.worker?.sessionId, "first worker Session");
    const secondWorkerId = required(second.worker?.workerId, "second worker ID");
    await expect(paired.clients.collaboration.createCollaborationGoal({
      operationId: "collaboration-e2e-nested-goal",
      leadSessionId: firstWorkerSessionId,
      expectedSessionGeneration: first.worker!.sessionGeneration!,
      title: "Nested Goal",
      objective: "A worker cannot create a nested Goal."
    })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(paired.clients.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: "unrelated-session"
    })).rejects.toMatchObject({ code: Code.Unauthenticated });

    tree = required((await waitFor(
      () => paired.clients.collaboration.getCollaborationGoal({ goalId, viewerSessionId: leadSessionId }),
      (value) => value.tree?.workers.length === 2 && value.tree.workers.every((worker) =>
        worker.status === CollaborationWorkerStatus.COMPLETED),
      "both real Pi collaboration workers to settle",
      60_000
    )).tree, "settled Goal tree");

    const firstSettled = worker(tree, firstWorkerId);
    await expect(paired.clients.collaboration.sendCollaborationWorkerMessage({
      operationId: "collaboration-e2e-stale-send",
      goalId,
      workerId: firstWorkerId,
      callerLeadSessionId: leadSessionId,
      expectedWorkerRevision: { value: 1n },
      expectedSessionGeneration: firstSettled.sessionGeneration!,
      message: "This stale request must fail before Queue admission."
    })).rejects.toMatchObject({ code: Code.Aborted });

    const activeControl = required(
      (await paired.clients.queue.getQueueControl({ sessionId: firstWorkerSessionId })).queueControl,
      "worker Queue control"
    );
    await submit(
      paired.clients.operation,
      paired.connectionId,
      pauseQueueMutation(activeControl, "Hold collaboration messages for atomic merge"),
      "collaboration-e2e-pause"
    );

    const sentOne = await sendWorkerMessage(paired, tree, firstWorkerId, "Queue message one", "collaboration-e2e-send-one");
    tree = required(sentOne.tree, "first queued tree");
    const sentTwo = await sendWorkerMessage(paired, tree, firstWorkerId, "Queue message two", "collaboration-e2e-send-two");
    tree = required(sentTwo.tree, "second queued tree");
    const sentThree = await sendWorkerMessage(paired, tree, firstWorkerId, "Queue message three", "collaboration-e2e-send-three");
    tree = required(sentThree.tree, "third queued tree");
    const firstDispatchId = required(sentOne.dispatch?.dispatchId, "first dispatch ID");
    const secondDispatchId = required(sentTwo.dispatch?.dispatchId, "second dispatch ID");
    const thirdDispatchId = required(sentThree.dispatch?.dispatchId, "third dispatch ID");

    await expect(paired.clients.collaboration.mergeCollaborationDispatches({
      operationId: "collaboration-e2e-noncontiguous-merge",
      goalId,
      workerId: firstWorkerId,
      callerLeadSessionId: leadSessionId,
      dispatches: [candidate(queueEntry(tree, firstDispatchId)), candidate(queueEntry(tree, thirdDispatchId))]
    })).rejects.toMatchObject({ code: Code.InvalidArgument });

    const firstEntry = queueEntry(tree, firstDispatchId);
    const edited = await paired.clients.collaboration.editCollaborationDispatch({
      operationId: "collaboration-e2e-edit",
      dispatchId: firstDispatchId,
      callerLeadSessionId: leadSessionId,
      expectedDispatchRevision: firstEntry.dispatch!.revision,
      expectedQueueRevision: firstEntry.queueItem!.version!.revision,
      message: "Queue message one, edited"
    });
    tree = required(edited.tree, "edited Queue tree");
    const merged = await paired.clients.collaboration.mergeCollaborationDispatches({
      operationId: "collaboration-e2e-merge",
      goalId,
      workerId: firstWorkerId,
      callerLeadSessionId: leadSessionId,
      dispatches: [candidate(queueEntry(tree, firstDispatchId)), candidate(queueEntry(tree, secondDispatchId))]
    });
    tree = required(merged.tree, "merged Queue tree");
    expect(merged.dispatches).toEqual([
      expect.objectContaining({
        dispatchId: firstDispatchId,
        status: CollaborationDispatchStatus.QUEUED,
        message: "Queue message one, edited\n\nQueue message two"
      }),
      expect.objectContaining({
        dispatchId: secondDispatchId,
        status: CollaborationDispatchStatus.MERGED,
        mergedIntoDispatchId: firstDispatchId
      })
    ]);
    const thirdEntry = queueEntry(tree, thirdDispatchId);
    const cancelled = await paired.clients.collaboration.cancelCollaborationDispatch({
      operationId: "collaboration-e2e-cancel",
      dispatchId: thirdDispatchId,
      callerLeadSessionId: leadSessionId,
      expectedDispatchRevision: thirdEntry.dispatch!.revision,
      expectedQueueRevision: thirdEntry.queueItem!.version!.revision
    });
    tree = required(cancelled.tree, "cancelled Queue tree");
    expect(queueEntry(tree, firstDispatchId).queueItem).toMatchObject({ state: QueueItemState.ACCEPTED });
    expect(queueEntry(tree, secondDispatchId).queueItem).toMatchObject({ state: QueueItemState.CANCELLED });
    expect(queueEntry(tree, thirdDispatchId).queueItem).toMatchObject({ state: QueueItemState.CANCELLED });

    const authKey = paired.authKey;
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    fixture = await RealPiSystemFixture.start({
      rootDirectory,
      port,
      internalPort,
      enableInternalServer: true,
      providerResponder: ({ requestNumber }) => ({
        kind: "text",
        text: `COLLABORATION_E2E_RESTARTED_${requestNumber}`
      })
    });
    const restarted = fixture.clients(authKey);
    expect((await restarted.workspace.getWorkspace({ workspaceId: project.workspaceId })).workspace).toMatchObject({
      workspaceId: project.workspaceId,
      targetId: project.targetId,
      serverPathDisplay: project.serverPathDisplay,
      trusted: true
    });
    tree = required((await restarted.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: leadSessionId
    })).tree, "restarted Goal tree");
    expect(tree.workers).toHaveLength(2);
    expect(tree.queue.filter((entry) => [firstDispatchId, secondDispatchId, thirdDispatchId]
      .includes(entry.dispatch?.dispatchId ?? ""))).toHaveLength(3);
    expect(queueEntry(tree, firstDispatchId).queueItem).toMatchObject({ state: QueueItemState.ACCEPTED });
    expect(fixture.application.store.listSessions({ includeArchived: true })).toHaveLength(sessionCountBeforeHardLimit);

    const pausedControl = required(
      (await restarted.queue.getQueueControl({ sessionId: firstWorkerSessionId })).queueControl,
      "restarted worker Queue control"
    );
    await submit(
      restarted.operation,
      paired.connectionId,
      resumeQueueMutation(pausedControl),
      "collaboration-e2e-resume"
    );
    tree = required((await waitFor(
      () => restarted.collaboration.getCollaborationGoal({ goalId, viewerSessionId: leadSessionId }),
      (value) => queueState(value.tree, firstDispatchId) === QueueItemState.COMPLETED
        && [CollaborationWorkerStatus.IDLE, CollaborationWorkerStatus.COMPLETED]
          .includes(worker(value.tree!, firstWorkerId).status),
      "the merged collaboration Queue survivor to complete after restart",
      60_000
    )).tree, "post-restart completed tree");

    let currentFirst = worker(tree, firstWorkerId);
    const released = await restarted.collaboration.releaseCollaborationWorker({
      operationId: "collaboration-e2e-release",
      workerId: firstWorkerId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: currentFirst.revision,
      expectedSessionGeneration: currentFirst.sessionGeneration!
    });
    expect(released.worker).toMatchObject({ runtimeReleased: true });
    currentFirst = required(released.worker, "released worker");
    const woken = await restarted.collaboration.wakeCollaborationWorker({
      operationId: "collaboration-e2e-wake",
      workerId: firstWorkerId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: currentFirst.revision,
      expectedSessionGeneration: currentFirst.sessionGeneration!
    });
    expect(woken.worker).toMatchObject({ runtimeReleased: false });
    tree = required(woken.tree, "woken worker tree");

    const focusedSecond = worker(tree, secondWorkerId);
    tree = required((await restarted.collaboration.focusCollaborationWorker({
      operationId: "collaboration-e2e-focus",
      goalId,
      callerLeadSessionId: leadSessionId,
      workerId: secondWorkerId,
      expectedWorkerRevision: focusedSecond.revision
    })).tree, "focused tree");
    expect(tree.focusedWorkerId).toBe(secondWorkerId);

    const stoppedSecond = await restarted.collaboration.stopCollaborationWorker({
      operationId: "collaboration-e2e-stop-worker",
      workerId: secondWorkerId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: worker(tree, secondWorkerId).revision,
      expectedSessionGeneration: worker(tree, secondWorkerId).sessionGeneration
    });
    const archivedSecond = await restarted.collaboration.archiveCollaborationWorker({
      operationId: "collaboration-e2e-archive-worker",
      workerId: secondWorkerId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: stoppedSecond.worker!.revision
    });
    expect(archivedSecond.worker).toMatchObject({
      status: CollaborationWorkerStatus.ARCHIVED,
      runtimeReleased: true
    });
    tree = required(archivedSecond.tree, "tree after worker archive");

    const finalMessage = await sendWorkerMessage(
      { ...paired, clients: restarted },
      tree,
      firstWorkerId,
      "Final completion message",
      "collaboration-e2e-final-send"
    );
    tree = required((await waitFor(
      () => restarted.collaboration.getCollaborationGoal({ goalId, viewerSessionId: leadSessionId }),
      (value) => value.tree !== undefined && worker(value.tree, firstWorkerId).status === CollaborationWorkerStatus.COMPLETED,
      "the woken worker to complete its final message",
      60_000
    )).tree, "final settled tree");
    expect(finalMessage.dispatch?.queueItemId).toBeTruthy();

    const completedGoal = await restarted.collaboration.setCollaborationGoalStatus({
      operationId: "collaboration-e2e-complete-goal",
      goalId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: tree.goal!.revision,
      status: CollaborationGoalStatus.COMPLETED
    });
    expect(completedGoal.tree?.goal?.status).toBe(CollaborationGoalStatus.COMPLETED);
    const archivedGoal = await restarted.collaboration.setCollaborationGoalStatus({
      operationId: "collaboration-e2e-archive-goal",
      goalId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: completedGoal.tree!.goal!.revision,
      status: CollaborationGoalStatus.ARCHIVED
    });
    expect(archivedGoal.tree?.workers.every((candidate) =>
      candidate.status === CollaborationWorkerStatus.ARCHIVED && candidate.runtimeReleased)).toBe(true);

    const nextGoal = await restarted.collaboration.createCollaborationGoal({
      operationId: "collaboration-e2e-goal-two",
      leadSessionId,
      expectedSessionGeneration: leadGeneration,
      title: "Stop lifecycle Goal",
      objective: "Prove Goal stop retires every worker before committing terminal state."
    });
    const nextWorker = await createWorker(
      { ...paired, clients: restarted },
      required(nextGoal.tree, "second Goal tree"),
      "stop-worker",
      "Stop verifier",
      "Remain active until the Goal is stopped."
    );
    const stoppedGoal = await restarted.collaboration.setCollaborationGoalStatus({
      operationId: "collaboration-e2e-stop-goal",
      goalId: nextGoal.tree!.goal!.goalId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: nextWorker.tree!.goal!.revision,
      status: CollaborationGoalStatus.STOPPED
    });
    expect(stoppedGoal.tree?.goal?.status).toBe(CollaborationGoalStatus.STOPPED);
    expect(stoppedGoal.tree?.workers).toEqual([
      expect.objectContaining({ status: CollaborationWorkerStatus.ARCHIVED, runtimeReleased: true })
    ]);
    const finalArchive = await restarted.collaboration.setCollaborationGoalStatus({
      operationId: "collaboration-e2e-final-archive",
      goalId: stoppedGoal.tree!.goal!.goalId,
      callerLeadSessionId: leadSessionId,
      expectedRevision: stoppedGoal.tree!.goal!.revision,
      status: CollaborationGoalStatus.ARCHIVED
    });
    expect(finalArchive.tree?.goal?.status).toBe(CollaborationGoalStatus.ARCHIVED);
  });
});

type Paired = Awaited<ReturnType<RealPiSystemFixture["pair"]>>;

async function createWorker(
  paired: Paired,
  tree: CollaborationGoalTree,
  label: string,
  role: string,
  assignment: string
) {
  return paired.clients.collaboration.createCollaborationWorker({
    operationId: `collaboration-e2e-create-${label}-${randomUUID()}`,
    goalId: tree.goal!.goalId,
    callerLeadSessionId: tree.goal!.leadSessionId,
    expectedGoalRevision: tree.goal!.revision,
    label,
    role,
    assignment,
    targetId: "workspace-real-pi",
    providerId: REAL_PI_PROVIDER_ID,
    modelId: REAL_PI_MODEL_ID,
    effort: "off",
    fastMode: false,
    permissionMode: PermissionMode.AUTO,
    planMode: false
  });
}

async function sendWorkerMessage(
  paired: Paired,
  tree: CollaborationGoalTree,
  workerId: string,
  message: string,
  operationId: string
) {
  const current = worker(tree, workerId);
  return paired.clients.collaboration.sendCollaborationWorkerMessage({
    operationId,
    goalId: tree.goal!.goalId,
    workerId,
    callerLeadSessionId: tree.goal!.leadSessionId,
    expectedWorkerRevision: current.revision,
    expectedSessionGeneration: current.sessionGeneration!,
    message
  });
}

function worker(tree: CollaborationGoalTree, workerId: string): CollaborationWorker {
  return required(tree.workers.find((candidate) => candidate.workerId === workerId), `worker ${workerId}`);
}

function queueEntry(tree: CollaborationGoalTree, dispatchId: string): CollaborationQueueEntry {
  return required(
    tree.queue.find((candidate) => candidate.dispatch?.dispatchId === dispatchId),
    `Queue entry ${dispatchId}`
  );
}

function candidate(entry: CollaborationQueueEntry) {
  return {
    dispatchId: entry.dispatch!.dispatchId,
    expectedDispatchRevision: entry.dispatch!.revision,
    expectedQueueRevision: entry.queueItem!.version!.revision
  };
}

function queueState(tree: CollaborationGoalTree | undefined, dispatchId: string): QueueItemState | undefined {
  return tree === undefined ? undefined : queueEntry(tree, dispatchId).queueItem?.state;
}

function required<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined || value === "") throw new Error(`Missing ${label}.`);
  return value;
}

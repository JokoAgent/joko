import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contract from "@joko/contracts";
import {
  VOICE_DICTATION_INPUT_NOTE,
  type AdapterContext,
  type PromptInput
} from "@joko/core";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { fromProtoInputContent, toProtoInputContent } from "./proto-mapper.js";
import { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

class RecordingFakeAdapter extends FakeBackendAdapter {
  readonly receivedPrompts: Array<{ readonly text: string; readonly disposition: PromptInput["disposition"]; readonly voiceDictation: PromptInput["voiceDictation"] }> = [];
  holdSend: Promise<void> | undefined;

  constructor() {
    super(PI_LIKE_PROFILE);
  }

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.receivedPrompts.push({
      text: input.text,
      disposition: input.disposition,
      voiceDictation: input.voiceDictation
    });
    if (this.holdSend !== undefined) {
      await this.holdSend;
    }
    await context.emit({
      type: "message_complete",
      role: "user",
      blocks: [{ kind: "text", text: input.text }]
    });
    return super.send(input, context);
  }
}

async function createVoiceDictationFixture() {
  const adapter = new RecordingFakeAdapter();
  const directory = mkdtempSync(join(tmpdir(), "joko-voice-dictation-"));
  const store = new OperationalStore(join(directory, "store.db"), { assistantTextForSearch: contract.richAnswerText });
  const repository = new OperationalArtifactRepository(store);
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository, ingestRoots: [directory] });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: adapter.id,
    displayName: "Target",
    workspaceRoot: directory,
    managed: true,
    trusted: true
  });
  const connection = store.createConnection({
    id: "connection-one",
    name: "Test device",
    authKeyDigest: "digest"
  });
  cleanups.push(async () => {
    await host.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { providerId, modelId } = PI_LIKE_PROFILE.models[0]!;
  const created = await host.createSession({
    operationId: "create-voice-dictation-session",
    connection,
    targetId: "target-one",
    title: "Voice Dictation Task",
    providerId,
    modelId,
    permissionMode: "ask",
    planMode: false,
    fastMode: false
  });
  return { adapter, store, host, connection, sessionId: created.value.sessionId };
}

describe("voiceDictation input source provenance", () => {
  it("round-trips voiceDictation on InputContent only when non-empty text is present", () => {
    const dictated = toProtoInputContent({
      text: "deploy the release",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt",
      voiceDictation: true
    });
    expect(dictated.voiceDictation).toBe(true);
    expect(fromProtoInputContent(dictated, "prompt").voiceDictation).toBe(true);

    const typed = toProtoInputContent({
      text: "plain typed input",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    });
    expect(typed.voiceDictation).toBeUndefined();
    expect(fromProtoInputContent(typed, "prompt").voiceDictation).toBeUndefined();

    const whitespaceOnly = toProtoInputContent({
      text: "   ",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt",
      voiceDictation: true
    });
    expect(whitespaceOnly.voiceDictation).toBeUndefined();
    expect(fromProtoInputContent(whitespaceOnly, "prompt").voiceDictation).toBeUndefined();
  });

  it("prepends VOICE_DICTATION_INPUT_NOTE only to the dictated wire prompt without polluting timeline or subsequent typed turns", async () => {
    const { adapter, store, host, connection, sessionId } = await createVoiceDictationFixture();

    // Turn 1: plain typed input -> no note.
    host.enqueueInput({
      operationId: "op-typed-1",
      connection,
      sessionId,
      prompt: { text: "Check git status", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(store.listRuns({ sessionId })[0]?.descriptor.state).toBe("completed"));
    expect(adapter.receivedPrompts[0]?.text).toBe("Check git status");
    expect(adapter.receivedPrompts[0]?.text).not.toContain(VOICE_DICTATION_INPUT_NOTE);

    // Turn 2: voice-dictated input -> note prepended on wire only; durable user event stays clean; flag stripped before adapter.
    host.enqueueInput({
      operationId: "op-dictated-2",
      connection,
      sessionId,
      prompt: {
        text: "Please check the release checklist",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt",
        voiceDictation: true
      }
    });
    await vi.waitFor(() => expect(store.listRuns({ sessionId })).toHaveLength(2));
    await vi.waitFor(() => expect(store.listRuns({ sessionId }).every(run => run.descriptor.state === "completed")).toBe(true));
    expect(adapter.receivedPrompts[1]?.text).toBe(`${VOICE_DICTATION_INPUT_NOTE}\n\nPlease check the release checklist`);
    expect(adapter.receivedPrompts[1]?.voiceDictation).toBeUndefined();

    const userEvents = store.listEvents({ sessionId }).filter(
      event => event.payload.type === "message_complete" && event.payload.role === "user"
    );
    expect(userEvents.map(event => event.payload.type === "message_complete" ? event.payload.acceptedInput?.text : undefined)).toEqual([
      "Check git status",
      "Please check the release checklist"
    ]);
    expect(userEvents.map(event => event.payload.type === "message_complete"
      ? event.payload.blocks.map(block => block.kind === "text" ? block.text : "").join("")
      : "")).toEqual([
      "Check git status",
      "Please check the release checklist"
    ]);
    expect(JSON.stringify(userEvents, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value))
      .not.toContain(VOICE_DICTATION_INPUT_NOTE);

    // Turn 3: subsequent plain typed input -> no note bleed.
    host.enqueueInput({
      operationId: "op-typed-3",
      connection,
      sessionId,
      prompt: { text: "Now run the tests", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(store.listRuns({ sessionId })).toHaveLength(3));
    await vi.waitFor(() => expect(store.listRuns({ sessionId }).every(run => run.descriptor.state === "completed")).toBe(true));
    expect(adapter.receivedPrompts[2]?.text).toBe("Now run the tests");
    expect(adapter.receivedPrompts[2]?.text).not.toContain(VOICE_DICTATION_INPUT_NOTE);

    // Turn 4: slash command marked voiceDictation -> never prefixed so command parsing stays intact.
    host.enqueueInput({
      operationId: "op-slash-4",
      connection,
      sessionId,
      prompt: { text: "/help", images: [], files: [], mentions: [], disposition: "prompt", voiceDictation: true }
    });
    await vi.waitFor(() => expect(store.listRuns({ sessionId })).toHaveLength(4));
    await vi.waitFor(() => expect(store.listRuns({ sessionId }).every(run => run.descriptor.state === "completed")).toBe(true));
    expect(adapter.receivedPrompts[3]?.text).toBe("/help");
    expect(adapter.receivedPrompts[3]?.text).not.toContain(VOICE_DICTATION_INPUT_NOTE);
  });

  it("binds dictated input replay to its original device and source without repeating the wire note", async () => {
    const { adapter, store, host, connection, sessionId } = await createVoiceDictationFixture();
    const phone = store.createConnection({
      id: "phone-connection", deviceId: "phone-one", name: "Test device", authKeyDigest: "phone-digest",
      device: { kind: "mobile", platform: "ios", defaultName: "Test device" }
    });
    const request = {
      operationId: "dictated-from-phone", connection: phone, sessionId,
      prompt: { text: "Send the draft", images: [], files: [], mentions: [], disposition: "prompt", voiceDictation: true } as const
    };
    const original = host.enqueueInput(request);
    expect(store.findOperation(request.operationId)?.connectionId).toBe(phone.id);
    expect(store.getQueueItem(original.value.queueItemId).body.voiceDictation).toBe(true);
    expect(host.enqueueInput(request)).toMatchObject({ replayed: true, value: original.value });
    expect(() => host.enqueueInput({ ...request, connection })).toThrow();
    const { voiceDictation: _dictation, ...typed } = request.prompt;
    expect(() => host.enqueueInput({ ...request, prompt: typed })).toThrow();
    await vi.waitFor(() => expect(store.listRuns({ sessionId })[0]?.descriptor.state).toBe("completed"));
    expect(host.enqueueInput(request)).toMatchObject({ replayed: true, value: original.value });
    expect(adapter.receivedPrompts).toEqual([{
      text: `${VOICE_DICTATION_INPUT_NOTE}\n\n${request.prompt.text}`, disposition: "prompt", voiceDictation: undefined
    }]);
    expect(store.listRuns({ sessionId })).toHaveLength(1);
  });

  it("applies VOICE_DICTATION_INPUT_NOTE per queued item across edits and sibling typed items", async () => {
    const { adapter, store, host, connection, sessionId } = await createVoiceDictationFixture();
    let releaseFirst!: () => void;
    adapter.holdSend = new Promise<void>(resolve => { releaseFirst = resolve; });

    try {
      host.enqueueInput({
        operationId: "op-active-1",
        connection,
        sessionId,
        prompt: { text: "First typed turn", images: [], files: [], mentions: [], disposition: "prompt" }
      });
      await vi.waitFor(() => expect(adapter.receivedPrompts).toHaveLength(1));

      const queuedDictated = host.enqueueInput({
        operationId: "op-queued-dictated",
        connection,
        sessionId,
        prompt: {
          text: "Dictated follow up",
          images: [],
          files: [],
          mentions: [],
          disposition: "follow_up",
          voiceDictation: true
        }
      });
      host.enqueueInput({
        operationId: "op-queued-typed",
        connection,
        sessionId,
        prompt: {
          text: "Typed follow up",
          images: [],
          files: [],
          mentions: [],
          disposition: "follow_up"
        }
      });

      // Editing the queued dictated item while keeping non-empty text preserves voiceDictation.
      const queueItemId = queuedDictated.value.queueItemId;
      const item = store.getQueueItem(queueItemId);
      const editedBody = host.canonicalQueueItemEdit(
        item,
        {
          text: "Dictated follow up edited",
          images: [],
          files: [],
          mentions: [],
          disposition: "follow_up"
        },
        [{ start: item.body.text.length, end: item.body.text.length, replacementText: " edited" }]
      );
      store.editQueueItem({
        queueItemId,
        body: editedBody,
        expectedRevision: item.revision,
        traceId: "op-edit-queued-dictated"
      });
    } finally {
      adapter.holdSend = undefined;
      releaseFirst();
    }
    await vi.waitFor(() => expect(adapter.receivedPrompts).toHaveLength(3));
    await vi.waitFor(() => expect(store.listRuns({ sessionId }).every(run => run.descriptor.state === "completed")).toBe(true));

    expect(adapter.receivedPrompts[0]?.text).toBe("First typed turn");
    expect(adapter.receivedPrompts[1]?.text).toBe(`${VOICE_DICTATION_INPUT_NOTE}\n\nDictated follow up edited`);
    expect(adapter.receivedPrompts[2]?.text).toBe("Typed follow up");
  });
});

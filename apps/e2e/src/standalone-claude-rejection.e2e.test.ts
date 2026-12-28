import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { REAL_PI_MODEL_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it("preserves the original rejected Claude trial after admitting a frozen workspace attachment", { timeout: 100_000 }, async () => {
  const { executeStandaloneTask, standaloneTrialUsage } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { evaluationPlan, frozenTrialDefinition } = await import(new URL("../../orchestrator/src/standalone-evaluation.ts", import.meta.url).href);
  const { standaloneGradedOutcome } = await import(new URL("../../orchestrator/src/standalone-trial-retry.ts", import.meta.url).href);
  const { inspectStandaloneTurns, standaloneProjectContext } = await import(new URL("../../orchestrator/src/standalone-input.ts", import.meta.url).href);
  const { SafeProjection } = await import(new URL("../../../packages/adapter-claude-code/src/projection.ts", import.meta.url).href);
  const nativeResults = vi.spyOn(SafeProjection.prototype, "result");
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, standaloneRuntime: true,
    providerApi: "anthropic-messages", providerResponder: () => ({ kind: "invalidRequest" }) });
  try {
    const workspace = fixture.application.config.workspace, signal = new AbortController().signal;
    const file = "native-note.md", note = "A revision-fenced experiment attachment.", text = "Read this experiment prompt and respond.";
    await mkdir(join(workspace.root, ".joko", "project-knowledge"), { recursive: true });
    await writeFile(join(workspace.root, ".joko", "project-knowledge", "TOC.md"), "Use the native workspace index for this experiment.");
    await writeFile(join(workspace.root, file), note);
    const profileFile = join(fixture.rootDirectory, "deployment.json");
    const backendId = "claude-code", providerId = "standalone-local", endpoint = "http://127.0.0.1:" + fixture.providerPort;
    await writeFile(profileFile, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: { providerId, displayName: "Standalone", runtimes: [{ backendId,
      endpoint: endpoint + "/unused-runtime", apiKeyEnvironment: "JOKO_NATIVE_FIXTURE_KEY", apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES",
      models: [{ modelId: REAL_PI_MODEL_ID, endpoint }, { modelId: "other-model" }] }] },
      defaultModels: [{ providerId, backendId, modelId: REAL_PI_MODEL_ID }], projectContext: true, inputPolicy: { attachments: true, workspaceOnly: true } }));
    const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "native", revision: "1", taskIds: ["task"] },
      variants: [{ id: backendId, supportedModelIds: [REAL_PI_MODEL_ID] }], modelIds: [REAL_PI_MODEL_ID], repetitions: 1, seed: 1, retry: { agent: 0, infra: 1 } };
    const trial = frozenTrialDefinition(manifest, evaluationPlan(manifest, "plain").cells[0].cellId);
    const { features, profile, memory, profileDigest } = await readStandaloneProfile(profileFile, trial.cell.modelId, "cred_native_trial", backendId);
    const turns = await inspectStandaloneTurns(fixture.application.workspaces, workspace.id, [{ text, attachments: [{ type: "file", path: file }] }],
      features.inputPolicy.maxFileBytes, false, signal);
    const { prompt, ...projectContext } = await standaloneProjectContext(fixture.application.workspaces, workspace, true, signal);
    let outputOpened = false;
    const { result, trace } = await executeStandaloneTask(fixture.application, workspace.id + ":" + backendId, profile, trial.cell.modelId, "standalone-native-private-key",
      { turns, maximumBytes: features.inputPolicy.maxFileBytes, prompt, piProjectSkills: false, memory, trial, profileDigest, projectContext,
        agentVersion: "fixture", openOutput: async () => { outputOpened = true; } }, 45_000, signal, JSON.stringify);
    expect(outputOpened).toBe(true);
    expect(fixture.providerRequests.some(request => request.body.model === REAL_PI_MODEL_ID && JSON.stringify(request.body.messages).includes(file))).toBe(true);
    expect(result).toMatchObject({ status: "failed", backendId, frozenTurns: [{ attachments: [{ path: file,
      sha256: createHash("sha256").update(note).digest("hex") }] }], turns: [{ state: "failed", attemptId: expect.any(String) }] });
    const events = fixture.application.store.listEvents({ sessionId: result.sessionId });
    const completions = events.filter(event => event.runId === result.turns[0].runId && event.payload.type === "message_complete")
      .map(event => event.payload);
    expect(completions.length).toBeGreaterThan(0);
    for (const payload of completions) {
      if (payload.type !== "message_complete") continue;
      if (payload.generationReliable) expect(Number.isSafeInteger(payload.generationDurationMs) && payload.generationDurationMs! > 0).toBe(true);
      else expect(payload.generationDurationMs).toBeUndefined();
    }
    const turn = result.turns[0], last = turn.continuations?.at(-1) ?? turn;
    const sdk = nativeResults.mock.calls.map(([envelope, , assistantError]) => {
      const { subtype, is_error, api_error_status, terminal_reason, duration_api_ms } = envelope as Record<string, unknown>;
      return { subtype, is_error, api_error_status, terminal_reason, duration_api_ms, assistantError };
    });
    const observed = JSON.stringify({ sdk, nativeRuns: result.turns.map((run: { runId: string; errorCode?: string }) => ({ id: run.runId, error: run.errorCode })),
      errors: events.flatMap(event => event.payload.type === "error" ? [{ code: event.payload.error.code, message: event.payload.error.message }] : []) });
    expect(sdk, observed).toContainEqual(expect.objectContaining({ is_error: true, api_error_status: 400 }));
    expect(last.errorCode, observed).toBe("INVALID_REQUEST");
    expect(standaloneGradedOutcome(result.status, last.errorCode), observed).toMatchObject({ resultClass: "ERRORED_INFRA" });
    expect(standaloneTrialUsage(result.turns, result.status).usageStatus).not.toBe("COMPLETE");
    expect(trace).toContain(result.turns[0].runId);
  } finally { nativeResults.mockRestore(); await fixture.close(); }
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REAL_PI_MODEL_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it("preserves the original Claude Plan review and ends before submitting the following standalone turn", { timeout: 120_000 }, async () => {
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const plan = "Review the proposed project changes.", first = "Prepare the standalone review.", following = "Submit only after the owner has reviewed the plan.";
  let repliedWithTool = false;
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, standaloneRuntime: true,
    providerApi: "anthropic-messages", providerResponder: ({ request }) => {
      const tools = request.body.tools as { name?: string }[] | undefined;
      const task = JSON.stringify(request.body.messages).includes(first);
      if (task && tools?.some(tool => tool.name === "ExitPlanMode") && !repliedWithTool) {
        repliedWithTool = true;
        return { kind: "tool", name: "ExitPlanMode", arguments: { plan }, callId: "owned-standalone-plan-review" };
      }
      return { kind: "text", text: "The model received an additional request." };
    } });
  try {
    const backendId = "claude-code", workspace = fixture.application.config.workspace, targetId = workspace.id + ":" + backendId;
    const path = join(fixture.rootDirectory, "planning.json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, planMode: true, provider: { providerId: "plan-provider", displayName: "Plan model",
      runtimes: [{ backendId, endpoint: `http://127.0.0.1:${fixture.providerPort}/v1`, apiKeyEnvironment: "FIXTURE_INFERENCE_KEY",
        apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES", models: [{ modelId: REAL_PI_MODEL_ID }] }] } }));
    const selected = await readStandaloneProfile(path, REAL_PI_MODEL_ID, "cred_plan_test");
    const { result } = await executeStandaloneTask(fixture.application, targetId, selected.profile, REAL_PI_MODEL_ID, "test-plan-credential", {
      turns: [{ text: first, attachments: [] }, { text: following, attachments: [] }], maximumBytes: 1024, prompt: undefined,
      piProjectSkills: false, memory: selected.memory, planMode: selected.planMode, trial: undefined, profileDigest: selected.profileDigest,
      projectContext: { status: "disabled" }, agentVersion: "", openOutput: async () => {}
    }, 40_000, new AbortController().signal, JSON.stringify);
    expect(repliedWithTool).toBe(true);
    expect(result).toMatchObject({ status: "action-required", planMode: true, permissionMode: "ask", backendId,
      turns: [{ state: "action-required", planReview: { interactionId: expect.any(String), request: { markdown: expect.any(String) } } }] });
    const [turn] = result.turns;
    const original = fixture.application.store.listInteractions({ sessionId: result.sessionId, runId: turn.runId, kinds: ["plan_review"] })
      .find(row => row.id === turn.planReview.interactionId);
    expect(original).toMatchObject({ attemptId: turn.attemptId, generation: Number(turn.planReview.generation),
      payload: { kind: "plan_review", markdown: turn.planReview.request.markdown } });
    expect(turn.planReview.request.markdown.length).toBeGreaterThan(0);
    expect(fixture.providerRequests.every(({ body }) => !JSON.stringify(body.messages).includes(following))).toBe(true);
  } finally { await fixture.close(); }
});

import type { OrchestratorE2eFixture } from "./fixture.js";

/** Only the verifier is simulated. No browser, account or model is contacted. */
export async function provisionMobileVerification(fixture: OrchestratorE2eFixture, sessionId: string, signal: AbortSignal) {
  const { store, inputHandoff } = fixture.application;
  if (!inputHandoff) throw new Error("Missing the private input service.");
  const { targetId, binding } = store.getSession(sessionId).descriptor;
  let checks = 0, ends = 0;
  const verification = await inputHandoff.startVerification({ sessionId, targetId, generation: binding.generation }, {
    url: "https://accounts.google.com/v3/signin/continue?plt=fixture-only&authuser=&continue=" +
      encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini"),
    check: () => { checks++; },
    ended: () => { ends++; }
  }, signal);
  if (!verification) throw new Error("The original task did not accept a verification request.");
  return { get checks() { return checks; }, get ends() { return ends; } };
}

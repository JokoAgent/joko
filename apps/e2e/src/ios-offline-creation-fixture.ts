import type { FakeAdapterProfile } from "@joko/testkit";
import { type OrchestratorE2eFixture, waitFor } from "./fixture.js";

export function iosOfflineCreation(fixture: OrchestratorE2eFixture, profile: FakeAdapterProfile, phoneConnection: string) {
  const offlineTitle = "Retained offline sextant";
  const offlineText = "Keep the original offline message";
  let outage: ReturnType<typeof fixture.interruptPublicListener> | undefined;
  let offlineStep = 0;
  const phases = ["offline-queue", "offline-queued", "offline-reopen", "offline-reopened", "offline-sent", "offline-read"];
  const observe = async (phase: string) => {
    const { store } = fixture.application;
    const phones = store.listDevices().filter(item => item.kind === "mobile" && item.platform === "ios" && item.state === "active");
    const connections = store.listConnections().filter(item => item.deviceId === phones[0]?.id && item.state === "active");
    if (phase !== phases[offlineStep] || !phoneConnection || phones.length !== 1 || connections.length !== 1
      || connections[0]!.id !== phoneConnection) throw new Error("Missing the original phone or out-of-order offline creation.");
    const tasks = () => store.listSessions({}).filter(row => row.descriptor.title === offlineTitle);
    const sends = () => fixture.adapter(profile.id).sendCalls.filter(input => input.text === offlineText);
    if (phase === "offline-queue" || phase === "offline-reopen") {
      if (tasks().length || sends().length) throw new Error("A task was created before reconnecting.");
      // The runner verifies process termination before each listener cut.
      outage?.restore();
      outage = fixture.interruptPublicListener();
      offlineStep++;
      return { origin: fixture.baseUrl, project: `Project ${profile.displayName} target`, title: offlineTitle, text: offlineText };
    }
    if (phase === "offline-queued" || phase === "offline-reopened") {
      if (!outage?.attempts || tasks().length || sends().length) throw new Error("The new task did not remain offline.");
      const attempts = String(outage.attempts);
      if (phase === "offline-reopened") { outage.restore(); outage = undefined; }
      offlineStep++;
      return { attempts };
    }
    const completed = () => {
      const id = tasks()[0]?.descriptor.id;
      if (!id) return false;
      const inputs = store.listQueueItems({ sessionId: id }), runs = store.listRuns({ sessionId: id });
      if (inputs.length !== 1 || runs.length !== 1 || sends().length !== 1 || tasks().length !== 1) return false;
      const input = inputs[0]!, run = runs[0]!.descriptor;
      if (input.body.text !== offlineText || !input.operationId.endsWith("-first-input")
        || input.runId !== run.id || run.state !== "completed" || store.getSession(id).descriptor.targetId !== fixture.targetId(profile.id)) return false;
      return [input.operationId, input.operationId.slice(0, -"-first-input".length)].every(operationId => {
        const operation = store.getOperation(operationId);
        return operation.status === "completed" && operation.connectionId === phoneConnection;
      });
    };
    if (phase === "offline-sent") await waitFor(async () => completed(), Boolean, "the only original offline creation and first input", 40_000);
    if (!completed()) throw new Error("Opening the original task changed the first input or run.");
    offlineStep++;
    return {};
  };
  return { observe, close: () => outage?.restore(), title: offlineTitle, text: offlineText };
}

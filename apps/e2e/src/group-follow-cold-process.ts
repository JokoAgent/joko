import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

// Start with an empty process. Only the original Home's files and ports survive.
const [rootDirectory, port, internalPort, providerPort, sessionId, nativeId, answer, count] = process.argv.slice(2);
assert(rootDirectory && port && internalPort && providerPort && sessionId && nativeId && answer && count);
const prompts: string[] = [];
const home = await RealPiSystemFixture.start({
  rootDirectory, port: Number(port), internalPort: Number(internalPort), persistedProviderPort: Number(providerPort),
  enableInternalServer: true, taskSharing: true, workspaceTrusted: true,
  providerResponder: async ({ request }) => {
    const messages = request.body["messages"] as { role: string; content: unknown }[];
    prompts.push(JSON.stringify(messages.findLast(row => row.role === "user")?.content));
    return { kind: "text", text: "Read the decision." };
  }
});
try {
  const { store } = home.application;
  const deliveries = () => store.listQueueItems({ sessionId }).filter(item => item.operationId.startsWith("group-reply-"));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !deliveries().some(item => item.body.text.includes(answer) && item.state === "completed")) {
    await delay(50);
  }
  assert.equal(store.getSession(sessionId).descriptor.binding.nativeSessionId, nativeId);
  assert.equal(deliveries().length, Number(count));
  assert(deliveries().every(item => item.state === "completed"));
  assert.equal(deliveries().filter(item => item.body.text.includes(answer)).length, 1);
  assert.equal(prompts.filter(prompt => prompt.includes("Offline decision ")).length, 1);
  assert(prompts.some(prompt => prompt.includes(answer)));
  console.log("Original Pi conversation consumed one new reply.");
} finally {
  await home.close();
}

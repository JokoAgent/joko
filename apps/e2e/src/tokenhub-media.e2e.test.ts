import { randomUUID } from "node:crypto";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { CredentialKind, CredentialService, ModelInputModality, OperationMutationSchema, OperationState,
  PermissionMode, ProviderApiCompatibility, ProviderKind } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it("keeps TokenHub media in the original Pi task, records exact usage once and fences later video polls", { timeout: 120_000 }, async () => {
  const origin = "https://tokenhub.tencentmaas.com";
  const secret = "media-fixture-api-key";
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const upstream: { path: string; headers: Headers; body: unknown; redirect?: string }[] = [];
  const originalFetch = globalThis.fetch;
  const offered: string[][] = [];
  let next: { name: string; args: Record<string, unknown> } | undefined;
  let fixture: RealPiSystemFixture | undefined;
  try {
    // Keep the exact public route and stop the request at the HTTP boundary.
    for (const key of ["NO_PROXY", "no_proxy"]) vi.stubEnv(key, "127.0.0.1,localhost,tokenhub.tencentmaas.com");
    vi.stubGlobal("fetch", (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin !== origin) return originalFetch(input, init);
      upstream.push({ path: url.pathname, headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, redirect: init?.redirect });
      if (url.pathname === "/v1/wand/si-image/generation") return Response.json({ data: [{ b64_json: png }], tokenhub_usage: { total_tokens: "16384" } });
      if (url.pathname === "/v1/wand/vega-videos/tasks") return Response.json({ id: "original-vega-request" });
      if (url.pathname === "/v1/wand/vega-videos/tasks/original-vega-request") return Response.json({ status: "running" });
      return Response.json({ error: "Unexpected TokenHub request" }, { status: 400 });
    }) satisfies typeof fetch);
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const tool = next;
      if (!tool) return { kind: "text", text: "The media request returned." };
      next = undefined;
      const definitions = request.body["tools"] as readonly { function?: { name?: string } }[];
      offered.push(definitions.map(item => item.function?.name ?? ""));
      const name = definitions.find(definition => definition.function?.name?.endsWith(tool.name))?.function?.name;
      expect(name).toBeDefined();
      return { kind: "tool", name: name!, arguments: tool.args };
    } });
    const owner = await fixture.pair("Media owner");
    const { store, serverId } = fixture.application;
    const client = createClient(CredentialService, createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1",
      interceptors: [dispatch => request => { request.header.set("authorization", "Bearer " + owner.authKey); return dispatch(request); }] }));
    const mutate = (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) =>
      submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
    const saveKey = async (value: string) => {
      const ticket = (await client.beginCredentialUpload({ kind: CredentialKind.API_KEY, providerId: "" })).ticket!;
      expect((await fetch(new URL(ticket.relativeEndpoint, fixture!.baseUrl), { method: "PUT", headers: {
        authorization: "Bearer " + owner.authKey, "content-type": "application/octet-stream"
      }, body: value })).ok).toBe(true);
      const saved = await mutate({ case: "commitCredential", value: { credentialUploadTicketId: ticket.ticketId,
        credentialReferenceId: "media-test-key", displayName: "Media key", kind: CredentialKind.API_KEY, providerId: "" } });
      expect(saved.state, saved.error?.message).toBe(OperationState.SUCCEEDED);
    };
    await saveKey(secret);
    const added = await mutate({ case: "upsertProvider", value: { provider: { providerId: "my-media", displayName: "Media",
      kind: ProviderKind.CUSTOM_ENDPOINT, enabled: true, version: { revision: { value: 0n } }, runtimes: [{
        backendId: "pi", catalogPresetId: "tencent-tokenhub", endpoint: origin + "/v1", credentialOrigin: origin,
        apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, credentialReferenceId: "media-test-key",
        apiKeyEnvironment: "JOKO_MEDIA_TEST_KEY", authHeader: true,
        models: [{ modelId: "hy4-flash", displayName: "Chat", inputModalities: [ModelInputModality.TEXT] }]
      }] } } });
    expect(added.state, added.error?.message).toBe(OperationState.SUCCEEDED);
    const targetId = "workspace-real-pi";
    const target = store.getTarget(targetId);
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const task = async () => sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      targetId, backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const sessionId = await task();
    const other = await task();
    expect(fixture.application.providers!.describeTokenHubMediaRoute("pi", "my-media", "seedream-image-v5.5", "image_generation")).toBeDefined();
    expect(fixture.application.mcpRouter!.hasBridgeToolsForSession("joko-tokenhub-media", sessionId, targetId)).toBe(true);
    const run = async (session: string, name: string, args?: Record<string, unknown>, id: string = randomUUID()) => {
      if (args) next = { name, args };
      const generation = BigInt(store.getSession(session).descriptor.binding.generation);
      const operation = await submit(owner.clients.operation, owner.connectionId, sendInputMutation(session, generation, "Use " + name), id);
      const runId = queueRunIdFrom(operation);
      const finished = await waitFor(async () => store.getRun(runId).descriptor,
        entry => entry.state === "completed" || entry.state === "failed", "the TokenHub tool result", 20_000);
      expect(finished.state, finished.error?.code).toBe("completed");
      const result = store.listEvents({ sessionId: session }).find(item => item.runId === runId
        && item.payload.type === "tool_result" && item.payload.name.endsWith(name));
      if (result?.payload.type !== "tool_result") throw new Error("Missing media tool result for " + name + " among " + offered.flat().join(", "));
      return { result: result.payload, finished };
    };
    const imageRequest = randomUUID();
    const first = await run(sessionId, "tokenhub_image", { model: "pi/my-media/seedream-image-v5.5", prompt: "Fixture landscape" }, imageRequest);
    expect(first.result.isError, first.result.output).toBe(false);
    const { receipt, blobId } = JSON.parse(first.result.output) as { receipt: string; blobId: string };
    const blob = store.getArtifact(blobId).blob;
    expect(blob.mimeType).toBe("image/png");
    expect(Buffer.from((await fixture.application.artifacts.readBlob(blob)).data).toString("base64")).toBe(png);
    expect(store.findUsageObservationCounters(serverId, sessionId, receipt)).toMatchObject({ totalTokens: 16384, modelId: "seedream-image-v5.5" });
    expect(first.finished.usage?.totalTokens).toBeGreaterThanOrEqual(16384);
    expect(first.finished.usage?.costComplete).toBe(false);
    expect((await run(sessionId, "tokenhub_image", undefined, imageRequest)).result.output).toBe(first.result.output);
    expect(upstream).toHaveLength(1);
    expect(upstream[0]?.body).toEqual({ model: "seedream-image-v5.5", prompt: "Fixture landscape", size: "1024x1024", n: 1, response_format: "b64_json" });
    const video = await run(sessionId, "tokenhub_video", { model: "pi/my-media/wand-vega-video-1.5-pro", prompt: "A still lake." });
    expect(video.result.isError, video.result.output).toBe(false);
    const query = { receipt: (JSON.parse(video.result.output) as { receipt: string }).receipt };
    expect((await run(other, "tokenhub_status", query)).result.isError).toBe(true);
    expect(upstream).toHaveLength(2);
    expect(JSON.parse((await run(sessionId, "tokenhub_status", query)).result.output)).toMatchObject({ status: "pending" });
    expect(upstream.map(item => item.path)).toEqual(["/v1/wand/si-image/generation", "/v1/wand/vega-videos/tasks", "/v1/wand/vega-videos/tasks/original-vega-request"]);
    for (const item of upstream) {
      expect(item.headers.get("authorization")).toBe("Bearer " + secret);
      expect(item.redirect).toBe("error");
    }
    await saveKey("changed-secret");
    expect((await run(sessionId, "tokenhub_status", query)).result.isError).toBe(true);
    expect(upstream).toHaveLength(3);
    const evidence = JSON.stringify([store.findOperation(receipt), store.findOperation(query.receipt), store.listEvents({ sessionId })],
      (_, value) => typeof value === "bigint" ? String(value) : value);
    expect(evidence).not.toContain(secret);
    expect(evidence).not.toContain(png);
    expect(video.result.output).not.toContain("original-vega-request");
  } finally {
    try { await fixture?.close({ removeRoot: true }); }
    finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  }
});

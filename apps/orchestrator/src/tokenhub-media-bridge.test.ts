import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKENHUB_MEDIA_MODELS } from "@joko/contracts";
import { operationBodyHash, OperationalStore } from "@joko/store";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { PinnedHttpsAudioResultDownloader } from "./mcp-audio-result-mapping.js";
import { SessionHost } from "./session-host.js";
import { makeTestDirectory } from "./test-paths.js";
import { TokenHubMediaBridge } from "./tokenhub-media-bridge.js";
import { parseTokenHubResponse, prepareTokenHubRequest, tokenHubPollRequest } from "./tokenhub-media-protocol.js";

const imageHost = "aigc-output-image-1326893053.cos.ap-guangzhou.myqcloud.com";
const speechHost = "speech-1300828900.cos.accelerate.myqcloud.com";
const lookup = (id: string) => TOKENHUB_MEDIA_MODELS.find(item => item.id === id)!;
const base = "https://tokenhub.tencentmaas.com/v1/wand/";
const data = "data:image/png;base64,SGVsbG8=";
const load = async (ids: string[]) => ids.map(() => data);
const make = async (id: string, args: Record<string, unknown> = {}) => {
  const model = lookup(id);
  const request = await prepareTokenHubRequest(model, { model: "pi/personal/" + id,
    ...(model.purpose === "audio_speech" ? { text: "Test", voice_id: "voice" } : { prompt: "Test" }), ...args }, load);
  return { url: request.url.href, body: JSON.parse(request.body!) };
};

async function fixture() {
  const root = await makeTestDirectory(join(tmpdir(), "joko-tokenhub-"));
  const store = new OperationalStore(":memory:");
  onTestFinished(() => store.close());
  const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "vault.key")), storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, []);
  const origin = "https://tokenhub.tencentmaas.com";
  const disabled = new Set<string>();
  const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: "pi", modelEnabled: (_, __, id) => !disabled.has(id) });
  providers.initialize();
  const upload = async (kind: "api_key" | "header_secret") => {
    const ticket = credentials.createUploadTicket({ kind });
    credentials.upload(ticket.credentialUploadTicketId, "private-" + kind);
    return (await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, kind, displayName: "Key" })).credentialReferenceId;
  };
  await providers.upsert({ backendId: "pi", credentialOrigin: origin, provider: { id: "personal", catalogPresetId: "tencent-tokenhub",
    baseUrl: origin + "/v1", api: "openai-completions", apiKeyEnv: "TOKEN_KEY", authHeader: true,
    headers: { "X-Private": { env: "CHAT_HEADER" } }, models: [{ id: "hy4-flash" }] },
    credentialBindings: { TOKEN_KEY: await upload("api_key"), CHAT_HEADER: await upload("header_secret") }, enabled: true, displayName: "Personal",
    kind: "custom_endpoint", supportsLogin: false, supportsLogout: true, supportsRefresh: false });
  const sessionId = "task", targetId = "workspace", runId = "run", attemptId = "attempt", operationId = "owner-input";
  store.upsertBackend({ id: "pi", displayName: "Pi", version: "1", health: "healthy", adapterKind: "pi", instanceGeneration: 1,
    installationState: "installed", authenticationState: "authenticated", models: [], tools: [], diagnostics: [],
    capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]) });
  store.upsertTarget({ id: targetId, backendId: "pi", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({ id: sessionId, backendId: "pi", targetId, title: "Test", binding: { opaqueRef: "task.jsonl", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const owner = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: "test-digest" });
  const original = await artifacts.ingestBytes(Buffer.from("89504e470d0a1a0a", "hex"), { mimeType: "image/png", fileName: "source.png" });
  const body = { text: "Generate", images: [{ blob: original }], files: [], mentions: [], disposition: "prompt" as const };
  store.runAuthorizedOperation(owner.id, owner.authKeyDigest, { id: operationId, kind: "sendInput", body }, () => {
    store.createRun({ id: runId, sessionId, source: "user", state: "queued", createdAt: 1 }, { operationId });
    store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 1, startedAt: 1 });
    store.enqueueQueueItem({ id: "prompt", sessionId, operationId, runId, attemptId, disposition: "prompt", body });
    return { accepted: true };
  });
  expect(store.claimNextQueueItem({ sessionId, backendInstanceGeneration: 1 })?.id).toBe("prompt");
  const calls: string[] = [];
  const downloads: string[] = [];
  const failures = new Set<string>();
  const bridge = new TokenHubMediaBridge({ store, providers, artifacts, usageOwnerId: "service",
    captureOwner: (task, input) => host.captureOwnerInputConnection(task, input),
    fetch: async (url, init, dispatch) => {
      if (failures.has("revoke-before-post")) disabled.add("minimax-speech-2.8-hd");
      dispatch();
      expect(init.headers).toEqual({ authorization: "Bearer private-api_key", "content-type": "application/json" });
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      calls.push(url.href);
      if (failures.has("drop")) throw new Error("Injected failure private-api_key");
      if (failures.has("reject")) return Response.json({ error: "private-api_key" }, { status: 401 });
      if (url.pathname.endsWith("/sync_tts")) return Response.json({ data: { audio: "https://" + speechHost + "/speech.wav?ticket=private" }, usage: { total_tokens: "97" } });
      if (init.method === "POST") {
        expect(JSON.parse(String(init.body)).content[1].image_url.url).toBe("data:image/png;base64,iVBORw0KGgo=");
        return Response.json({ id: "original" });
      }
      return Response.json({ status: "succeeded", content: { video_url: "https://wandagentworker-1326893053.cos.ap-guangzhou.myqcloud.com/movie.mp4?ticket=private" },
        tokenhub_usage: { total_tokens: downloads.length === 0 ? 125 : 999 } });
    },
    download: async input => {
      input.guard();
      expect(input.allowedHosts).toEqual([new URL(input.url).hostname]);
      expect(input.rejectRedirects).toBe(true);
      expect(JSON.stringify(input)).not.toContain("private-api_key");
      downloads.push(input.url);
      if (failures.has("download")) throw new Error("Download failed for " + input.url);
      if (failures.has("revoke")) disabled.add("minimax-speech-2.8-hd");
      return Buffer.from(input.url.includes("speech.wav") ? "524946462400000057415645666d74201000000001000100401f0000803e0000020010006461746100000000"
        : "000000186674797069736f6d0000020069736f6d6d703431", "hex");
    }
  });
  const context = { sessionId, targetId, generation: 1, localProductScope: true as const, inputQueueItem: { id: "prompt", attemptId, runId },
    assertCurrent: vi.fn(), assertNativeRoot: vi.fn(), nativeRootQueueInput: { queueItemId: "prompt", assertCurrent: vi.fn() } };
  const call = (name: string, args: Record<string, unknown>, id: string) => bridge.callTool(name, args, undefined, {
    ...context, providerGeneration: bridge.generation, requestIdentity: id.repeat(64), requestBodyHash: operationBodyHash({ name, args })
  });
  return { bridge, context, store, call, calls, downloads, failures, disabled, original };
}

describe("TokenHub media bridge", () => {
  const speechArgs = { model: "pi/personal/minimax-speech-2.8-hd", text: "Test", voice_id: "voice", audio_format: "wav" };
  it("uses the owner key once and publishes speech without returning or recording a signed URL", async () => {
    const { call, calls, downloads, store } = await fixture();
    const result = await call("tokenhub_speech", speechArgs, "a");
    expect(result.structuredContent?.["status"]).toBe("done");
    expect(result.hostArtifacts?.[0]?.blob.mimeType).toBe("audio/wav");
    const receipt = String(result.structuredContent?.["receipt"]);
    expect(JSON.stringify([result, store.findOperation(receipt)], (_, value) => typeof value === "bigint" ? String(value) : value)).not.toMatch(/ticket=|private-|speech-1300828900/);
    expect((await call("tokenhub_speech", speechArgs, "a")).structuredContent).toEqual(result.structuredContent);
    expect(calls).toEqual([base + "minimax-tts/sync_tts"]);
    expect(downloads).toHaveLength(1);
    expect(store.getRun("run").descriptor.usage).toMatchObject({ totalTokens: 97, costComplete: false });
  });

  it("accepts only current input frames, retries a failed clip transfer and never double counts a changed poll", async () => {
    const { call, calls, store, failures, downloads, original } = await fixture();
    const args = { model: "pi/personal/wand-vega-video-1.0-lite", prompt: "Test", first_frame_blob_id: original.id };
    await expect(call("tokenhub_video", { ...args, first_frame_blob_id: "foreign" }, "b")).rejects.toThrow();
    await expect(call("tokenhub_image", args, "b")).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const pending = await call("tokenhub_video", args, "b");
    const query = { receipt: pending.structuredContent?.["receipt"] };
    expect(pending.structuredContent?.["status"]).toBe("pending");
    failures.add("download");
    expect((await call("tokenhub_status", query, "c")).structuredContent?.["status"]).toBe("download_unavailable");
    expect(store.getRun("run").descriptor.usage?.totalTokens).toBe(125);
    failures.clear();
    const done = await call("tokenhub_status", query, "d");
    expect(done.hostArtifacts?.[0]?.blob.mimeType).toBe("video/mp4");
    expect((await call("tokenhub_status", query, "e")).structuredContent).toEqual(done.structuredContent);
    expect(downloads).toHaveLength(2);
    expect(calls).toEqual([base + "vega-videos/tasks", base + "vega-videos/tasks/original", base + "vega-videos/tasks/original"]);
    expect(store.getRun("run").descriptor.usage?.totalTokens).toBe(125);
  });

  it("fences stale native inputs, model changes before dispatch and revoked access during delivery", async () => {
    const { bridge, context, call, calls, failures, disabled, store } = await fixture();
    const proof = { ...context, providerGeneration: bridge.generation, requestBodyHash: "bound", requestIdentity: "a".repeat(64) };
    await expect(bridge.callTool("tokenhub_speech", speechArgs, undefined, { ...proof, assertNativeRoot: undefined })).rejects.toThrow();
    await expect(bridge.callTool("tokenhub_speech", speechArgs, undefined, { ...proof, nativeRootQueueInput: { queueItemId: "other", assertCurrent: vi.fn() } })).rejects.toThrow();
    failures.add("revoke-before-post");
    await expect(call("tokenhub_speech", speechArgs, "b")).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(store.findOperation("mcp-tokenhub:" + "b".repeat(64))).toBeUndefined();
    expect(bridge.tools.map(tool => tool.name)).not.toContain("tokenhub_speech");
    failures.clear(); disabled.clear();
    failures.add("revoke");
    await expect(call("tokenhub_speech", speechArgs, "c")).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(store.getOperation("mcp-tokenhub:" + "c".repeat(64)).status).toBe("failed");
  });

  it.each([["drop", "submission_unknown"], ["reject", "failed"]] as const)("does not repeat a paid request after %s", async (failure, status) => {
    const { call, failures, calls } = await fixture();
    failures.add(failure);
    const submit = () => call("tokenhub_speech", speechArgs, "e");
    const result = await submit();
    expect(result.structuredContent?.["status"]).toBe(status);
    expect(JSON.stringify(result)).not.toContain("private-api_key");
    failures.clear();
    expect((await submit()).structuredContent).toEqual(result.structuredContent);
    expect(calls).toHaveLength(1);
  });
});

describe("TokenHub media protocols", () => {
  it.each([
    ["seedream-image-v5.5", "si-image/generation"],
    ["minimax-image-h3-highspeed", "minimax-image/generation"],
    ["custom-model-gn-v4", "gn-image/generation"],
    ["custom-model-gn-v3.0", "gn-image/generation"],
    ["custom-model-og-v2.6-s", "og-image/generation"]
  ] as const)("constrains %s to its own request and result shape", async (id, path) => {
    const model = lookup(id);
    const fresh = await make(id);
    expect(fresh.url).toBe(base + path);
    expect(fresh.body.model).toBe(id);
    const edit = { image_blob_ids: ["a", "b"] };
    if (model.supportsImages) {
      expect(fresh.body.response_format).toBe("b64_json");
      const { body, url } = await make(id, edit);
      if (id.startsWith("seedream")) {
        expect(body).toMatchObject({ images: [data, data], size: "1024x1024", n: 1 });
        expect(url).toBe(fresh.url);
      } else {
        expect(body).toMatchObject({ images: [{ image_url: data }, { image_url: data }], output_format: "jpeg", area: "1K" });
        expect(url).toBe(base + "minimax-image/edits");
      }
      expect(parseTokenHubResponse(model, { data: [{ b64_json: "SGVsbG8=" }], tokenhub_usage: { total_tokens: "235" } }))
        .toEqual({ kind: "complete", content: { bytes: Buffer.from("Hello") }, totalTokens: 235 });
      for (const invalid of ["not base64", data, "https://unrelated.example/file.png"]) {
        expect(() => parseTokenHubResponse(model, { data: [{ b64_json: invalid }] })).toThrow();
      }
    } else {
      await expect(make(id, edit)).rejects.toThrow();
      const url = "https://" + imageHost + "/asset.png?ticket=fixture";
      const response = (asset: string) => id.startsWith("custom-model-gn") ? {
        candidates: [{ content: { parts: [{ text: "ignore" }, { inlineData: { data: asset } }] } }]
      } : { data: [{ url: asset }] };
      expect(parseTokenHubResponse(model, response(url))).toMatchObject({ kind: "complete", content: { url, host: imageHost } });
      expect(() => parseTokenHubResponse(model, response("https://" + speechHost + "/asset.png"))).toThrow();
      if (id.startsWith("custom-model-gn")) {
        expect(fresh.body).toMatchObject({ contents: [{ parts: [{ text: "Test" }] }], generationConfig: { responseModalities: ["IMAGE"] } });
      } else expect(fresh.body).toMatchObject({ prompt: "Test", quality: "low", size: "1024x1024", n: 1 });
    }
    await expect(make(id, { voice_id: "voice" })).rejects.toThrow();
  });

  it.each([
    ["minimax-video-h3-max", "minimax-video-v2/generation", "480P", 5, "aigc-output-video-1326893053", 15],
    ["wand-vega-video-1.0-lite", "vega-videos/tasks", "768P", 5, "wandagentworker-1326893053", 15],
    ["wand-vega-video-1.5-lite", "vega-videos/tasks", "720P", 5, "wandagentworker-1326893053", 30],
    ["wand-vega-video-1.0-pro", "vega-videos/tasks", "720P", 5, "wandagentworker-1326893053", 15],
    ["wand-vega-video-1.5-pro", "vega-videos/tasks", "720P", 5, "wandagentworker-1326893053", 30],
    ["wand-vega-video-1.0-rtc", "vega-videos-rtc/generation/async", "480P", 4, "platform-wand-aigc-vega-videogen-1326893053", 15]
  ] as const)("pins %s submission, frame order, original poll, delivery host and usage", async (id, path, resolution, duration, hostPrefix, maximum) => {
    const model = lookup(id);
    expect(await make(id)).toMatchObject({ url: base + path, body: { model: id, content: [{ type: "text", text: "Test" }], duration, resolution } });
    expect((await make(id, { first_frame_blob_id: "a", last_frame_blob_id: "b" })).body.content).toEqual([
      { type: "text", text: "Test" }, { type: "image_url", image_url: { url: data }, role: "first_frame" },
      { type: "image_url", image_url: { url: data }, role: "last_frame" }
    ]);
    expect((await make(id, { reference_image_blob_ids: ["a"], duration: maximum })).body.content[1]).toMatchObject({ role: "reference_image" });
    await expect(make(id, { duration: maximum + 1 })).rejects.toThrow();
    await expect(make(id, { first_frame_blob_id: "a", reference_image_blob_ids: ["b"] })).rejects.toThrow();
    await expect(make(id, { resolution: resolution === "768P" ? "720P" : id.startsWith("minimax") ? "1080P" : "768P" })).rejects.toThrow();
    const standard = path === "vega-videos/tasks";
    const rtc = id.endsWith("rtc");
    const pending = parseTokenHubResponse(model, standard ? { id: "original" } : { task_id: "original" });
    expect(pending).toEqual({ kind: "pending", taskId: "original" });
    expect(tokenHubPollRequest(model, "original").url.href).toBe(base + path.split("/")[0] + "/tasks/original");
    for (const taskId of ["", "../secrets", "%2Fadmin", "id?token=other", "x".repeat(257)]) {
      expect(() => tokenHubPollRequest(model, taskId)).toThrow();
      expect(() => parseTokenHubResponse(model, { id: taskId, task_id: taskId })).toThrow();
    }
    const host = hostPrefix + ".cos.ap-guangzhou.myqcloud.com";
    const url = "https://" + host + "/asset.mp4?ticket=fixture";
    const wrapped = (status: string, value: string) => {
      const task = { status, content: standard ? { video_url: value } : { url: value }, usage: { total_tokens: "741" } };
      return { ...(standard ? task : { task }), tokenhub_usage: { total_tokens: 31 } };
    };
    expect(parseTokenHubResponse(model, wrapped("succeeded", url), "original")).toEqual({
      kind: "complete", content: { host, url }, totalTokens: rtc ? 741 : 31
    });
    expect(parseTokenHubResponse(model, wrapped("running", url), "original").kind).toBe("pending");
    expect(parseTokenHubResponse(model, wrapped("failed", url), "original").kind).toBe("failed");
    expect(() => parseTokenHubResponse(model, wrapped("succeeded", url.replace(host, host + ".example.org")), "original")).toThrow();
    expect(() => parseTokenHubResponse(model, { ...wrapped("succeeded", url), task_id: "other", id: "other" }, "original")).toThrow();
  });

  it("uses only the dedicated speech shape and never follows a redirect, including a subdomain of a signed host", async () => {
    const id = "minimax-speech-2.8-hd", model = lookup(id);
    expect(await make(id, { speed: 1.5, pitch: 2, volume: 0.8, audio_format: "wav" })).toEqual({
      url: base + "minimax-tts/sync_tts", body: { model: id, text: "Test", stream: false, output_format: "url",
        voice_setting: { voice_id: "voice", speed: 1.5, pitch: 2, vol: 0.8 },
        audio_setting: { format: "wav", sample_rate: 32000, channel: 1, bitrate: 128000 } }
    });
    const url = "https://" + speechHost + "/speech.mp3?ticket=fixture";
    const response = { data: { audio: url }, base_resp: { status_code: 0 }, usage: { total_tokens: 42 }, tokenhub_usage: { total_tokens: 7 } };
    expect(parseTokenHubResponse(model, response)).toEqual({ kind: "complete", content: { host: speechHost, url }, totalTokens: 42 });
    expect(parseTokenHubResponse(model, { ...response, base_resp: { status_code: 401 } })).toEqual({ kind: "failed" });
    expect(parseTokenHubResponse(model, { ...response, usage: { total_tokens: "2.3" } })).toMatchObject({ totalTokens: undefined });
    for (const value of ["https://127.0.0.1/asset", "http://" + speechHost + "/asset", "https://user:pw@" + speechHost + "/asset",
      "https://" + speechHost + ":8443/asset", "https://sub." + speechHost + "/asset", url + "#secret"]) {
      expect(() => parseTokenHubResponse(model, { ...response, data: { audio: value } })).toThrow();
    }
    const request = vi.fn(async () => ({ status: 302, headers: { location: "https://sub." + speechHost + "/audio" }, bytes: new Uint8Array() }));
    const downloader = new PinnedHttpsAudioResultDownloader({ resolveAddresses: async () => ["8.8.8.8"], request });
    await expect(downloader.download({ url, allowedHosts: [speechHost], maximumBytes: 32, guard: () => undefined, rejectRedirects: true })).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
    for (const invalid of [{ voice_id: "" }, { text: "" }, { speed: 2.01 }, { image_blob_ids: ["a"] }, { prompt: "read" }]) {
      await expect(make(id, invalid)).rejects.toThrow();
    }
  });

  it("refuses custom destination, body, credentials, tool-supplied media URLs and disabled image inputs", async () => {
    for (const model of TOKENHUB_MEDIA_MODELS) {
      for (const invalid of [{ url: "https://elsewhere.test" }, { endpoint: "/other" }, { headers: { authorization: "foreign" } },
        { body: { model: "other" } }, { images: ["https://elsewhere.test/file.png"] }]) {
        await expect(make(model.id, invalid)).rejects.toThrow();
      }
      const denied = vi.fn(load);
      await expect(prepareTokenHubRequest({ ...model, supportsImages: false }, { model: model.id, prompt: "Test",
        ...(model.purpose === "video_generation" ? { first_frame_blob_id: "a" } : { image_blob_ids: ["a"] }) }, denied)).rejects.toThrow();
      expect(denied).not.toHaveBeenCalled();
    }
  });
});

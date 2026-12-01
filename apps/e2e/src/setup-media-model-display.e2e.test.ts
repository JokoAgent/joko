import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { CredentialKind, CredentialService, OperationMutationSchema, OperationState } from "@joko/contracts";
import { expect, it } from "vitest";
import { submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

it("keeps the original image surface, credential and native model IDs while reading local public display names", { timeout: 120_000 }, async () => {
  const node = await RealPiSystemFixture.start();
  try {
    const owner = await node.pair("Image catalog owner");
    const target = { backendId: "pi", providerId: "gemini", surfaceId: "image-generation" };
    const modelId = "gemini/gemini-3-pro-image";
    const getSurface = async () => (await owner.clients.backend.getProvider(target)).provider!.credentialSurfaces.find(row => row.surfaceId === target.surfaceId)!;
    const getRegisteredModels = () => node.application.extensionImageModels!().filter(row => row.providerId === target.providerId);
    await expect(node.anonymous.backend.getProvider(target)).rejects.toMatchObject({ code: Code.Unauthenticated });
    const original = await getSurface();
    expect(original.configured).toBe(false); expect(getRegisteredModels()).toEqual([]);
    const file = join(node.application.config.dataDirectory, "model-catalog-overrides.json");
    await writeFile(file, JSON.stringify({ version: 1, baseModels: { [modelId]: { name: "Study image model" },
      "openai/gpt-image-2": { name: "Unrelated image model" } } }));
    const renamed = original.models.map(row => row.modelId === modelId ? { ...row, displayName: "Study image model" } : row);
    expect(await getSurface()).toEqual({ ...original, models: renamed });
    expect(getRegisteredModels()).toEqual([]);
    const credentials = createClient(CredentialService, createConnectTransport({ baseUrl: node.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", `Bearer ${owner.authKey}`); return next(request); }] }));
    const ticket = (await credentials.beginCredentialUpload({ backendId: target.backendId, providerId: target.providerId,
      credentialSurfaceId: target.surfaceId, kind: CredentialKind.API_KEY })).ticket!;
    const response = await fetch(new URL(ticket.relativeEndpoint, node.baseUrl), { method: "PUT",
      headers: { authorization: `Bearer ${owner.authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from("local-fixture-image-key") });
    expect(response.ok).toBe(true);
    const set = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload: {
      case: "commitProviderCredentialSurface", value: { ...target, credentialUploadTicketId: ticket.ticketId }
    } }), randomUUID());
    expect(set.state, set.error?.message).toBe(OperationState.SUCCEEDED);
    expect(await getSurface()).toEqual({ ...original, configured: true, models: renamed });
    const catalog = (models: typeof renamed) => models.map(row => ({ id: row.modelId, name: row.displayName, providerId: target.providerId }))
      .sort((a, b) => a.id.localeCompare(b.id, "en"));
    expect(getRegisteredModels()).toEqual(catalog(renamed));
    await writeFile(file, '{"version":1,"baseModels":{}}');
    expect(getRegisteredModels()).toEqual(catalog(original.models));
    expect((await getSurface()).configured).toBe(true);
    const cleared = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload: {
      case: "clearProviderCredentialSurface", value: target
    } }), randomUUID());
    expect(cleared.state).toBe(OperationState.SUCCEEDED);
    expect(await getSurface()).toEqual(original); expect(getRegisteredModels()).toEqual([]);
  } finally { await node.close({ removeRoot: true }); }
});

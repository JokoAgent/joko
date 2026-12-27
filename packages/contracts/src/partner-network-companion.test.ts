import { clone, create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ConfigurePartnerNetworkCompanionResponseSchema, PartnerNetworkActorSchema, PartnerNetworkCompanionSettingsSchema,
  PartnerNetworkRoomSchema, type ConfigurePartnerNetworkCompanionRequest } from "./gen/joko/v1/partner_network_pb.js";
import { NetworkCompanionEditor } from "./partner-network-companion.js";

function fixture() {
  const calls: ConfigurePartnerNetworkCompanionRequest[] = [];
  const original = create(ConfigurePartnerNetworkCompanionResponseSchema, { revision: 3n, settings: {}, supportsModelSources: true,
    models: ["home", "hosted"].map(backendId => ({ name: "Original", route: { backendId,
      selection: { model: { modelId: "model", providerId: "provider" } } } })),
    modelSources: [{ backendId: "hosted", executionDeviceId: "pc", name: "Office", key: "grant" }],
    modelGroupRevision: 7n, modelGroups: [{ groupId: "group", name: "Review" }] });
  const api = { async configurePartnerNetworkCompanion(request: ConfigurePartnerNetworkCompanionRequest) {
    calls.push(request);
    const response = clone(ConfigurePartnerNetworkCompanionResponseSchema, original);
    if (request.replacement) {
      response.settings = clone(PartnerNetworkCompanionSettingsSchema, request.replacement);
      response.revision++;
      if (calls.length === 2) {
        response.settings = create(PartnerNetworkCompanionSettingsSchema, { modelOverride: original.models[0]!.route });
        response.supportsModelSources = false;
        response.modelSources = [];
        response.modelGroups = [];
      }
    }
    return response;
  } };
  const editor = new NetworkCompanionEditor(api, create(PartnerNetworkRoomSchema), create(PartnerNetworkActorSchema), () => crypto.randomUUID(), () => {});
  return { calls, original, editor };
}

describe("group companion model receipts", () => {
  it.each(["1", "group:group"])("rejects a same-name local model receipt and checks the original operation again for %s", async value => {
    const { editor, calls } = fixture();
    await editor.load();
    editor.setRoute(value);
    await editor.save();
    expect(editor.failed).toBe(true);
    expect(editor.saved).toBe(false);
    expect(editor.selectedRoute).toBe(value);
    await editor.save();
    expect(calls[2]).toBe(calls[1]);
    expect(editor.saved).toBe(true);
    expect(editor.selectedRoute).toBe(value);
  });

  it("keeps a stale paired choice unavailable until the owner explicitly reselects its new grant", async () => {
    const { editor, calls, original } = fixture();
    original.settings = create(PartnerNetworkCompanionSettingsSchema, {
      modelOverride: original.models[1]!.route, executionDeviceId: "pc", modelSourceKey: "revoked" });
    await editor.load();
    expect(editor.missing).toBe(true);
    editor.setPrompt("Do not change the route");
    await editor.save();
    expect(calls).toHaveLength(1);
    editor.setRoute("1");
    expect(editor.draft?.modelSourceKey).toBe("grant");
    expect(editor.missing).toBe(false);
  });

  it("requires a fresh group choice before enabling a new machine and clears its grant with a manual model", async () => {
    const { editor, calls, original } = fixture();
    original.settings = create(PartnerNetworkCompanionSettingsSchema, { taskModelGroupId: "group" });
    Object.assign(original.modelGroups[0]!, { sourceBackendIds: ["hosted"], modelSourceKey: "approved-set" });
    await editor.load();
    expect(editor.missing).toBe(true);
    editor.setPrompt("New office");
    await editor.save();
    expect(calls).toHaveLength(1);
    editor.setRoute("group:group");
    expect(editor.missing).toBe(false);
    expect(editor.draft?.groupModelSourceKey).toBe("approved-set");
    editor.setRoute("0");
    expect(editor.draft?.groupModelSourceKey).toBe("");
  });
});

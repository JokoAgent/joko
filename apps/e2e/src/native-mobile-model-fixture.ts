import { create } from "@bufbuild/protobuf";
import { capabilityNames, OperationMutationSchema, OperationState } from "@joko/contracts";
import { PI_LIKE_PROFILE, type FakeAdapterProfile } from "@joko/testkit";

import { InstrumentedFakeAdapter, type OrchestratorE2eFixture } from "./fixture.js";
import { submit } from "./operations.js";

export const mobileFavoriteModel = { providerId: "test", modelId: "text" };

export function nativeMobileModelProfile(extraCapabilities: FakeAdapterProfile["capabilities"]): FakeAdapterProfile {
  return { ...PI_LIKE_PROFILE, models: PI_LIKE_PROFILE.models.map(model => model.providerId === mobileFavoriteModel.providerId
    ? { ...model, supportsFastMode: true } : model), capabilities: [
    ...PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "model.fast_mode" ? { key: capability.key, supported: true } : capability),
    { key: capabilityNames.modelList, supported: true }, ...extraCapabilities
  ] };
}

export class NativeMobileModelAdapter extends InstrumentedFakeAdapter {
  override async describe() {
    const backend = await super.describe();
    return { ...backend, providers: [
      { providerId: "test", displayName: "Test" }, { providerId: "vision", displayName: "Vision" }
    ].map(provider => ({ ...provider, api: "test", authenticationState: "not_required" as const,
      loginMethods: [], supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false })) };
  }
}

export async function provisionMobileModelFavorites(manager: Awaited<ReturnType<OrchestratorE2eFixture["pair"]>>, backendId: string): Promise<void> {
  for (const [favoriteId, effortId, fastMode] of [["native-off", "off", false], ["native-medium-fast", "medium", true]] as const) {
    const revision = (await manager.clients.settings.getSettings({})).settings?.modelFavorites?.revision?.value ?? 0n;
    const saved = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updateModelFavorites", value: { expectedRevision: { value: revision }, change: {
        case: "add", value: { favoriteId, backendId, selection: { model: mobileFavoriteModel, effortId, fastMode } }
      } } }
    }));
    if (saved.state !== OperationState.SUCCEEDED) throw new Error(`Could not provision the ${favoriteId} native model favorite.`);
  }
}

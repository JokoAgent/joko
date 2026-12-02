import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { OrchestratorApplication } from "../application.js";
import { SpeechError } from "./speech-error.js";

const action = contract.DesktopVoiceConversationAction;
const permitted = new Set([action.SNAPSHOT, action.SAVE_PREFERENCE, action.START, action.REALTIME_INPUT,
  action.REALTIME_READ, action.INTERRUPT, action.PROMOTE, action.END]);

type MobileVoiceHost = Pick<OrchestratorApplication, "connections" | "store" | "desktopVoiceConversation"> & {
  partners?: Pick<NonNullable<OrchestratorApplication["partners"]>, "getPartner">;
};
export function createMobilePartnerVoiceService(application: MobileVoiceHost): ServiceImpl<typeof contract.MobilePartnerVoiceService> {
  return { controlMobilePartnerVoice: async (request, context) => {
    const connection = application.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    const control = request.control;
    if (!control || !request.partnerId || !control.sessionId || control.windowId || control.playbackOnly
      || !permitted.has(control.action)) throw new ConnectError("Invalid mobile Partner voice request.", Code.InvalidArgument);
    const manager = application.desktopVoiceConversation;
    if (!manager || !application.partners) throw new ConnectError("Partner voice is unavailable.", Code.Unavailable);
    const partners = application.partners;
    const assertCurrent = () => {
      application.connections.fence(connection);
      const device = application.store.getDevice(connection.deviceId);
      if (device.kind !== "mobile" || device.state !== "active") throw new ConnectError("A paired mobile device is required.", Code.PermissionDenied);
      const partner = partners.getPartner(request.partnerId);
      if (partner.lifecycle !== "active" || partner.initializationState !== "ready" || partner.pauseCleanupPending
        || partner.canonicalSessionId !== control.sessionId) throw new ConnectError("The Partner voice task changed.", Code.FailedPrecondition);
    };
    assertCurrent();
    const authority = { connection, assertCurrent, realtimePreferenceOnly: true };
    const owned = create(contract.ControlDesktopVoiceConversationRequestSchema, { ...control, windowId: "mobile-partner" });
    try {
      if (owned.action === action.START && !contract.isRealtimeProtocol(owned.selection?.protocol ?? "")) {
        throw new ConnectError("Choose a realtime Partner model.", Code.InvalidArgument);
      }
      if (owned.action === action.SAVE_PREFERENCE) {
        if (!owned.preference || owned.preference.realtime && !contract.isRealtimeProtocol(owned.preference.realtime.protocol)) {
          throw new ConnectError("Choose a realtime Partner preference.", Code.InvalidArgument);
        }
        owned.preference = create(contract.DesktopVoiceConversationPreferenceSchema, {
          realtime: owned.preference.realtime, revision: owned.preference.revision });
      }
      const state = await manager.control(owned, authority);
      assertCurrent();
      return create(contract.ControlMobilePartnerVoiceResponseSchema, { state });
    } catch (error) {
      if (error instanceof SpeechError) throw new ConnectError(error.message, Code.FailedPrecondition);
      throw error;
    }
  } };
}

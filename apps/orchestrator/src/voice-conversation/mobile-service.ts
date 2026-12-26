import { createHash } from "node:crypto";
import type { ConnectionRecord } from "@joko/store";
import { create, equals } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { OrchestratorApplication } from "../application.js";
import { ProjectionPulse } from "../projection-pulse.js";
import { assertCarPlayTask, carPlayConclusion, carPlayTasks, needsPhone, type CarPlayHost } from "./car-play-tasks.js";
import { SpeechError } from "./speech-error.js";

const action = contract.DesktopVoiceConversationAction;
const permitted = new Set([action.SNAPSHOT, action.SAVE_PREFERENCE, action.START, action.REALTIME_INPUT,
  action.REALTIME_READ, action.INTERRUPT, action.PROMOTE, action.END]);

type MobileVoiceHost = CarPlayHost & Pick<OrchestratorApplication, "connections" | "store" | "desktopVoiceConversation"> & {
  partners?: Pick<NonNullable<OrchestratorApplication["partners"]>, "getPartner">;
};
function assertMobile(application: MobileVoiceHost, connection: ConnectionRecord, car: boolean) {
  application.connections.fence(connection);
  const device = application.store.getDevice(connection.deviceId);
  if (device.kind !== "mobile" || device.state !== "active" || car && device.platform.toLowerCase() !== "ios") {
    throw new ConnectError("An active paired mobile device is required.", Code.PermissionDenied);
  }
}

const taskChanges = new Set(["device_changed", "target_catalog_changed", "session_changed", "run_state", "queue_update",
  "interaction_opened", "interaction_resolved", "interaction_dismissed", "message_complete", "message_deleted",
  "session_reset", "context_cleared", "history_pruned", "runtime_handoff", "native_session_changed"]);

export function createMobilePartnerVoiceService(application: MobileVoiceHost, shutdown?: AbortSignal): ServiceImpl<typeof contract.MobilePartnerVoiceService> {
  return {
    watchCarPlayTasks: async function* (_request, context) {
      const connection = application.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      assertMobile(application, connection, true);
      const signal = shutdown ? AbortSignal.any([shutdown, context.signal]) : context.signal;
      const pulse = new ProjectionPulse(signal);
      const revoke = application.connections.onRevoked(connection.id, () => pulse.close());
      const release = application.store.subscribe(event => { if (taskChanges.has(event.payload.type)) pulse.notify(); });
      let previous: contract.WatchCarPlayTasksResponse | undefined;
      try {
        do {
          if (signal.aborted) return;
          assertMobile(application, connection, true);
          const projection = create(contract.WatchCarPlayTasksResponseSchema, { tasks: carPlayTasks(application) });
          if (!previous || !equals(contract.WatchCarPlayTasksResponseSchema, previous, projection)) {
            previous = projection;
            yield projection;
          }
        } while (await pulse.next());
      } finally { release(); revoke(); pulse.close(); }
    },
    readCarPlayConclusion: async (request, context) => {
      const connection = application.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      assertMobile(application, connection, true);
      context.signal.throwIfAborted();
      return create(contract.ReadCarPlayConclusionResponseSchema, { text: carPlayConclusion(application, request) });
    },
    controlMobilePartnerVoice: async (request, context) => {
      const connection = application.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      const control = request.control;
      if (!control || !request.partnerId || !control.sessionId || control.windowId || control.playbackOnly
        || !permitted.has(control.action)) throw new ConnectError("Invalid mobile Partner voice request.", Code.InvalidArgument);
      const manager = application.desktopVoiceConversation;
      if (!manager || !application.partners) throw new ConnectError("Partner voice is unavailable.", Code.Unavailable);
      const partners = application.partners;
      const car = request.carPlay !== undefined, task = request.carPlay?.recentTask === true;
      if (car && (control.action === action.SAVE_PREFERENCE || control.action === action.PROMOTE)) {
        throw new ConnectError("Use the phone for this action.", Code.PermissionDenied);
      }
      if (task) assertMobile(application, connection, true);
      const preferenceId = task ? partners.getPartner(request.partnerId).canonicalSessionId : control.sessionId;
      if (!preferenceId || task && preferenceId === control.sessionId) throw new ConnectError("Choose a current voice.", Code.FailedPrecondition);
      const assertCurrent = () => {
        assertMobile(application, connection, car);
        const partner = partners.getPartner(request.partnerId);
        if (partner.lifecycle !== "active" || partner.initializationState !== "ready" || partner.pauseCleanupPending
          || partner.canonicalSessionId !== preferenceId) throw new ConnectError("The Partner voice task changed.", Code.FailedPrecondition);
        if (task) assertCarPlayTask(application, control.sessionId, control.sessionGeneration, false);
        else if (car && needsPhone(application.store, control.sessionId)) throw new ConnectError("Check this request on the phone.", Code.FailedPrecondition);
      };
      assertCurrent();
      if (task && (control.action === action.START || control.action === action.SNAPSHOT && !control.callId)) {
        assertCarPlayTask(application, control.sessionId, control.sessionGeneration, true);
      }
      const authority = { connection, assertCurrent, realtimePreferenceOnly: true, ...(task ? { carPlayVoiceSessionId: preferenceId } : {}) };
      const windowId = task ? "mobile-task-" + createHash("sha256").update(preferenceId).digest("hex") : "mobile-partner";
      const owned = create(contract.ControlDesktopVoiceConversationRequestSchema, { ...control, windowId });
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
    }
  };
}

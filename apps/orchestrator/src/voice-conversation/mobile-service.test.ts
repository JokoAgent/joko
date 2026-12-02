import { create } from "@bufbuild/protobuf";
import { createContextValues, createHandlerContext } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createMobilePartnerVoiceService } from "./mobile-service.js";

const rpc = contract.MobilePartnerVoiceService.method.controlMobilePartnerVoice;
function fixture() {
  const connection = { id: "phone-connection", deviceId: "phone" };
  const device = { kind: "mobile", state: "active" };
  const partner = { lifecycle: "active", initializationState: "ready", canonicalSessionId: "task" };
  const state = create(contract.ControlDesktopVoiceConversationResponseSchema);
  const control = vi.fn(async (_: contract.ControlDesktopVoiceConversationRequest, authority: { assertCurrent(): void }) => {
    authority.assertCurrent(); return state;
  });
  const fence = vi.fn();
  const service = createMobilePartnerVoiceService({
    connections: { authenticate: vi.fn(() => connection), fence }, store: { getDevice: () => device },
    partners: { getPartner: () => partner }, desktopVoiceConversation: { control }
  } as unknown as Parameters<typeof createMobilePartnerVoiceService>[0]);
  const context = createHandlerContext({ service: contract.MobilePartnerVoiceService, method: rpc,
    protocolName: "connect", requestMethod: "POST", url: "http://localhost", contextValues: createContextValues() });
  const call = (patch: Partial<Omit<contract.ControlDesktopVoiceConversationRequest, "$typeName" | "$unknown">> = {}) => service.controlMobilePartnerVoice(
    create(contract.ControlMobilePartnerVoiceRequestSchema, { partnerId: "partner", control: {
      sessionId: "task", sessionGeneration: 3n, action: contract.DesktopVoiceConversationAction.SNAPSHOT, ...patch
    } }), context);
  return { device, partner, call, control, fence };
}

describe("paired mobile Partner voice", () => {
  it("binds the call to the original connection and canonical Partner and rechecks it after an await", async () => {
    const f = fixture();
    await f.call();
    expect(f.control.mock.calls[0]?.[0]).toMatchObject({ windowId: "mobile-partner", sessionGeneration: 3n });
    expect(f.fence).toHaveBeenCalledTimes(3);
    f.control.mockImplementationOnce(async () => { f.partner.canonicalSessionId = "replacement"; return create(contract.ControlDesktopVoiceConversationResponseSchema); });
    await expect(f.call()).rejects.toThrow("Partner voice task changed");
  });
  it("rejects foreign devices, window substitution, desktop-only actions and non-duplex models before opening audio", async () => {
    const f = fixture();
    f.device.kind = "web"; await expect(f.call()).rejects.toThrow("paired mobile");
    f.device.kind = "mobile";
    await expect(f.call({ windowId: "desktop" })).rejects.toThrow("Invalid mobile");
    await expect(f.call({ action: contract.DesktopVoiceConversationAction.SPEAK })).rejects.toThrow("Invalid mobile");
    await expect(f.call({ action: contract.DesktopVoiceConversationAction.START })).rejects.toThrow("realtime");
    expect(f.control).not.toHaveBeenCalled();
  });
  it("changes only realtime preferences and carries the caller's original revision into the write", async () => {
    const f = fixture();
    const change = create(contract.DesktopVoiceConversationPreferenceSchema, { revision: 8n, realtime: { protocol: "openai-realtime", modelId: "new" },
      playback: { modelId: "supplied-by-phone" } });
    await f.call({ action: contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, preference: change });
    expect(f.control.mock.calls[0]?.[0].preference).toMatchObject({ revision: 8n, realtime: { modelId: "new" } });
    expect(f.control.mock.calls[0]?.[0].preference?.playback).toBeUndefined();
    expect(f.control.mock.calls[0]?.[1]).toMatchObject({ realtimePreferenceOnly: true });
  });
});

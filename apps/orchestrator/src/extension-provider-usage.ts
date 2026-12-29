import type { SessionDescriptor } from "@joko/core";
import { z } from "zod";
import type { ExtensionTaskOwner, ExtensionTaskSourceInput } from "./extension-tasks.js";
import { quoteExtensionModels, type ExtensionPriceOverride } from "./extension-model-prices.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import type { ProviderSharingHome } from "./provider-sharing-home.js";
import { isLocalScriptDevice, safeUsageId, type ProviderReadContext } from "./schedule-script-usage.js";
import { readHelperTaskQuota } from "./session-helper-task-quota.js";

type UsageOwner = Pick<ExtensionTaskOwner, "signal" | "assertCurrent" | "sourceSessionId" | "sourceInput"> &
  { readonly backendId: string };
interface UsageServices {
  readonly groups: Pick<ProviderGroupRuntime, "scriptUsage" | "scriptDevices" | "taskMember" | "sources" | "ownerTaskQuota">;
  readonly home: Pick<ProviderSharingHome, "insights">;
  quotaTask(id: string): SessionDescriptor | undefined;
  priceOverrides(backendId: string): readonly ExtensionPriceOverride[];
  captureOrigin(id: string, input: ExtensionTaskSourceInput): { connection: { deviceId: string }; assertCurrent(): void };
}
const selector = z.strictObject({
  providerId: z.string().min(1).max(256).refine(safeUsageId),
  device: z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/u).optional()
});
const envelope = z.strictObject({
  type: z.literal("provider-usage"),
  callId: z.string().min(1).max(256).optional()
});
const request = z.discriminatedUnion("kind", [
  envelope.extend({ kind: z.literal("getSubscriptionUsage"), args: selector.partial() }),
  envelope.extend({ kind: z.literal("getProviderUsageHistory"), args: selector }),
  envelope.extend({ kind: z.literal("getProviderGroup"), args: selector }),
  envelope.extend({ kind: z.literal("getSessionQuota"), args: z.strictObject({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u) }) })
]);

/** An approved installation can inspect usage. It has neither the owner's
 * settings permission nor the authority to name a different Backend. */
export class ExtensionProviderUsage {
  constructor(private readonly services: UsageServices) {}

  async request(owner: UsageOwner, input: unknown) {
    const { groups, home, quotaTask, captureOrigin } = this.services;
    const { backendId, sourceSessionId, sourceInput, signal } = owner;
    const origin = sourceSessionId && sourceInput ? captureOrigin(sourceSessionId, sourceInput) : undefined;
    const assertCurrent = () => {
      signal.throwIfAborted(); owner.assertCurrent(); origin?.assertCurrent();
      if (sourceSessionId) {
        const source = quotaTask(sourceSessionId);
        if (!source || source.archived || source.worktree?.remote || source.backendId !== backendId)
          throw new Error("Plugin usage source changed.");
      }
    };
    const context: ProviderReadContext = { schedule: { backendId }, assertCurrent, signal, includePartyIds: false,
      controllerDeviceId: origin?.connection.deviceId };
    assertCurrent();
    try {
      if (typeof input === "object" && input && "type" in input && input.type === "model-prices") {
        const reply = quoteExtensionModels(input, () => this.services.priceOverrides(backendId));
        assertCurrent(); return reply;
      }
      const parsed = request.safeParse(input);
      if (!parsed.success) return { ok: false, errorCode: "INVALID_REQUEST" };
      const { kind, args } = parsed.data;
      if (kind === "getSessionQuota") {
        const result = await readHelperTaskQuota(() => quotaTask(args.sessionId), groups, home, {
          assertCurrent, signal, deviceId: context.controllerDeviceId ?? groups.scriptUsage.nodeId
        });
        assertCurrent(); return { ok: true, result };
      }
      const method = kind === "getSubscriptionUsage" ? "usage.get_subscription_usage" :
        kind === "getProviderUsageHistory" ? "usage.get_provider_usage_history" : "usage.get_provider_group";
      const result = args.device && !isLocalScriptDevice(args.device, groups.scriptUsage.nodeId)
        ? await groups.scriptDevices.read(args.device, method, args.providerId, undefined, context)
        : await groups.scriptUsage.read(method, args.providerId, context);
      assertCurrent(); return { ok: true, result };
    } catch {
      assertCurrent(); return { ok: false, errorCode: "UNAVAILABLE" };
    }
  }
}

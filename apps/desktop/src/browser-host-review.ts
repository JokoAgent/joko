import { randomUUID } from "node:crypto";
import { createClient, type Transport } from "@connectrpc/connect";
import { BrowserAutomationTarget, BrowserBackendFailureReason, OperationService, OperationState, SettingsService } from "@joko/contracts";

interface Review {
  readonly provider: string;
  readonly host: string;
  readonly key: string;
  readonly plugin: string;
  readonly extensionId: string;
  readonly version: string;
}

function expired(): Error { return new Error("The original browser host review is unavailable."); }

// Renderer input identifies a pending review only. Never accept plugin
// metadata, executable paths, endpoint credentials or a decision over IPC.
export async function reviewBrowserHost(
  transport: Transport, reviewId: string, signal: AbortSignal, assertCurrent: () => void,
  confirm: (review: Review) => Promise<boolean>
): Promise<void> {
  const settings = createClient(SettingsService, transport);
  const read = async (): Promise<Review> => {
    assertCurrent();
    const snapshot = (await settings.getSettings({}, { signal })).settings;
    assertCurrent();
    const browser = snapshot?.browsers.find(b => b.backendHealth?.nativeHostConflict?.reviewId === reviewId);
    const conflict = browser?.backendHealth?.nativeHostConflict;
    if (!browser || !conflict || !conflict.hostName || browser.automationTarget !== BrowserAutomationTarget.USER_BROWSER
      || browser.backendHealth?.reason !== BrowserBackendFailureReason.NATIVE_HOST_IN_USE
      || !browser.targetSettings.some(target => target.enabled)) throw expired();
    const plugin = browser.pageControlKey
      ? browser.pageControlPlugins.find(p => p.key === browser.pageControlKey)
      : browser.pageControlPlugins.length === 1 ? browser.pageControlPlugins[0] : undefined;
    if (!plugin || plugin.key !== conflict.pageControlKey) throw expired();
    return { provider: browser.browserProviderId, host: conflict.hostName, key: plugin.key,
      plugin: plugin.name, extensionId: plugin.extensionId, version: plugin.version };
  };
  const original = await read();
  if (!await confirm(original)) return;
  if (JSON.stringify(await read()) !== JSON.stringify(original)) throw expired();
  const operations = createClient(OperationService, transport);
  const operationId = randomUUID();
  assertCurrent();
  const { operation } = await operations.submitOperation({ operationId, mutation: { payload: {
    case: "recoverBrowser", value: { browserProviderId: original.provider, nativeHostReviewId: reviewId }
  } } }, { signal }).catch(async () => {
    // A lost response must never register the host a second time.
    assertCurrent();
    return operations.getOperation({ operationId }, { signal });
  });
  assertCurrent();
  const payload = operation?.mutation?.payload;
  if (operation?.operationId !== operationId || operation.state !== OperationState.SUCCEEDED
    || payload?.case !== "recoverBrowser" || payload.value.browserProviderId !== original.provider
    || payload.value.nativeHostReviewId !== reviewId) throw expired();
}

export function browserHostReviewDialog(review: Review, chinese: boolean) {
  const label = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 180);
  return {
    type: "question" as const, defaultId: 1, cancelId: 1, noLink: true,
    title: chinese ? "切换浏览器连接" : "Switch browser connection",
    message: chinese ? "允许此插件替换现有的浏览器连接？" : "Allow this plugin to replace the current browser connection?",
    detail: [
      chinese ? "其他使用此主机的应用可能会断开连接。" : "Other apps using this host may be disconnected.",
      "", label(review.plugin) + " " + label(review.version), label(review.extensionId), review.key, review.host
    ].join("\n"),
    buttons: chinese ? ["切换连接", "取消"] : ["Switch connection", "Cancel"]
  };
}

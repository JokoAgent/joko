import type { AppDefaultModelRouteValue } from "@joko/contracts";
export interface AppDefaultModelUiPort {
  watchAppDefaultModel(uiOwnerId: string, signal: AbortSignal, rendererDocumentId?: string): AsyncIterable<{
    readonly ready: boolean; readonly requestId: string; readonly rendererRequestId?: string;
  }>;
  syncAppDefaultModel(uiOwnerId: string, mirror: { readonly current?: AppDefaultModelRouteValue; readonly hiddenRouteIds: readonly string[];
    readonly tuning: readonly AppDefaultModelRouteValue[]; readonly visibleRouteIds?: readonly string[]; readonly confirmedRequestId?: string }, signal: AbortSignal): Promise<boolean>;
  claimAppDefaultModel(uiOwnerId: string, requestId: string, signal: AbortSignal): Promise<{ readonly remainingMs: number;
    readonly expected?: AppDefaultModelRouteValue; readonly requested: AppDefaultModelRouteValue }>;
  getAppDefaultModel?(signal: AbortSignal): Promise<{ readonly current?: AppDefaultModelRouteValue; readonly hasLiveOwner: boolean }>;
  requestAppDefaultModel?(input: { readonly requested: AppDefaultModelRouteValue; readonly sessionId?: string }, signal: AbortSignal): Promise<AppDefaultModelRouteValue>;
}

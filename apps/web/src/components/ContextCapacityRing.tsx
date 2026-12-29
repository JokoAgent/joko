import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { reconcileContextBreakdownForAccount, type SessionContextBreakdown } from "@joko/contracts";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { ContextView, SessionView } from "../model.js";
import { sessionContextRouteKey } from "../model-source-catalog.js";
import type { Translator } from "./types.js";
import { ContextBreakdownSection } from "./ContextBreakdownSection.js";
import { Button, IconButton, Tip } from "./ui.js";

/** The 20px context-capacity ring, including its warning thresholds and CWeb 0px breakdown inspector. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

export function ContextCapacityRing({
  controller,
  session,
  context,
  modelContextWindow,
  sharedContextWindow,
  onCompact,
  onJumpToMessage,
  t
}: {
  readonly controller?: AppController;
  readonly session?: SessionView;
  readonly context?: ContextView;
  readonly modelContextWindow?: number;
  readonly sharedContextWindow?: number;
  readonly onCompact?: () => void;
  readonly onJumpToMessage?: (eventId: string) => void;
  readonly t: Translator;
}): JSX.Element {
  const guest = controller?.state.sessionAccess?.role === "guest";
  const model = session?.model, source = model?.source;
  // A grouped or borrowed route may run elsewhere. Never borrow the viewer's catalog or a Codex estimate.
  const executionModel = !guest && model && model.backendId === session?.backendId && model.available;
  const executionWindow = executionModel && source?.kind === "share" ? sharedContextWindow
    : executionModel && source?.kind === "device" && source.nodeId && !source.grouped && source.nativeAdapterKind
    && source.nativeAdapterKind !== "codex" && model.metadata?.contextWindowSource !== "estimated"
    && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined;
  const contextKnown = context !== undefined
    && Number.isFinite(context.usedTokens)
    && context.usedTokens >= 0
    && Number.isFinite(context.contextWindow)
    && (context.contextWindow > 0 || (context.contextWindow === 0 && context.usedTokens > 0 && executionWindow !== undefined));
  const contextWindow = resolveDisplayContextWindow(context?.contextWindow ?? 0,
    source && source.kind !== "local" ? executionWindow : modelContextWindow);
  const usedTokens = contextKnown ? Math.min(context.usedTokens, contextWindow) : 0;
  const percent = contextKnown && contextWindow > 0
    ? Math.min(Math.max(Math.round((usedTokens / contextWindow) * 100), 0), 100)
    : 0;
  const size = 20;
  const strokeWidth = 2.5;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (circumference * percent) / 100;
  const fillColor = percent > 90 ? "var(--red)" : percent > 70 ? "var(--amber)" : "var(--text-soft)";
  const usage = contextKnown
    ? t("context.capacityUsage", { used: formatTokenCount(usedTokens), total: formatTokenCount(contextWindow), percent })
    : t("context.noData");

  const canInspect = !guest
    && controller !== undefined
    && session !== undefined
    && controller.getSessionContextBudget !== undefined;

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [breakdown, setBreakdown] = useState<SessionContextBreakdown>();
  const [codex, setCodex] = useState<{ window: bigint; limit: bigint; pending: boolean }>();
  const [observedAccountFingerprint, setObservedAccountFingerprint] = useState<string>();
  const popoverId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const requestSeqRef = useRef(0);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const usedTokensRef = useRef(usedTokens);
  usedTokensRef.current = usedTokens;
  const contextWindowRef = useRef(contextWindow);
  contextWindowRef.current = contextKnown ? contextWindow : 0;

  const connectionKey = controller ? authenticatedConnectionKey(controller.state) : undefined;
  const providerRuntime = controller && session?.model?.providerId !== undefined
    ? controller.state.snapshot?.providers.find(
      runtime => runtime.backendId === session.backendId && runtime.id === session.model?.providerId
    )
    : undefined;
  const accountScopeKey = session === undefined
    ? ""
    : JSON.stringify([
      connectionKey ?? "",
      session.id,
      session.generation.toString(),
      sessionContextRouteKey(session),
      guest,
      providerRuntime?.authenticationState ?? "",
      providerRuntime?.accountBalanceRevision ?? "",
      providerRuntime?.credentialExpiresAt ?? "",
      providerRuntime?.accountUsage?.planType ?? ""
    ]);

  // Immediately clear any cached breakdown whenever session or provider account identity changes.
  useLayoutEffect(() => {
    abortRef.current?.abort();
    abortRef.current = undefined;
    requestSeqRef.current += 1;
    setBreakdown(undefined);
    setObservedAccountFingerprint(undefined);
    setCodex(undefined);
    setLoading(false);
  }, [accountScopeKey]);

  const fetchBreakdown = useCallback(() => {
    const activeController = controllerRef.current;
    if (!canInspect || !activeController?.getSessionContextBudget || !session || connectionKey === undefined) return;
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    void activeController.getSessionContextBudget(session.id, session.generation, abort.signal, {
      reportedContextTokens: usedTokensRef.current,
      reportedContextWindow: contextWindowRef.current
    }).then((view) => {
      if (abort.signal.aborted || seq !== requestSeqRef.current) return;
      const matched = reconcileContextBreakdownForAccount(view.breakdown, session.id, view.accountFingerprint);
      setObservedAccountFingerprint(view.accountFingerprint || undefined);
      const native = view.codexContext, window = native?.contextWindowTokens, limit = native?.autoCompactLimitTokens;
      setCodex(matched && native?.source === "native_configuration" && view.target?.backendId === session.backendId
        && view.target.providerId === session.model?.providerId && view.target.modelId === session.model?.modelId
        && window && window > 0n && limit && limit > 0n && limit <= window
        ? { window, limit, pending: native.pendingApply } : undefined);
      setBreakdown(matched);
      setLoading(false);
    }).catch(() => {
      if (abort.signal.aborted || seq !== requestSeqRef.current) return;
      setBreakdown(undefined);
      setCodex(undefined);
      setLoading(false);
    });
  }, [canInspect, session, connectionKey]);

  useEffect(() => {
    if (!open || !canInspect) return;
    fetchBreakdown();
    return () => {
      abortRef.current?.abort();
      abortRef.current = undefined;
    };
  }, [open, canInspect, accountScopeKey, fetchBreakdown]);

  useEffect(() => {
    if (!open) return;
    const ownerDoc = rootRef.current?.ownerDocument ?? document;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    ownerDoc.addEventListener("mousedown", handlePointerDown);
    ownerDoc.addEventListener("keydown", handleKeyDown);
    return () => {
      ownerDoc.removeEventListener("mousedown", handlePointerDown);
      ownerDoc.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const content = (
    <>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--line-strong)" strokeWidth={strokeWidth} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={fillColor}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span style={{ color: fillColor }}>{contextKnown ? `${percent}%` : "—"}</span>
    </>
  );

  if (!canInspect) {
    const title = onCompact === undefined ? usage : `${usage}\n${t("context.compactHint")}`;
    return onCompact === undefined
      ? <Tip text={title} focusable><div className="context-capacity-ring">{content}</div></Tip>
      : <IconButton className="context-capacity-ring context-capacity-ring--button" label={t("context.compactHint")} tip={title} onClick={onCompact}>{content}</IconButton>;
  }

  const statusText = !contextKnown
    ? t("context.panel.statusUnknown")
    : percent > 90
      ? t("context.panel.statusNearLimit")
      : percent > 70
        ? t("context.panel.statusElevated")
        : t("context.panel.statusAvailable");
  const visibleBreakdown = session
    ? reconcileContextBreakdownForAccount(breakdown, session.id, observedAccountFingerprint)
    : undefined;
  const triggerTip = `${usage}\n${t("context.inspectHint")}`;

  return (
    <div ref={rootRef} className="context-inspector-anchor">
      <IconButton
        className="context-capacity-ring context-capacity-ring--button"
        label={t("context.inspectHint")}
        tip={triggerTip}
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen(current => !current)}
      >
        {content}
      </IconButton>
      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={t("context.panel.label")}
          className="context-inspector-popover"
          data-account-fingerprint={observedAccountFingerprint ?? ""}
        >
          <div className="context-inspector-popover__summary">
            <div className="context-inspector-popover__header">
              <span className="context-inspector-popover__title">{t("context.panel.title")}</span>
              <span className="context-inspector-popover__status" style={{ color: fillColor }}>{statusText}</span>
            </div>
            <div className="context-inspector-popover__metric">
              <strong className="context-inspector-popover__percent">{contextKnown ? `${percent}%` : "—"}</strong>
              <span className="context-inspector-popover__used">{t("context.panel.used")}</span>
            </div>
            {contextKnown && (
              <>
                <div
                  role="progressbar"
                  aria-label={t("context.panel.title")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="context-inspector-popover__meter"
                >
                  <div
                    className="context-inspector-popover__meter-fill"
                    style={{ width: `${percent}%`, backgroundColor: fillColor }}
                  />
                </div>
                <p className="context-inspector-popover__tokens">
                  {t("context.panel.tokens", {
                    used: formatTokenCount(usedTokens),
                    total: formatTokenCount(contextWindow),
                    remaining: formatTokenCount(Math.max(0, contextWindow - usedTokens))
                  })}
                </p>
              </>
            )}
            {codex && (
              <div className="context-inspector-popover__tokens">
                <p>{t("context.panel.codexApplied", { window: String(codex.window), limit: String(codex.limit) })}</p>
                {codex.limit === codex.window * 9n / 10n && <p>{t("context.panel.codexCeiling")}</p>}
                {codex.pending && <p>{t("context.panel.codexPending")}</p>}
              </div>
            )}
          </div>

          <ContextBreakdownSection
            breakdown={visibleBreakdown}
            loading={loading}
            onJumpToMessage={onJumpToMessage === undefined ? undefined : (eventId) => {
              onJumpToMessage(eventId);
              setOpen(false);
            }}
            t={t}
          />

          {onCompact !== undefined && (
            <div className="context-inspector-popover__footer">
              <Button
                tone="primary"
                onClick={() => {
                  setOpen(false);
                  onCompact();
                }}
              >
                {t("context.panel.compactAction")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Format a token count for the context ring. */
export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`;
  }
  return value.toString();
}

/** An observed runtime window takes precedence over catalog estimates. */
export function resolveDisplayContextWindow(sdkContextWindow: number, modelContextWindow?: number): number {
  const configured = Number.isFinite(modelContextWindow) && (modelContextWindow ?? 0) > 0
    ? Math.floor(modelContextWindow as number)
    : undefined;
  const sdk = Number.isFinite(sdkContextWindow) && sdkContextWindow > 0
    ? Math.floor(sdkContextWindow)
    : undefined;
  return sdk ?? configured ?? DEFAULT_CONTEXT_WINDOW;
}

import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";

import type { Translator } from "./types.js";
import { Button, Modal, SelectControl } from "./ui.js";
import { ModelPicker } from "./ModelPicker.js";
import type { MessageHistoryForkTarget } from "../model.js";
import type { messageHistoryForkRoutes } from "../message-history-fork.js";

export function MessageForkDialog({
  open,
  checkOriginal,
  pending,
  nativeAvailable = true,
  historyAvailable = false,
  routes = [],
  ownerId,
  originalTarget,
  readSourceModel,
  t,
  onClose,
  onConfirm
}: {
  readonly open: boolean;
  readonly checkOriginal?: boolean;
  readonly pending?: boolean;
  readonly nativeAvailable?: boolean;
  readonly historyAvailable?: boolean;
  readonly routes?: ReturnType<typeof messageHistoryForkRoutes>;
  readonly ownerId?: string;
  readonly originalTarget?: MessageHistoryForkTarget;
  readonly readSourceModel?: (signal: AbortSignal) => Promise<MessageHistoryForkTarget | undefined>;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onConfirm: (target?: MessageHistoryForkTarget) => void;
}): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"native" | "history">(nativeAvailable ? "native" : "history");
  const [backendId, setBackendId] = useState("");
  const [model, setModel] = useState<MessageHistoryForkTarget>();
  const lookup = useRef<AbortController | undefined>(undefined);
  const picked = useRef(false);
  useEffect(() => {
    if (!open || checkOriginal || pending || nativeAvailable || !historyAvailable || !readSourceModel || picked.current) return;
    const request = new AbortController();
    lookup.current = request;
    void readSourceModel(request.signal).then(source => {
      if (!source || request.signal.aborted || picked.current) return;
      setBackendId(source.backendId);
      setModel(source);
    }).catch(() => { /* Keep explicit destination selection available. */ });
    return () => request.abort();
  }, [open, checkOriginal, pending, nativeAvailable, historyAvailable]);
  const pick = () => { picked.current = true; lookup.current?.abort(); };
  const route = routes.find(candidate => candidate.backend.id === backendId);
  const history = mode === "history";
  const canConfirm = checkOriginal || (history ? historyAvailable && model && route?.models.some(candidate =>
    candidate.providerId === model.providerId && candidate.modelId === model.modelId) : nativeAvailable);
  return (
    <Modal
      open={open}
      title={t(checkOriginal ? "timeline.forkCheckAction" : "timeline.forkConfirmTitle")}
      description={t(checkOriginal ? "timeline.forkCheckDescription" : "timeline.forkConfirmDescription")}
      closeLabel={t("common.close")}
      size="small"
      dialogRole="alertdialog"
      initialFocus={() => contentRef.current?.querySelector<HTMLElement>("[data-message-fork-confirm='true']") ?? null}
      onClose={onClose}
    >
      {!checkOriginal && historyAvailable && <div className="settings-form">
        <label className="field"><span>{t("timeline.forkMethod")}</span><SelectControl aria-label={t("timeline.forkMethod")} value={mode} onChange={event => setMode(event.currentTarget.value === "history" ? "history" : "native")}>
          {nativeAvailable && <option value="native">{t("timeline.forkNative")}</option>}
          <option value="history">{t("timeline.forkHistory")}</option>
        </SelectControl></label>
        {history && <>
          <label className="field"><span>{t("timeline.forkBackend")}</span><SelectControl aria-label={t("timeline.forkBackend")} value={backendId} onChange={event => { pick(); setBackendId(event.currentTarget.value); setModel(undefined); }}>
            <option value="">{t("timeline.forkChooseBackend")}</option>
            {routes.map(({ backend }) => <option key={backend.id} value={backend.id}>{backend.name}</option>)}
          </SelectControl></label>
          {route && <ModelPicker models={route.models} ownerId={ownerId} value={model} t={t} onSelect={value => { pick(); setModel(value); }}
            allowDefault={false} ariaLabel={t("controls.model")} effortEnabled={route.options.effortSupported} fastEnabled={route.options.fastModeSupported} />}
          {routes.length === 0 && <p role="status">{t("timeline.forkNoBackend")}</p>}
        </>}
      </div>}
      {checkOriginal && originalTarget && <p>{t("timeline.forkOriginalTarget", { backend: routes.find(candidate => candidate.backend.id === originalTarget.backendId)?.backend.name ?? originalTarget.backendId,
        model: `${originalTarget.providerId} / ${originalTarget.modelId}` })}</p>}
      <div ref={contentRef} className="modal__actions message-fork-dialog__actions">
        <Button data-message-fork-cancel="true" onClick={onClose}>{t("common.cancel")}</Button>
        <Button data-message-fork-confirm="true" tone="primary" disabled={pending || !canConfirm}
          onClick={() => onConfirm(!checkOriginal && history ? model : undefined)}>{t(checkOriginal ? "timeline.forkCheckAction" : "timeline.forkConfirmAction")}</Button>
      </div>
    </Modal>
  );
}

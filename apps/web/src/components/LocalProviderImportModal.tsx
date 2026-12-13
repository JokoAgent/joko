import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type { LocalProviderImportApi, LocalProviderImportItemView, LocalProviderImportScanView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, Modal, Pill, SelectControl } from "./ui.js";

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  alma: "Alma",
  "cc-switch": "CC Switch",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode"
};

const AGENT_LABELS: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi"
};

const WIRE_PROTOCOLS = [
  "anthropic-messages",
  "openai-responses",
  "openai-chat",
  "google-generative-ai"
] as const;

function issueLabel(issue: string, t: Translator): string {
  switch (issue) {
    case "readFailed": return t("settings.localProviderImportIssue.readFailed");
    case "invalid": return t("settings.localProviderImportIssue.invalid");
    case "limit": return t("settings.localProviderImportIssue.limit");
    case "unsupported": return t("settings.localProviderImportIssue.unsupported");
    case "needsInput": return t("settings.localProviderImportIssue.needsInput");
    case "changed": return t("settings.localProviderImportIssue.changed");
    case "duplicate": return t("settings.localProviderImportIssue.duplicate");
    default: return issue;
  }
}

export function LocalProviderImportModal({
  open,
  api,
  onClose,
  onImported,
  t
}: {
  readonly open: boolean;
  readonly api: LocalProviderImportApi;
  readonly onClose: () => void;
  readonly onImported?: (count: number) => void;
  readonly t: Translator;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [scan, setScan] = useState<LocalProviderImportScanView | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<LocalProviderImportItemView | null>(null);
  const [editName, setEditName] = useState("");
  const [editEndpoints, setEditEndpoints] = useState<{ baseUrl: string; protocol: string; apiKey: string }[]>([]);
  const [feedback, setFeedback] = useState<{ readonly tone: "status" | "error"; readonly message: string }>();

  const aliveRef = useRef(true);
  const ownedIdsRef = useRef<string[]>([]);
  const generationRef = useRef(0);

  const cancelDrafts = useCallback((ids: readonly string[]) => {
    for (const id of ids) {
      void api.cancel(id).catch(() => undefined);
    }
  }, [api]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelDrafts(ownedIdsRef.current);
      ownedIdsRef.current = [];
    };
  }, [cancelDrafts]);

  const runScan = useCallback(async () => {
    cancelDrafts(ownedIdsRef.current);
    ownedIdsRef.current = [];
    const currentGen = ++generationRef.current;
    setBusy(true);
    setFeedback(undefined);
    setScan(null);
    setSelected(new Set());
    try {
      const result = await api.scan();
      if (!aliveRef.current || currentGen !== generationRef.current) {
        cancelDrafts(result.items.map((item) => item.importId));
        return;
      }
      ownedIdsRef.current = result.items.map((item) => item.importId);
      setScan(result);
      setSelected(
        new Set(result.items.filter((item) => !item.issue && !item.disabled).map((item) => item.importId))
      );
    } catch {
      if (aliveRef.current && currentGen === generationRef.current) {
        setFeedback({ tone: "error", message: t("settings.localProviderImportFailed") });
      }
    } finally {
      if (aliveRef.current && currentGen === generationRef.current) setBusy(false);
    }
  }, [api, cancelDrafts, t]);

  useEffect(() => {
    if (open) {
      void runScan();
    } else {
      generationRef.current++;
      cancelDrafts(ownedIdsRef.current);
      ownedIdsRef.current = [];
      setEditing(null);
      setEditEndpoints([]);
      setScan(null);
      setSelected(new Set());
      setFeedback(undefined);
    }
  }, [open, runScan, cancelDrafts]);

  const handleClose = useCallback(() => {
    generationRef.current++;
    cancelDrafts(ownedIdsRef.current);
    ownedIdsRef.current = [];
    setEditing(null);
    setEditEndpoints([]);
    onClose();
  }, [cancelDrafts, onClose]);

  const openEdit = (item: LocalProviderImportItemView) => {
    setEditing(item);
    setEditName(item.name);
    setEditEndpoints(
      item.endpoints.map((ep) => ({
        baseUrl: ep.baseUrl,
        protocol: ep.protocol || "openai-chat",
        apiKey: ""
      }))
    );
  };

  const saveEdit = async () => {
    if (!editing || busy || !editName.trim() || editEndpoints.some((ep) => !ep.baseUrl.trim() || !ep.protocol)) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const updated = await api.edit(editing.importId, {
        name: editName.trim(),
        endpoints: editEndpoints.map((ep) => ({
          baseUrl: ep.baseUrl.trim(),
          protocol: ep.protocol,
          ...(ep.apiKey ? { apiKey: ep.apiKey } : {})
        }))
      });
      if (!aliveRef.current) return;
      setScan((prev) => prev ? {
        ...prev,
        items: prev.items.map((item) => (item.importId === updated.importId ? updated : item))
      } : prev);
      setSelected((prev) => {
        const next = new Set(prev);
        if (updated.issue && updated.issue !== "duplicate") next.delete(updated.importId);
        else next.add(updated.importId);
        return next;
      });
      setEditing(null);
      setEditEndpoints([]);
    } catch {
      if (aliveRef.current) setFeedback({ tone: "error", message: t("settings.localProviderImportFailed") });
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const confirmSelected = async () => {
    const ids = scan?.items
      .filter((item) => (!item.issue || item.issue === "duplicate") && selected.has(item.importId))
      .map((item) => item.importId) ?? [];
    if (ids.length === 0 || busy) return;
    setBusy(true);
    setFeedback(undefined);
    let importedCount = 0;
    let hadError = false;
    for (const id of ids) {
      try {
        await api.confirm(id);
        importedCount++;
        ownedIdsRef.current = ownedIdsRef.current.filter((candidate) => candidate !== id);
      } catch {
        hadError = true;
      }
    }
    if (!aliveRef.current) return;
    setBusy(false);
    if (importedCount > 0) {
      onImported?.(importedCount);
      cancelDrafts(ownedIdsRef.current);
      ownedIdsRef.current = [];
      if (!hadError) {
        onClose();
        return;
      }
      setFeedback({
        tone: "error",
        message: `${t("settings.localProviderImportImported", { count: importedCount })} ${t("settings.localProviderImportFailed")}`
      });
    } else if (hadError) {
      setFeedback({ tone: "error", message: t("settings.localProviderImportFailed") });
    }
  };

  const selectedCount = scan?.items.filter((item) => (!item.issue || item.issue === "duplicate") && selected.has(item.importId)).length ?? 0;

  return <>
    <Modal
      open={open && editing === null}
      title={t("settings.localProviderImportTitle")}
      description={t("settings.localProviderImportDescription")}
      size="large"
      onClose={handleClose}
    >
      <div className="local-provider-import" data-testid="local-provider-import-modal">
        <div className="modal__actions" style={{ justifyContent: "space-between", marginBottom: "0.75rem" }}>
          <Button disabled={busy} onClick={() => void runScan()}>{t("settings.localProviderImportRescan")}</Button>
          {busy && !scan && <span role="status">{t("settings.localProviderImportScanning")}</span>}
        </div>
        {feedback && <p role={feedback.tone === "error" ? "alert" : "status"} className={feedback.tone === "error" ? "danger-text" : undefined}>{feedback.message}</p>}
        {scan && <>
          {scan.sources.filter((s) => s.issue && s.issue !== "missing").map((s) => (
            <p key={s.source} role="status">
              {SOURCE_LABELS[s.source] ?? s.source} · {issueLabel(s.issue!, t)}
            </p>
          ))}
          {scan.items.length === 0 && <p>{t("settings.localProviderImportEmpty")}</p>}
          {scan.items.length > 0 && (
            <ul className="task-import-list">
              {scan.items.map((item) => {
                const selectable = !item.issue || item.issue === "duplicate";
                const editable = item.endpoints.length > 0 && item.issue !== "unsupported" && item.issue !== "changed";
                return (
                  <li key={item.importId} className="task-import-row" data-testid={`local-import-item-${item.source}`}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem" }}>
                      <label className="task-import-select-all">
                        <CheckboxControl
                          checked={selected.has(item.importId)}
                          disabled={busy || !selectable}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (checked) next.add(item.importId);
                              else next.delete(item.importId);
                              return next;
                            });
                          }}
                        />
                        <strong>{item.name}</strong>
                        <Pill>{SOURCE_LABELS[item.source] ?? item.source}</Pill>
                        {item.disabled && <Pill>{t("settings.localProviderImportSourceDisabled")}</Pill>}
                        {item.issue && <Pill>{issueLabel(item.issue, t)}</Pill>}
                      </label>
                      {editable && <Button disabled={busy} onClick={() => openEdit(item)}>{t("settings.localProviderImportEdit")}</Button>}
                    </div>
                    {item.endpoints.map((ep, idx) => (
                      <div key={idx} className="muted-text" style={{ fontSize: "0.82rem", marginTop: "0.25rem", wordBreak: "break-all" }}>
                        {AGENT_LABELS[ep.agent] ?? ep.agent} · {ep.protocol || "—"} · {ep.baseUrl || t("settings.localProviderImportMissingUrl")}
                      </div>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}
        </>}
        <div className="modal__actions">
          <Button disabled={busy} onClick={handleClose}>{t("common.cancel")}</Button>
          <Button tone="primary" data-testid="local-provider-import-confirm" disabled={busy || selectedCount === 0} onClick={() => void confirmSelected()}>
            {t("settings.localProviderImportConfirm", { count: selectedCount })}
          </Button>
        </div>
      </div>
    </Modal>

    <Modal
      open={editing !== null}
      title={t("settings.localProviderImportEditTitle")}
      description={t("settings.localProviderImportEditNote")}
      size="medium"
      onClose={() => { if (!busy) { setEditing(null); setEditEndpoints([]); } }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
        <label className="field">
          <span>{t("settings.localProviderImportName")}</span>
          <input
            type="text"
            className="text-input"
            value={editName}
            disabled={busy}
            onChange={(event) => setEditName(event.currentTarget.value)}
          />
        </label>
        {editEndpoints.map((ep, idx) => (
          <div key={idx} style={{ display: "flex", flexDirection: "column", gap: "0.5rem", borderTop: "1px solid var(--border-subtle)", paddingTop: "0.5rem" }}>
            <label className="field">
              <span>Base URL</span>
              <input
                type="url"
                className="text-input"
                value={ep.baseUrl}
                disabled={busy}
                onChange={(event) => {
                  const val = event.currentTarget.value;
                  setEditEndpoints((prev) => prev.map((row, i) => (i === idx ? { ...row, baseUrl: val } : row)));
                }}
              />
            </label>
            <label className="field">
              <span>Protocol</span>
              <SelectControl
                value={ep.protocol}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setEditEndpoints((prev) => prev.map((row, i) => (i === idx ? { ...row, protocol: value } : row)));
                }}
              >
                {WIRE_PROTOCOLS.map((wire) => <option key={wire} value={wire}>{wire}</option>)}
              </SelectControl>
            </label>
            <label className="field">
              <span>API key</span>
              <input
                type="password"
                className="text-input"
                value={ep.apiKey}
                placeholder={t("settings.localProviderImportApiKeyPlaceholder")}
                disabled={busy}
                onChange={(event) => {
                  const val = event.currentTarget.value;
                  setEditEndpoints((prev) => prev.map((row, i) => (i === idx ? { ...row, apiKey: val } : row)));
                }}
              />
            </label>
          </div>
        ))}
        <div className="modal__actions">
          <Button disabled={busy} onClick={() => { setEditing(null); setEditEndpoints([]); }}>{t("common.cancel")}</Button>
          <Button
            tone="primary"
            disabled={busy || !editName.trim() || editEndpoints.some((ep) => !ep.baseUrl.trim() || !ep.protocol)}
            onClick={() => void saveEdit()}
          >
            {t("common.save")}
          </Button>
        </div>
      </div>
    </Modal>
  </>;
}

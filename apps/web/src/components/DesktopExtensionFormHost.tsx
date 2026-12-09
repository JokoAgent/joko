import { useEffect, useId, useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from "react";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Trash2 } from "lucide-react";
import {
  AnswerDesktopExtensionFormRequestSchema, coerceExtensionFormValues, decodeExtensionFormValues, WatchDesktopExtensionFormsResponseSchema,
  encodeExtensionFormValues, extensionFormMissing, type WatchDesktopExtensionFormsResponse, type ExtensionFormField, type ExtensionFormInput,
  type ExtensionFormSpec
} from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";

type Answer = (outcome: "submit" | "cancel" | "action", values?: ExtensionFormInput) => void;

export function DesktopExtensionFormHost({ controller, t }: { controller: AppController; t: Translator }) {
  const { activeProfile, connectionGeneration, connectionState, managedOrchestratorStatus } = controller.state;
  const serverId = connectionState === "connected" && activeProfile?.managedLocal && managedOrchestratorStatus?.state === "ready"
    && activeProfile.serverId === managedOrchestratorStatus.connection.serverId ? activeProfile.serverId : undefined;
  const [dialog, setDialog] = useState<{ event: WatchDesktopExtensionFormsResponse; answer: Answer }>();
  const host = window.jokoDesktop?.extensionForms;
  useEffect(() => {
    if (!serverId || !host) return;
    let active = true, nonce: string | undefined, request: string | undefined, retry: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(retry);
      if (nonce) void host.close(nonce).catch(() => undefined);
      nonce = undefined; request = undefined; setDialog(undefined);
    };
    const focused = () => active && document.visibilityState !== "hidden" && document.hasFocus();
    const start = () => {
      if (!focused() || nonce) return;
      const owner = crypto.randomUUID(); nonce = owner;
      void host.watch(serverId, owner, bytes => {
        if (nonce !== owner) return;
        const event = fromBinary(WatchDesktopExtensionFormsResponseSchema, bytes);
        if (!event.spec) {
          if (request === event.requestId) { stop(); if (focused()) start(); }
          return;
        }
        if (!focused()) { stop(); return; }
        request = event.requestId;
        let answering = false;
        setDialog({ event, answer: (outcome, values) => {
          if (!focused() || nonce !== owner || request !== event.requestId || answering) return;
          answering = true;
          const answer = create(AnswerDesktopExtensionFormRequestSchema, { requestId: event.requestId, outcome,
            ...(values && { values: encodeExtensionFormValues(values) }) });
          void host.answer(owner, toBinary(AnswerDesktopExtensionFormRequestSchema, answer)).catch(() => false).then(resolved => {
            if (!resolved && nonce === owner && request === event.requestId) { stop(); if (focused()) start(); }
          });
        } });
      }).catch(() => undefined).finally(() => {
        if (nonce !== owner) return;
        nonce = undefined; request = undefined; setDialog(undefined);
        if (focused()) retry = setTimeout(start, 1500);
      });
    };
    const blur = () => { if (!request) stop(); };
    const visibility = () => { if (focused()) start(); else blur(); };
    window.addEventListener("focus", start); window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility); start();
    return () => { active = false; stop(); window.removeEventListener("focus", start); window.removeEventListener("blur", blur); document.removeEventListener("visibilitychange", visibility); };
  }, [host, serverId, connectionGeneration, activeProfile?.id]);
  return dialog?.event.spec && serverId ? <ExtensionFormDialog key={dialog.event.requestId} spec={dialog.event.spec}
    extensionName={dialog.event.extensionName} answer={dialog.answer} t={t} /> : null;
}

export function ExtensionFormDialog({ spec, extensionName, answer, t }: { spec: ExtensionFormSpec; extensionName: string; answer: Answer; t: Translator }) {
  const [values, setValues] = useState(() => coerceExtensionFormValues(spec.fields, decodeExtensionFormValues(spec.values)));
  const [confirm, setConfirm] = useState(false);
  const change = (key: string, value: ExtensionFormInput[string]) => setValues(prev => ({ ...prev, [key]: value }));
  const cancel = () => answer("cancel");
  return <Modal open title={spec.title} description={extensionName} size="medium" onClose={confirm ? () => setConfirm(false) : cancel} closeLabel={t("common.cancel")}>
    {confirm && spec.action ? <>
      <p>{spec.action.confirm}</p>
      <div className="modal-actions"><Button tone="ghost" onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
        <Button tone={spec.action.danger ? "danger" : "primary"} onClick={() => answer("action")}>{spec.action.text}</Button></div>
    </> : <form onSubmit={event => { event.preventDefault(); if (!extensionFormMissing(spec.fields, values)) answer("submit", values); }}>
      {spec.description && <p>{spec.description}</p>}
      {spec.fields.map(field => {
        if (field.type !== "list") return <FormLeaf key={field.key} field={field} value={values[field.key]} change={value => change(field.key, value)} />;
        const stored = values[field.key], rows = Array.isArray(stored) ? stored : [];
        return <fieldset key={field.key}><legend>{field.label}</legend>{field.hint && <p>{field.hint}</p>}
          {rows.map((row, i) => <fieldset key={i}><legend>{field.itemLabel} {i + 1}</legend>
            {field.fields.map(item => <FormLeaf key={item.key} field={item} value={row[item.key]} change={value =>
              change(field.key, rows.map((r, index) => index === i ? { ...r, [item.key]: value } : r))} />)}
            <Button type="button" tone="ghost" onClick={() => change(field.key, rows.filter((_, n) => n !== i))}>{t("common.remove")}</Button>
          </fieldset>)}
          <Button type="button" tone="ghost" disabled={rows.length >= (field.maxItems ?? 0)} onClick={() => {
            const initial = coerceExtensionFormValues([field], { [field.key]: [...rows, {}] });
            change(field.key, initial[field.key]!);
          }}>{field.addText ?? t("common.add")}</Button>
        </fieldset>;
      })}
      <div className="modal-actions">
        {spec.action && <Button type="button" tone={spec.action.danger ? "danger" : "ghost"} onClick={() => spec.action?.confirm ? setConfirm(true) : answer("action")}>
          {spec.action.icon === "trash" && <Trash2 aria-hidden="true" />}{spec.action.text}</Button>}
        <Button type="button" tone="ghost" onClick={cancel}>{spec.cancelText ?? t("common.cancel")}</Button>
        <Button type="submit" tone="primary" disabled={extensionFormMissing(spec.fields, values)}>{spec.submitText ?? t("common.save")}</Button>
      </div>
    </form>}
  </Modal>;
}

const FORM_TEXTAREA_MAX_HEIGHT = 240;

function FormTextarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const autoHeight = useRef("");
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    const dragged = () => autoHeight.current !== "" && input.style.height !== autoHeight.current;
    const fit = () => {
      if (dragged()) {
        input.style.overflowY = "auto";
        return;
      }
      if (!input.clientWidth) return;
      input.style.height = "auto";
      const natural = input.scrollHeight + 2;
      autoHeight.current = `${Math.min(natural, FORM_TEXTAREA_MAX_HEIGHT)}px`;
      input.style.height = autoHeight.current;
      input.style.overflowY = natural > FORM_TEXTAREA_MAX_HEIGHT ? "auto" : "hidden";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (dragged()) {
        fit();
      } else if (input.clientWidth !== width) {
        width = input.clientWidth;
        fit();
      }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [props.value]);
  return <textarea ref={ref} rows={2} {...props} />;
}

function FormLeaf({ field, value, change }: { field: ExtensionFormField; value: ExtensionFormInput[string] | undefined; change: (value: string | boolean) => void }) {
  const group = useId();
  const text = typeof value === "string" ? value : "";
  if (field.type === "choice") return <fieldset><legend>{field.label}</legend>{field.options.map(option => <label key={option.value}>
    <input name={group} type="radio" checked={option.value === text} onChange={() => change(option.value)} />{option.label}</label>)}{field.hint && <small>{field.hint}</small>}</fieldset>;
  return <label className="field">{field.label}
    {field.type === "switch" ? <input type="checkbox" checked={value === true} onChange={event => change(event.target.checked)} />
      : field.type === "select" ? <select required={field.required} value={text} onChange={event => change(event.target.value)}>
        <option value="">{field.placeholder}</option>{field.options.map(option => <option value={option.value} key={option.value}>{option.label}</option>)}</select>
      : field.type === "textarea" ? <FormTextarea value={text} maxLength={field.maxLength} required={field.required} placeholder={field.placeholder} onChange={event => change(event.target.value)} />
      : <input value={text} maxLength={field.maxLength} required={field.required} placeholder={field.placeholder} onChange={event => change(event.target.value)} />}
    {field.hint && <small>{field.hint}</small>}
  </label>;
}

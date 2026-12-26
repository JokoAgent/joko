import { useReducer, useState, type JSX } from "react";
import { Lock, LockOpen, Shuffle } from "lucide-react";
import {
  decodePartnerPortrait, editPartnerPortrait, openPortraitEditor, partnerPinSvg, partnerPortraitMessages, portraitChoices, portraitLooks,
  portraitSwatch, portraitTabs, shufflePortraitEditor, visiblePortraitFields, type PortraitTab
} from "@joko/contracts";
import { Button, Modal } from "./ui.js";
import { PartnerAvatar, portraitUri } from "./PartnerAvatar.js";
import "./partner-portrait-dialog.css";

export function PartnerPortraitDialog({ preset, locale, onApply, onClose }: {
  readonly preset?: string;
  readonly locale: string;
  readonly onApply: (id: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const [state, dispatch] = useReducer(editPartnerPortrait, preset, openPortraitEditor);
  const [zoom, setZoom] = useState<boolean>();
  const m = partnerPortraitMessages(locale);
  const value = decodePartnerPortrait(state.id)!;
  const name = portraitLooks.find(look => look.id === state.id);
  const choose = (id: string): void => dispatch({ type: "look", id });

  return <Modal open size="large" className="portrait-dialog" title={m.title} showClose closeLabel={m.cancel} onClose={onClose}>
    <div className="portrait-studio">
      <section className="portrait-studio__stage">
        <div className="portrait-studio__pair">{[false, true].map(close =>
          <button type="button" key={Number(close)} onClick={() => setZoom(close)}>
            <PartnerAvatar preset={state.id} closeUp={close} />
            <span>{close ? m.closeUp : m.portrait}</span>
          </button>)}</div>
        <div className="portrait-studio__sizes">
          {[20, 28, 42, 44].map((size, index) => <span key={size}><span style={{ width: size, height: size }}>
            <PartnerAvatar preset={state.id} closeUp={index % 2 === 1} />
          </span>{size}px</span>)}
        </div>
        <h3>{m.looks}</h3>
        <div className="portrait-studio__looks">{portraitLooks.map(look =>
          <button type="button" key={look.id} aria-pressed={look.id === state.id} title={m.name(look)} onClick={() => choose(look.id)}>
            <PartnerAvatar preset={look.id} /><span>{m.name(look)}</span>
          </button>)}</div>
      </section>
      <section className="portrait-studio__editor">
        <div className="portrait-studio__row">
          <strong>{name ? m.name(name) : m.custom}</strong>
          <Button type="button" onClick={() => choose(shufflePortraitEditor(state))}><Shuffle aria-hidden="true" />{m.shuffle}</Button>
        </div>
        <div className="portrait-studio__tabs">
          {(Object.keys(portraitTabs) as PortraitTab[]).map(tab => <button type="button" key={tab} aria-pressed={state.tab === tab}
            onClick={() => dispatch({ type: "tab", tab })}>{m.tabs[tab]}</button>)}
        </div>
        {visiblePortraitFields(state.tab, value).map(field => {
          const locked = state.locked.has(field);
          const title = m.fields[field];
          return <div key={field} className="portrait-studio__field" role="group" aria-label={title}>
            <div className="portrait-studio__row">
              <h3>{title} <small>{m.choice(field, value[field])}</small></h3>
              <button type="button" aria-label={m.lock + " " + title} aria-pressed={locked}
                onClick={() => dispatch({ type: "lock", field })}>
                {locked ? <Lock aria-hidden="true" /> : <LockOpen aria-hidden="true" />}{locked ? m.locked : m.lock}
              </button>
            </div>
            <div className="portrait-studio__options">
              {portraitChoices[field].map(id => {
                const label = m.choice(field, id);
                const swatch = portraitSwatch(field, id);
                const pin = field === "left" || field === "right" ? partnerPinSvg(id) : undefined;
                return <button type="button" key={id} title={label} aria-label={label} aria-pressed={value[field] === id}
                  onClick={() => dispatch({ type: "choose", field, choice: id })}>
                  {swatch ? <span style={{ backgroundColor: swatch }} /> : pin ? <img src={portraitUri(pin)} alt="" /> : label}
                </button>;
              })}
            </div>
          </div>;
        })}
        <p role="status">{m.note(value)}</p>
      </section>
    </div>
    <div className="modal__actions">
      <Button type="button" tone="ghost" disabled={!state.history.length} onClick={() => dispatch({ type: "undo" })}>{m.undo}</Button>
      <Button type="button" tone="ghost" onClick={() => dispatch({ type: "reset" })}>{m.reset}</Button>
      <Button type="button" onClick={onClose}>{m.cancel}</Button>
      <Button type="button" tone="primary" onClick={() => onApply(state.id)}>{m.apply}</Button>
    </div>
    {zoom !== undefined && <Modal open title={zoom ? m.closeUp : m.portrait} className="portrait-zoom"
      onClose={() => setZoom(undefined)} closeLabel={m.cancel} showClose>
      <PartnerAvatar preset={state.id} closeUp={zoom} />
    </Modal>}
  </Modal>;
}

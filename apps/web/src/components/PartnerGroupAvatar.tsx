import { useEffect, useRef, useState, type ReactNode } from "react";
import { base64Decode } from "@bufbuild/protobuf/wire";
import { partnerGroupAvatarPhoto, partnerGroupAvatarUri, type PartnerGroupAvatarSelection, type partnerGroupMessages } from "@joko/contracts";
import { preparePartnerPhoto } from "../partner-avatar.js";
import { sha256HexSync } from "../web-crypto.js";
import { Button } from "./ui.js";

export function PartnerGroupAvatar({ owner, groupKey, sha256, read, fallback }: {
  owner: object | undefined; groupKey: string; sha256?: string; read(signal: AbortSignal): Promise<Uint8Array>; fallback?: ReactNode;
}) {
  const [loaded, setLoaded] = useState<{ owner: object; key: string; uri: string }>();
  const readRef = useRef(read); readRef.current = read;
  const element = useRef<HTMLSpanElement>(null), key = JSON.stringify([groupKey, sha256]);
  const uri = sha256 && loaded?.owner === owner && loaded?.key === key ? loaded.uri : undefined;
  useEffect(() => {
    if (!owner || !sha256) return;
    const abort = new AbortController();
    const load = () => {
      observer?.disconnect();
      void readRef.current(abort.signal).then(jpeg => {
        if (!abort.signal.aborted && sha256HexSync(jpeg) === sha256) setLoaded({ owner, key, uri: partnerGroupAvatarUri(jpeg) });
      }).catch(() => undefined);
    };
    const observer = element.current && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load(); }) : undefined;
    if (observer && element.current) observer.observe(element.current); else load();
    return () => { abort.abort(); observer?.disconnect(); };
  }, [owner, key, sha256]);
  return <span ref={element} className="partner-group-avatar-slot" aria-hidden="true">{uri ? <img className="partner-group-photo" src={uri} alt="" /> : fallback}</span>;
}

export function PartnerGroupAvatarSettings({ m, busy, avatar, picture, update }: {
  m: ReturnType<typeof partnerGroupMessages>; busy: boolean; avatar?: string; picture: ReactNode;
  update(value: PartnerGroupAvatarSelection["value"], signal: AbortSignal): Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null), pending = useRef<AbortController | undefined>(undefined);
  const [preparing, setPreparing] = useState(false), [error, setError] = useState(false);
  useEffect(() => () => pending.current?.abort(), []);
  const change = async (file?: File) => {
    if (busy || pending.current) return;
    const controller = new AbortController(); pending.current = controller;
    setPreparing(true); setError(false);
    try {
      const { signal } = controller;
      const value = file ? { case: "jpeg" as const, value: base64Decode((await preparePartnerPhoto(file, signal, partnerGroupAvatarPhoto)).base64) }
        : { case: "reset" as const, value: true };
      signal.throwIfAborted(); await update(value, signal);
    } catch { if (!controller.signal.aborted) setError(true); }
    finally { pending.current = undefined; if (!controller.signal.aborted) setPreparing(false); }
  };
  return <fieldset disabled={busy || preparing}><legend>{m.avatar}</legend><div className="partner-group-avatar-settings">
    {picture}<Button onClick={() => input.current?.click()}>{m.changeAvatar}</Button>
    {avatar && <Button onClick={() => void change()}>{m.resetAvatar}</Button>}
    <input hidden ref={input} type="file" accept="image/png,image/jpeg,image/webp" aria-label={m.changeAvatar}
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void change(file); }} />
  </div>{error && <p role="alert">{m.avatarFailed}</p>}</fieldset>;
}

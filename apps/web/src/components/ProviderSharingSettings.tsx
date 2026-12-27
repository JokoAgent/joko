import { randomUuid, sha256HexSync } from "../web-crypto.js";
import { equals, toJsonString } from "@bufbuild/protobuf";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { parseProviderSharingLink, readRemoteModelAccess, toRemoteModelAccess, ProviderSharingMemberSchema, ProviderSharingRequestSchema, ProviderSharingReshareSchema,
  type ProviderSharingApi, type GetHostedAgentCatalogResponse, type ListProviderSharesResponse, type ProviderSharingPreview, type ProviderSharingRequest, type ProviderSharingReshare,
  type ProviderSharingOwned, type ProviderSharingOwnerTokenLimit, type ProviderSharingMember, type ProviderSharingInvitation } from "@joko/contracts";
import { Button, Pill } from "./ui.js";
import { providerSharingText } from "../provider-sharing-text.js";
import { moveTablistSelection } from "./tablist-navigation.js";
import { RemoteModelAccessEditor } from "./RemoteModelAccessEditor.js";
import { ProviderSharingInsights } from "./ProviderSharingInsights.js";
import { ProviderShareNoteEditor } from "./ProviderShareNoteEditor.js";
import { ProviderMemberTokenLimit, TokenLimitSummary } from "./ProviderMemberTokenLimit.js";
import { ProviderShareRosterExport } from "./ProviderShareRosterExport.js";
import { useReceivedProviderNotes, type LocalSharingOwner } from "./received-provider-notes.js";
import "./provider-sharing.css";

export interface ProviderSharingSettingsProps {
  readonly api: ProviderSharingApi; readonly nodeKey: string; readonly nodeName: string;
  readonly catalog: GetHostedAgentCatalogResponse | undefined; readonly language?: string; readonly initialLink?: string;
  readonly readCatalog?: ((signal: AbortSignal) => Promise<GetHostedAgentCatalogResponse>) | undefined;
  readonly refreshCatalog?: (() => Promise<void>) | undefined;
  readonly catalogFailed?: boolean;
  readonly localOwner?: LocalSharingOwner | undefined;
  readonly endpointPublicKey?: string | undefined;
}
interface IssuedLink {
  link: string; linkId: string; shareId: string; backendId: string; providerId: string; expiresAtMs: bigint;
}
function availableProviders(catalog?: GetHostedAgentCatalogResponse) {
  const rows = (catalog?.format === 1 && catalog.remoteControlEnabled ? catalog.backends : []).flatMap(backend => backend.providers
    .filter(provider => provider.connected && provider.remoteInvocationEnabled && provider.models.length && backend.backendId && provider.providerId)
    .map(provider => {
      const key = JSON.stringify([backend.backendId, provider.providerId]);
      const displayName = `${backend.displayName} · ${provider.displayName}`;
      const instance = JSON.stringify([key, backend.nodeId, backend.instanceGeneration.toString(), displayName]);
      return { key, instance, displayName, backendId: backend.backendId, providerId: provider.providerId,
        backendInstanceGeneration: backend.instanceGeneration, metered: backend.nativeAdapterKind !== "plugin-acp" };
    }));
  return rows.filter(row => rows.filter(other => other.key === row.key).length === 1);
}
function matchesAccount(status: ProviderSharingOwnerTokenLimit, expected: { backendId: string; providerId: string; backendInstanceGeneration: bigint }) {
  return status.account?.backendId === expected.backendId && status.account.providerId === expected.providerId
    && status.account.backendInstanceGeneration === expected.backendInstanceGeneration;
}
function providerInstance(providers: ReturnType<typeof availableProviders>, share: ProviderSharingOwned) {
  return providers.find(row => row.backendId === share.backendId && row.providerId === share.providerId)?.instance;
}
function pending(share: ProviderSharingOwned, request: ProviderSharingRequest, now: number) {
  return request.shareId === share.shareId && request.status === "pending" && request.expiresAtMs > BigInt(now)
    && Boolean(request.requestId) && /^\d{4}$/u.test(request.pairingCode);
}
type Grant = ProviderSharingRequest | ProviderSharingMember | ProviderSharingReshare;
function currentGrant(share: ProviderSharingOwned, target: Grant): boolean {
  if ("requestId" in target) {
    const matches = share.requests.filter(row => row.requestId === target.requestId);
    return matches.length === 1 && pending(share, target, Date.now()) && equals(ProviderSharingRequestSchema, matches[0]!, target);
  }
  if ("id" in target) {
    const matches = share.reshares.filter(row => row.id === target.id);
    return target.shareId === share.shareId && matches.length === 1 && equals(ProviderSharingReshareSchema, matches[0]!, target);
  }
  const matches = share.members.filter(row => row.memberId === target.memberId);
  return target.status === "paused" && matches.length === 1 && equals(ProviderSharingMemberSchema, matches[0]!, target);
}
function stillIssued(owned: readonly ProviderSharingOwned[], link: Omit<IssuedLink, "link">): boolean {
  const shares = owned.filter(share => share.shareId === link.shareId);
  return shares.length === 1 && shares[0]!.backendId === link.backendId && shares[0]!.providerId === link.providerId
    && shares[0]!.invitations.filter(row => row.linkId === link.linkId && row.expiresAtMs === link.expiresAtMs).length === 1
    && link.expiresAtMs > BigInt(Date.now());
}
interface Owner { readonly api: ProviderSharingApi; readonly nodeKey: string; readonly lifetime: AbortController; reading: boolean; writing: boolean; readId: number; }
/** An ordinary Home page. Invitation fragments never enter the route history,
 * operation journal, browser storage, or a foreign credential response. */
export function ProviderSharingSettings(props: ProviderSharingSettingsProps): JSX.Element {
  return <ProviderSharingPanel key={props.nodeKey} {...props} />;
}
function ProviderSharingPanel({ api, nodeKey, nodeName, catalog, readCatalog, refreshCatalog, catalogFailed, localOwner, endpointPublicKey, language, initialLink }: ProviderSharingSettingsProps): JSX.Element {
  const text = providerSharingText(language), current = useRef<Owner | undefined>(undefined);
  const tabId = useId();
  const [value, setValue] = useState<Omit<ListProviderSharesResponse, "$typeName">>(), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const [tab, setTab] = useState<"owned" | "received">(initialLink ? "received" : "owned");
  const localNotes = useReceivedProviderNotes(localOwner, tab === "received" ? value?.received : undefined);
  const [name, setName] = useState(nodeName), [providerKey, setProviderKey] = useState("");
  const [link, setLink] = useState(initialLink ?? ""), [preview, setPreview] = useState<ProviderSharingPreview>();
  const [issued, setIssued] = useState<IssuedLink>(), [now, setNow] = useState(Date.now());
  const [notice, setNotice] = useState<"copied" | "copyFailed" | "changed" | "expired">();
  const [compared, setCompared] = useState<ReadonlySet<string>>(new Set());
  const providers = availableProviders(catalog);
  const selected = providers.find(provider => provider.key === providerKey) ?? providers[0];
  const [ownerStatus, setOwnerStatus] = useState<{ api: ProviderSharingApi; instance: string; value?: ProviderSharingOwnerTokenLimit }>();
  const grants = useRef<AbortController | undefined>(undefined);
  const grantScope = JSON.stringify(value?.owned.map(share => [share.shareId, share.generation.toString(), providerInstance(providers, share),
    share.requests.map(request => toJsonString(ProviderSharingRequestSchema, request))]));
  useLayoutEffect(() => {
    const active = new AbortController();
    grants.current = active;
    setCompared(new Set());
    return () => active.abort();
  }, [api, nodeKey, tab, grantScope, error]);
  const selection = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const active = new AbortController();
    selection.current = active;
    setIssued(undefined); setNotice(undefined);
    return () => active.abort();
  }, [api, nodeKey, selected?.instance, endpointPublicKey, name, tab]);
  useEffect(() => {
    if (!issued) return;
    const update = () => setNow(Date.now());
    const timeout = window.setTimeout(update, Math.max(0, Number(issued.expiresAtMs) - Date.now()));
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [issued]);
  useEffect(() => {
    if (issued && issued.expiresAtMs <= BigInt(now)) { setIssued(undefined); setNotice("expired"); }
  }, [issued, now]);
  const live = (owner: Owner) => current.current === owner && !owner.lifetime.signal.aborted;
  const read = useCallback(async (refresh: boolean) => {
    const owner = current.current; if (!owner || owner.api !== api || owner.nodeKey !== nodeKey || owner.reading || owner.writing) return;
    owner.reading = true; const readId = ++owner.readId;
    try {
      const result = await (refresh ? api.refresh(owner.lifetime.signal) : api.list(owner.lifetime.signal));
      if (live(owner) && owner.readId === readId) {
        setValue(result); setError(false);
        setIssued(previous => previous && stillIssued(result.owned, previous) ? previous : undefined);
      }
    }
    catch { if (live(owner) && owner.readId === readId) setError(true); }
    finally { owner.reading = false; if (live(owner)) setLoading(false); }
  }, [api, nodeKey]);
  useEffect(() => {
    const owner: Owner = { api, nodeKey, lifetime: new AbortController(), reading: false, writing: false, readId: 0 }; current.current = owner;
    void read(false); const refresh = window.setInterval(() => { void read(true); }, 5_000), clock = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => { owner.lifetime.abort(); window.clearInterval(refresh); window.clearInterval(clock); if (current.current === owner) current.current = undefined; };
  }, [api, nodeKey, read]);
  const action = async (work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const owner = current.current; if (!owner || owner.writing) return;
    owner.writing = true; owner.readId++; setBusy(true); setError(false);
    try { await work(owner.lifetime.signal); }
    catch { if (live(owner)) setError(true); }
    finally { owner.writing = false; if (live(owner)) { setBusy(false); void read(true); } }
  };
  const ownerInstance = tab === "owned" && !error && !catalogFailed && value?.supportsOwnerTokenLimits && selected?.metered
    && selected.backendInstanceGeneration > 0n && readCatalog ? selected.instance : undefined;
  const ownerLimit = ownerStatus?.api === api && ownerInstance === ownerStatus.instance ? ownerStatus : undefined;
  const policyRead = useRef(0);
  useEffect(() => {
    if (!selected || !ownerInstance || busy) return;
    const controller = new AbortController(), id = ++policyRead.current;
    const { backendId, providerId, backendInstanceGeneration } = selected;
    const account = { backendId, providerId, backendInstanceGeneration };
    const publish = (next?: ProviderSharingOwnerTokenLimit) => {
      if (controller.signal.aborted || policyRead.current !== id) return;
      setOwnerStatus({ api, instance: ownerInstance, ...(next && matchesAccount(next, account) ? { value: next } : {}) });
    };
    void api.ownerTokenLimit({ account }, controller.signal).then(publish, () => publish());
    return () => controller.abort();
  }, [api, ownerInstance, value, busy]);
  const withProvider = async (work: (signal: AbortSignal, provider: typeof providers[number]) => Promise<void>) => {
    const active = selection.current;
    if (!active || active.signal.aborted || !selected || !readCatalog) return;
    await action(async lifetime => {
      const signal = AbortSignal.any([lifetime, active.signal]);
      setNotice(undefined);
      try {
        const latest = availableProviders(await readCatalog(signal));
        if (signal.aborted) return;
        if (!latest.some(row => row.instance === selected.instance)) { setIssued(undefined); setNotice("changed"); return; }
        await work(signal, selected);
      } catch (reason) { if (!signal.aborted) throw reason; }
    });
  };
  const saveOwnerLimit = async (limit?: bigint) => {
    const original = ownerLimit?.value;
    if (!original?.account) return false;
    let confirmed = false;
    policyRead.current++;
    await withProvider(async (signal, provider) => {
      if (!matchesAccount(original, provider)) return;
      const { backendId, providerId, backendInstanceGeneration } = provider;
      const saved = await api.setOwnerTokenLimit({ operationId: randomUuid(), account: { backendId, providerId, backendInstanceGeneration },
        expectedRevision: original.revision, change: limit === undefined ? { case: "clear", value: true } : { case: "maxTokens", value: limit }
      }, signal);
      if (signal.aborted || !matchesAccount(saved, provider) || saved.revision <= original.revision || saved.limitTokens !== limit) return;
      setOwnerStatus({ api, instance: provider.instance, value: saved });
      confirmed = true;
    });
    return confirmed;
  };
  const createLink = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    void withProvider(async (signal, provider) => {
      setIssued(undefined);
      const { backendId, providerId, displayName } = provider;
      const result = await api.createLink({ operationId: randomUuid(), backendId, providerId, providerName: displayName, owner: { name: name.trim() } }, signal);
      if (signal.aborted) return;
      const parsed = parseProviderSharingLink(result.link);
      const next = { backendId, providerId, shareId: result.share?.shareId ?? "", link: result.link, linkId: result.linkId, expiresAtMs: result.expiresAtMs };
      if (!result.share || !next.shareId || !stillIssued([result.share], next)
        || sha256HexSync(new TextEncoder().encode(parsed.secret)) !== next.linkId
        || endpointPublicKey && parsed.endpointPublicKey !== endpointPublicKey) { setNotice("changed"); return; }
      setNow(Date.now()); setIssued(next);
    });
  };
  const copy = (original: IssuedLink) => withProvider(async signal => {
    const latest = await api.list(signal);
    if (signal.aborted) return;
    if (!stillIssued(latest.owned, original)) { setIssued(undefined); setNotice("changed"); return; }
    try {
      await navigator.clipboard.writeText(original.link);
      if (!signal.aborted) setNotice("copied");
    } catch { if (!signal.aborted) setNotice("copyFailed"); }
  });
  const revoke = (share: ProviderSharingOwned, row: ProviderSharingInvitation) => {
    const { shareId, backendId, providerId } = share;
    const { linkId, expiresAtMs } = row;
    void action(async signal => {
      const latest = await api.list(signal);
      if (signal.aborted) return;
      if (!stillIssued(latest.owned, { shareId, backendId, providerId, linkId, expiresAtMs })) {
        if (issued?.shareId === shareId && issued.linkId === linkId) setIssued(undefined);
        setNotice("changed");
        return;
      }
      const { share: saved } = await api.revokeLink({ operationId: randomUuid(), shareId, linkId }, signal);
      if (signal.aborted) return;
      if (!saved || saved.shareId !== shareId || saved.backendId !== backendId || saved.providerId !== providerId
        || saved.invitations.some(item => item.linkId === linkId)) throw new Error("Invitation withdrawal was not confirmed.");
      if (issued?.shareId === shareId && issued.linkId === linkId) { setIssued(undefined); setNotice(undefined); }
      setValue(previous => previous && { ...previous, owned: previous.owned.map(item => item.shareId === shareId ? saved : item) });
    });
  };
  const inspect = (event: FormEvent) => { event.preventDefault(); setPreview(undefined); void action(async signal => {
    const result = await api.preview(link.trim(), signal); if (current.current?.lifetime.signal === signal) setPreview(result.preview); }); };
  const canGrant = (share: ProviderSharingOwned) => !error && Boolean(readCatalog && providerInstance(providers, share));
  const decide = (share: ProviderSharingOwned, target: Grant, grant: boolean, send: (signal: AbortSignal) => Promise<unknown>) => {
    // A negative decision remains available even when the execution service is offline.
    if (!grant) { void action(async signal => { await send(signal); }); return; }
    const source = providerInstance(providers, share), active = grants.current;
    if (!source || !readCatalog || error || !active || active.signal.aborted) return;
    void action(async lifetime => {
      const signal = AbortSignal.any([lifetime, active.signal]);
      setCompared(new Set()); setNotice(undefined);
      try {
        const [directory, latest] = await Promise.all([readCatalog(signal), api.list(signal)]);
        if (signal.aborted) return;
        const matches = latest.owned.filter(row => row.shareId === share.shareId), original = matches[0];
        if (matches.length !== 1 || !original || original.generation !== share.generation
          || providerInstance(availableProviders(directory), original) !== source || !currentGrant(original, target)) {
          setNotice("changed"); return;
        }
        await send(signal);
      } catch (reason) { if (!signal.aborted) throw reason; }
    });
  };
  const approve = (share: ProviderSharingOwned, request: ProviderSharingRequest, allowed: boolean) => {
    if (allowed && !compared.has(request.requestId)) return;
    decide(share, request, allowed, signal => api.decide(randomUuid(), request.requestId, allowed, signal));
  };
  const member = (share: ProviderSharingOwned, row: ProviderSharingMember, kind: string) => decide(share, row, kind === "resume", signal =>
    api.member({ operationId: randomUuid(), shareId: share.shareId, memberId: row.memberId, generation: row.generation, action: kind }, signal));
  const saveNote = async (share: ProviderSharingOwned, member: ProviderSharingMember, revision: bigint, text: string) => {
    let confirmed = false;
    await action(async signal => {
      const { share: saved } = await api.memberNote({ operationId: randomUuid(), shareId: share.shareId, memberId: member.memberId,
        memberGeneration: member.generation, expectedNoteRevision: revision, note: text }, signal);
      if (signal.aborted || !saved || saved.shareId !== share.shareId || saved.backendId !== share.backendId || saved.providerId !== share.providerId
        || !saved.members.some(row => row.memberId === member.memberId && row.generation === member.generation)
        || !saved.memberNotes.some(row => row.memberId === member.memberId && row.revision === revision + 1n && row.text === text)) return;
      confirmed = true;
      setValue(previous => previous && { ...previous, owned: previous.owned.map(row => row.shareId === saved.shareId ? saved : row) });
    });
    return confirmed;
  };
  const saveTokenLimit = async (share: ProviderSharingOwned, member: ProviderSharingMember, limit?: bigint) => {
    let confirmed = false;
    await action(async signal => {
      const { share: saved } = await api.memberTokenLimit({ operationId: randomUuid(), shareId: share.shareId,
        memberId: member.memberId, memberGeneration: member.generation, expectedRevision: share.revision,
        change: limit === undefined ? { case: "clear", value: true } : { case: "maxTokens", value: limit } }, signal);
      if (signal.aborted || !saved || saved.shareId !== share.shareId || saved.backendId !== share.backendId || saved.providerId !== share.providerId
        || saved.revision !== share.revision + 1n || !saved.members.some(row => row.memberId === member.memberId && row.generation === member.generation + 1n)
        || !saved.memberTokenLimits.some(row => row.memberId === member.memberId && row.status && row.status.limitTokens === limit)) return;
      confirmed = true;
      setValue(previous => previous && { ...previous, owned: previous.owned.map(row => row.shareId === saved.shareId ? saved : row) });
    });
    return confirmed;
  };
  const disabled = busy || loading;
  const remaining = issued ? Number(issued.expiresAtMs) - now : 0;
  const localSharing = localOwner && window.jokoDesktop?.providerSharing;
  return <section className="provider-sharing-settings" aria-labelledby="provider-sharing-heading">
    <div className="settings-section-heading"><h3 id="provider-sharing-heading">{text.title}</h3><p>{text.body}</p></div>
    <div className="settings-actions"><div role="tablist" aria-label={text.title} className="settings-actions">
      {(["owned", "received"] as const).map(value => <Button key={value} id={`${tabId}-${value}`} role="tab" aria-selected={tab === value} aria-controls={`${tabId}-panel`} tabIndex={tab === value ? 0 : -1} tone={tab === value ? "primary" : "secondary"} onKeyDown={event => { moveTablistSelection(event, "horizontal"); }} onClick={() => setTab(value)}>{text[value]}</Button>)}
      </div>
      <Button disabled={disabled} onClick={() => { void read(true); void refreshCatalog?.(); }}>{text.refresh}</Button>
    </div>
    {error && <p role="alert">{text.unknown}</p>}
    {loading && <p role="status">{text.loading}</p>}
    {tab === "owned" ? <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-owned`} tabIndex={0}>
      <form onSubmit={createLink} className="settings-card">
        <label>{text.name}<input value={name} maxLength={200} onChange={event => setName(event.target.value)} disabled={busy} autoComplete="name" /></label>
        <label>{text.provider}<select value={selected?.key ?? ""} onChange={event => setProviderKey(event.target.value)} disabled={busy || !providers.length}>
          {providers.map(provider => <option key={provider.key} value={provider.key}>{provider.displayName}</option>)}
        </select></label>
        {catalogFailed ? <p role="alert">{text.catalogFailed}</p> : catalog && !providers.length && <p>{text.enableRemote}</p>}
        <Button type="submit" tone="primary" disabled={disabled || !selected || !readCatalog || !name.trim()}>{text.createLink}</Button>
        {issued && remaining > 0 && <div className="provider-sharing-invitation"><label>{text.privateLink}<input readOnly value={issued.link} onFocus={event => event.currentTarget.select()} aria-label={text.privateLink} /></label>
          <p><time role="timer" dateTime={"PT" + Math.ceil(remaining / 1000) + "S"}>{text.expiresIn(remaining)}</time> · {text.linkRule}</p>
          <Button disabled={disabled} onClick={() => copy(issued)}>{text.copy}</Button></div>}
        {notice && (issued || notice === "changed" || notice === "expired") && <p role={notice === "copied" ? "status" : "alert"}>{text[notice]}</p>}
      </form>
      {ownerLimit && selected && <div className="settings-card" key={ownerLimit.instance}>
        <h4>{selected.displayName}</h4>
        {ownerLimit.value ? <>
          <TokenLimitSummary status={ownerLimit.value} zh={!!language?.startsWith("zh")} />
          <ProviderMemberTokenLimit status={ownerLimit.value} name={selected.displayName} language={language}
            disabled={disabled} generation={ownerLimit.value.revision} onSave={saveOwnerLimit} />
        </> : <p role="status">{language?.startsWith("zh") ? "暂时无法读取本人用量上限，请刷新。" : "Your token limit is unavailable. Refresh to try again."}</p>}
      </div>}
      {value?.owned.map(share => <article className="settings-card" key={share.shareId}>
        <h4>{share.providerName}</h4>
        {share.invitations.some(row => row.expiresAtMs > BigInt(now)) && <div>
          <strong>{text.unusedLinks}</strong>
          {share.invitations.filter(row => row.expiresAtMs > BigInt(now))
            .sort((a, b) => Number((b.createdAtMs ?? 0n) - (a.createdAtMs ?? 0n))).map(row => {
              const id = row.linkId.slice(0, 8);
              return <div key={row.linkId} className="provider-sharing-person">
                <p>{id}{issued?.shareId === share.shareId && issued.linkId === row.linkId && " · " + text.currentLink}
                  {row.createdAtMs !== undefined && " · " + text.createdAt(row.createdAtMs)}
                  {" · "}{text.expiresIn(Number(row.expiresAtMs) - now)}</p>
                <Button aria-label={text.revokeLink + " " + id} disabled={disabled}
                  onClick={() => revoke(share, row)}>{text.revokeLink}</Button>
              </div>;
            })}
        </div>}
        {localOwner && localSharing?.exportRoster && share.members.length > 0 && !error && !catalogFailed &&
          <ProviderShareRosterExport owner={localOwner} bridge={localSharing} shareId={share.shareId}
            key={JSON.stringify([localOwner.profileId, localOwner.serverId, String(share.generation), String(share.revision),
              share.memberNotes.map(note => [note.memberId, String(note.revision)])])}
            disabled={disabled} chinese={!!language?.startsWith("zh")} />}
        {share.requests.map(request => <div className="provider-sharing-person" key={request.requestId}>
          <p><strong>{request.person?.name}</strong> · {text.applying}</p><p>{text.compare}</p><output className="provider-sharing-code" aria-label={text.code}>{request.pairingCode}</output>
          <label className="provider-sharing-compare"><input type="checkbox" checked={compared.has(request.requestId)} onChange={event => setCompared(previous => { const next = new Set(previous); if (event.target.checked) next.add(request.requestId); else next.delete(request.requestId); return next; })} disabled={disabled || !canGrant(share) || !pending(share, request, now)} />{text.compared}</label>
          <div className="settings-actions"><Button tone="primary" disabled={disabled || !canGrant(share) || !pending(share, request, now) || !compared.has(request.requestId)} onClick={() => approve(share, request, true)}>{text.approve}</Button><Button disabled={disabled} onClick={() => approve(share, request, false)}>{text.reject}</Button></div>
        </div>)}
        {share.members.map(row => {
          const note = share.memberNotes.find(item => item.memberId === row.memberId);
          const budget = share.memberBudgets.find(item => item.memberId === row.memberId);
          const limit = share.memberTokenLimits.find(item => item.memberId === row.memberId)?.status;
          const originalName = row.person?.name ?? row.memberId;
          return <div className="provider-sharing-person" key={row.memberId}>
          <div className="provider-sharing-person-heading"><strong>{note?.text || originalName}</strong>{note?.text && <small>{originalName}</small>}<Pill>{text.state(row.status)}</Pill></div>
          <div className="settings-actions"><Button disabled={disabled || (row.status === "paused" && !canGrant(share))} onClick={() => member(share, row, row.status === "paused" ? "resume" : "pause")}>{row.status === "paused" ? text.resume : text.pause}</Button>
            {note && <ProviderShareNoteEditor key={`${row.generation}:${note.revision}`} name={originalName} note={note.text}
              disabled={disabled || error} language={language} onSave={value => saveNote(share, row, note.revision, value)} />}
            {limit && <ProviderMemberTokenLimit generation={row.generation} status={limit} name={note?.text || originalName}
              disabled={disabled || error} language={language} onSave={value => saveTokenLimit(share, row, value)} />}
            <Button disabled={disabled} onClick={() => member(share, row, "remove")}>{text.remove}</Button></div>
          {limit?.limitTokens !== undefined && <TokenLimitSummary status={limit} zh={!!language?.startsWith("zh")} />}
          <RemoteModelAccessEditor key={`${share.shareId}:${row.memberId}:${row.generation}:${budget?.clearOnly}`} member disabled={disabled} language={language}
            budget={budget}
            models={share.availableModels.flatMap(model => model.key ? [{ id: model.key.modelId, name: model.displayName || model.key.modelId }] : [])}
            selected={readRemoteModelAccess(row.modelAccess)} providerSelected={readRemoteModelAccess(share.providerModelAccess)}
            onSave={(models, budget) => action(async signal => { await api.modelAccess({ operationId: randomUuid(), shareId: share.shareId, memberId: row.memberId, ...(budget ? { budget } : {}),
              expectedRevision: share.revision, memberGeneration: row.generation, access: toRemoteModelAccess(models) }, signal); })} />
        </div>; })}
        {share.reshares.map(row => <div className="provider-sharing-person" key={row.id}>
          <p>{text.reshare(share.memberNotes.find(item => item.memberId === row.memberId)?.text || share.members.find(member => member.memberId === row.memberId)?.person?.name || "", row.person?.name ?? "")}</p><Pill>{text.state(row.state)}</Pill>
          <div className="settings-actions"><Button tone="primary" disabled={disabled || !canGrant(share) || row.state === "approved"} onClick={() => decide(share, row, true, signal => api.reshare(randomUuid(), row.id, true, signal))}>{text.approve}</Button>
            <Button disabled={disabled || row.state === "rejected"} onClick={() => void action(async signal => { await api.reshare(randomUuid(), row.id, false, signal); })}>{text.reject}</Button></div>
        </div>)}
        {!share.requests.length && !share.members.length && !share.reshares.length && <p>{text.noMembers}</p>}
        <div className="provider-sharing-person">
          <label><input type="checkbox" checked={share.visibility?.quota === true} disabled={disabled} onChange={event => {
            const quota = event.target.checked; void action(async signal => { await api.visibility({ operationId: randomUuid(), shareId: share.shareId,
              expectedRevision: share.revision, visibility: { quota, usage: share.visibility?.usage ?? false } }, signal); });
          }} />{language?.startsWith("zh") ? "允许成员查看账户额度" : "Allow members to view account quota"}</label>
          <label><input type="checkbox" checked={share.visibility?.usage === true} disabled={disabled} onChange={event => {
            const usage = event.target.checked; void action(async signal => { await api.visibility({ operationId: randomUuid(), shareId: share.shareId,
              expectedRevision: share.revision, visibility: { quota: share.visibility?.quota ?? false, usage } }, signal); });
          }} />{language?.startsWith("zh") ? "允许成员查看自己的使用明细" : "Allow members to view their own usage details"}</label>
        </div>
      </article>)}
    </div> : <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-received`} tabIndex={0}>
      <form onSubmit={inspect} className="settings-card"><label>{text.paste}<textarea value={link} onChange={event => { setLink(event.target.value); setPreview(undefined); }} disabled={busy} spellCheck={false} /></label>
        <Button type="submit" disabled={disabled || !link.trim()}>{text.preview}</Button>
        {preview && <div><h4>{preview.providerName}</h4><p>{text.from(preview.owner?.name ?? "", preview.hostServerId)}</p><Pill>{text.state(preview.state)}</Pill>
          <label>{text.name}<input value={name} maxLength={200} onChange={event => setName(event.target.value)} disabled={busy} autoComplete="name" /></label>
          <p>{text.applicationRule}</p><Button tone="primary" disabled={disabled || !name.trim() || preview.state !== "unused" || Number(preview.expiresAtMs) <= now} onClick={() => void action(async signal => {
            await api.apply({ operationId: randomUuid(), link: link.trim(), person: { name: name.trim() } }, signal);
            if (current.current?.lifetime.signal === signal) { setLink(""); setPreview(undefined); }
          })}>{text.apply}</Button></div>}
      </form>
      {value?.intents.filter(intent => intent.status !== "approved").map(intent => <article className="settings-card" key={intent.operationId}>
        <h4>{intent.preview?.providerName}</h4><Pill>{text.state(intent.status)}</Pill>
        {intent.request?.pairingCode && <><p>{text.compare}</p><output className="provider-sharing-code" aria-label={text.code}>{intent.request.pairingCode}</output></>}
        {intent.status === "pending" && <Button disabled={disabled} onClick={() => void action(async signal => { await api.withdraw(randomUuid(), intent.operationId, signal); })}>{text.withdraw}</Button>}
        {intent.status === "unknown" && <p>{text.unknown}</p>}
      </article>)}
      {localNotes.failed && <p role="alert">{language?.startsWith("zh") ? "未能读取本机备注，请刷新重试。" : "Could not read local notes. Refresh to try again."}</p>}
      {value?.received.map(row => {
        const note = localNotes.find(row);
        return <article className="settings-card" key={row.joinId}><h4>{row.providerName}</h4><p>{text.from(row.owner?.name ?? "", row.hostServerId)}</p>
        {note && <div className="settings-actions">{note.text && <strong>{note.text}</strong>}
          <ProviderShareNoteEditor key={`${row.generation}:${note.revision}`} name={row.providerName} note={note.text}
            language={language} disabled={disabled || error} onSave={text => localNotes.save(row, note, text)} />
        </div>}
        <Pill>{text.state(row.state)}</Pill>{row.state === "active" && <p>{text.models(row.models.length)}</p>}
        {row.state !== "removed" && <div className="provider-sharing-person">
          <label className="provider-sharing-compare"><input type="checkbox" checked={row.trustedForCredentials === true}
            disabled={disabled || (!row.trustedForCredentials && row.state !== "active")}
            onChange={event => {
              const trusted = event.target.checked;
              void action(async signal => { await api.setTrust(randomUuid(), row.joinId, trusted, signal); });
            }} />{text.trustOwner}</label>
          <p>{text.trustOwnerHint}</p>
        </div>}
        <ProviderSharingInsights key={`${row.joinId}:${row.generation}:${row.accessRevision}:${row.state}`} api={api} joinId={row.joinId} language={language}
          disabled={row.state === "removed" || row.state === "paused"} />
        {row.state !== "removed" && <Button disabled={disabled} onClick={() => void action(async signal => { await api.leave(randomUuid(), row.joinId, signal); })}>{text.leave}</Button>}
      </article>; })}
    </div>}
  </section>;
}

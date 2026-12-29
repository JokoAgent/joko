import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import * as contract from "@joko/contracts";
import { providerGroupDraft, providerGroupUsageDateRange, type ProviderGroupSettingsApi } from "../provider-group-settings.js";
import { Button, Modal, Spinner, SwitchControl } from "./ui.js";
import { ProviderGroupMemberQuota } from "./ProviderGroupMemberQuota.js";
import "./provider-group-settings.css";

export const providerGroupSettingsMessageKeys = ["title", "body", "provider", "loading", "loadFailed", "saveFailed", "conflict", "saved", "refresh", "save", "delete", "reloadDraft", "strategy",
  "removeMember", "removeHint", "removeLast", "deleteGroup", "deleteHint", "remove", "cancel", "moveDeviceUp", "moveDeviceDown",
  "leastBusy", "roundRobin", "ordered", "weighted", "drain", "headroom", "lowestCost", "retiredStrategies", "autoSwitch", "allowFast", "allowFastHint", "members", "noCandidates", "unavailable", "capacity", "weight", "paused", "localPause", "moveUp", "moveDown", "invalidNumbers",
  "usage", "period", "all", "last30Days", "last7Days", "today", "specificDay", "person", "node", "model", "turns", "tokens", "cost", "estimated", "incomplete", "noUsage",
  "accountQuota", "quotaShared", "quotaUnsupported", "quotaOffline", "primaryWindow", "secondaryWindow", "credits", "unlimited", "remaining", "resets", "observed", "extraUsage", "resetCredits",
  "quotaExhausted", "creditsAvailable", "creditsNone", "extraDisabled", "windowMinutes", "localAccounts", "keyAccount", "subscriptionAccount"] as const;
export type ProviderGroupSettingsMessage = typeof providerGroupSettingsMessageKeys[number];
export type ProviderGroupSettingsTranslator = (key: `settings.providerGroups.${ProviderGroupSettingsMessage}`, values?: Readonly<Record<string, string | number>>) => string;
export interface ProviderGroupSettingsProps {
  readonly locale: string;
  readonly api: ProviderGroupSettingsApi; readonly nodeName: string; readonly t: ProviderGroupSettingsTranslator;
  readonly providers: readonly { readonly backendId: string; readonly providerId: string; readonly displayName: string }[];
}
interface DraftMember { readonly value: contract.ProviderGroupMember; readonly capacity: string; readonly weight: string; }
interface Draft { readonly strategy: contract.ProviderGroupStrategy; readonly autoSwitch: boolean; readonly fastEdit?: boolean; readonly members: readonly DraftMember[]; }
const retiredStrategies: Partial<Record<contract.ProviderGroupStrategy, ProviderGroupSettingsMessage>> = {
  [contract.ProviderGroupStrategy.ROUND_ROBIN]: "roundRobin", [contract.ProviderGroupStrategy.WEIGHTED]: "weighted",
  [contract.ProviderGroupStrategy.DRAIN]: "drain", [contract.ProviderGroupStrategy.MOST_HEADROOM]: "headroom",
  [contract.ProviderGroupStrategy.LOWEST_COST]: "lowestCost"
};
interface Owner { readonly api: ProviderGroupSettingsApi; readonly key: string; readonly abort: AbortController; dirty: boolean; writing: boolean; }

export function ProviderGroupSettings({ api, nodeName, providers, locale, t }: ProviderGroupSettingsProps): JSX.Element | null {
  const [selected, setSelected] = useState<string>("");
  const available = providers.some(provider => keyOf(provider) === selected) ? selected : providers[0] ? keyOf(providers[0]) : "";
  const provider = providers.find(provider => keyOf(provider) === available);
  return <section className="provider-group-settings" aria-labelledby="provider-group-settings-title">
    <div className="settings-section-heading"><div className="settings-section-heading__copy"><h3 id="provider-group-settings-title">{t("settings.providerGroups.title")}</h3>
      <p>{t("settings.providerGroups.body", { name: nodeName })}</p></div></div>
    <label className="setting-row"><span className="setting-row__copy"><strong>{t("settings.providerGroups.provider")}</strong></span><select value={available} onChange={event => setSelected(event.target.value)}>
      {providers.map(provider => <option key={keyOf(provider)} value={keyOf(provider)}>{provider.displayName}</option>)}
    </select></label>
    {provider && <GroupPanel key={available} api={api} provider={provider} locale={locale} t={t} />}
    {provider && api.localOpenAiPool && <LocalOpenAiPoolPanel key={available + ":accounts"} api={api.localOpenAiPool} provider={provider} t={t} />}
  </section>;
}
function LocalOpenAiPoolPanel({ api, provider, t }: { readonly api: NonNullable<ProviderGroupSettingsApi["localOpenAiPool"]>;
  readonly provider: Pick<contract.ProviderGroupKey, "backendId" | "providerId">; readonly t: ProviderGroupSettingsTranslator }): JSX.Element | null {
  const [pool, setPool] = useState<contract.GetLocalOpenAiPoolResponse>();
  const [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [reload, setReload] = useState(0);
  const owner = useRef<AbortController | undefined>(undefined);
  const { backendId, providerId } = provider;
  useEffect(() => {
    const current = new AbortController(); owner.current = current;
    setPool(undefined); setFailed(false); setBusy(false);
    void api.get({ backendId, providerId }, current.signal).then(value => { if (!current.signal.aborted) setPool(value); })
      .catch(error => { if (!current.signal.aborted && ConnectError.from(error).code !== Code.Unimplemented) setFailed(true); });
    return () => { current.abort(); };
  }, [api, backendId, providerId, reload]);
  const update = async (source: contract.ProviderGroupKey, included: boolean) => {
    const current = owner.current;
    if (!current || current.signal.aborted || !pool || busy) return;
    setBusy(true);
    try {
      const result = await api.set({ backendId, providerId }, source, included, pool.revision, current.signal);
      if (!current.signal.aborted) setPool(result);
    } catch { if (!current.signal.aborted) setFailed(true); }
    finally { if (!current.signal.aborted) setBusy(false); }
  };
  const rows = pool?.accounts.filter(row => row.key && keyOf(row.key) !== keyOf(provider)) ?? [];
  if (!rows.length && !failed) return null;
  return <fieldset className="settings-card settings-card--content"><legend>{t("settings.providerGroups.localAccounts")}</legend>
    {rows.map(row => <label key={keyOf(row.key!)} className="setting-row"><span>{row.displayName} · {t(row.subscription ? "settings.providerGroups.subscriptionAccount" : "settings.providerGroups.keyAccount")}</span>
      <input type="checkbox" checked={row.included} disabled={busy || failed} onChange={event => void update(row.key!, event.target.checked)} /></label>)}
    {failed && <><p role="alert">{t(pool ? "settings.providerGroups.saveFailed" : "settings.providerGroups.loadFailed")}</p>
      <Button onClick={() => setReload(value => value + 1)}>{t("settings.providerGroups.refresh")}</Button></>}
  </fieldset>;
}
interface AccountRow {
  readonly value: contract.ProviderGroupMember;
  readonly label: string;
  readonly selected?: DraftMember;
  readonly available: boolean;
  readonly allowed: boolean;
}
interface DeviceRows {
  readonly nodeId: string;
  readonly label: string;
  readonly local: boolean;
  readonly accounts: AccountRow[];
  readonly included: DraftMember[];
}
function deviceRows(members: readonly DraftMember[], candidates: readonly contract.ProviderGroupCandidate[]): DeviceRows[] {
  const sources = new Map(candidates.flatMap(candidate => candidate.member ? [[candidate.member.key, candidate] as const] : []));
  const devices = new Map<string, DeviceRows>();
  const add = (value: contract.ProviderGroupMember, selected?: DraftMember) => {
    const candidate = sources.get(value.key);
    const local = value.kind === contract.ProviderGroupMemberKind.LOCAL;
    const available = !!candidate?.available;
    const device: DeviceRows = devices.get(value.nodeId) ?? { nodeId: value.nodeId, label: value.displayName, local, accounts: [], included: [] };
    device.accounts.push({ value, label: candidate?.providerName || value.providerId, selected, available,
      allowed: available && (local || !!candidate?.remotelyEnabled) });
    if (selected) device.included.push(selected);
    devices.set(value.nodeId, device);
    sources.delete(value.key);
  };
  members.forEach(member => add(member.value, member));
  for (const candidate of sources.values()) add(candidate.member!);
  return [...devices.values()];
}

function OrderControls({ up, down, busy }: { readonly up: { label: string; move?: () => void };
  readonly down: { label: string; move?: () => void }; readonly busy: boolean }) {
  return <div className="provider-group-settings__reorder">
    <Button disabled={busy || !up.move} onClick={up.move} aria-label={up.label}>↑</Button>
    <Button disabled={busy || !down.move} onClick={down.move} aria-label={down.label}>↓</Button>
  </div>;
}

function MemberList({ draft, candidates, busy, change, requestRemove, t, snapshot, api, locale, provider }: {
  readonly draft: Draft; readonly candidates: readonly contract.ProviderGroupCandidate[]; readonly busy: boolean;
  readonly change: (draft: Draft) => void; readonly requestRemove: (row: AccountRow) => void;
  readonly t: ProviderGroupSettingsTranslator; readonly snapshot: contract.ProviderGroupSnapshot;
  readonly api: ProviderGroupSettingsApi; readonly locale: string; readonly provider: Pick<contract.ProviderGroupKey, "backendId" | "providerId">;
}) {
  const devices = useMemo(() => deviceRows(draft.members, candidates), [draft.members, candidates]);
  const included = devices.filter(device => device.included.length > 0);
  const reorder = (device: DeviceRows, by: number) => {
    const index = included.indexOf(device), other = included[index + by];
    if (device.local || !other || other.local) return undefined;
    return () => {
      const order = [...included];
      order[index + by] = device; order[index] = other;
      change({ ...draft, members: order.flatMap(item => item.included) });
    };
  };
  const reorderAccount = (device: DeviceRows, member: DraftMember, by: number) => {
    const other = device.included[device.included.indexOf(member) + by];
    if (!other) return undefined;
    return () => change({ ...draft, members: draft.members.map(row => row === member ? other : row === other ? member : row) });
  };
  const add = (row: AccountRow) => {
    if (!row.allowed || row.selected) return;
    const members = [...draft.members];
    const last = members.findLastIndex(member => member.value.nodeId === row.value.nodeId);
    members.splice(last < 0 ? members.length : last + 1, 0, memberDraft(row.value));
    change({ ...draft, members });
  };
  if (!devices.length) return <p>{t("settings.providerGroups.noCandidates")}</p>;
  return <>{devices.map(device => <section key={device.nodeId} className="provider-group-settings__device" aria-label={device.label}>
    <div className="provider-group-settings__heading"><strong>{device.label}</strong>
      {!device.local && device.included.length > 0 && included.length > 1 && <OrderControls busy={busy}
        up={{ label: t("settings.providerGroups.moveDeviceUp", { name: device.label }), move: reorder(device, -1) }}
        down={{ label: t("settings.providerGroups.moveDeviceDown", { name: device.label }), move: reorder(device, 1) }} />}
    </div>
    {device.accounts.map(row => {
      const { value: member, selected, label, available, allowed } = row;
      const local = member.kind === contract.ProviderGroupMemberKind.LOCAL;
      const setMember = (patch: Partial<DraftMember>) => change({ ...draft, members: draft.members.map(item => item === selected ? { ...item, ...patch } : item) });
      return <div className="provider-group-settings__member" key={member.key}>
        <label className="provider-group-settings__choice"><input type="checkbox" checked={!!selected} disabled={busy || (selected ? local : !allowed)}
          onChange={() => { if (!selected) add(row); else if (!local) requestRemove(row); }} />
          <strong>{label}</strong>{!allowed && <span className="muted">{t("settings.providerGroups.unavailable")}</span>}</label>
        {selected && <div className="provider-group-settings__fields">
          <label>{t("settings.providerGroups.capacity")}
            <select value={selected.capacity} disabled={busy} onChange={event => setMember({ capacity: event.target.value })}>
              <option value="unlimited">{t("settings.providerGroups.unlimited")}</option>
              {Array.from({ length: 16 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
            </select>
          </label>
          {draft.strategy === contract.ProviderGroupStrategy.WEIGHTED &&
            <label>{t("settings.providerGroups.weight")}<input type="number" min={1} max={100} step={1} inputMode="numeric" value={selected.weight} disabled={busy}
            aria-invalid={!parseInteger(selected.weight, 100)} onChange={event => setMember({ weight: event.target.value })} /></label>}
          <label>{t("settings.providerGroups.paused")}<SwitchControl checked={selected.value.paused} disabled={busy} aria-label={`${t("settings.providerGroups.paused")} ${label}`}
            onChange={event => setMember({ value: create(contract.ProviderGroupMemberSchema, { ...selected.value, paused: event.target.checked }) })} /></label>
          {device.included.length > 1 && <OrderControls busy={busy}
            up={{ label: t("settings.providerGroups.moveUp", { name: label }), move: reorderAccount(device, selected, -1) }}
            down={{ label: t("settings.providerGroups.moveDown", { name: label }), move: reorderAccount(device, selected, 1) }} />}
          {local && <p className="muted">{t("settings.providerGroups.localPause")}</p>}
        </div>}
        {selected && snapshot.config?.members.some(item => item.key === member.key) && <ProviderGroupMemberQuota key={`${member.key}:${snapshot.revision}`} api={api}
          group={provider} locale={locale} revision={snapshot.revision} member={member} available={available} t={t} />}
      </div>;
    })}
  </section>)}</>;
}

function GroupPanel({ api, provider, locale, t }: { readonly locale: string; readonly api: ProviderGroupSettingsApi; readonly provider: { readonly backendId: string; readonly providerId: string; readonly displayName: string }; readonly t: ProviderGroupSettingsTranslator }): JSX.Element {
  const [confirmation, setConfirmation] = useState<{ owner: Owner; snapshot: contract.ProviderGroupSnapshot; draft: Draft; row?: AccountRow }>();
  const [snapshot, setSnapshot] = useState<contract.ProviderGroupSnapshot>();
  const [candidates, setCandidates] = useState<readonly contract.ProviderGroupCandidate[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [feedback, setFeedback] = useState<"loadFailed" | "saveFailed" | "conflict" | "saved">();
  const [busy, setBusy] = useState(true), [readVersion, setReadVersion] = useState(0);
  const owner = useRef<Owner | undefined>(undefined);
  useEffect(() => {
    setSnapshot(undefined); setDraft(undefined); setCandidates([]); setConfirmation(undefined); setFeedback(undefined);
    const current: Owner = { api, key: keyOf(provider), abort: new AbortController(), dirty: false, writing: false }; owner.current = current;
    return () => { current.abort.abort(); if (owner.current === current) owner.current = undefined; };
  }, [api, provider.backendId, provider.providerId]);
  useEffect(() => {
    const current = owner.current; if (!current) return; let live = true;
    setBusy(true);
    void Promise.all([api.getProviderGroup(provider, current.abort.signal), api.listProviderGroupCandidates(provider, current.abort.signal)]).then(([group, choices]) => {
      if (!live || owner.current !== current || current.abort.signal.aborted) return;
      setSnapshot(group); setCandidates(choices); if (!current.dirty) setDraft(toDraft(providerGroupDraft(group.config, choices, provider))); setFeedback(undefined);
    }).catch(() => { if (live && !current.abort.signal.aborted) setFeedback("loadFailed"); }).finally(() => { if (live && owner.current === current) setBusy(false); });
    return () => { live = false; };
  }, [api, provider.backendId, provider.providerId, readVersion]);
  const change = (value: Draft) => {
    if (owner.current) owner.current.dirty = true;
    if (feedback === "saved") setFeedback(undefined);
    setDraft(value);
  };
  // An unrelated draft must not undo an owner restriction loaded after a revision conflict.
  const allowFast = snapshot?.fastPolicySupported ? draft?.fastEdit ?? snapshot.config?.allowFast : snapshot?.config?.allowFast;
  const config = draft && validDraft(draft, allowFast);
  const retired = draft && retiredStrategies[draft.strategy];
  const mutate = async (deleting: boolean) => {
    const current = owner.current; if (!current || !snapshot || current.writing || busy || !deleting && !config?.members.length) return;
    current.writing = true; setBusy(true); setFeedback(undefined);
    try {
      const group = await api.updateProviderGroup(provider, snapshot.revision, deleting ? undefined : config!, current.abort.signal);
      if (owner.current !== current || current.abort.signal.aborted) return;
      current.dirty = false; setSnapshot(group); setDraft(toDraft(providerGroupDraft(group.config, candidates, provider))); setFeedback("saved");
    } catch (error) {
      if (owner.current !== current || current.abort.signal.aborted) return;
      if (ConnectError.from(error).code === Code.Aborted) {
        try { const group = await api.getProviderGroup(provider, current.abort.signal); if (owner.current === current) setSnapshot(group); } catch { /* Keep the user's draft and existing revision. */ }
        if (owner.current === current) setFeedback("conflict");
      } else setFeedback("saveFailed");
    } finally { if (owner.current === current) { current.writing = false; setBusy(false); } }
  };
  const confirmRemoval = (row?: AccountRow) => {
    const current = owner.current;
    if (busy || !current || current.api !== api || !snapshot || !draft || row?.value.kind === contract.ProviderGroupMemberKind.LOCAL) return;
    if (row && (!snapshot.config || draft.members.length > 1 && !snapshot.config.members.some(member => member.key === row.value.key))) {
      change({ ...draft, members: draft.members.filter(item => item !== row.selected) });
      return;
    }
    setConfirmation({ owner: current, snapshot, draft, row });
  };
  const pending = confirmation && confirmation.owner === owner.current && confirmation.owner.api === api
    && confirmation.snapshot === snapshot && confirmation.draft === draft ? confirmation : undefined;
  const last = pending?.row && pending.draft.members.length === 1;
  const remove = () => {
    if (!pending || pending.owner !== owner.current || pending.owner.abort.signal.aborted || busy) return;
    setConfirmation(undefined);
    if (!pending.row || last) void mutate(true);
    else change({ ...pending.draft, members: pending.draft.members.filter(item => item !== pending.row!.selected) });
  };
  return <div className="settings-card-stack">
    {feedback && <p role={feedback === "saved" ? "status" : "alert"}>{t(`settings.providerGroups.${feedback}`)}</p>}
    {!draft && <Button disabled={busy} onClick={() => setReadVersion(value => value + 1)}>{t("settings.providerGroups.refresh")}</Button>}
    {busy && !draft && <p role="status">{t("settings.providerGroups.loading")}</p>}
    {draft && <div className="settings-card">
      <label className="setting-row"><span className="setting-row__copy"><strong>{t("settings.providerGroups.strategy")}</strong></span><select value={draft.strategy} disabled={busy} onChange={event => change({ ...draft,
        strategy: Number(event.target.value), members: draft.members.map(member => ({ ...member, weight: String(member.value.weight) })) })}>
        <option value={contract.ProviderGroupStrategy.LEAST_BUSY}>{t("settings.providerGroups.leastBusy")}</option>
        <option value={contract.ProviderGroupStrategy.ORDERED}>{t("settings.providerGroups.ordered")}</option>
        {retired && <optgroup label={t("settings.providerGroups.retiredStrategies")}><option value={draft.strategy}>{t(`settings.providerGroups.${retired}`)}</option></optgroup>}
      </select></label>
      <div className="setting-row provider-group-settings__toggle"><div><strong>{t("settings.providerGroups.autoSwitch")}</strong></div><SwitchControl checked={draft.autoSwitch} disabled={busy} aria-label={t("settings.providerGroups.autoSwitch")}
        onChange={event => change({ ...draft, autoSwitch: event.target.checked })} /></div>
      {snapshot?.fastPolicySupported && <div className="setting-row provider-group-settings__toggle">
        <div className="setting-row__copy"><strong>{t("settings.providerGroups.allowFast")}</strong><p>{t("settings.providerGroups.allowFastHint")}</p></div>
        <SwitchControl checked={allowFast !== false} disabled={busy || !draft.members.length} aria-label={t("settings.providerGroups.allowFast")}
          onChange={event => change({ ...draft, fastEdit: event.target.checked })} />
      </div>}
      <h4>{t("settings.providerGroups.members")}</h4>
      {snapshot && <MemberList draft={draft} candidates={candidates} busy={busy} change={change} requestRemove={confirmRemoval}
        t={t} snapshot={snapshot} api={api} locale={locale} provider={provider} />}
      {!config && <p role="alert">{t("settings.providerGroups.invalidNumbers")}</p>}
      <div className="provider-group-settings__actions"><Button disabled={busy} onClick={() => setReadVersion(value => value + 1)}>{t("settings.providerGroups.refresh")}</Button>
        <Button disabled={busy} onClick={() => { if (owner.current) owner.current.dirty = false; setReadVersion(value => value + 1); }}>{t("settings.providerGroups.reloadDraft")}</Button>
        <Button disabled={busy || !snapshot?.config} onClick={() => confirmRemoval()}>{t("settings.providerGroups.delete")}</Button>
        <Button disabled={busy || !config?.members.length} onClick={() => { void mutate(false); }}>{t("settings.providerGroups.save")}</Button></div>
    </div>}
    {pending && <Modal danger open size="small" dialogRole="alertdialog" onClose={() => setConfirmation(undefined)}
      title={pending.row ? t("settings.providerGroups.removeMember", { name: pending.row.label })
        : t("settings.providerGroups.deleteGroup", { name: provider.displayName })}
      description={last ? t("settings.providerGroups.removeLast", { name: provider.displayName })
        : pending.row ? t("settings.providerGroups.removeHint", { name: pending.row.value.displayName }) : t("settings.providerGroups.deleteHint")}>
      <div className="modal__actions">
        <Button onClick={() => setConfirmation(undefined)}>{t("settings.providerGroups.cancel")}</Button>
        <Button tone="danger" disabled={busy} onClick={remove}>
          {t(!pending.row || last ? "settings.providerGroups.delete" : "settings.providerGroups.remove")}
        </Button>
      </div>
    </Modal>}
    <UsagePanel api={api} provider={provider} t={t} />
  </div>;
}
function UsagePanel({ api, provider, t }: { readonly api: ProviderGroupSettingsApi; readonly provider: { readonly backendId: string; readonly providerId: string }; readonly t: ProviderGroupSettingsTranslator }): JSX.Element {
  const [period, setPeriod] = useState<"all" | "30d" | "7d" | "today" | "day">("all"), [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const queryKey = JSON.stringify([provider.backendId, provider.providerId, period, date]);
  const [readVersion, setReadVersion] = useState(0);
  const [result, setResult] = useState<{ readonly api: ProviderGroupSettingsApi; readonly queryKey: string; readonly readVersion: number; readonly rows?: readonly contract.ProviderGroupUsageRow[]; readonly failed: boolean }>();
  const [party, setParty] = useState(""), [node, setNode] = useState(""), [model, setModel] = useState("");
  const current = result?.api === api && result.queryKey === queryKey && result.readVersion === readVersion ? result : undefined;
  const rows = current?.rows ?? [], error = current?.failed === true, loading = !current;
  useEffect(() => { const abort = new AbortController();
    void Promise.resolve().then(() => api.getProviderGroupUsage({ key: create(contract.ProviderGroupKeySchema, provider), ...providerGroupUsageDateRange(period, date) }, abort.signal))
      .then(rows => { if (!abort.signal.aborted) setResult({ api, queryKey, readVersion, rows, failed: false }); })
      .catch(() => { if (!abort.signal.aborted) setResult({ api, queryKey, readVersion, failed: true }); }); return () => abort.abort();
  }, [api, provider.backendId, provider.providerId, period, date, queryKey, readVersion]);
  const selectedParty = rows.some(row => row.partyId === party) ? party : "", selectedNode = rows.some(row => row.nodeId === node) ? node : "", selectedModel = rows.some(row => row.modelId === model) ? model : "";
  const filtered = rows.filter(row => (!selectedParty || row.partyId === selectedParty) && (!selectedNode || row.nodeId === selectedNode) && (!selectedModel || row.modelId === selectedModel));
  const totals = [...new Map(filtered.map(row => [row.currencyCode, row.currencyCode])).keys()].map(currency => ({ currency, turns: filtered.filter(row => row.currencyCode === currency).reduce((sum, row) => sum + row.turns, 0n),
    tokens: filtered.filter(row => row.currencyCode === currency).reduce((sum, row) => sum + row.totalTokens, 0n), cost: filtered.filter(row => row.currencyCode === currency).reduce((sum, row) => sum + row.costMicros, 0n),
    estimated: filtered.some(row => row.currencyCode === currency && row.estimated), incomplete: filtered.some(row => row.currencyCode === currency && (!row.tokensComplete || !row.costComplete)) }));
  const filter = (label: "person" | "node" | "model", selected: string, change: (value: string) => void, values: readonly [string, string][]) => <label>{t(`settings.providerGroups.${label}`)}<select value={selected} disabled={loading || error} onChange={event => change(event.target.value)}>
    <option value="">{t("settings.providerGroups.all")}</option>{[...new Map(values).entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>;
  return <div className="settings-card settings-card--content provider-group-settings__usage"><h4>{t("settings.providerGroups.usage")}</h4><div className="provider-group-settings__usage-filters">
    <label>{t("settings.providerGroups.period")}<select value={period} onChange={event => setPeriod(event.target.value as typeof period)}>
      {[["all", "all"], ["30d", "last30Days"], ["7d", "last7Days"], ["today", "today"], ["day", "specificDay"]].map(([value, label]) => <option key={value} value={value}>{t(`settings.providerGroups.${label as ProviderGroupSettingsMessage}`)}</option>)}
    </select></label>{period === "day" && <input type="date" value={date} aria-label={t("settings.providerGroups.specificDay")} onChange={event => setDate(event.target.value)} />}
    {filter("person", selectedParty, setParty, rows.map(row => [row.partyId, row.partyName]))}{filter("node", selectedNode, setNode, rows.map(row => [row.nodeId, row.nodeName]))}{filter("model", selectedModel, setModel, rows.map(row => [row.modelId, row.modelId]))}
  </div>{loading && <Spinner label={t("settings.providerGroups.loading")} />}
    {error && <><p role="alert">{t("settings.providerGroups.loadFailed")}</p><Button onClick={() => setReadVersion(value => value + 1)}>{t("settings.providerGroups.refresh")}</Button></>}
    {!loading && !error && (!filtered.length ? <p className="muted">{t("settings.providerGroups.noUsage")}</p> : <div className="provider-group-settings__usage-table"><table><thead><tr><th>{t("settings.providerGroups.turns")}</th><th>{t("settings.providerGroups.tokens")}</th><th>{t("settings.providerGroups.cost")}</th></tr></thead>
      <tbody>{totals.map(total => <tr key={total.currency}><td>{total.turns.toString()}</td><td>{total.tokens.toString()}</td><td>{total.currency ? `${total.currency} ${formatMicros(total.cost)}` : "—"}
        {total.estimated && <span> · {t("settings.providerGroups.estimated")}</span>}{total.incomplete && <span> · {t("settings.providerGroups.incomplete")}</span>}</td></tr>)}</tbody></table></div>)}
  </div>;
}
function keyOf(value: { readonly backendId: string; readonly providerId: string }): string { return JSON.stringify([value.backendId, value.providerId]); }
function formatMicros(value: bigint): string { const fraction = (value % 1_000_000n).toString().padStart(6, "0").replace(/0+$/u, ""); return (value / 1_000_000n).toLocaleString() + (fraction ? "." + fraction : ""); }
function memberDraft(value: contract.ProviderGroupMember): DraftMember {
  return { value, capacity: value.capacity === undefined ? "unlimited" : String(value.capacity), weight: String(value.weight) };
}
function toDraft(value: contract.ProviderGroupConfig): Draft { return { strategy: value.strategy, autoSwitch: value.autoSwitch, members: value.members.map(memberDraft) }; }
function parseInteger(value: string, maximum: number): number | undefined { const number = Number(value); return /^\d+$/u.test(value) && Number.isSafeInteger(number) && number >= 1 && number <= maximum ? number : undefined; }
function validDraft(value: Draft, allowFast: boolean | undefined): contract.ProviderGroupConfig | undefined {
  if (value.members.some(member => (member.capacity !== "unlimited" && !parseInteger(member.capacity, 16)) || !parseInteger(member.weight, 100))) return undefined;
  return create(contract.ProviderGroupConfigSchema, { strategy: value.strategy, autoSwitch: value.autoSwitch, allowFast, members: value.members.map(member => ({
    ...member.value, capacity: member.capacity === "unlimited" ? undefined : Number(member.capacity), weight: Number(member.weight)
  })) });
}

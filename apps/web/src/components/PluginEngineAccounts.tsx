import { useEffect, useRef, useState } from "react";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { readSubscriptionCapacity, subscriptionQuotaPool, type SubscriptionQuotaAccount, type SubscriptionQuotaWindow } from "@joko/contracts";
import { useSubscriptionQuotas } from "./use-subscription-quotas.js";
import { SubscriptionCapacityNote } from "./SubscriptionCapacityNote.js";
import type { PluginEngineAccount, PluginEngineAccountAction, PluginEngineAccountPool, PluginEngineAccountReceipt, PluginEngineAccountsApi } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { ProviderRuntimeView } from "../model.js";
import { randomUuid } from "../web-crypto.js";
import type { Translator } from "./types.js";
import { Button, Modal, Spinner } from "./ui.js";

const retiredStrategies = new Map<string, Parameters<Translator>[0]>([
  ["rotate", "settings.providerGroups.roundRobin"], ["weighted", "settings.providerGroups.weighted"],
  ["drain", "settings.providerGroups.drain"], ["headroom", "settings.providerGroups.headroom"], ["cheapest", "settings.providerGroups.lowestCost"]
]);

export function PluginEngineAccounts({ controller, runtime, t, sessionId, taskProvider }: { controller: AppController; runtime: ProviderRuntimeView; t: Translator; sessionId?: string; taskProvider?: string }) {
  const api = controller.pluginEngineAccounts?.();
  if (!api || !runtime.capabilities.has("provider.engine_accounts")) return null;
  const providerId = taskProvider ?? runtime.id;
  const key = JSON.stringify([api.ownerKey, runtime.backendId, providerId, controller.state.connectionGeneration, sessionId]);
  const props = { api, backendId: runtime.backendId, providerId, locale: controller.state.effectiveLocale, t,
    openLink: (url: string) => { void controller.openHttpLink(url, { forceExternal: true }).catch(() => undefined); } };
  return sessionId ? <TaskAccount key={key} {...props} sessionId={sessionId} /> : <AccountControls key={key} {...props} />;
}

interface ViewProps { api: PluginEngineAccountsApi; backendId: string; providerId: string; locale: string; t: Translator; openLink: (url: string) => void }
type AccountReadKind = "status" | "usage";
type AccountRetry = { accountId: string; kind: AccountReadKind; pending: boolean };

function hasCurrentUsage(account: PluginEngineAccount): boolean {
  return !!account.quota?.balances.length || account.quota?.windows.some(window => !window.resetsAt
    || Number(window.resetsAt.seconds) * 1000 + window.resetsAt.nanos / 1e6 > Date.now()) === true;
}

function useAccountView(api: PluginEngineAccountsApi, backendId: string, providerId: string, enabled: boolean, sessionId?: string) {
  const [pool, setPool] = useState<PluginEngineAccountPool>(), [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState<AccountRetry>();
  const apiRef = useRef(api); apiRef.current = api;
  const refresh = useRef<(accountId?: string, kind?: AccountReadKind) => void>(undefined), verifying = useRef<string>(undefined);
  useEffect(() => {
    setPool(undefined); setFailed(false); setRetry(undefined);
    if (!enabled) return;
    const lifetime = new AbortController();
    let active: AbortController | undefined, accountRetry: AbortController | undefined;
    let streaming = false, delivered = 0;
    const read = (force: boolean, accountId?: string, kind?: AccountReadKind): void => {
      if (accountRetry || active && !force && !accountId) return;
      const api = apiRef.current;
      active?.abort();
      const request = new AbortController(), before = delivered; active = request;
      const manual = accountId !== undefined && kind !== undefined ? { accountId, kind } : undefined;
      if (manual) {
        accountRetry = request;
        setRetry({ ...manual, pending: true });
      }
      const operation = manual?.kind === "usage"
        ? api.refreshUsage(backendId, manual.accountId, request.signal, sessionId, providerId)
        : api.read(backendId, force, request.signal, sessionId, providerId, accountId);
      void operation.then(result => {
        if (request.signal.aborted) return;
        if (before === delivered) { setPool(result); setFailed(false); }
        if (manual) {
          const row = result.accounts.find(candidate => candidate.id === manual.accountId);
          const stillUnavailable = row !== undefined && (manual.kind === "status" ? row.statusUnavailable : !hasCurrentUsage(row));
          setRetry(stillUnavailable ? { ...manual, pending: false } : undefined);
        }
      }).catch(() => {
        if (request.signal.aborted) return;
        if (manual) { setRetry({ ...manual, pending: false }); return; }
        if (before !== delivered) return;
        if (accountId) { active = undefined; read(false); }
        else { setPool(undefined); setFailed(true); }
      }).finally(() => {
        if (active === request) active = undefined;
        if (accountRetry === request) accountRetry = undefined;
      });
    };
    const watch = async () => {
      const api = apiRef.current;
      if (streaming) return;
      streaming = true;
      try {
        for await (const next of api.watch(backendId, lifetime.signal, sessionId, providerId)) {
          if (lifetime.signal.aborted) return;
          delivered++;
          setPool(next); setFailed(false);
        }
      } catch {
        // A dropped stream can still recover on this same connection.
      } finally { streaming = false; }
      if (lifetime.signal.aborted || accountRetry) return;
      active?.abort(); active = undefined;
      setPool(undefined); setFailed(true);
      read(false);
    };
    const focus = () => {
      if (!accountRetry) {
        const accountId = verifying.current; verifying.current = undefined;
        read(false, accountId);
      }
      void watch();
    };
    refresh.current = (accountId, kind) => accountId ? read(false, accountId, kind ?? "status") : read(true);
    read(!!sessionId); void watch();
    window.addEventListener('focus', focus);
    const timer = window.setInterval(() => { read(false); void watch(); }, 60_000);
    return () => {
      window.removeEventListener('focus', focus); window.clearInterval(timer);
      lifetime.abort(); active?.abort(); refresh.current = undefined; verifying.current = undefined;
    };
  }, [enabled, backendId, providerId, sessionId, api.ownerKey]);
  return { pool, failed, refresh: (accountId?: string, kind?: AccountReadKind) => refresh.current?.(accountId, kind), retry, verifying };
}

function TaskAccount({ api, backendId, providerId, sessionId, locale, t, openLink }: ViewProps & { sessionId: string }) {
  const [open, setOpen] = useState(false);
  const { pool, failed, refresh, retry, verifying } = useAccountView(api, backendId, providerId, open, sessionId);
  const account = pool?.accounts.find(row => row.id === pool.boundAccountId);
  return <><Button onClick={() => setOpen(true)}>{t("engineAccounts.task")}</Button>
    <Modal open={open} title={t("engineAccounts.task")} onClose={() => setOpen(false)} showClose closeLabel={t("common.close")}>
      {!pool && !failed ? <Spinner label={t("common.loading")} /> : account ? <>
        <h3>{account.identity || t(account.original ? "engineAccounts.original" : "engineAccounts.task")}</h3>
        <AccountFacts task row={account} locale={locale} t={t} openLink={url => { verifying.current = account.id; openLink(url); }} />
        <AccountReadActions row={account} canRefreshUsage={pool?.canRefreshUsage === true}
          retry={retry} refresh={refresh} t={t} />
      </> : <p>{t(!pool ? "engineAccounts.readFailed" : pool.boundAccountId ? "engineAccounts.taskUnavailable" : "engineAccounts.unassigned")}</p>}
    </Modal></>;
}

function AccountReadActions({ row, canRefreshUsage, retry, refresh, t }: {
  row: PluginEngineAccount; canRefreshUsage: boolean; retry: AccountRetry | undefined;
  refresh(accountId: string, kind: AccountReadKind): void; t: Translator;
}) {
  const status = retry?.accountId === row.id && retry.kind === "status" ? retry : undefined;
  const usage = retry?.accountId === row.id && retry.kind === "usage" ? retry : undefined;
  return <>
    {row.statusUnavailable && <>
      <Button disabled={retry?.pending} onClick={() => refresh(row.id, "status")}>{t(status?.pending ? "common.working" : "common.retry")}</Button>
      {status && !status.pending && <p role="alert">{t("engineAccounts.statusUnavailable")}</p>}
    </>}
    {canRefreshUsage && !hasCurrentUsage(row) && row.state !== "signed-out" && row.state !== "verification-required" && row.state !== "identity-mismatch" && <>
      <Button disabled={retry?.pending} onClick={() => refresh(row.id, "usage")}>{t(usage?.pending ? "common.working" : "engineAccounts.refreshUsage")}</Button>
      {usage && !usage.pending && <p role="alert">{t("engineAccounts.usageUnavailable")}</p>}
    </>}
  </>;
}

function AccountFacts({ row, locale, t, openLink, task }: Pick<ViewProps, "locale" | "t" | "openLink"> & { row: PluginEngineAccount; task?: boolean }) {
  const estimates = row.quota?.windows.map(window => readSubscriptionCapacity(window.capacity));
  const longCapacity = row.quota?.windows.some((window, i) => estimates?.[i] && (window.windowMinutes ?? 0) > 360
    && (!window.resetsAt || timestampMs(window.resetsAt) > Date.now()));
  const time = (stamp: NonNullable<PluginEngineAccount["quota"]>["observedAt"]) =>
    stamp ? new Date(Number(stamp.seconds) * 1000 + stamp.nanos / 1e6).toLocaleString(locale) : "";
  return <><p>{[row.original && row.identity && t("engineAccounts.original"), row.plan,
    row.state === "signed-in" ? t("providerAuth.authenticated") : row.state === "signed-out" ? t("providerAuth.signedOut") : row.state === "limited" ? t("engineAccounts.limited")
      : row.state === "identity-mismatch" ? t("engineAccounts.mismatch") : row.state === "verification-required" ? t("engineAccounts.verify") : t("common.unknown"),
    t("engineAccounts.running", { count: row.running })].filter(Boolean).join(" · ")}</p>
    {row.state === "identity-mismatch" && row.signedInIdentity && <p>{t("engineAccounts.signedInAs", { identity: row.signedInIdentity })}</p>}
    {row.verificationUrl && <Button onClick={() => openLink(row.verificationUrl!)}>{t("engineAccounts.verify")}</Button>}
    {row.quota && <dl>
      {row.quota.windows.map((window, i) => <div key={i}><dt>{[window.label, window.models?.ids.join(", ")].filter(Boolean).join(" · ")}</dt>
        <dd>{t("settings.providerGroups.remaining", { percent: new Intl.NumberFormat(locale).format(window.remainingPercent) })}
          {window.windowMinutes !== undefined && <> · {t("settings.accountUsageWindowMinutes", { minutes: String(window.windowMinutes) })}</>}
          {window.resetsAt && <> · {t("settings.accountUsageReset", { time: time(window.resetsAt) })}</>}
          {(task || !longCapacity || (window.windowMinutes ?? Infinity) > 360) && (row.state === "signed-in" || row.state === "limited")
            && <SubscriptionCapacityNote task={task} locale={locale} capacity={estimates?.[i]} resetAt={window.resetsAt && timestampMs(window.resetsAt)} />}
        </dd></div>)}
      {row.quota.balances.map((balance, i) => <div key={i}><dt>{balance.currency}</dt><dd>{balance.amount}</dd></div>)}
      <div><dt>{t("common.time")}</dt><dd>{time(row.quota.observedAt)}</dd></div>
    </dl>}</>;
}

/** Model-scoped windows are independent. Named groups identify their short
 * and long periods, while unknown labels cannot borrow another group's data. */
function pluginQuotaPools(pool: PluginEngineAccountPool, now: number) {
  const groups = new Map<string, { label: string; accounts: SubscriptionQuotaAccount[] }>();
  const period = /^(?:daily|weekly|monthly|day|week|month|每天|每日|每周|每月|\d+\s*(?:h|hours?|d|days?|w|weeks?|m|min(?:utes?)?|小时|天|周|分钟))$/iu;
  for (const row of pool.accounts) {
    if (!row.id || row.paused || row.statusUnavailable || !["signed-in", "limited"].includes(row.state) || !row.quota?.observedAt) continue;
    const windows = new Map<string, SubscriptionQuotaWindow[]>();
    for (const window of row.quota.windows) {
      const models = [...new Set(window.models?.ids ?? row.models?.ids ?? [])].sort();
      const raw = window.label.trim(), at = Math.max(raw.lastIndexOf("·"), raw.lastIndexOf("|"));
      const name = at > 0 && period.test(raw.slice(at + 1).trim()) ? raw.slice(0, at).trim() : period.test(raw) ? "" : raw;
      const scope = JSON.stringify([models, name.toLowerCase()]);
      if (!groups.has(scope)) groups.set(scope, { label: [name, models.join(", ")].filter(Boolean).join(" · "), accounts: [] });
      const capacity = readSubscriptionCapacity(window.capacity);
      const list = windows.get(scope) ?? [];
      list.push({ usedPercent: 100 - window.remainingPercent, windowMinutes: window.windowMinutes,
        resetAt: window.resetsAt && timestampMs(window.resetsAt), measured: capacity?.status === "ready" ? capacity : undefined });
      windows.set(scope, list);
    }
    for (const [scope, values] of windows) {
      if (row.state === "limited" && !values.some(window => window.usedPercent === 100)) continue;
      groups.get(scope)!.accounts.push({ identity: row.id, family: "plugin:" + pool.providerId, scope, plan: row.plan,
        observedAt: timestampMs(row.quota.observedAt), windows: values });
    }
  }
  return [...groups].flatMap(([scope, { label, accounts }]) => {
    const quota = subscriptionQuotaPool(scope, accounts, now);
    return quota && quota.accountCount > 1 ? [{ label, quota }] : [];
  });
}

function AccountControls({ api, backendId, providerId, locale, t, openLink }: ViewProps) {
  const key = `joko.engine-account-operation:${JSON.stringify([api.ownerKey, backendId, providerId])}`;
  const apiRef = useRef(api); apiRef.current = api;
  const { pool, failed: readFailed, refresh, retry, verifying } = useAccountView(api, backendId, providerId, true);
  const totals = pool && pool.backendId === backendId && pool.providerId === providerId ? pluginQuotaPools(pool, Date.now()) : [];
  const quotaLabels = useSubscriptionQuotas(totals.map(item => item.quota), locale);
  const [pending, setPending] = useState(() => {
    try { return sessionStorage.getItem(key) ?? undefined; }
    catch { return undefined; }
  });
  const [state, setState] = useState(""), [sending, setSending] = useState(false), [check, setCheck] = useState(0);
  const [login, setLogin] = useState<{ accountId?: string; methodId: string; authority: string; revision: bigint }>();
  const [remove, setRemove] = useState<PluginEngineAccount>();
  const [removeProvider, setRemoveProvider] = useState(false);
  const secret = useRef<HTMLInputElement>(null), lifetime = useRef<AbortController | null>(null), posting = useRef(false);
  useEffect(() => {
    const owner = new AbortController(); lifetime.current = owner;
    return () => { owner.abort(); };
  }, []);
  function remember(id?: string) {
    try { if (id) sessionStorage.setItem(key, id); else sessionStorage.removeItem(key); } catch { /* The active view retains its operation. */ }
    setPending(id);
  }
  useEffect(() => {
    setLogin(current => current && current.authority === pool?.authority && current.revision === pool?.revision ? current : undefined);
    setRemove(undefined); setRemoveProvider(false);
  }, [pool?.authority, pool?.revision]);
  function adopted(receipt: PluginEngineAccountReceipt) {
    setState(receipt.state);
    if (receipt.state !== "pending") { remember(); refresh(); }
  }
  useEffect(() => {
    if (!pending || sending) return;
    const owner = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const receipt = await apiRef.current.receipt(backendId, pending, owner.signal, providerId);
        if (owner.signal.aborted) return;
        if (!receipt) { setState("missing"); return; }
        adopted(receipt);
        if (receipt.state === "pending") timer = setTimeout(() => void poll(), 1000);
      } catch { if (!owner.signal.aborted) setState("unread"); }
    };
    timer = setTimeout(() => void poll(), 300);
    return () => { owner.abort(); clearTimeout(timer); };
  }, [pending, backendId, providerId, key, check, sending]);
  async function send(action: PluginEngineAccountAction, password?: string) {
    const owner = lifetime.current;
    if (!pool || !owner || posting.current || pending && action.case !== "cancelLoginId") return;
    const cancelling = action.case === "cancelLoginId", id = randomUuid();
    let dispatched = false;
    posting.current = true; setSending(true); setState("");
    try {
      const result = await apiRef.current.manage(pool, action, id, owner.signal, () => {
        if (!cancelling) remember(id);
        dispatched = true;
      }, password);
      if (!owner.signal.aborted) {
        setLogin(undefined);
        if (cancelling) setCheck(n => n + 1); else adopted(result);
      }
    } catch { if (!owner.signal.aborted) { setState(dispatched ? "unread" : "failed"); if (dispatched) setCheck(n => n + 1); } }
    finally { posting.current = false; if (!owner.signal.aborted) setSending(false); }
  }
  const busy = sending || !!pending;
  const retiredStrategyLabel = pool && retiredStrategies.get(pool.strategy);
  const method = pool?.methods.find(item => item.id === login?.methodId);
  const name = (row: PluginEngineAccount, index: number) => row.identity || (row.original ? t("engineAccounts.original") : t("engineAccounts.account", { number: index + 1 }));
  const openLogin = (accountId?: string) => {
    if (pool?.methods[0]) setLogin({ accountId, methodId: pool.methods[0].id, authority: pool.authority, revision: pool.revision });
  };
  function move(index: number, offset: number) {
    if (!pool) return;
    const ids = offset < 0 ? [pool.accounts[index]!.id, pool.accounts[index + offset]!.id]
      : [pool.accounts[index + offset]!.id, pool.accounts[index]!.id];
    void send({ case: "reorder", value: { ids } });
  }
  return <>
    <h3>{t("engineAccounts.title")}</h3>
    {!pool && !readFailed && <Spinner label={t("common.loading")} />}
    {readFailed && <p role="alert">{t("engineAccounts.readFailed")}</p>}
    {pool && pool.accounts.length > 1 && <label>{t("engineAccounts.strategy")} <select value={pool.strategy} disabled={busy}
      onChange={event => void send({ case: "strategy", value: event.target.value })}>
      <option value="expiring">{t("engineAccounts.expiring")}</option><option value="order">{t("engineAccounts.order")}</option>
      {pool.strategy && !["expiring", "order"].includes(pool.strategy) && <optgroup label={t("settings.providerGroups.retiredStrategies")}>
        <option value={pool.strategy}>{retiredStrategyLabel ? t(retiredStrategyLabel) : pool.strategy}</option>
      </optgroup>}
    </select></label>}
    {totals.map(({ label, quota }) => {
      const text = quotaLabels.get(quota.groupId);
      return text && <p key={quota.groupId}>{[label, text].filter(Boolean).join(" · ")}</p>;
    })}
    {pool?.accounts.map((row, index) => <fieldset key={row.id} disabled={busy}>
      <legend>{name(row, index)}</legend>
      <AccountFacts row={row} locale={locale} t={t} openLink={url => { verifying.current = row.id; openLink(url); }} />
      <AccountReadActions row={row} canRefreshUsage={pool.canRefreshUsage}
        retry={retry} refresh={refresh} t={t} />
      {!!pool.methods.length && <>
        {pool.strategy === "weighted" && pool.accounts.length > 1 && <label>{t("engineAccounts.weight")} <select value={row.weight}
          onChange={event => void send({ case: "configure", value: { accountId: row.id, paused: row.paused,
            concurrencyLimit: row.concurrencyLimit, weight: Number(event.target.value) } })}>
          {[...new Set([1, 2, 3, 5, 10, 20, 50, 100, row.weight])].sort((a, b) => a - b).map(weight => <option key={weight}>{weight}</option>)}
        </select></label>}
        <label>{t("engineAccounts.limit")} <select value={row.concurrencyLimit ?? ""} onChange={event => void send({ case: "configure", value: {
          accountId: row.id, paused: row.paused, concurrencyLimit: event.target.value ? Number(event.target.value) : undefined } })}>
          <option value="">{t("engineAccounts.unlimited")}</option>{Array.from({ length: 16 }, (_, i) => <option key={i + 1}>{i + 1}</option>)}
        </select></label>
        <div><Button onClick={() => void send({ case: "configure", value: { accountId: row.id, paused: !row.paused, concurrencyLimit: row.concurrencyLimit } })}>
          {t(row.paused ? "common.enable" : "common.disable")}</Button>
          <Button disabled={row.running > 0} onClick={() => openLogin(row.id)}>{t("engineAccounts.relogin")}</Button>
          <Button disabled={row.running > 0} onClick={() => setRemove(row)}>{t("common.remove")}</Button>
          {pool.accounts.length > 1 && <><Button disabled={index === 0} onClick={() => move(index, -1)}>{t("engineAccounts.moveUp")}</Button>
            <Button disabled={index + 1 === pool.accounts.length} onClick={() => move(index, 1)}>{t("engineAccounts.moveDown")}</Button></>}
          <label>{t("engineAccounts.moveTo")} <select value="" onChange={event => {
            const target = event.target.value; if (target) void send({ case: "place", value: { accountId: row.id, targetProviderId: target === "new" ? undefined : target } });
          }}><option value="">{t("engineAccounts.selectProvider")}</option><option value="new">{t("engineAccounts.newProvider")}</option>
            {pool.providers.filter(item => item.id !== providerId).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        </div></>}
    </fieldset>)}
    <div><Button disabled={sending || retry?.pending} onClick={() => refresh()}>{t("common.refresh")}</Button>
      {!!pool?.methods.length && <Button disabled={busy} onClick={() => openLogin()}>{t("engineAccounts.add")}</Button>}</div>
    {pool && providerId !== backendId && <div>
      <label>{t("engineAccounts.merge")} <select value="" disabled={busy} onChange={event => {
        if (event.target.value) void send({ case: "mergeIntoProviderId", value: event.target.value });
      }}><option value="">{t("engineAccounts.selectProvider")}</option>{pool.providers.filter(item => item.id !== providerId)
        .map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <Button disabled={busy || pool.accounts.some(account => account.running > 0)} onClick={() => setRemoveProvider(true)}>{t("engineAccounts.removeProvider")}</Button>
    </div>}
    {pending && <div role="status">{t(state === "missing" ? "engineAccounts.receiptMissing" : state === "pending" ? "providerLogin.pending" : "providerLogin.outcomeUnknown")}
      <Button disabled={sending} onClick={() => setCheck(n => n + 1)}>{t("engineAccounts.checkReceipt")}</Button>
      {state === "pending" && <Button disabled={sending} onClick={() => void send({ case: "cancelLoginId", value: pending })}>{t("providerLogin.cancel")}</Button>}
      {state === "missing" && <Button onClick={() => { remember(); refresh(); }}>{t("common.dismiss")}</Button>}</div>}
    {!pending && state && <p role="status">{t(state === "succeeded" ? "engineAccounts.saved" : state === "cancelled" ? "providerLogin.cancelled" :
      state === "outcome-unknown" ? "providerLogin.outcomeUnknown" : "engineAccounts.failure")}</p>}
    <Modal open={!!login} title={t(login?.accountId ? "engineAccounts.relogin" : "engineAccounts.add")} onClose={() => setLogin(undefined)} showClose closeLabel={t("common.close")}>
      {login && method && <form onSubmit={event => { event.preventDefault(); const password = method.secret ? secret.current?.value : undefined;
        if (secret.current) secret.current.value = ""; void send({ case: "login", value: { accountId: login.accountId, methodId: method.id } }, password); }}>
        <label>{t("providerLogin.method")} <select value={method.id} disabled={busy} onChange={event => setLogin({ ...login, methodId: event.target.value })}>
          {pool!.methods.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        {method.secret ? <label>{method.secretLabel || method.label}<input key={method.id} ref={secret} type="password" autoComplete="off" required disabled={busy} /></label>
          : <p>{t("engineAccounts.waitBrowser")}</p>}
        <Button type="submit" disabled={busy}>{t("providerLogin.start")}</Button></form>}
    </Modal>
    <Modal danger open={removeProvider} title={t("engineAccounts.removeProvider")} description={t("engineAccounts.removeProviderBody")}
      onClose={() => setRemoveProvider(false)} size="small" dialogRole="alertdialog">
      <Button onClick={() => setRemoveProvider(false)}>{t("common.cancel")}</Button><Button disabled={busy} onClick={() => {
        setRemoveProvider(false); void send({ case: "removeProviderId", value: providerId });
      }}>{t("common.remove")}</Button>
    </Modal>
    <Modal danger open={!!remove} title={t("engineAccounts.remove", { name: remove ? name(remove, pool?.accounts.findIndex(row => row.id === remove.id) ?? 0) : "" })}
      description={t("engineAccounts.removeBody")} onClose={() => setRemove(undefined)} size="small" dialogRole="alertdialog">
      <Button onClick={() => setRemove(undefined)}>{t("common.cancel")}</Button><Button disabled={busy} onClick={() => {
        if (remove) void send({ case: "removeAccountId", value: remove.id }); setRemove(undefined);
      }}>{t("common.remove")}</Button>
    </Modal>
  </>;
}

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronRight, ExternalLink, Eye, EyeOff, Pin, PinOff, RefreshCw, Settings2, X } from "lucide-react";
import type { MenubarSettingsPatch, MenubarView, QuotaTrayAction, QuotaTrayFrame } from "@joko/contracts";

type Send = (action: QuotaTrayAction) => void;
type Tab = "quota" | "tasks" | "usage" | "plans" | "settings";
const language = (view: MenubarView) => (en: string, zh: string) => view.locale.startsWith("zh") ? zh : en;
const format = (view: MenubarView, value: number, money = false) => (money ? view.moneySymbol : "") +
  value.toLocaleString(view.locale, { maximumFractionDigits: money ? 2 : 0, minimumFractionDigits: money ? 2 : 0 });

function Tool({ label, click, children, pressed, disabled }: { label: string; click: () => void; children: ReactNode;
  pressed?: boolean; disabled?: boolean }) {
  return <button type="button" className="tool" aria-label={label} title={label} onClick={click} disabled={disabled}
    aria-pressed={pressed}>{children}</button>;
}

function Details({ view, id, send, close }: { view: MenubarView; id: string; send: Send; close: () => void }) {
  const t = language(view), detail = view.details[id]!;
  const action = detail.action;
  return <>
    <button className="back" onClick={close}><ArrowLeft />{t("All quotas", "全部额度")}</button>
    <div className="headline">
      <h2>{detail.title}</h2><small>{detail.plan}</small>
      <p className="metric">{detail.bigValue} {detail.bigUnit}</p><small>{detail.bigCaption}</small>
      <p>{detail.sayPrimary}</p>{detail.saySecondary && <small>{detail.saySecondary}</small>}
    </div>
    {detail.facts.map((fact, i) => <div key={i} className="row">
      <span>{fact.label}<small>{fact.sub}</small></span><span className="value">{fact.value}<small>{fact.detail}</small></span>
    </div>)}
    {action.kind !== "none" && action.kind !== "open-billing" &&
      <button className="row link" onClick={() => send({ type: "detail-action", sourceId: id,
        ...(action.kind === "new-task" && { actionId: action.providerId }) })}>{detail.actionLabel}<ExternalLink /></button>}
  </>;
}

function Usage({ view, send }: { view: MenubarView; send: Send }) {
  const t = language(view), [range, setRange] = useState<"7" | "30" | "90">("7");
  const { scope } = view.settings, data = view.usage.scopes[scope];
  const daily = data.daily.slice(-Number(range));
  const values = daily.map(day => day.money.reduce((sum, value) => sum + value, 0));
  const high = Math.max(0, ...values);
  const summed = daily.reduce((sum, day) => sum + day.paid, 0);
  const days = daily.length ? view.usage.days.slice(-daily.length) : [];
  return <>
    <div className="row">
      <div className="segments">
        {(["7", "30", "90"] as const).map(days => <button key={days} aria-pressed={range === days} onClick={() => setRange(days)}>
          {days}{t("d", " 天")}</button>)}
      </div>
      <select aria-label={t("Usage scope", "用量范围")} value={scope} onChange={event => send({ type: "settings",
        patch: { scope: event.target.value === "all" ? "all" : "local" } })}>
        <option value="local">{t("This computer", "本机")}</option>
        <option value="all">{t("All computers", "全部电脑")}</option>
      </select>
    </div>
    {daily.length > 0 && <div className="headline">
      <small>{t("Estimated usage value", "用量估值")}</small>
      <p className="metric">{format(view, values.reduce((sum, n) => sum + n, 0), true)}</p>
      <small>{t("API spending", "API 实付")} {format(view, summed, true)}</small>
      <svg className="chart" viewBox="0 0 360 70" role="img" aria-label={t("Daily usage value", "每日用量估值")}>
        {values.map((amount, index) => {
          const width = 360 / values.length, height = high ? 65 * amount / high : 0;
          return <rect key={index} x={index * width + 1} y={68 - height} width={width - 2} height={height}>
            <title>{days[index]} · {format(view, amount, true)}</title>
          </rect>;
        })}
      </svg>
      <div className="dates"><small>{days[0]}</small><small>{days.at(-1)}</small></div>
    </div>}
    {!data.models[range].length && <p className="empty">{t("No usage recorded for this period.", "此期间没有用量记录。")}</p>}
    {data.models[range].map((row, i) => <div className="row" key={i}><span>{row.name}
      <small>{format(view, row.tokens)} tokens</small></span><strong>{format(view, row.money, true)}</strong></div>)}
    <small className="note">{data.note}</small>
  </>;
}

function Manage({ view, send }: { view: MenubarView; send: Send }) {
  const t = language(view), { settings } = view;
  const patch = (change: MenubarSettingsPatch) => send({ type: "settings", patch: change });
  function move(index: number, by: number) {
    const order = view.manage.map(row => row.id);
    const item = order.splice(index, 1)[0]!;
    order.splice(index + by, 0, item);
    patch({ order: [...order, ...settings.order.filter(key => !order.includes(key))] });
  }
  function show(id: string, enabled: boolean) {
    const hidden = settings.hidden.filter(key => key !== id), shown = settings.shown.filter(key => key !== id);
    (enabled ? shown : hidden).push(id);
    patch({ hidden, shown });
  }
  return <>
    <h2 className="caption">{t("Sources", "来源")}</h2>
    {view.manage.map((row, i) => <div key={row.id} className="row manage">
      <span>{row.title}<small>{row.subtitle}</small></span>
      <Tool label={t("Move up", "上移") + " " + row.title} click={() => move(i, -1)} disabled={i === 0}><ArrowUp /></Tool>
      <Tool label={t("Move down", "下移") + " " + row.title} click={() => move(i, 1)} disabled={i === view.manage.length - 1}><ArrowDown /></Tool>
      <Tool label={(row.hidden ? t("Show", "显示") : t("Hide", "隐藏")) + " " + row.title} click={() => show(row.id, row.hidden)}>
        {row.hidden ? <EyeOff /> : <Eye />}</Tool>
    </div>)}
    <h2 className="caption">{t("Preferences", "偏好设置")}</h2>
    {(["privacy", "lowAlert"] as const).map(key => <button type="button" className="row" key={key} role="switch"
      aria-checked={settings[key]} onClick={() => patch({ [key]: !settings[key] })}>
      {key === "privacy" ? t("Mask account names", "隐藏账号名称") : t("Alert on low quota", "低额度提醒")}
      <span className="check">{settings[key] && <Check />}</span>
    </button>)}
    <label className="row">{t("Currency", "货币")}
      <select value={settings.currency ?? "auto"} onChange={event => patch({ currency: event.target.value as "USD" | "CNY" | "auto" })}>
        <option value="auto">{t("Automatic", "自动")}</option><option>USD</option><option>CNY</option>
      </select>
    </label>
    <button className="row link" onClick={() => send({ type: "open-provider-settings" })}>{t("Provider settings", "供应商设置")}<ChevronRight /></button>
    <button className="row link" onClick={() => send({ type: "open-devices" })}>{t("Manage devices", "管理设备")}<ChevronRight /></button>
  </>;
}

export function QuotaPanel({ frame, send }: { frame: QuotaTrayFrame; send: Send }) {
  const { view, pinned } = frame, t = language(view);
  const [tab, select] = useState<Tab>("quota"), [id, setId] = useState<string>();
  const root = useRef<HTMLElement>(null), body = useRef<HTMLDivElement>(null);
  const detail = id && !view.gate && Object.hasOwn(view.details, id) ? id : undefined;
  const tabs: Record<Exclude<Tab, "settings">, string> = {
    quota: t("Quotas", "额度"), tasks: t("Tasks", "任务"), usage: t("Usage", "用量"), plans: t("Plans", "套餐")
  };
  useLayoutEffect(() => {
    const element = root.current!, scroll = body.current!;
    const show = () => send({ type: "painted", height: element.offsetHeight + scroll.scrollHeight - scroll.clientHeight });
    let pending = requestAnimationFrame(show);
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(show);
    });
    observer.observe(scroll.firstElementChild!);
    return () => { observer.disconnect(); cancelAnimationFrame(pending); };
  }, [send, tab, detail, frame]);
  useLayoutEffect(() => {
    if (id && !detail) setId(undefined);
    body.current!.scrollTop = 0;
  }, [id, detail, tab, view.gate]);
  const openApp = () => send({ type: "open-app" });
  return <main ref={root} onKeyDown={event => {
    if (event.key === "Escape") {
      if (detail) setId(undefined); else send({ type: "dismiss" });
    }
  }}>
    <header>
      <button className="brand" onClick={openApp} aria-label={t("Open Joko", "打开 Joko")}><span />Joko</button>
      {view.updatedAtMs !== null && <time dateTime={new Date(view.updatedAtMs).toISOString()}>
        {new Date(view.updatedAtMs).toLocaleTimeString(view.locale, { hour: "2-digit", minute: "2-digit" })}</time>}
      <Tool label={t("Refresh", "刷新")} click={() => send({ type: "refresh" })}><RefreshCw /></Tool>
      {!view.gate && <Tool label={t("Settings", "设置")} pressed={tab === "settings"}
        click={() => { setId(undefined); select(tab === "settings" ? "quota" : "settings"); }}><Settings2 /></Tool>}
      {pinned !== undefined && <Tool label={pinned ? t("Unpin", "取消固定") : t("Pin", "固定")} pressed={pinned}
        click={() => send({ type: "pin" })}>{pinned ? <PinOff /> : <Pin />}</Tool>}
      <Tool label={t("Close", "关闭")} click={() => send({ type: "dismiss" })}><X /></Tool>
    </header>
    {!view.gate && <nav aria-label={t("Monitor", "监控")}>
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(name => <button key={name}
        aria-pressed={tab === name && !detail} onClick={() => { setId(undefined); select(name); }}>
        {tabs[name]}{name === "tasks" && !!view.attentionCount && <b>{view.attentionCount}</b>}
      </button>)}
    </nav>}
    <div ref={body} className="scroll"><div>
      {view.strings["settingsError"] && <div role="alert" className="note">
        {view.strings["settingsError"]}<button onClick={() => send({ type: "retry-settings" })}>{view.strings["retrySettings"]}</button>
      </div>}
      {view.gate ? <div className="empty">
        <p>{t("Connect in Joko to see quotas and tasks.", "连接 Joko 后即可查看额度与任务。")}</p>
        <button className="primary" onClick={openApp}>{t("Open Joko", "打开 Joko")}</button>
      </div> : detail ? <Details id={detail} view={view} send={send} close={() => setId(undefined)} />
        : tab === "settings" ? <Manage view={view} send={send} />
        : tab === "usage" ? <Usage view={view} send={send} />
        : tab === "plans" ? <>
          {!view.usage.plans.length && <p className="empty">{t("No plan estimates are available yet.", "暂无可用的套餐估算。")}</p>}
          {view.usage.plans.map((row, i) => <button className="row" key={i} disabled={!Object.hasOwn(view.details, row.sourceId)}
            onClick={() => setId(row.sourceId)}>
            <span className="grow">{row.name}<small>{row.label}</small>
              <progress max={1} value={row.fraction} aria-label={row.label} /></span>
            <span className="value">{row.value}<small>{row.sub}</small></span>
          </button>)}
        </> : tab === "tasks" ? <>
          <div className="caption">{view.taskSummary}</div>
          {!view.activities?.length && !view.tasks.length && <p className="empty">{t("No recent tasks", "暂无最近任务")}</p>}
          {view.activities?.map(task => <button className="row" key={task.sessionId}
            onClick={() => send({ type: "open-session", sessionId: task.sessionId })}>
            <span>{task.title}<small>{task.preview}</small></span><small data-state={task.phase}>{task.status}</small>
          </button>)}
          {view.tasks.filter(task => !view.activities?.some(item => item.sessionId === task.sessionId)).map(task =>
            <button className="row" key={task.sessionId} onClick={() => send({ type: "open-session", sessionId: task.sessionId })}>
              <span>{task.title}<small>{task.meta}</small></span>
              <small data-state={task.running ? "running" : "idle"}>{task.running ? t("Running", "运行中") : task.idleStatus}</small>
            </button>)}
        </> : <>
          <div className="headline">
            <h2 data-state={view.headlineAlert ? "warn" : "normal"}>{view.headlinePrimary}</h2><small>{view.headlineSecondary}</small>
          </div>
          {view.sources.map(row => <button className="row source" key={row.id} aria-label={row.accessibilityLabel}
            disabled={!Object.hasOwn(view.details, row.id)} onClick={() => setId(row.id)}>
            <span className="grow">{row.name}
              {row.fill !== null && <progress aria-label={row.name} value={row.fill} max={1} />}</span>
            <span className="value" data-state={row.level}>{row.value ?? row.valueLabel ?? "—"}{row.valueUnit}<small>{row.when}</small></span>
            <ChevronRight />
          </button>)}
          {!view.sources.length && <button className="row link" onClick={() => send({ type: "open-provider-settings" })}>
            {t("Manage providers", "管理供应商")}<ExternalLink /></button>}
        </>}
    </div></div>
    {!view.gate && !detail && <footer><button className="row link" onClick={openApp}>{t("Open Joko", "打开 Joko")}<ExternalLink /></button></footer>}
  </main>;
}

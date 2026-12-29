import type { JSX } from "react";
import { providerBudgetModelKey as key, type ProviderSharingBudgetStatus, type ProviderSharingMemberBudget } from "@joko/contracts";
import { randomUuid } from "../web-crypto.js";
import { Button } from "./ui.js";

export interface BudgetDraft<Percent = number> {
  basis: "member-input-output-7d";
  enabled: boolean;
  recommendedModel: string;
  rules: { id: string; modelId: string; maxPercent: Percent }[];
}
export function budgetDraft(value: ProviderSharingMemberBudget): BudgetDraft<string> {
  const policy = value.policy;
  return { basis: "member-input-output-7d", enabled: policy?.enabled ?? false, recommendedModel: policy?.recommendedModel ?? "",
    rules: policy?.rules.map(({ id, modelId, maxPercent }) => ({ id, modelId, maxPercent: String(maxPercent) })) ?? [] };
}
export function parseBudgetDraft(value: BudgetDraft<string>): BudgetDraft | undefined {
  const rules = value.rules.map(rule => ({ ...rule, maxPercent: Number(rule.maxPercent) }));
  if (rules.length > 32 || new Set(rules.map(rule => key(rule.modelId))).size !== rules.length
    || rules.some(rule => !key(rule.modelId) || !Number.isInteger(rule.maxPercent) || rule.maxPercent < 1 || rule.maxPercent > 100)) return;
  return { ...value, rules };
}

type Model = { readonly id: string; readonly name: string };
function period(status: ProviderSharingBudgetStatus, zh: boolean) {
  return <p className="provider-budget-reading">{zh ? "宿主日期" : "Host dates"} {status.windowStart} – {status.windowEnd}</p>;
}
function missing(state: string | undefined, zh: boolean) {
  return state === "empty" ? zh ? "暂无用量" : "No usage yet" : zh ? "用量暂不可用" : "Usage unavailable";
}
export function ProviderMemberBudget({ view, value, models, disabled, zh, onChange }: {
  readonly view: ProviderSharingMemberBudget; readonly value: BudgetDraft<string>; readonly models: readonly Model[];
  readonly disabled?: boolean; readonly zh: boolean; readonly onChange: (draft: BudgetDraft<string>) => void;
}): JSX.Element {
  if (view.clearOnly) {
    const saved = budgetDraft(view);
    return <fieldset className="provider-member-budget" disabled={disabled}>
      <legend>{zh ? "成员模型用量限制" : "Member model limits"}</legend>
      <p>{zh ? "此账号目前不支持编辑用量限制。保存模型权限会保留原设置，除非你选择清除。" :
        "You can’t edit limits on this account right now. Saving model access keeps the existing settings unless you choose to clear them."}</p>
      {saved.recommendedModel && <p className="provider-budget-reading">{zh ? "推荐模型" : "Recommended model"} · {saved.recommendedModel}</p>}
      {saved.rules.map(rule => <p key={rule.id} className="provider-budget-reading">
        {rule.modelId} · {rule.maxPercent}% · {saved.enabled ? zh ? "已启用" : "Enabled" : zh ? "草稿" : "Draft"}
      </p>)}
      <label><input type="checkbox" checked={!value.enabled && !value.rules.length && !value.recommendedModel}
        onChange={event => onChange(event.target.checked ? { ...saved, enabled: false, recommendedModel: "", rules: [] } : saved)} />
        {zh ? "清除该成员的限制和推荐模型" : "Clear this member’s limits and recommendation"}</label>
    </fieldset>;
  }
  const ids = new Set(models.map(model => model.id));
  const options = models.filter(model => key(model.id) && (key(model.id) === model.id || !ids.has(key(model.id))));
  const taken = (id: string, except?: string) => value.rules.some(rule => rule.id !== except && key(rule.modelId) === key(id));
  const next = options.find(model => !taken(model.id));
  const unavailable = (id: string, choices: readonly Model[]) => id && !choices.some(model => model.id === id)
    ? <option value={id} disabled>{id} · {zh ? "不可用" : "Unavailable"}</option> : null;
  const update = (id: string, changes: Partial<BudgetDraft<string>["rules"][number]>) =>
    onChange({ ...value, rules: value.rules.map(rule => rule.id === id ? { ...rule, ...changes } : rule) });
  return <fieldset className="provider-member-budget" disabled={disabled}>
    <legend>{zh ? "成员模型用量限制" : "Member model limits"}</legend>
    <p>{zh ? "按宿主最近七个自然日内该成员的输入与输出 token 总量计算占比，不含缓存。" :
      "Each limit is a share of this member’s input and output tokens over seven calendar days on the host. Cache tokens are excluded."}</p>
    {view.status && period(view.status, zh)}
    <label>{zh ? "推荐模型" : "Recommended model"}
      <select value={value.recommendedModel} onChange={event => onChange({ ...value, recommendedModel: event.target.value })}>
        <option value="">{zh ? "无" : "None"}</option>
        {models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
        {unavailable(value.recommendedModel, models)}
      </select>
    </label>
    {value.rules.map(rule => {
      const total = view.status?.totalTokens;
      const used = view.modelUsage.find(row => row.modelId === key(rule.modelId))?.tokens ?? 0n;
      const percent = Number(rule.maxPercent);
      const paused = Number.isInteger(percent) && percent >= 1 && percent < 100
        && (total === undefined || total > 0n && used * 100n >= total * BigInt(percent));
      return <div key={rule.id} className="provider-member-rule">
        <label>{zh ? "受限模型" : "Limited model"}
          <select value={rule.modelId} onChange={event => update(rule.id, { modelId: event.target.value })}>
            {options.map(model => <option key={model.id} value={model.id} disabled={taken(model.id, rule.id)}>{model.name}</option>)}
            {unavailable(rule.modelId, options)}
          </select>
        </label>
        <label>{zh ? "占比上限 (%)" : "Limit (%)"}
          <input type="number" min={1} max={100} step={1} required value={rule.maxPercent}
            onChange={event => update(rule.id, { maxPercent: event.target.value })} />
        </label>
        <p className="provider-budget-reading" aria-live="polite">
          {total ? (zh ? "当前占比 " : "Current share ") + (Number(used) / Number(total) * 100).toFixed(2) + "%" : missing(view.status?.state, zh)}
          {paused && (value.enabled ? zh ? " · 保存后暂停此模型" : " · Paused when saved" : zh ? " · 启用后将暂停" : " · Would pause if enabled")}
        </p>
        <Button type="button" onClick={() => {
          const rules = value.rules.filter(row => row.id !== rule.id);
          onChange({ ...value, rules, enabled: value.enabled && rules.length > 0 });
        }}>{zh ? "移除限制" : "Remove limit"}</Button>
      </div>;
    })}
    <Button type="button" disabled={disabled || !next || value.rules.length >= 32} onClick={() => {
      if (next) onChange({ ...value, rules: [...value.rules, { id: randomUuid(), modelId: next.id, maxPercent: "30" }] });
    }}>{zh ? "添加模型限制" : "Add model limit"}</Button>
    <label><input type="checkbox" checked={value.enabled} disabled={disabled || !value.rules.length && !value.enabled}
      onChange={event => onChange({ ...value, enabled: event.target.checked })} />{zh ? "启用占比限制" : "Enforce model limits"}</label>
    <p>{value.enabled ? zh ? "达到上限或用量不可用时暂停该模型。100% 不限制。" :
      "A model pauses at its limit or if usage is unavailable. At 100%, only access permissions apply."
      : zh ? "关闭时保留草稿，成员可继续使用已授权的模型。" : "Limits are saved as a draft while enforcement is off."}</p>
    {!parseBudgetDraft(value) && <p role="alert">{zh ? "每个模型限一条规则，请输入 1 至 100 的整数。" : "Use one limit per model and whole percentages from 1 to 100."}</p>}
  </fieldset>;
}

export function ReceivedModelLimits({ status, zh }: { readonly status: ProviderSharingBudgetStatus; readonly zh: boolean }): JSX.Element {
  return <section className="provider-sharing-insights">
    <strong>{zh ? "我的模型用量限制" : "My model limits"}</strong>
    {period(status, zh)}
    {status.rules.map(row => <p key={row.rule!.id} className="provider-budget-reading">{row.rule!.modelId} · {
      row.usedPercent === undefined ? missing(status.state, zh) : row.usedPercent.toFixed(1) + "%"
    } / {row.rule!.maxPercent}%{row.blocked && (zh ? " · 已暂停" : " · Paused")}</p>)}
    {status.recommendedModel && <p>{zh ? "推荐模型" : "Recommended model"} · {status.recommendedModel}</p>}
  </section>;
}

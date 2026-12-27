import { useLayoutEffect, useRef, useState, type JSX } from "react";
import { MAX_PROVIDER_MEMBER_TOKENS, type ProviderSharingTokenLimitStatus, type ProviderSharingOwnerTokenLimit } from "@joko/contracts";
import { Button, Modal } from "./ui.js";

const decimals = { M: 6, B: 9, K: 3, token: 0 } as const;
type Unit = keyof typeof decimals;
type TokenStatus = ProviderSharingTokenLimitStatus | ProviderSharingOwnerTokenLimit;
type Draft = { enabled: boolean; amount: string; unit: Unit };

export function parseMemberTokens(amount: string, unit: Unit): bigint | undefined {
  const parts = /^(\d+)(?:\.(\d+))?$/u.exec(amount.trim());
  if (!parts || amount.length > 64) return;
  const fraction = (parts[2] ?? "").replace(/0+$/u, "");
  if (fraction.length > decimals[unit]) return;
  const count = BigInt(parts[1]! + fraction.padEnd(decimals[unit], "0"));
  return count >= 1n && count <= MAX_PROVIDER_MEMBER_TOKENS ? count : undefined;
}

export function memberTokenDraft(count?: bigint): Draft {
  if (count === undefined) return { enabled: false, amount: "", unit: "M" };
  for (const unit of ["B", "M", "K"] as const) {
    const scale = 10n ** BigInt(decimals[unit]);
    if (count >= scale && (count * 100n) % scale === 0n) {
      const hundredths = count * 100n / scale;
      return { enabled: true, amount: String(Number(hundredths) / 100), unit };
    }
  }
  return { enabled: true, amount: String(count), unit: "token" };
}

export function TokenLimitSummary({ status, zh }: { readonly status: TokenStatus; readonly zh: boolean }): JSX.Element {
  const owner = "revision" in status;
  const fmt = (n: bigint) => n.toLocaleString(zh ? "zh-CN" : "en-US");
  const used = status.usedTokens === undefined ? (zh ? "用量暂不可用" : "Usage unavailable") : fmt(status.usedTokens);
  return <div className="provider-limit-summary">
    <strong>{owner ? (zh ? "近 30 天本人用量（含缓存）" : "Your 30-day usage including cache") : zh ? "近 30 天输入和输出" : "Input and output over 30 days"}</strong>
    <span>{used}{status.limitTokens !== undefined && ` / ${fmt(status.limitTokens)}`}{(status.usedTokens !== undefined || status.limitTokens !== undefined) && " tokens"}</span>
    <small>{status.windowStart} – {status.windowEnd}</small>
    {status.blocked && <span>{owner ? (zh ? "已暂停本人从其他设备调用此提供方。" : "Your use of this Provider from other devices is paused.") : zh ? "此共享账号的所有模型均已暂停。" : "All models on this shared account are paused."}</span>}
  </div>;
}

export function ProviderMemberTokenLimit({ status, name, generation, language, disabled, onSave }: {
  readonly status: TokenStatus; readonly name: string; readonly generation: bigint; readonly language?: string | undefined;
  readonly disabled: boolean; readonly onSave: (limit: bigint | undefined) => Promise<boolean>;
}): JSX.Element {
  const zh = !!language?.startsWith("zh");
  const [draft, setDraft] = useState<Draft>(), [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  const amount = useRef<HTMLInputElement>(null), enable = useRef<HTMLInputElement>(null), inFlight = useRef(false);
  useLayoutEffect(() => { setDraft(undefined); setFailed(false); }, [generation]);
  const owner = "revision" in status;
  const label = owner ? (zh ? "本人 30 天用量上限" : "My 30-day token limit") : zh ? "30 天用量上限" : "30-day token limit", cancel = zh ? "取消" : "Cancel";
  const next = draft?.enabled ? parseMemberTokens(draft.amount, draft.unit) : undefined;
  const invalid = draft?.enabled && next === undefined;
  const close = () => { if (!inFlight.current) setDraft(undefined); };
  const save = async () => {
    if (!draft || inFlight.current || invalid || disabled || next === status.limitTokens) return;
    inFlight.current = true;
    setSaving(true); setFailed(false);
    try {
      if (await onSave(next)) setDraft(undefined);
      else setFailed(true);
    } catch { setFailed(true); }
    finally { inFlight.current = false; setSaving(false); }
  };
  return <>
    <Button disabled={disabled} onClick={() => { setFailed(false); setDraft(memberTokenDraft(status.limitTokens)); }}>{label}</Button>
    <Modal open={!!draft} title={label} description={name} onClose={close} size="small" closeLabel={cancel}
      initialFocus={() => amount.current ?? enable.current}>
      {draft && <form className="provider-token-limit" onSubmit={event => { event.preventDefault(); void save(); }}>
        <TokenLimitSummary status={status} zh={zh} />
        <p>{owner ? (zh ? "按分享电脑的本地日期，每天汇总本人在本机和其他设备的输入、输出和缓存读写。达到上限后，暂停本人从其他设备调用此提供方。本机和成员不受影响。"
          : "The sharing computer updates the window at midnight. Your local and device usage includes input, output and cache reads and writes. At the limit, only your access from other devices pauses. Local tasks and members keep working.")
          : zh ? "按分享设备的本地日期，每天更新近 30 天所有模型的合计用量，不含缓存。"
          : "The window rolls daily at midnight on the sharing computer. It covers all models and excludes cached tokens."}</p>
        <label><input ref={enable} type="checkbox" checked={draft.enabled} disabled={saving}
          onChange={event => { setDraft({ ...draft, enabled: event.currentTarget.checked }); setFailed(false); }} />
          {owner ? (zh ? "限制我从其他设备调用此提供方" : "Limit my access from other devices") : zh ? "限制此成员的总用量" : "Limit this member’s total usage"}</label>
        {draft.enabled && <>
          <div className="provider-token-fields">
            <label>{zh ? "上限" : "Amount"}<input ref={amount} inputMode="decimal" maxLength={64} autoComplete="off"
              value={draft.amount} disabled={saving} aria-invalid={invalid}
              onChange={event => { setDraft({ ...draft, amount: event.currentTarget.value }); setFailed(false); }} /></label>
            <label>{zh ? "单位" : "Unit"}<select value={draft.unit} disabled={saving}
              onChange={event => { setDraft({ ...draft, unit: event.currentTarget.value as Unit }); setFailed(false); }}>
              <option value="M">{zh ? "M（百万）" : "M (million)"}</option>
              <option value="B">{zh ? "B（十亿）" : "B (billion)"}</option>
              <option value="K">{zh ? "K（千）" : "K (thousand)"}</option>
              <option value="token">tokens</option>
            </select></label>
          </div>
          {invalid && <small role="status">{zh ? "换算后须为 1 至 1,000,000,000,000 之间的整数。"
            : "Enter an amount equal to 1 through 1,000,000,000,000 whole tokens."}</small>}
          {next !== undefined && (status.usedTokens === undefined || status.usedTokens >= next) && <p role="status">
            {owner ? (zh ? "保存后将立即暂停本人从其他设备调用此提供方。" : "Saving will immediately pause your access from other devices.") : zh ? "保存后，此成员将立即暂停使用所有模型。" : "Saving will immediately pause all models for this member."}</p>}
        </>}
        {failed && <p role="alert">{zh ? "无法确认保存结果，请刷新后重试。" : "Could not confirm the limit. Refresh and try again."}</p>}
        <div className="settings-actions"><Button disabled={saving} onClick={close}>{cancel}</Button>
          <Button type="submit" tone="primary" disabled={saving || disabled || invalid || next === status.limitTokens}>
            {zh ? "保存上限" : "Save limit"}</Button></div>
      </form>}
    </Modal>
  </>;
}

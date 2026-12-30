import type { WorktreeSourcePreference } from "@joko/connection-transport";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { resolveSparseProfile, sameSparseProfile, sparseProfileUnavailable } from "@joko/contracts";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { MobileProjectCheckout } from "./MobileProjectCheckout";
import { MobileWorktreeBranchSync } from "./MobileWorktreeBranchSync";
import type { MobileBranchSync } from "./mobile-worktree-branch";
import type { MobileAutomationWorktreeProof } from "./mobile-automation-authoring";
import { mobileAutomationWorktreeEligibilityLabel } from "./mobile-automation-presentation";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileNewTaskWorktree as WorktreeSelection } from "./new-task-draft-store";
import { mobileCheckoutProblem } from "./mobile-checkout-reservation";
import { mobileRadius } from "./mobile-surface-style";

export function MobileNewTaskWorktree({ ownerKey, value, load, onChange: change, disabled, onDemandBlocked, branchSync, checkout, onCheckoutBusy, onReadySelection, saveSource, watchSource, followSource, colors, locale }: {
  readonly ownerKey: string | undefined;
  readonly value: WorktreeSelection | undefined;
  readonly load: (signal: AbortSignal) => Promise<MobileAutomationWorktreeProof>;
  readonly onChange: (value: WorktreeSelection | undefined, proof: MobileAutomationWorktreeProof | undefined) => void;
  readonly disabled: boolean;
  readonly onDemandBlocked?: boolean;
  readonly checkout?: import("@joko/connection-transport").ProjectCheckout;
  readonly onCheckoutBusy?: (busy: boolean) => void;
  readonly onReadySelection?: (selected: WorktreeSelection | undefined) => void;
  readonly watchSource?: (initial: WorktreeSourcePreference, signal: AbortSignal) => AsyncIterable<WorktreeSourcePreference>;
  readonly followSource?: boolean;
  readonly saveSource?: (expectedRevision: string, sourceRef: string | undefined, signal: AbortSignal) =>
    Promise<import("@joko/connection-transport").WorktreeSourcePreference>;
  readonly branchSync?: (sourceRef: string) => MobileBranchSync | undefined;
  readonly colors: Pick<MobilePartnersColors, "border" | "surface" | "brandBackground" | "ink" | "negative" | "muted">;
  readonly locale: MobileSupportedLocale;
}) {
  const latest = useRef(load); latest.current = load;
  const [loaded, setProof] = useState<{ owner: string; proof: MobileAutomationWorktreeProof }>();
  const proof = loaded?.owner === ownerKey ? loaded?.proof : undefined;
  const onChange = (next: WorktreeSelection | undefined) => change(next, proof);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setProof(undefined); setError(""); setLoading(ownerKey !== undefined);
    if (ownerKey) void latest.current(controller.signal).then(result => {
      if (!controller.signal.aborted) setProof({ owner: ownerKey, proof: result });
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [ownerKey, reload]);
  const [switching, setSwitching] = useState(false);
  const [saving, setSaving] = useState(false);
  const write = useRef<AbortController | undefined>(undefined);
  const controls = useRef({ onChange, onCheckoutBusy });
  controls.current = { onChange, onCheckoutBusy };
  useEffect(() => {
    setSaving(false);
    return () => {
      if (write.current) {
        write.current.abort();
        write.current = undefined;
        controls.current.onCheckoutBusy?.(false);
      }
    };
  }, [ownerKey]);
  const locked = disabled || !ownerKey || loading || switching || saving;
  const activeSource = useRef({ watchSource, value, followSource, disabled, proof });
  activeSource.current = { watchSource, value, followSource, disabled, proof };
  const initial = proof?.sourcePreference;
  useEffect(() => {
    if (!initial || !ownerKey || !activeSource.current.watchSource) return;
    const controller = new AbortController();
    const watch = activeSource.current.watchSource;
    void (async () => {
      for await (const saved of watch(initial, controller.signal)) {
        const live = activeSource.current;
        const prior = live.proof?.sourcePreference;
        if (controller.signal.aborted || !prior || prior.projectBinding !== saved.projectBinding) return;
        if (saved.sequence <= prior.sequence) continue;
        setProof(current => current?.owner === ownerKey && current.proof.sourcePreference
          && current.proof.sourcePreference.sequence < saved.sequence
          ? { owner: ownerKey, proof: { ...current.proof, sourcePreference: saved } } : current);
        if (!write.current && live.followSource && !live.disabled && live.value) {
          controls.current.onChange({ ...live.value, sourceRef: saved.sourceRef });
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted) setError(locale === "zh-CN" ? "来源分支同步已中断，请刷新。"
        : "Source updates stopped. Refresh the project.");
    });
    return () => controller.abort();
  }, [ownerKey, initial?.projectBinding, reload]);
  const selectSource = async (sourceRef: string | undefined) => {
    if (!value || !proof || !ownerKey || locked || write.current) return;
    const preference = proof.sourcePreference;
    if (!preference || preference.sourceRef === sourceRef) {
      onChange({ ...value, sourceRef });
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setSaving(true);
    onCheckoutBusy?.(true);
    setError("");
    try {
      if (!saveSource) throw new Error("Cannot save the source on this connection.");
      const saved = await saveSource(preference.revision, sourceRef, controller.signal);
      if (controller.signal.aborted) return;
      setProof(current => current?.owner === ownerKey && current.proof.sourcePreference
        && current.proof.sourcePreference.sequence > saved.sequence ? current
        : { owner: ownerKey, proof: { ...proof, sourcePreference: saved } });
      controls.current.onChange({ ...value, sourceRef: saved.sourceRef });
    } catch {
      if (!controller.signal.aborted) setError(locale === "zh-CN" ? "未能确认来源分支，请刷新后重试。"
        : "Could not confirm the source branch. Refresh and retry.");
    } finally {
      if (write.current === controller) {
        write.current = undefined;
        setSaving(false);
        controls.current.onCheckoutBusy?.(false);
      }
    }
  };
  const refreshSources = async (signal: AbortSignal) => {
    const fresh = await latest.current(signal);
    if (!signal.aborted && ownerKey) setProof({ owner: ownerKey, proof: fresh });
  };
  const needle = query.trim().toLocaleLowerCase();
  const sources = proof?.sources.filter(source => !needle || [source.displayName, source.ref, source.commit]
    .some(field => field.toLocaleLowerCase().includes(needle))) ?? [];
  const selectedRef = value?.sourceRef ?? proof?.sources.find(source => source.current && !source.remote)?.ref;
  const branch = ownerKey && proof?.eligibility === "eligible" && selectedRef && proof.sources.some(source => source.ref === selectedRef)
    ? branchSync?.(selectedRef) : undefined;
  const search = locale === "zh-CN" ? "查找分支或提交" : "Find a branch or commit";
  const catalog = proof?.sparseProfiles;
  const defaultProfile = resolveSparseProfile(catalog, undefined);
  const missing = !!proof && sparseProfileUnavailable(catalog, value?.sparseProfile);
  const ready = value && proof && !loading && !switching && !saving && !error
    && !mobileCheckoutProblem(proof, value, !!onDemandBlocked) ? value : undefined;
  useLayoutEffect(() => {
    onReadySelection?.(ready);
    return () => onReadySelection?.(undefined);
  }, [ready, onReadySelection]);
  const choice = (label: string, checked: boolean | undefined, onPress: () => void, unavailable = false) =>
    <Pressable accessibilityLabel={label} accessibilityRole={checked === undefined ? "button" : "checkbox"}
      accessibilityState={{ ...(checked === undefined ? {} : { checked }), disabled: locked || unavailable }}
      disabled={locked || unavailable} onPress={onPress}
      style={[styles.choice, { borderColor: colors.border, backgroundColor: checked ? colors.brandBackground : colors.surface },
        (locked || unavailable) && styles.disabled]}>
      <Text style={{ color: colors.ink }}>{checked === undefined ? "" : checked ? "✓ " : "○ "}{label}</Text>
    </Pressable>;
  return <View style={styles.section} testID="newTask.worktree">
    {choice(mobileMessage(locale, "automation.editor.worktree"), value !== undefined,
      () => { setQuery(""); onChange(value ? undefined : { refreshRemote: false,
        ...(proof?.onDemandAvailable && !onDemandBlocked && { onDemand: true }),
        ...(proof?.sourcePreference?.sourceRef && { sourceRef: proof.sourcePreference.sourceRef }), ...(defaultProfile && { sparseProfile: defaultProfile }) }); },
      !value && proof?.eligibility !== "eligible")}
    {choice(mobileMessage(locale, loading ? "automation.editor.worktreeLoading" : "automation.editor.worktreeReload"),
      undefined, () => setReload(current => current + 1))}
    {error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error}</Text>}
    {proof && proof.eligibility !== "eligible" && <Text style={{ color: colors.muted }}>
      {mobileAutomationWorktreeEligibilityLabel(locale, proof.eligibility)}</Text>}
    {branch && <MobileWorktreeBranchSync key={branch.ownerKey} api={branch} disabled={locked} colors={colors} locale={locale}
      onUpdated={refreshSources} />}
    {!value && checkout && proof?.eligibility === "eligible" && <MobileProjectCheckout
      key={checkout.ownerKey} api={checkout} sources={proof.sources} disabled={disabled || loading} locale={locale}
      colors={colors} onUpdated={refreshSources} onBusy={busy => { setSwitching(busy); onCheckoutBusy?.(busy); }}
      onIsolate={sourceRef => onChange({ sourceRef, refreshRemote: false, ...(defaultProfile && { sparseProfile: defaultProfile }) })} />}
    {value && <>
      {(proof?.onDemandAvailable || value.onDemand) && <>
        {choice(mobileMessage(locale, "newTask.checkout.immediate"), !value.onDemand, () => {
          const { onDemand: _mode, ...immediate } = value;
          onChange(immediate);
        })}
        {choice(mobileMessage(locale, "newTask.checkout.onDemand"), !!value.onDemand, () => onChange({ ...value, onDemand: true }),
          !proof?.onDemandAvailable || onDemandBlocked)}
        {value.onDemand && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "newTask.checkout.explain")}</Text>}
        {onDemandBlocked ? <Text accessibilityRole="alert" style={{ color: colors.negative }}>
          {mobileMessage(locale, "newTask.checkout.blocked")}</Text> : value.onDemand && proof && !proof.onDemandAvailable
          && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{mobileMessage(locale, "newTask.checkout.unavailable")}</Text>}
      </>}
      {value.sourceRef !== undefined && proof && !proof.sources.some(source => source.ref === value.sourceRef)
        && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{value.sourceRef} · {mobileMessage(locale, "common.unavailable")}</Text>}
      {initial?.sourceRef && initial.sourceRef !== value.sourceRef && proof?.sources.some(item => item.ref === initial.sourceRef)
        && choice((locale === "zh-CN" ? "使用项目保存的分支" : "Use saved branch") + " · " + initial.sourceRef,
          undefined, () => void selectSource(initial.sourceRef))}
      {choice(mobileMessage(locale, "automation.editor.defaultSource"), value.sourceRef === undefined,
        () => void selectSource(undefined), proof?.eligibility !== "eligible")}
      {!!proof?.sources.length && <TextInput accessibilityLabel={search} placeholder={search} placeholderTextColor={colors.muted}
        autoCapitalize="none" autoCorrect={false} value={query} editable={!locked} onChangeText={setQuery}
        style={[styles.choice, { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]} />}
      {!!needle && !sources.length && <Text style={{ color: colors.muted }}>{locale === "zh-CN" ? "未找到匹配分支" : "No matching branches"}</Text>}
      {sources.map(source => <View key={source.ref}>
        {choice(source.displayName, value.sourceRef === source.ref, () => void selectSource(source.ref),
          proof?.eligibility !== "eligible")}
        <Text style={[styles.mono, { color: colors.muted }]}>
          {source.current ? (locale === "zh-CN" ? "当前 · " : "Current · ") : source.remote ? (locale === "zh-CN" ? "远端 · " : "Remote · ") : ""}
          {source.commit.slice(0, 10)}
        </Text>
      </View>)}
      {choice(mobileMessage(locale, "automation.editor.refreshRemote"), value.refreshRemote,
        () => onChange({ ...value, refreshRemote: !value.refreshRemote }), !value.refreshRemote && proof?.canRefreshRemote !== true)}
      {value.refreshRemote && proof && !proof.canRefreshRemote && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
        {locale === "zh-CN" ? "无法刷新远端。请关闭远端刷新或重新加载工作树选项。" : "Remote refresh is unavailable. Turn it off or reload Worktree options."}
      </Text>}
      {proof?.eligibility === "eligible" && (missing || !!catalog?.profiles.length) && <>
        <Text style={{ color: colors.muted }}>{mobileMessage(locale, "newTask.checkout.profile")}</Text>
        {missing && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
          {mobileMessage(locale, "newTask.checkout.changed")}</Text>}
        {choice(mobileMessage(locale, "newTask.checkout.full"), !missing && !value.sparseProfile,
          () => onChange({ ...value, sparseProfile: null }))}
        {catalog?.profiles.map(item => {
          const selected = sameSparseProfile(value.sparseProfile, item.selection);
          const name = item.label && item.label !== item.selection.id ? `${item.label} (${item.selection.id})` : item.selection.id;
          return <View key={item.selection.id}>
            {choice(mobileMessage(locale, "newTask.checkout.paths", { name, count: item.pathCount }), selected,
              () => onChange({ ...value, sparseProfile: item.selection }))}
            {selected && item.summary && <Text style={{ color: colors.muted }}>{item.summary}</Text>}
          </View>;
        })}
      </>}
    </>}
  </View>;
}

const styles = StyleSheet.create({ section: { gap: 8, paddingHorizontal: 16 },
  mono: { fontFamily: "monospace", fontSize: 13, lineHeight: 20 },
  choice: { minHeight: 44, borderWidth: 1, borderRadius: mobileRadius.control, padding: 12, justifyContent: "center" }, disabled: { opacity: 0.45 } });

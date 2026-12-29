import { useEffect, useMemo, useState } from "react";
import type { JSX } from "react";

import type { AppController } from "../controller.js";
import { remoteMachineProfileKey } from "../machine-federation.js";
import type { AgentResourceSettingsView, AppSnapshot, CollaborationSettingsView, GitSafetySettingsView, PermissionMode } from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { Button, Pill, cx, SwitchControl, SegmentedControl } from "./ui.js";

type AgentPreset = "full" | "balanced" | "background";

export function RuntimeGovernanceSettings({ controller, snapshot, runAction, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  const agent = snapshot.settings.agentResource;
  const collaboration = snapshot.settings.collaboration;
  const gitSafety = snapshot.settings.gitSafety;
  const defaults = snapshot.settings.objectiveDefaults, goal = snapshot.settings.setupOverrides?.goal;
  const compaction = snapshot.settings.claudeCompactionPreference;
  const codex = snapshot.settings.codexCompactionPreference;
  const globalSkills = snapshot.settings.setupOverrides?.sharedGlobalSkills;

  const commitWithRollback = (key: string, action: () => Promise<void>, rollback: () => void): void => {
    runAction(key, () => Promise.resolve().then(action).catch((error: unknown) => {
      rollback();
      throw error;
    }));
  };

  return <>
    <CollaborationSettings
      controller={controller}
      settings={collaboration}
      commitWithRollback={commitWithRollback}
      runAction={runAction}
      t={t}
    />
    <AgentResourceSettings
      controller={controller}
      settings={agent}
      commitWithRollback={commitWithRollback}
      runAction={runAction}
      t={t}
    />
    <GitSafetySettings controller={controller} settings={gitSafety} runAction={runAction} t={t} />
    {defaults && <section className="runtime-governance-section" aria-labelledby="goal-default-settings-heading">
      <GovernanceHeading id="goal-default-settings-heading" title={t("settings.goalDefaults.title")} body={t("settings.goalDefaults.description")}
        customized={Boolean(goal?.maximumTurns || goal?.tokenBudget || goal?.noProgressTurnLimit)}
        onReset={() => runAction("goal-default-reset", () => controller.updateGoalSettings({ resetAll: true }))} t={t} />
      <div className="settings-card runtime-governance-card">
        {([["maximumTurns", "objective.maximumTurns", 10_000], ["tokenBudget", "objective.tokenBudget", Number.MAX_SAFE_INTEGER],
          ["noProgressTurnLimit", "objective.noProgressTurnLimit", 1_000]] as const).map(([field, label, maximum]) => (
            <GoalDefaultLimitRow
              key={JSON.stringify([controller.state.activeProfile?.id, field])}
              field={field}
              label={t(label)}
              placeholder={t("objective.unlimited")}
              saveLabel={t("common.save")}
              value={defaults[field]}
              maximum={maximum}
              onSave={(value, rollback) => commitWithRollback(`goal-default-${field}`, () => controller.updateGoalSettings({ [field]: value }), rollback)}
            />
          ))}
      </div>
    </section>}
    {compaction && <section className="runtime-governance-section" aria-labelledby="saved-claude-compaction"
      key={controller.state.activeProfile && remoteMachineProfileKey(controller.state.activeProfile)}>
      <GovernanceHeading id="saved-claude-compaction" title={t("settings.claudeCompaction.title")} customized={compaction.customized}
        onReset={() => runAction("restore-claude-compaction", () => controller.setClaudeCompactionPreference())} t={t} />
      <div className="settings-card runtime-governance-card">
        <BoundedNumberSetting title={t("settings.claudeCompaction.threshold")} body={t("settings.claudeCompaction.description", { pct: compaction.defaultPct })}
          value={compaction.pct} minimum={50} maximum={95}
          onCommit={(pct, rollback) => commitWithRollback("save-claude-compaction", () => controller.setClaudeCompactionPreference(pct), rollback)} />
      </div>
    </section>}
    {codex && <section className="runtime-governance-section" aria-labelledby="codex-compaction-heading">
      <GovernanceHeading id="codex-compaction-heading" title={t("settings.codexCompaction.title")} customized={codex.customized}
        onReset={() => runAction("restore-codex-compaction", () => controller.setCodexCompactionPreference(codex))} t={t} />
      <div className="settings-card runtime-governance-card">
        <div className="setting-row">
          <SettingCopy title={t("settings.codexCompaction.toggle")} body={t("settings.codexCompaction.description")} />
          <SwitchControl checked={codex.enabled} aria-label={t("settings.codexCompaction.toggle")} onChange={event => {
            const enabled = event.target.checked;
            runAction("save-codex-compaction", () => controller.setCodexCompactionPreference(codex, enabled));
          }} />
        </div>
      </div>
    </section>}
    {globalSkills && <section className="runtime-governance-section" aria-labelledby="shared-global-skills-heading">
      <GovernanceHeading id="shared-global-skills-heading" title={t("settings.sharedGlobalSkills.title")}
        customized={globalSkills.enabled !== undefined}
        onReset={() => runAction("restore-shared-global-skills", () => controller.setSharedGlobalSkills())} t={t} />
      <div className="settings-card runtime-governance-card">
        <div className="setting-row">
          <SettingCopy title={t("settings.sharedGlobalSkills.toggle")} body={t("settings.sharedGlobalSkills.description")} />
          <SwitchControl checked={globalSkills.enabled === true} aria-label={t("settings.sharedGlobalSkills.toggle")}
            onChange={event => runAction("save-shared-global-skills", () => controller.setSharedGlobalSkills(event.target.checked))} />
        </div>
      </div>
    </section>}
  </>;
}

function GoalDefaultLimitRow({ field, label, placeholder, saveLabel, value, maximum, onSave }: {
  readonly field: string;
  readonly label: string;
  readonly placeholder: string;
  readonly saveLabel: string;
  readonly value: number | undefined;
  readonly maximum: number;
  readonly onSave: (value: number | null, rollback: () => void) => void;
}): JSX.Element {
  const authoritative = value === undefined ? "" : String(value);
  const [draft, setDraft] = useState(authoritative);
  useEffect(() => setDraft(authoritative), [authoritative]);

  const parseGoalLimit = (raw: string): number | null | undefined => {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    return integerDraft(trimmed, 1, maximum);
  };

  return <form className="setting-row" data-goal-field={field} onSubmit={event => {
    event.preventDefault();
    const parsed = parseGoalLimit(draft);
    if (parsed === undefined) {
      setDraft(authoritative);
      return;
    }
    onSave(parsed, () => setDraft(authoritative));
  }}>
    <label>{label} <input name="limit" type="number" step={1} min={1} max={maximum}
      placeholder={placeholder} value={draft}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => {
        if (parseGoalLimit(draft) === undefined) setDraft(authoritative);
      }}
      onKeyDown={event => {
        if (event.key === "Escape") setDraft(authoritative);
      }} /></label>
    <Button type="submit">{saveLabel}</Button>
  </form>;
}

function AgentResourceSettings({ controller, settings, commitWithRollback, runAction, t }: {
  readonly controller: AppController;
  readonly settings: AgentResourceSettingsView;
  readonly commitWithRollback: (key: string, action: () => Promise<void>, rollback: () => void) => void;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  const [maxDraft, setMaxDraft] = useState(String(settings.maxConcurrentCommands));
  useEffect(() => setMaxDraft(String(settings.maxConcurrentCommands)), [settings.maxConcurrentCommands]);
  const activePreset = useMemo(() => matchingPreset(settings), [settings]);

  const submitMax = (): void => {
    const normalized = integerDraft(maxDraft, 0, 64);
    if (normalized === undefined || normalized === settings.maxConcurrentCommands) {
      setMaxDraft(String(settings.maxConcurrentCommands));
      return;
    }
    const previous = String(settings.maxConcurrentCommands);
    commitWithRollback(
      "agent-resource-max-concurrent",
      () => controller.updateAgentResourceSettings({ maxConcurrentCommands: normalized }),
      () => setMaxDraft(previous)
    );
  };

  return <section className="runtime-governance-section" aria-labelledby="agent-resource-settings-heading">
    <GovernanceHeading
      id="agent-resource-settings-heading"
      title={t("settings.agentResource.title")}
      body={t("settings.agentResource.description")}
      customized={settings.customized}
      onReset={() => runAction("agent-resource-reset", () => controller.updateAgentResourceSettings({ resetAll: true }))}
      t={t}
    />
    <div className="settings-card runtime-governance-card">
      <div className="setting-row">
        <SettingCopy title={t("settings.agentResource.preset")} body={t(`settings.agentResource.presetHints.${activePreset ?? "custom"}`)} />
        <div className="segmented" role="radiogroup" aria-label={t("settings.agentResource.preset")}>
          {(["full", "balanced", "background"] as const).map((preset) => <button
            key={preset}
            type="button"
            role="radio"
            aria-checked={activePreset === preset}
            className={cx("segmented__item", activePreset === preset && "is-active")}
            onClick={() => runAction(`agent-resource-preset-${preset}`, () =>
              controller.updateAgentResourceSettings(agentPreset(preset)))}
          >{t(`settings.agentResource.presets.${preset}`)}</button>)}
        </div>
      </div>
      <label className="setting-row">
        <SettingCopy title={t("settings.agentResource.maxConcurrent")} body={t("settings.agentResource.maxConcurrentHint")} />
        <input
          className="runtime-governance-number"
          type="number"
          min={0}
          max={64}
          value={maxDraft}
          onChange={(event) => setMaxDraft(event.target.value)}
          onBlur={submitMax}
          onKeyDown={(event) => {
            if (event.key === "Escape") setMaxDraft(String(settings.maxConcurrentCommands));
          }}
        />
      </label>
      <BoundedNumberSetting
        title={t("settings.agentResource.delegationDepth")}
        body={t("settings.agentResource.delegationDepthHint")}
        value={settings.maxDelegationDepth}
        minimum={0}
        maximum={16}
        onCommit={(maxDelegationDepth, rollback) => commitWithRollback("agent-resource-delegation-depth",
          () => controller.updateAgentResourceSettings({ maxDelegationDepth }), rollback)}
      />
      <div className="setting-row">
        <SettingCopy title={t("settings.agentResource.priority")} body={t("settings.agentResource.priorityHint")} />
        <div className="segmented" role="radiogroup" aria-label={t("settings.agentResource.priority")}>
          {(["normal", "low", "lowest"] as const).map((priority) => <button
            key={priority}
            type="button"
            role="radio"
            aria-checked={settings.processPriority === priority}
            className={cx("segmented__item", settings.processPriority === priority && "is-active")}
            onClick={() => runAction(`agent-resource-priority-${priority}`, () =>
              controller.updateAgentResourceSettings({ processPriority: priority }))}
          >{t(`settings.agentResource.priorityOptions.${priority}`)}</button>)}
        </div>
      </div>
      <div className="setting-row">
        <SettingCopy title={t("settings.agentResource.capThreads")} body={t("settings.agentResource.capThreadsHint")} />
        <SwitchControl
            checked={settings.capToolchainThreads}
            aria-label={t("settings.agentResource.capThreads")}
            onChange={(event) => runAction("agent-resource-cap-threads", () =>
              controller.updateAgentResourceSettings({ capToolchainThreads: event.target.checked }))}
          />
      </div>
    </div>
  </section>;
}

function CollaborationSettings({ controller, settings, commitWithRollback, runAction, t }: {
  readonly controller: AppController;
  readonly settings: CollaborationSettingsView;
  readonly commitWithRollback: (key: string, action: () => Promise<void>, rollback: () => void) => void;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  return <section className="runtime-governance-section" aria-labelledby="collaboration-settings-heading">
    <GovernanceHeading
      id="collaboration-settings-heading"
      title={t("settings.collaboration.title")}
      customized={settings.customized}
      onReset={() => runAction("collaboration-reset", () => controller.updateCollaborationSettings({ resetAll: true }))}
      t={t}
    />
    <div className="settings-card runtime-governance-card">
      <BoundedNumberSetting
        title={t("settings.collaboration.workerSoftLimit")}
        body={t("settings.collaboration.workerSoftLimitHint")}
        value={settings.workerSoftLimit}
        minimum={1}
        maximum={settings.workerHardLimit}
        onCommit={(workerSoftLimit, rollback) => commitWithRollback("collaboration-soft-limit", () =>
          controller.updateCollaborationSettings({ workerSoftLimit }), rollback)}
      />
      <BoundedNumberSetting
        title={t("settings.collaboration.workerHardLimit")}
        body={t("settings.collaboration.workerHardLimitHint")}
        value={settings.workerHardLimit}
        minimum={settings.workerSoftLimit}
        maximum={20}
        onCommit={(workerHardLimit, rollback) => commitWithRollback("collaboration-hard-limit", () =>
          controller.updateCollaborationSettings({ workerHardLimit }), rollback)}
      />
      <BoundedNumberSetting
        title={t("settings.collaboration.idleRelease")}
        body={t("settings.collaboration.idleReleaseHint")}
        value={settings.workerIdleReleaseMinutes}
        minimum={0}
        maximum={120}
        onCommit={(workerIdleReleaseMinutes, rollback) => commitWithRollback("collaboration-idle-release", () =>
          controller.updateCollaborationSettings({ workerIdleReleaseMinutes }), rollback)}
      />
      <label className="setting-row">
        <SettingCopy
          title={t("settings.collaboration.defaultWorkerPermission")}
          body={t("settings.collaboration.defaultWorkerPermissionHint")}
        />
        <select
          aria-label={t("settings.collaboration.defaultWorkerPermission")}
          value={settings.defaultWorkerPermissionMode ?? ""}
          onChange={(event) => {
            const raw = event.currentTarget.value;
            const next: PermissionMode | null = raw === "" ? null : raw as PermissionMode;
            runAction("collaboration-default-worker-permission", () =>
              controller.updateCollaborationSettings({ defaultWorkerPermissionMode: next }));
          }}
        >
          <option value="">{t("settings.collaboration.askByDefault")}</option>
          <option value="ask">{t("permission.ask")}</option>
          <option value="acceptEdits">{t("permission.edits")}</option>
          <option value="auto">{t("permission.auto")}</option>
          <option value="bypassPermissions">{t("permission.full")}</option>
        </select>
      </label>
    </div>
  </section>;
}

function GitSafetySettings({ controller, settings, runAction, t }: {
  readonly controller: AppController;
  readonly settings: GitSafetySettingsView;
  readonly runAction: RunAction;
  readonly t: Translator;
}): JSX.Element {
  return <section className="runtime-governance-section" aria-labelledby="git-safety-settings-heading">
    <GovernanceHeading
      id="git-safety-settings-heading"
      title={t("settings.gitSafety.title")}
      customized={settings.customized}
      onReset={() => runAction("git-safety-reset", () => controller.updateGitSafetySettings({ resetAll: true }))}
      t={t}
    />
    <div className="settings-card runtime-governance-card">
      <div className="setting-row">
        <SettingCopy title={t("settings.gitSafety.autoSnapshotTitle")} body={t("settings.gitSafety.description")} />
        <SegmentedControl<GitSafetySettingsView["mode"]>
          value={settings.mode}
          label={t("settings.gitSafety.modeAria")}
          options={[
            { value: "off", label: t("settings.gitSafety.modes.off") },
            { value: "existing-git", label: t("settings.gitSafety.modes.existingGit") },
            { value: "all-projects", label: t("settings.gitSafety.modes.allProjects") }
          ]}
          onChange={(mode) => runAction("git-safety-mode", () => controller.updateGitSafetySettings({ mode }))}
        />
      </div>
      <div className="setting-row runtime-governance-status-row">
        <SettingCopy title={t("settings.gitSafety.statusTitle")} body={t("settings.gitSafety.statusBody", {
          sessions: settings.trackedSessions,
          repositories: settings.trackedRepositories,
          pending: settings.pendingTurns
        })} />
        <Button
          tone="ghost"
          disabled={!settings.cleanupAvailable}
          onClick={() => runAction("git-safety-cleanup", () => controller.cleanupGitSafetySavepoints())}
        >{t("settings.gitSafety.cleanup")}</Button>
      </div>
    </div>
  </section>;
}

function GovernanceHeading({ id, title, body, customized, onReset, t }: {
  readonly id: string;
  readonly title: string;
  readonly body?: string;
  readonly customized: boolean;
  readonly onReset: () => void;
  readonly t: Translator;
}): JSX.Element {
  return <header className="runtime-governance-heading">
    <div className="runtime-governance-heading__copy"><h3 id={id}>{title}</h3>{body !== undefined && <p>{body}</p>}</div>
    <div>
      {customized && <Pill>{t("settings.customized")}</Pill>}
      {customized && <Button tone="ghost" onClick={onReset}>{t("settings.restoreDefault")}</Button>}
    </div>
  </header>;
}

function SettingCopy({ title, body }: { readonly title: string; readonly body: string }): JSX.Element {
  return <div><strong>{title}</strong><span>{body}</span></div>;
}

function BoundedNumberSetting({ title, body, value, minimum, maximum, onCommit }: {
  readonly title: string;
  readonly body: string;
  readonly value: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly onCommit: (value: number, rollback: () => void) => void;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const normalized = integerDraft(draft, minimum, maximum);
    if (normalized === undefined || normalized === value) {
      setDraft(String(value));
      return;
    }
    const previous = String(value);
    onCommit(normalized, () => setDraft(previous));
  };
  return <label className="setting-row">
    <SettingCopy title={title} body={body} />
    <input
      className="runtime-governance-number"
      type="number"
      min={minimum}
      max={maximum}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Escape") setDraft(String(value));
      }}
    />
  </label>;
}

export function agentPreset(preset: AgentPreset): Pick<AgentResourceSettingsView,
  "maxConcurrentCommands" | "processPriority" | "capToolchainThreads"> {
  if (preset === "full") return { maxConcurrentCommands: 0, processPriority: "normal", capToolchainThreads: false };
  if (preset === "background") return { maxConcurrentCommands: 2, processPriority: "lowest", capToolchainThreads: true };
  const parallelism = typeof navigator === "undefined" || !navigator.hardwareConcurrency
    ? 8
    : navigator.hardwareConcurrency;
  return {
    maxConcurrentCommands: Math.min(64, Math.max(2, Math.ceil(parallelism / 2))),
    processPriority: "low",
    capToolchainThreads: true
  };
}

function matchingPreset(settings: AgentResourceSettingsView): AgentPreset | undefined {
  for (const preset of ["full", "balanced", "background"] as const) {
    const candidate = agentPreset(preset);
    if (candidate.maxConcurrentCommands === settings.maxConcurrentCommands
      && candidate.processPriority === settings.processPriority
      && candidate.capToolchainThreads === settings.capToolchainThreads) return preset;
  }
  return undefined;
}

function integerDraft(value: string, minimum: number, maximum: number): number | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : undefined;
}

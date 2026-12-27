import { useEffect, useMemo, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { SessionView, TimelineItemView } from "../model.js";
import { mergeTimelineWindows } from "./timeline-behavior.js";
import { teamLead, type TeamMember, type TeamRun } from "../new-task-team.js";
import { continueTaskTeam, editableTeamMember, hasTeamLeadInput, reviseTeamMember, verifyTeamLeadInput } from "../new-task-team-run.js";
import { Button } from "./ui.js";
import { NewTaskTeamEditor } from "./NewTaskTeamEditor.js";
import type { Translator } from "./types.js";
import "./new-task-team.css";

export function TaskTeamRecovery({ controller, session, timeline, refresh, t }: {
  controller: AppController;
  session: SessionView;
  timeline?: readonly TimelineItemView[];
  t: Translator;
  refresh(): void;
}) {
  const storage = controller.taskTeams;
  const [record, setRecord] = useState<TeamRun>();
  const [verified, setVerified] = useState<{ run: TeamRun; scope: string }>();
  const [editing, edit] = useState<{ member: TeamMember; revision: number }>();
  const draft = useMemo(() => editing && { version: 1 as const, members: [editing.member] }, [editing]);
  const [issue, setIssue] = useState<string>(), [busy, setBusy] = useState(false), [discard, setDiscard] = useState(false);
  const current = useRef(controller), pending = useRef<AbortController | undefined>(undefined);
  current.current = controller;
  const zh = controller.state.effectiveLocale === "zh-CN";
  const scope = JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId,
    controller.state.activeProfile?.deviceId, String(controller.state.connectionGeneration), session.id, String(session.generation)]);
  useEffect(() => {
    let epoch = 0;
    setRecord(undefined); setIssue(undefined); setBusy(false); setDiscard(false); edit(undefined);
    if (!storage) return;
    const load = () => {
      const expected = ++epoch;
      void storage.read(session.id).then(next => {
        if (epoch === expected) setRecord(next?.kind === "run" && next.sessionId === session.id ? next : undefined);
      }).catch(error => { if (epoch === expected) setIssue(String(error)); });
    };
    const stop = storage.observe(load);
    load();
    return () => { epoch++; pending.current?.abort(); stop(); };
  }, [scope, storage]);
  // On reconnect the pane can have loaded the original input from history
  // while the snapshot only contains subsequent live events.
  const recent = controller.state.snapshot?.timelineBySession.get(session.id);
  const messages = useMemo(() => record && !record.accepted && timeline?.length
    ? mergeTimelineWindows(recent ?? [], timeline) : recent, [record, recent, timeline]);
  const issued = record?.leadInput?.operationId;
  const admitted = !!issued && !!messages?.some(item => item.userInputAccepted && item.inputOperationId === issued);
  useEffect(() => {
    setVerified(undefined);
    if (!record?.leadInput || !admitted || record.accepted || !storage) return;
    const request = new AbortController();
    void verifyTeamLeadInput(current.current, record, request.signal).then(confirmed => {
      if (confirmed && !request.signal.aborted) setVerified({ run: record, scope });
    }).catch(error => {
      if (!request.signal.aborted) setIssue(error instanceof Error ? error.message : String(error));
    });
    return () => request.abort();
  }, [scope, storage, record, admitted]);
  if (!storage || !record || record.sessionId !== session.id) return null;
  const accepted = record.accepted || hasTeamLeadInput(messages, record, verified?.scope === scope ? verified.run : undefined);
  const stale = record.targetId !== session.targetId || record.generation !== session.generation.toString() || session.archived
    || controller.state.connectionState !== "connected";
  const selected = editing && editing.revision === record.revision && !stale ? editing.member : undefined;
  const original = record.members.find(item => item.form.id === selected?.id);
  const lead = teamLead(controller.state.snapshot, session.targetId);
  const resume = async (remove: boolean, replacement?: TeamMember) => {
    if (busy) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true); setIssue(undefined);
    try {
      if (replacement) await reviseTeamMember(() => current.current, record, replacement, request.signal);
      else if (remove) await storage.remove(record);
      else await continueTaskTeam(() => current.current, record, request.signal, accepted);
      if (!request.signal.aborted) { edit(undefined); setDiscard(false); refresh(); }
    } catch (error) {
      if (!request.signal.aborted) setIssue(error instanceof Error ? error.message : String(error));
    } finally { if (!request.signal.aborted) setBusy(false); }
  };
  return <section className="new-task-team-recovery">
    <strong>{zh ? "新任务团队" : "Team setup"}</strong>
    <ul>{record.members.map(row => <li key={row.form.id}>
      {row.form.label} · {row.sent ? zh ? "已派发" : "Sent"
        : row.assignmentStarted ? zh ? "等待原回执" : "Awaiting receipt"
          : row.workerId ? zh ? "已创建" : "Created"
            : row.rejectedWorkerId ? zh ? "执行设备已拒绝" : "Rejected by computer"
              : row.expectedGoalRevision ? zh ? "等待创建回执" : "Awaiting creation receipt" : zh ? "待创建" : "Pending"}
      {lead && editableTeamMember(row) && <Button disabled={busy || stale || !!selected} tone="ghost" onClick={() => {
        setDiscard(false); setIssue(undefined);
        edit({ member: { ...row.form, review: undefined }, revision: record.revision });
      }}>{zh ? "修改待建成员" : "Edit pending member"}</Button>}
    </li>)}</ul>
    {selected && original && lead && <NewTaskTeamEditor controller={controller} t={t} lead={lead}
      team={draft} disabled={busy} providerId={selected.providerId} modelId={selected.modelId}
      recovery={{ localOnly: !!original.localOnly || !!original.expectedGoalRevision && !original.form.computer,
        cancel: () => { edit(undefined); setIssue(undefined); }, save: form => void resume(false, form) }}
      onChange={team => { if (team?.members[0]) edit({ revision: record.revision, member: team.members[0] }); }} />}
    {!accepted && <span>{zh ? "请先发送主任务的原始消息。首次输入确认前不会派发任务。" :
      "Send the original Lead message first. Assignments wait for its receipt."}</span>}
    {stale && <span role="alert">{zh ? "原任务或运行代次已变化。" : "The original task or runtime has changed."}</span>}
    {issue && <span role="alert">{issue}</span>}
    <div className="new-task-team__bar">
      <Button disabled={busy || stale || !!selected || !accepted && record.members.every(item => item.workerId)}
        onClick={() => void resume(false)}>{zh ? "核对回执并继续" : "Check receipts and continue"}</Button>
      <Button disabled={busy || !!selected} tone="ghost" onClick={() => {
        if (discard) void resume(true); else setDiscard(true);
      }}>{discard ? zh ? "确认丢弃未执行的草稿" : "Confirm discarding remaining draft" : zh ? "丢弃剩余草稿" : "Discard remaining draft"}</Button>
    </div>
  </section>;
}

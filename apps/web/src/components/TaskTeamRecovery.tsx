import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { SessionView } from "../model.js";
import type { TeamRun } from "../new-task-team.js";
import { continueTaskTeam, hasTeamLeadInput } from "../new-task-team-run.js";
import { Button } from "./ui.js";
import "./new-task-team.css";

export function TaskTeamRecovery({ controller, session, refresh }: {
  controller: AppController;
  session: SessionView;
  refresh(): void;
}) {
  const storage = controller.taskTeams;
  const [record, setRecord] = useState<TeamRun>();
  const [issue, setIssue] = useState<string>(), [busy, setBusy] = useState(false), [discard, setDiscard] = useState(false);
  const current = useRef(controller), pending = useRef<AbortController | undefined>(undefined);
  current.current = controller;
  const zh = controller.state.effectiveLocale === "zh-CN";
  const scope = JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId,
    controller.state.connectionGeneration, session.id, String(session.generation)]);
  useEffect(() => {
    let epoch = 0;
    setRecord(undefined); setIssue(undefined); setBusy(false); setDiscard(false);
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
  if (!storage || !record || record.sessionId !== session.id) return null;
  const accepted = record.accepted || hasTeamLeadInput(controller, record);
  const stale = record.targetId !== session.targetId || record.generation !== session.generation.toString() || session.archived;
  const resume = async (remove: boolean) => {
    if (busy) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true); setIssue(undefined);
    try {
      if (remove) await storage.remove(record);
      else await continueTaskTeam(() => current.current, record, request.signal, accepted);
      if (!request.signal.aborted) refresh();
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
            : row.expectedGoalRevision ? zh ? "等待创建回执" : "Awaiting creation receipt" : zh ? "待创建" : "Pending"}
    </li>)}</ul>
    {!accepted && <span>{zh ? "请先发送主任务的原始消息。首次输入确认前不会派发任务。" :
      "Send the original Lead message first. Assignments wait for its receipt."}</span>}
    {stale && <span role="alert">{zh ? "原任务或运行代次已变化。" : "The original task or runtime has changed."}</span>}
    {issue && <span role="alert">{issue}</span>}
    <div className="new-task-team__bar">
      <Button disabled={busy || stale || !accepted && record.members.every(item => item.workerId)}
        onClick={() => void resume(false)}>{zh ? "核对回执并继续" : "Check receipts and continue"}</Button>
      <Button disabled={busy} tone="ghost" onClick={() => {
        if (discard) void resume(true); else setDiscard(true);
      }}>{discard ? zh ? "确认丢弃未执行的草稿" : "Confirm discarding remaining draft" : zh ? "丢弃剩余草稿" : "Discard remaining draft"}</Button>
    </div>
  </section>;
}

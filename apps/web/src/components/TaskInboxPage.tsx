import { useEffect, useId, useMemo, useRef, useState, type JSX } from "react";
import { Menu } from "lucide-react";
import { parseLocalTaskSnoozeTime, taskInboxSections, taskSnoozeChoices, taskSnoozeDeadline,
  type TaskInboxSection, type TaskSnoozeChoice } from "@joko/contracts";
import type { AppSnapshot, InboxTaskSource, InboxTaskView, SessionView } from "../model.js";
import { inboxSectionForSource, liveInboxSources } from "../task-inbox-sources.js";
import { useTaskSnoozeClock } from "../use-task-snooze-clock.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal } from "./ui.js";

interface InboxRow<T extends InboxTaskView> extends InboxTaskSource<T> {
  readonly section: TaskInboxSection;
}

interface InboxProps<T extends InboxTaskView> {
  readonly offline?: boolean;
  readonly pendingEntries?: readonly import("@joko/contracts").OfflineInboxEntry[];
  readonly onCancel?: (operationId: string) => void;
  readonly t: Translator;
  readonly locale: string;
  readonly editable: boolean;
  readonly navigationOpen: boolean;
  readonly onOpenNavigation?: () => void;
  readonly onBack?: () => void;
  readonly onOpen?: (session: T) => void;
  readonly onSnooze: (session: T) => void;
  readonly onDone: (session: T, subscribed: boolean, observedAt: number) => void;
}

export function TaskInboxPage({ snapshot, ...props }: InboxProps<SessionView> & { readonly snapshot: AppSnapshot }): JSX.Element {
  const sources = useMemo(() => liveInboxSources(snapshot), [snapshot.sessions, snapshot.schedules, snapshot.interactions, snapshot.inputHandoffs, snapshot.targets]);
  return <InboxContent {...props} sources={sources} />;
}

export function ColdTaskInboxPage({ sources, onQueue, ...props }: Pick<InboxProps<InboxTaskView>, "t" | "locale" | "pendingEntries" | "onCancel" | "onBack"> & {
  readonly sources: readonly InboxTaskSource[];
  readonly onQueue: (session: InboxTaskView, choice: import("@joko/contracts").OfflineInboxChoice) => void;
}): JSX.Element {
  const [selected, setSelected] = useState<InboxTaskView>();
  const current = selected && sources.find(({ session }) => session.id === selected.id && session.generation === selected.generation
    && session.backendId === selected.backendId && session.targetId === selected.targetId && session.inboxSnoozeAllowed && !session.archived)?.session;
  return <>
    <InboxContent {...props} sources={sources} editable navigationOpen offline
      onSnooze={session => { if (taskSnoozeDeadline(session.snooze) > Date.now()) onQueue(session, "wake"); else setSelected(session); }}
      onDone={session => { if (!session.archived) onQueue(session, session.inboxCompletion?.showCompleted ? "reopen" : "complete"); }} />
    {current && <TaskSnoozeDialog session={current} t={props.t} locale={props.locale} onClose={() => setSelected(undefined)}
      onChoose={choice => { setSelected(undefined); onQueue(current, choice); }} />}
  </>;
}

function InboxContent<T extends InboxTaskView>({ sources, t, locale, editable, offline, pendingEntries = [], onCancel, navigationOpen,
  onOpenNavigation, onBack, onOpen, onSnooze, onDone }: InboxProps<T> & { readonly sources: readonly InboxTaskSource<T>[] }): JSX.Element {
  const sectionsId = useId();
  const now = useTaskSnoozeClock(sources.map(source => source.session));
  const [frozen, setFrozen] = useState<readonly InboxRow<T>[]>();
  const [finished, setFinished] = useState<string>();
  const heldAction = useRef<HTMLButtonElement | null>(null);

  const rows = sources.flatMap((source): InboxRow<T>[] => {
    const section = inboxSectionForSource(source, now);
    return section === undefined ? [] : [{ ...source, section }];
  }).sort((left, right) => {
    const deadline = left.section === "snoozed" && right.section === "snoozed"
      ? taskSnoozeDeadline(left.session.snooze) - taskSnoozeDeadline(right.session.snooze) : 0;
    const completed = left.section === "archived" && right.section === "archived"
      ? (right.session.inboxCompletion?.handledAt ?? right.session.updatedAt) - (left.session.inboxCompletion?.handledAt ?? left.session.updatedAt) : 0;
    return deadline || completed || right.session.updatedAt - left.session.updatedAt || left.session.id.localeCompare(right.session.id);
  });
  const visible = frozen === undefined ? rows : holdInboxPlacement(rows, frozen, finished);
  const unfreeze = () => { heldAction.current = null; setFrozen(undefined); setFinished(undefined); };
  const freeze = (button: HTMLButtonElement) => {
    heldAction.current = button;
    setFrozen(current => current ?? rows);
  };
  useEffect(() => {
    if (frozen !== undefined && heldAction.current?.isConnected === false) unfreeze();
  });
  return <main className="route-page task-inbox-page" onPointerLeave={unfreeze}>
    <header className="route-header">
      {!navigationOpen && <IconButton className="mobile-panel-toggle" label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}
      {onBack && <Button onClick={onBack}>{t("common.back")}</Button>}
      <h1>{t("inbox.title")}</h1>
    </header>
    <div className="task-inbox-sections">
      {taskInboxSections.map(section => {
        const sectionId = `${sectionsId}-${section}`;
        const listed = visible.filter(row => row.section === section);
        return <section key={section} aria-labelledby={sectionId}>
          <h2 id={sectionId}>{t(`inbox.section.${section}`)}</h2>
          {listed.length === 0 ? <p className="task-inbox-empty">{t("inbox.empty")}</p> : <ul>
            {listed.map(({ session, subscribed, unread, unreadActivityAt }) => <li key={session.id}>
              <button type="button" className="task-inbox-task" disabled={!onOpen} onClick={() => onOpen?.(session)}>
                <span>{session.name}</span>
                {section === "snoozed" && <small>{session.snooze?.until === undefined
                  ? t("inbox.indefinitely")
                  : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(session.snooze.until)}</small>}
              </button>
              <div className="task-inbox-actions">
                {pendingEntries.filter(item => item.sessionId === session.id && item.generation === session.generation.toString()).map(item =>
                  <span key={item.operationId}>{t("inbox.offlinePending")} {!item.sent && <Button onClick={() => onCancel?.(item.operationId)}>{t("common.cancel")}</Button>}</span>)}
                {(session.inboxSnoozeAllowed || session.partnerSnoozeAllowed && !offline) && !session.archived && <Button disabled={!editable} onClick={() => onSnooze(session)}>
                  {t(section === "snoozed" ? "inbox.wake" : "inbox.snooze")}
                </Button>}
                {((session.archived && !session.collaborationWorker) || (!session.archived && (session.inboxSnoozeAllowed || session.inboxCompletion?.keepOpen))) && !(subscribed && section === "working") && <Button
                  disabled={!editable || session.completionBlocked || offline && session.archived || pendingEntries.some(item => item.sessionId === session.id && item.generation === session.generation.toString())
                    || !session.archived && (session.state === "running" || session.state === "retrying"
                    || !session.inboxCompletion && (subscribed || session.pinned) && !unread)}
                  onPointerEnter={event => freeze(event.currentTarget)} onPointerLeave={unfreeze}
                  onFocus={event => freeze(event.currentTarget)} onBlur={unfreeze}
                  onClick={() => { setFinished(session.id); onDone(session, subscribed, Math.max(session.updatedAt, unreadActivityAt ?? 0)); }}>
                  {t(session.archived ? "session.unarchive" : session.inboxCompletion?.showCompleted ? "inbox.reopen" : "inbox.done")}
                </Button>}
              </div>
            </li>)}
          </ul>}
        </section>;
      })}
    </div>
  </main>;
}

function holdInboxPlacement<T extends InboxTaskView>(current: readonly InboxRow<T>[], frozen: readonly InboxRow<T>[], finished?: string): readonly InboxRow<T>[] {
  const remaining = new Map(current.map(row => [row.session.id, row]));
  const visible: InboxRow<T>[] = [];
  const settled = (section: TaskInboxSection) => section === "snoozed" || section === "archived";
  const moved = new Set<string>();
  for (const previous of frozen) {
    const next = remaining.get(previous.session.id);
    if (next === undefined) continue;
    if (previous.section !== next.section && (settled(previous.section) || settled(next.section) || next.session.id === finished)) {
      moved.add(next.session.id);
      continue;
    }
    visible.push({ ...next, section: previous.section });
    remaining.delete(next.session.id);
  }
  for (const row of remaining.values()) if (settled(row.section) || moved.has(row.session.id)) visible.push(row);
  return visible;
}

export function TaskSnoozeDialog({ session, t, locale, onClose, onChoose }: {
  readonly session: Pick<SessionView, "name">;
  readonly t: Translator;
  readonly locale: string;
  readonly onClose: () => void;
  readonly onChoose: (choice: TaskSnoozeChoice) => void;
}): JSX.Element {
  const [custom, setCustom] = useState("");
  const now = Date.now();
  const deadline = parseLocalTaskSnoozeTime(custom, now);
  const clock = new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" });
  return <Modal open title={t("inbox.snooze")} description={session.name} onClose={onClose} closeLabel={t("common.close")} showClose size="small">
    <div className="task-snooze-choices">
      {taskSnoozeChoices(now).map(({ id, until }) => <Button key={id} onClick={() => onChoose(until)}>
        <span>{t(`inbox.choice.${id}`)}</span><small>{clock.format(until)}</small>
      </Button>)}
      <Button onClick={() => onChoose("indefinitely")}>{t("inbox.indefinitely")}</Button>
    </div>
    <form className="task-snooze-custom" onSubmit={event => { event.preventDefault(); if (deadline !== undefined) onChoose(deadline); }}>
      <label className="field"><span>{t("inbox.custom")}</span>
        <input type="datetime-local" value={custom} onChange={event => setCustom(event.target.value)} />
      </label>
      <Button type="submit" disabled={deadline === undefined}>{t("common.confirm")}</Button>
    </form>
  </Modal>;
}

import { useEffect, useRef, useState, type JSX } from "react";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtraDirectoryAccess as Access, parseProjectIcon, parseProjectRepository, ProjectCreationDraftSchema, projectDirectoryLabel, ProjectDirectorySpecSchema,
  type GetProjectCreationReviewResponse, type ProjectCreationDraft, type ProjectDirectorySpec } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { extraDirectoryAccessChoices } from "../extra-directory-access.js";
import type { AppSnapshot } from "../model.js";
import { forgetProjectCreation, projectCreationOwner, rememberProjectCreation } from "../project-creation-receipts.js";
import { randomUuid } from "../web-crypto.js";
import { ProjectIconField } from "./ProjectIconField.js";
import { ProjectImports } from "./ProjectImports.js";
import { Button, CheckboxControl, SelectControl } from "./ui.js";
import type { Translator } from "./types.js";

export type BrowseProjectFolder = (path: string, onPick: (path: string) => void) => void;
export function ProjectDirectoryFields({ directories, modes, disabled, browse, onChange, t, localPicker = false, originals, ssh }: {
  directories: readonly ProjectDirectorySpec[];
  modes: readonly Access[];
  disabled: boolean;
  browse: BrowseProjectFolder;
  onChange(next: ProjectDirectorySpec[]): void;
  t: Translator;
  localPicker?: boolean;
  originals?: ReadonlySet<ProjectDirectorySpec>;
  ssh?: boolean;
}) {
  const change = (index: number, patch: Partial<ProjectDirectorySpec>) => {
    onChange(directories.map((item, i) => index === i ? { ...item, ...patch } : item));
  };
  const move = (index: number, delta: number) => {
    const next = [...directories];
    next.splice(index + delta, 0, ...next.splice(index, 1));
    onChange(next);
  };
  if (!modes.length && !directories.length) return null;
  return <section className="settings-form__wide project-creation__directories" aria-label={t("projects.extraDirectories")}>
    <strong>{t("projects.extraDirectories")}</strong>
    {directories.map(({ serverPath, access }, index) => {
      const locked = originals?.has(directories[index]!) === true;
      return <div key={index} className="project-creation__directory">
        <div className="project-editor__path">
          {locked ? <bdi dir="ltr">{serverPath}</bdi> : <>
            <input aria-label={t(ssh ? "projectCreation.sshPath" : "projects.serverPath") + " " + (index + 1)} value={serverPath} disabled={disabled}
              maxLength={4096} onChange={event => change(index, { serverPath: event.target.value })} />
            <Button disabled={disabled} onClick={() => browse(serverPath, next => change(index, { serverPath: next }))}>
              {t(ssh ? "projectCreation.browseSsh" : localPicker ? "projects.browseLocal" : "projects.browseService")}</Button></>}
        </div>
        <div className="project-creation__tools">
          {modes.length <= 1 || originals ? <span>{t(access === Access.READ_ONLY ? "projects.readOnly" : "projects.readWrite")}</span>
            : <SelectControl aria-label={t("projects.access") + " " + (index + 1)} value={String(access)} disabled={disabled}
              onChange={event => change(index, { access: Number(event.target.value) })}>
              {modes.map(mode => <option key={mode} value={String(mode)}>{t(mode === Access.READ_ONLY ? "projects.readOnly" : "projects.readWrite")}</option>)}
            </SelectControl>}
          {directories.length > 1 && <>
            <Button disabled={disabled || !index} onClick={() => move(index, -1)}>{t("projectCreation.moveUp")}</Button>
            <Button disabled={disabled || index === directories.length - 1} onClick={() => move(index, 1)}>{t("projectCreation.moveDown")}</Button>
          </>}
          <Button tone="ghost" disabled={disabled} onClick={() => onChange(directories.filter((_, i) => i !== index))}>{t("common.remove")}</Button>
        </div>
      </div>;
    })}
    {!!modes.length && directories.length < 10 && <Button disabled={disabled} onClick={() => onChange([...directories,
      create(ProjectDirectorySpecSchema, { access: modes.includes(Access.READ_WRITE) ? Access.READ_WRITE : modes[0] })])}>{t("projects.addDirectory")}</Button>}
  </section>;
}

type Source = "existing" | "blank" | "repo";
interface Props {
  initial: ProjectCreationDraft;
  controller: AppController;
  snapshot: AppSnapshot;
  t: Translator;
  picking: boolean;
  pickerError?: string;
  localPicker: boolean;
  browse: BrowseProjectFolder;
  onBack(): void;
  onCreated(id: string): void;
  onClose(): void;
}

export function ProjectCreationForm({ initial, controller, snapshot, t, picking, pickerError, localPicker,
  browse, onBack, onCreated, onClose }: Props): JSX.Element {
  const [owner] = useState(() => projectCreationOwner(controller));
  const [input, setInput] = useState(initial);
  const [typed, setTyped] = useState({ server: false, parent: false });
  const [source, setSource] = useState<Source>(() => initial.repositoryUrl ? "repo" : initial.serverPath ? "existing" : "blank");
  const [exact, setExact] = useState(!!initial.serverPath);
  const [review, setReview] = useState<GetProjectCreationReviewResponse>();
  const [approve, setApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [stored, setStored] = useState(true);
  const attempt = useRef<AbortController | undefined>(undefined);
  const current = useRef(controller);
  current.current = controller;
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  useEffect(() => { if (review || pending) heading.current?.focus(); }, [review, pending]);
  const active = () => owner && projectCreationOwner(current.current)?.key === owner.key;
  if (!owner || !active()) return <div role="alert">{t("projectCreation.owner")} <Button onClick={onClose}>{t("common.close")}</Button></div>;
  const backend = snapshot.backends.find(row => row.id === input.backendId);
  const modes: Access[] = extraDirectoryAccessChoices(backend).map(mode => mode === "readOnly" ? Access.READ_ONLY : Access.READ_WRITE);
  const selected = source === "existing" || source === "repo" && exact;
  const serverPath = typed.server ? input.serverPath.trim() : input.serverPath;
  const parentPath = typed.parent ? input.parentPath.trim() : input.parentPath;
  const address = source === "repo" ? parseProjectRepository(input.repositoryUrl) : undefined;
  const draft = create(ProjectCreationDraftSchema, { ...input, displayName: input.displayName.trim(),
    parentPath: selected ? "" : parentPath, serverPath: selected ? serverPath : "",
    repositoryUrl: address?.url ?? "", shallow: !!address && input.shallow });
  const locked = busy || picking;
  const valid = !locked && !imageBusy && !!backend && (source !== "repo" || !!address)
    && (!selected || !!draft.serverPath) && (!draft.projectIcon || parseProjectIcon(draft.projectIcon) !== undefined)
    && draft.directories.every(item => !!item.serverPath && modes.includes(item.access));
  const change = (patch: Partial<ProjectCreationDraft>) => {
    setInput(previous => ({ ...previous, ...patch }));
    setError(undefined);
    setReview(undefined);
    setApprove(false);
  };
  const retry = (next: ProjectCreationDraft) => {
    setPending(undefined);
    setSource("repo");
    setExact(!!next.serverPath);
    setTyped({ server: false, parent: false });
    change(next);
  };
  const submit = async () => {
    if (!active() || !valid || pending || review && draft.directories.length && !approve || attempt.current) return;
    const task = new AbortController();
    attempt.current = task;
    const owns = () => !task.signal.aborted && attempt.current === task && active();
    setBusy(true);
    setError(undefined);
    try {
      const port = current.current.projectCreation?.(task.signal);
      if (!port || port.connectionId !== owner.id) throw new Error();
      if (!review) {
        const response = await port.review(draft, task.signal);
        if (owns()) setReview(response);
        return;
      }
      const id = randomUuid();
      setStored(rememberProjectCreation(owner.profile, id));
      setPending(id);
      const result = await port.submit(id, draft, review, task.signal);
      if (!owns()) return;
      if (result.state === "created") {
        await current.current.refresh();
        if (!owns()) return;
        forgetProjectCreation(owner.profile, id);
        onCreated(result.targetId);
      } else if (result.state === "failed" && result.code === "REVIEW_REQUIRED") {
        forgetProjectCreation(owner.profile, id);
        setPending(undefined);
        setReview(undefined);
        setApprove(false);
        setError(t("projectCreation.changed"));
      }
    } catch (cause) {
      if (owns()) setError(t(ConnectError.from(cause).code === Code.FailedPrecondition ? "projectCreation.changed" : "projectCreation.unavailable"));
    } finally {
      if (owns()) { attempt.current = undefined; setBusy(false); }
    }
  };
  if (pending) return <div ref={heading} tabIndex={-1} className="settings-form">
    {!stored && <p role="alert">{t("projectCreation.notSaved")}</p>}
    {busy ? <p role="status">{t("projectCreation.pending")}</p> :
      <ProjectImports operationId={pending} controller={controller} t={t} onDismiss={onClose} onCreated={onCreated} onRetry={retry} />}
    <div className="modal__actions"><Button onClick={onClose}>{t("projectCreation.hide")}</Button></div>
  </div>;
  const path = selected ? input.serverPath : input.parentPath;
  const choose = (value: string, fromKeyboard = false) => {
    setTyped(previous => ({ ...previous, [selected ? "server" : "parent"]: fromKeyboard }));
    change(selected ? { serverPath: value } : { parentPath: value });
  };
  return <form className="settings-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {review ? <div ref={heading} tabIndex={-1} className="project-creation__review">
      <strong>{review.displayName}</strong>
      <span>{backend?.name}</span>
      {review.repositoryUrl && <>
        <span>{t("projectCreation.repository")}</span><bdi dir="ltr">{review.repositoryUrl}</bdi>
        {draft.shallow && <span>{t("projectCreation.shallow")}</span>}
        <small>{t("projectCreation.credentials")}</small>
      </>}
      <span>{t("projectCreation.destination")}</span>
      {review.requestedPath !== review.serverPath && <small>{t("projectCreation.collision")}</small>}
      <bdi dir="ltr">{projectDirectoryLabel(review.serverPath)}</bdi>
      {draft.projectNotificationsMuted && <span>{t("projects.mute")}</span>}
      {draft.directories.length > 0 && <>
        <strong>{t("projectCreation.checkDirs")}</strong>
        <ol>{draft.directories.map((item, index) => <li key={index}>
          {t(item.access === Access.READ_ONLY ? "projects.readOnly" : "projects.readWrite")} · <bdi dir="ltr">{item.serverPath}</bdi>
        </li>)}</ol>
        <label className="check-row"><CheckboxControl checked={approve} disabled={busy}
          onChange={event => setApprove(event.target.checked)} /><span>{t("projectCreation.permission")}</span></label>
      </>}
      <small>{t("projectCreation.trust")}</small>
    </div> : <div className="settings-form__grid">
      <label className="field"><span>{t("projectCreation.source")}</span>
        <SelectControl aria-label={t("projectCreation.source")} value={source} disabled={locked || !!input.replaceImportOperationId} onChange={event => {
          const value = event.target.value as Source;
          setSource(value);
          setExact(value === "existing");
          change({});
        }}>
          <option value="blank">{t("projectCreation.blank")}</option>
          <option value="repo">{t("projectCreation.repo")}</option>
          <option value="existing">{t("projectCreation.existing")}</option>
        </SelectControl>
      </label>
      <label className="field"><span>{t("controls.backend")}</span>
        <SelectControl aria-label={t("controls.backend")} disabled={locked} value={input.backendId} onChange={event => change({ backendId: event.target.value })}>
          {snapshot.backends.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </SelectControl>
      </label>
      {source === "repo" && <>
        <label className="field settings-form__wide"><span>{t("projectCreation.repository")}</span>
          <input aria-label={t("projectCreation.repository")} required autoComplete="off" autoCapitalize="off" spellCheck={false} dir="ltr" maxLength={4096}
            readOnly={!!input.replaceImportOperationId} disabled={locked} value={input.repositoryUrl}
            onChange={event => change({ repositoryUrl: event.target.value })} placeholder="https://github.com/owner/repository" />
          <small>{t("projectCreation.repositoryHint")}</small>
        </label>
        <label className="check-row settings-form__wide"><CheckboxControl disabled={locked} checked={input.shallow}
          onChange={event => change({ shallow: event.target.checked })} /><span><strong>{t("projectCreation.shallow")}</strong>
            <small>{t("projectCreation.shallowHint")}</small></span></label>
        <label className="check-row settings-form__wide"><CheckboxControl disabled={locked} checked={exact}
          onChange={event => { setExact(event.target.checked); change({}); }} /><span>{t("projectCreation.exact")}</span></label>
      </>}
      <div className="field settings-form__wide">
        <label htmlFor="project-creation-directory">{t(selected ? "projectCreation.destination" : "projectCreation.chooseParent")}</label>
        <div className="project-editor__path">
          <input id="project-creation-directory" required={selected} maxLength={4096} value={path} disabled={locked} dir="ltr"
            placeholder={t(selected ? "projects.serverPathPlaceholder" : "projectCreation.automatic")} onChange={event => choose(event.target.value, true)} />
          <Button disabled={locked} onClick={() => browse(selected ? serverPath : parentPath, choose)}>{t(localPicker ? "projects.browseLocal" : "projects.browseService")}</Button>
        </div>
      </div>
      <label className="field settings-form__wide"><span>{t("projects.name")}</span>
        <input aria-label={t("projects.name")} value={input.displayName} maxLength={80} disabled={locked} placeholder={address?.name || t("projectCreation.nameHint")}
          onChange={event => change({ displayName: event.target.value })} />
      </label>
      <ProjectIconField name={draft.displayName || address?.name || ""} t={t} disabled={locked} value={input.projectIcon}
        onBusy={setImageBusy} onChange={projectIcon => change({ projectIcon })} />
      <label className="check-row settings-form__wide"><CheckboxControl checked={input.projectNotificationsMuted} disabled={locked}
        onChange={event => change({ projectNotificationsMuted: event.target.checked })} />
        <span><strong>{t("projects.mute")}</strong><small>{t("projects.muteBody")}</small></span></label>
      <ProjectDirectoryFields directories={input.directories} modes={modes} t={t} browse={browse} localPicker={localPicker}
        disabled={locked} onChange={directories => change({ directories })} />
    </div>}
    {(error || pickerError) && <p role="alert" className="project-card__error">{error || pickerError}</p>}
    <div className="modal__actions">
      <Button disabled={locked} onClick={() => review ? change({}) : onBack()}>{t("common.back")}</Button>
      <Button type="submit" tone="primary" disabled={!valid || !!review && draft.directories.length > 0 && !approve}>
        {t(busy ? "projectCreation.reviewing" : !review ? "projectCreation.check" : address ? "projectCreation.clone" : "projectCreation.confirm")}
      </Button>
    </div>
  </form>;
}

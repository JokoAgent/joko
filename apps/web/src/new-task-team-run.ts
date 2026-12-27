import type { AppController } from "./controller.js";
import type { CollaborationGoalTreeView, TimelineItemView } from "./model.js";
import { checkedMember, invalidTeam, type NewTaskTeamDraft, type TeamMember, type TeamProgress, type TeamRun } from "./new-task-team.js";
import { randomUuid } from "./web-crypto.js";

const normalized = (s: string) => s.normalize().replace(/\r\n?/gu, "\n").trim();

export function stageTeamRun(sessionId: string, generation: bigint, targetId: string, team: NewTaskTeamDraft, input: string): TeamRun {
  const objective = normalized(input);
  if (!objective || objective.length > 32_000) throw new Error("The Lead needs a message of up to 32,000 characters.");
  return { kind: "run", revision: 1, sessionId, generation: generation.toString(), targetId, goalOperationId: randomUuid(),
    title: [...objective.replace(/\s+/gu, " ")].slice(0, 100).join("").trim(), objective,
    members: team.members.map(form => ({ form, createId: randomUuid(), assignmentId: randomUuid() })) };
}

/** A recovered run can observe the original accepted Lead message. It never
 * resends that message or treats an assistant, guest or peer input as consent. */
export function hasTeamLeadInput(messages: readonly TimelineItemView[] | undefined, run: TeamRun, verified?: TeamRun): boolean {
  return !!messages?.some(item => item.kind === "user" && item.userInputAccepted
    && !item.sharedTaskAuthor && !item.pairedTaskMessageSource && !item.failedInput && item.inputOperationId
    && (run.leadInput ? verified === run && item.inputOperationId === run.leadInput.operationId : item.localUserInput)
    && item.sourceSessionGeneration?.toString() === run.generation && normalized(item.text ?? "") === run.objective);
}

export async function verifyTeamLeadInput(controller: AppController, run: TeamRun, signal: AbortSignal) {
  const { state } = controller;
  const lead = state.snapshot?.sessions.find(item => item.id === run.sessionId);
  if (!run.leadInput || run.accepted || !controller.readTeamLeadInput || !state.activeProfile || state.connectionState !== "connected"
    || state.sessionAccess || state.taskSource?.kind === "joined" || !lead || lead.archived || lead.targetId !== run.targetId
    || lead.generation.toString() !== run.generation) return false;
  signal.throwIfAborted();
  const confirmed = await controller.readTeamLeadInput({ ...run.leadInput, sessionId: run.sessionId, generation: lead.generation }, signal);
  signal.throwIfAborted();
  return confirmed;
}

type ReadController = () => AppController;
export function editableTeamMember(row: TeamProgress) {
  return !row.workerId && !row.workerRevision && !row.workerGeneration && !row.assignmentStarted && !row.sent
    && (!row.expectedGoalRevision || !row.form.computer || !!row.rejectedWorkerId);
}

/** Revisions of unopened members never dispatch work. A lost local request
 * keeps its original operation ID and namespace even after a missing read.
 * Only a confirmed rejected, released peer reservation gets a new ID. */
export async function reviseTeamMember(read: ReadController, run: TeamRun, form: TeamMember, signal: AbortSignal) {
  const owner = read(), storage = owner.taskTeams;
  const row = run.members.find(item => item.form.id === form.id);
  if (!storage || !row || !editableTeamMember(row) || !form.review || !form.label.trim() || !form.role.trim()
    || run.members.some(item => item !== row && normalized(item.form.label).toLowerCase() === normalized(form.label).toLowerCase())) throw invalidTeam(owner);
  const current = () => {
    signal.throwIfAborted();
    const api = read(), state = api.state, lead = state.snapshot?.sessions.find(item => item.id === run.sessionId);
    if (!lead || lead.archived || lead.targetId !== run.targetId || lead.generation.toString() !== run.generation
      || state.connectionState !== "connected" || state.sessionAccess || state.taskSource?.kind === "joined"
      || !state.activeProfile || state.activeProfile.id !== owner.state.activeProfile?.id
      || state.activeProfile.serverId !== owner.state.activeProfile.serverId || state.activeProfile.deviceId !== owner.state.activeProfile.deviceId
      || state.connectionGeneration !== owner.state.connectionGeneration) throw invalidTeam(owner);
    return api;
  };
  await checkedMember(current(), run.targetId, form, signal);
  if (row.expectedGoalRevision) {
    if (!run.goalId) throw invalidTeam(owner);
    const tree = await current().getCollaborationGoal(run.goalId, run.sessionId, signal);
    if (tree.goal.id !== run.goalId || tree.goal.leadSessionId !== run.sessionId || tree.goal.status !== "active"
      || tree.goal.sessionGeneration.toString() !== run.generation || tree.goal.targetId !== run.targetId) throw invalidTeam(owner);
    if (row.form.computer) {
      if (!row.rejectedWorkerId || !tree.pairedWorkers?.some(worker => worker.id === row.rejectedWorkerId && worker.openingRejected
        && worker.state === "released" && !worker.lastQueueItemId && worker.deviceId === row.form.computer?.device.targetDeviceId)) throw invalidTeam(owner);
    } else if (form.computer || await current().readTeamOperation?.(row.createId, signal) !== "missing") {
      throw invalidTeam(owner);
    }
  }
  current();
  const localOnly = row.localOnly || !!row.expectedGoalRevision && !row.form.computer;
  if (localOnly && form.computer) throw invalidTeam(owner);
  const replacement: TeamProgress = { form, createId: row.rejectedWorkerId ? randomUuid() : row.createId, assignmentId: row.assignmentId,
    ...(localOnly && { localOnly: true }) };
  await storage.save({ ...run, revision: run.revision + 1, members: run.members.map(item => item === row ? replacement : item) });
}

export async function continueTaskTeam(read: ReadController, initial: TeamRun, signal: AbortSignal, accepted = false) {
  let run = initial;
  const source = read(), storage = source.taskTeams;
  if (!storage) throw invalidTeam(source);
  const current = () => {
    signal.throwIfAborted();
    const controller = read(), { state } = controller;
    const lead = state.snapshot?.sessions.find(session => session.id === run.sessionId);
    if (!state.activeProfile || state.activeProfile.id !== source.state.activeProfile?.id
      || state.activeProfile.serverId !== source.state.activeProfile.serverId
      || state.activeProfile.deviceId !== source.state.activeProfile.deviceId
      || state.connectionGeneration !== source.state.connectionGeneration || state.connectionState !== "connected"
      || state.sessionAccess || state.taskSource?.kind === "joined"
      || lead && (lead.archived || lead.generation.toString() !== run.generation || lead.targetId !== run.targetId)) throw invalidTeam(source);
    return controller;
  };
  const save = async (patch: Partial<TeamRun>) => {
    current();
    const next = { ...run, ...patch, revision: run.revision + 1 };
    await storage.save(next);
    run = next;
    current();
  };
  const remember = async (row: TeamProgress, fields: Partial<TeamProgress>) => {
    const next = { ...row, ...fields };
    await save({ members: run.members.map(item => item.form.id === row.form.id ? next : item) });
    return next;
  };
  const checkOperation = async (operationId: string) => {
    const api = current();
    if (!api.readTeamOperation) throw invalidTeam(api);
    const status = await api.readTeamOperation(operationId, signal);
    current();
    return status;
  };
  if (accepted && !run.accepted) await save({ accepted: true });
  let tree: CollaborationGoalTreeView;
  if (run.goalId) {
    tree = await current().getCollaborationGoal(run.goalId, run.sessionId, signal);
  } else {
    if (run.goalStarted) await checkOperation(run.goalOperationId);
    else await save({ goalStarted: true });
    tree = await current().createCollaborationGoal(run.sessionId, BigInt(run.generation), run.title, run.objective,
      undefined, signal, undefined, run.goalOperationId);
    if (tree.goal.leadSessionId !== run.sessionId || String(tree.goal.sessionGeneration) !== run.generation) throw invalidTeam(source);
    await save({ goalId: tree.goal.id });
  }
  const checkGoal = () => {
    current();
    if (tree.goal.id !== run.goalId || tree.goal.leadSessionId !== run.sessionId || tree.goal.status !== "active"
      || tree.goal.targetId !== run.targetId || tree.goal.sessionGeneration.toString() !== run.generation) throw invalidTeam(source);
  };
  checkGoal();
  for (const original of run.members) {
    let row = original;
    if (row.workerId) continue;
    if (row.rejectedWorkerId) throw invalidTeam(source);
    const selected = await checkedMember(current(), run.targetId, row.form, signal);
    const reconcile = row.expectedGoalRevision !== undefined;
    if (!reconcile) row = await remember(row, { expectedGoalRevision: tree.goal.revision.toString() });
    const goal = { ...tree.goal, revision: BigInt(row.expectedGoalRevision!) };
    if (selected.kind === "paired") {
      const api = current();
      if (!api.managePairedWorker) throw invalidTeam(source);
      tree = await api.managePairedWorker(goal, row.createId, selected.action, signal, reconcile);
    } else {
      if (reconcile) await checkOperation(row.createId);
      tree = await current().createCollaborationWorker(goal, selected.draft, signal, row.createId);
    }
    checkGoal();
    const workerId = tree.admittedWorkerId;
    if (selected.kind === "paired" && workerId && tree.pairedWorkers?.some(worker => worker.id === workerId && worker.openingRejected
      && worker.state === "released" && !worker.lastQueueItemId && worker.deviceId === selected.action.device.targetDeviceId)) {
      await remember(row, { rejectedWorkerId: workerId });
      throw invalidTeam(source);
    }
    const worker = selected.kind === "paired" ? tree.pairedWorkers?.find(worker => worker.id === workerId && worker.state === "ready"
      && !worker.openingRejected && worker.deviceId === selected.action.device.targetDeviceId)
      : tree.workers.find(worker => worker.id === workerId && worker.status === "idle" && worker.sessionGeneration !== undefined);
    if (!workerId || !worker?.sessionId) throw invalidTeam(source);
    await remember(row, { workerId, workerRevision: String(worker.revision),
      ...("sessionGeneration" in worker && { workerGeneration: String(worker.sessionGeneration) }) });
  }
  if (!run.accepted) return run;
  for (const original of run.members) {
    let row = original;
    const message = normalized(row.form.assignment);
    if (!message || row.sent) continue;
    const selection = await checkedMember(current(), run.targetId, row.form, signal);
    const reconcile = !!row.assignmentStarted;
    const approvedRevision = BigInt(row.workerRevision!);
    if (selection.kind === "paired") {
      const worker = tree.pairedWorkers?.find(item => item.id === row.workerId);
      if (!worker || worker.deviceId !== selection.action.device.targetDeviceId || !reconcile &&
        (worker.revision !== approvedRevision || worker.state !== "ready" || worker.executionDeviceReachable === false)) throw invalidTeam(source);
      if (!reconcile) row = await remember(row, { assignmentStarted: true });
      const api = current();
      if (!api.managePairedWorker) throw invalidTeam(source);
      tree = await api.managePairedWorker(tree.goal, row.assignmentId, {
        kind: "send", worker: { ...worker, revision: approvedRevision }, message
      }, signal, reconcile);
      if (!reconcile && !tree.pairedWorkers?.some(item => item.id === worker.id && item.lastQueueItemId
        && item.lastQueueItemId !== worker.lastQueueItemId && item.state === "ready")) throw invalidTeam(source);
    } else {
      const worker = tree.workers.find(item => item.id === row.workerId);
      if (!worker || !row.workerGeneration || worker.sessionGeneration?.toString() !== row.workerGeneration) throw invalidTeam(source);
      const prior = reconcile ? await checkOperation(row.assignmentId) : "missing";
      if (prior === "missing") {
        if (worker.revision !== approvedRevision || worker.status !== "idle"
          || tree.queue.some(entry => entry.dispatch.operationId === row.assignmentId)) throw invalidTeam(source);
        if (!reconcile) row = await remember(row, { assignmentStarted: true });
        tree = await current().sendCollaborationWorkerMessage(tree.goal, worker, message, signal, row.assignmentId);
      }
      // The queue and the operation are committed together. An operation by
      // itself cannot identify the original Worker, and never warrants a resend.
      if (!tree.queue.some(entry => entry.dispatch.operationId === row.assignmentId && entry.dispatch.workerId === row.workerId
        && entry.dispatch.queueItemId && entry.dispatch.message === message && entry.dispatch.status === "queued")) throw invalidTeam(source);
    }
    checkGoal();
    await remember(row, { sent: true });
  }
  await storage.remove(run);
  return run;
}

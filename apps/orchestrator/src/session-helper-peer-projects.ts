import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  TaskControlPeerArtworkPromptSchema, TaskControlPeerArtworkSchema, TaskControlPeerProjectActionSchema,
  TaskControlPeerProjectProfileSchema, type TaskControlPeerProjectAction
} from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord } from "@joko/store";
import { historyScopeDigest, PeerHistoryAuthority } from "./history-operation-authority.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { resolveProjectArtwork } from "./project-artwork.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import { receivePeerProjectEdit, sendPeerProjectEdit } from "./session-helper-peer-project-edits.js";
import { receivePeerRegistration, sendPeerRegistration } from "./session-helper-peer-project-registration.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { HelperProjectServices } from "./session-helper-project-changes.js";
import { captureProjectProfile, readProjectProfile } from "./session-helper-project-profile.js";
import { projectAddress } from "./session-helper-projects.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin, type TaskChangeResult } from "./task-control-peer.js";
import { readPeerArtwork, validProjectResult } from "./task-control-projects.js";

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Review the original computer and its current project again.");
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The original task owner must approve this project access.");
const unknown = () => new TaskControlError("REMOTE_RESULT_UNKNOWN");
const artwork = peerReviews<{ services: HelperProjectServices; online: boolean; approved: string[] }>(stale);
class ReviewOrigin extends Error {
  constructor(readonly origin: string) { super("Review the public origin."); }
}

export async function receivePeerProject(services: HelperProjectServices, input: TaskControlPeerProjectAction,
  origin: PeerTaskOrigin, assertCurrent: () => void): Promise<TaskChangeResult> {
  const { route } = origin;
  if (!route) throw denied();
  const authority = new PeerHistoryAuthority(origin, input.ownerScope, () => { route.throwIfAborted(); assertCurrent(); });
  authority.assertCurrent();
  const { action, projectKey } = input;
  if (action.case === "registration") return receivePeerRegistration(services, action.value, authority, route, origin.signal);
  const project = captureProjectProfile(services, projectKey);
  if (action.case === "edit") return receivePeerProjectEdit(services, action.value, projectKey, project, authority, route, origin.signal);
  const { before, target, capture } = project;
  const check = () => {
    authority.assertCurrent();
    if (capture().stamp !== before.stamp) throw stale();
  };
  if (action.case === "readProfile") {
    const data = readProjectProfile(services, project, projectKey);
    check();
    return { case: "projectProfile", value: create(TaskControlPeerProjectProfileSchema, {
      settingsVersion: data.settings_version, ...(data.name && { name: data.name }), ...(data.icon && { icon: data.icon }),
      directories: data.directories.map(row => ({ path: row.path, writable: row.access === "write" })),
      directoriesSupported: data.directories_supported, notificationsMuted: data.notifications_muted
    }) };
  }
  if (!target.trusted || !services.workspaces) throw denied();
  const request = historyScopeDigest([authority.id, projectKey, before.stamp]);
  const prompt = (online: boolean, approved: string[], origin?: string): TaskChangeResult => {
    check();
    const token = artwork.remember(route, request, { services, online, approved });
    return { case: "artworkPrompt", value: create(TaskControlPeerArtworkPromptSchema, { token, ...(origin && { origin }) }) };
  };
  if (action.case === "prepareArtworkOnline") return prompt(action.value, []);
  if (action.case !== "confirmArtwork") throw stale();
  const proof = artwork.consume(route, request, action.value);
  if (proof.services !== services) throw stale();
  try {
    const icon = await resolveProjectArtwork({
      store: services.store, target: before.root, workspaces: services.workspaces, signal: origin.signal, assertCurrent: check,
      ...(proof.online && { allowPublic: async (url: string) => {
        check();
        if (!proof.approved.includes(url)) throw new ReviewOrigin(url);
        return true;
      } })
    });
    check();
    return { case: "artwork", value: create(TaskControlPeerArtworkSchema, icon.kind === "none"
      ? { source: { case: "none", value: true } }
      : { source: { case: icon.kind, value: icon.source }, png: Buffer.from(icon.image!.split(",")[1]!, "base64") }) };
  } catch (error) {
    if (!(error instanceof ReviewOrigin)) throw error;
    if (proof.approved.length >= 5 || services.redact(error.origin) !== error.origin) throw denied();
    return prompt(true, [...proof.approved, error.origin], error.origin);
  }
}

export async function sendPeerProject(services: HelperProjectServices, pending: Set<string>, capture: CaptureTaskControl | undefined,
  device: string, action: "get_project_info" | "get_project_icon" | "update_project_info" | "create_project", args: Readonly<Record<string, unknown>>,
  context: BridgeToolCallContext, owner: { connection: ConnectionRecord; assertCurrent: () => void; localOnly?: boolean },
  signal?: AbortSignal) {
  const { connection } = owner;
  const { store, approve, redact, revoke } = services;
  const input = context.inputQueueItem;
  const projectKey = action === "create_project" ? "" : args.project_key;
  const { path, hostId } = action === "create_project" ? { path: "", hostId: undefined } : projectAddress(projectKey, redact, true);
  if (!input || typeof projectKey !== "string" || containsRecognizedCredential(device) || redact(device) !== device
    || /[\p{C}\p{Zl}\p{Zp}]/u.test(device)) throw denied();
  const ownerScope = historyScopeDigest([connection.id, context.sessionId, String(context.generation),
    input.id, input.runId ?? "", input.attemptId ?? "", device]);
  const controller = new AbortController();
  const detach = revoke(connection.id, () => controller.abort());
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    owner.assertCurrent();
    const port = capture?.(connection, device).project;
    if (!port) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const check = () => { active.throwIfAborted(); owner.assertCurrent(); port.assertCurrent(); };
    const invoke = async (action: TaskControlPeerProjectAction["action"]) => {
      check();
      const request = create(TaskControlPeerProjectActionSchema, { projectKey, ownerScope, action });
      const result = await port.invoke(request, active);
      check();
      if (!validProjectResult(request, result)) throw unknown();
      return result;
    };
    if (action === "create_project") {
      if (owner.localOnly) throw denied();
      const monitor = setInterval(() => {
        try { check(); } catch { controller.abort(); }
      }, 1000);
      monitor.unref();
      try {
        return await sendPeerRegistration({ services, pending, device, args, context, ownerScope, connection, check, active, invoke });
      } finally { clearInterval(monitor); }
    }
    if (action === "update_project_info") {
      if (owner.localOnly) throw denied();
      return await sendPeerProjectEdit({ services, pending, device, args, context, ownerScope, connection, check, active, invoke }, path, hostId);
    }
    if (action === "get_project_info") {
      const result = await invoke({ case: "readProfile", value: true });
      if (result.case !== "projectProfile") throw unknown();
      const profile = result.value;
      return { project: { project_key: projectKey, device, main_directory: path, settings_version: profile.settingsVersion,
        name: profile.name ? redact(profile.name) : null, icon: profile.icon ?? null,
        directories: profile.directories.map(row => ({ path: redact(row.path), access: row.writable ? "write" : "read" })),
        directories_supported: profile.directoriesSupported, notifications_muted: profile.notificationsMuted } };
    }
    const zh = persistedLocale(store) === "zh-CN";
    const approved = new Set<string>();
    let result = await invoke({ case: "prepareArtworkOnline", value: !owner.localOnly });
    while (result.case === "artworkPrompt") {
      const { token, origin } = result.value;
      if (origin && (owner.localOnly || approved.has(origin) || approved.size >= 5 || origin !== redact(origin))) throw denied();
      const allowed = await approve({
        id: "helper-peer-project-icon-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation: context.generation,
        tool: action, assertCurrent: check,
        title: origin ? zh ? "允许配对电脑联网查找图标？" : "Let the paired computer look online for an icon?"
          : zh ? "读取配对电脑的项目图标？" : "Read the paired computer's project icon?",
        summary: [device, ...(hostId ? ["SSH   " + hostId] : []), path, ...(origin ? [origin] : []),
          zh ? "向当前任务返回来源和缩略图，保留原设置。" : "Return the source and thumbnail to this task. Keep the current settings."].join("\n")
      }, active);
      check();
      if (!allowed) throw denied();
      if (origin) approved.add(origin);
      result = await invoke({ case: "confirmArtwork", value: token });
    }
    if (result.case !== "artwork") throw unknown();
    const icon = readPeerArtwork(result.value, !owner.localOnly && !!approved.size);
    if (icon.kind === "none") return { icon: { kind: "none", source: "", candidate: false, image: null } };
    if (icon.kind === "website" && !approved.has(icon.source)
      || icon.kind === "github" && !approved.has("https://avatars.githubusercontent.com")) throw unknown();
    return { icon: { ...icon, source: redact(icon.source) } };
  } catch (error) {
    if (error instanceof TaskControlError) throw new SessionHelperError(error.code, error.message);
    throw error;
  } finally { detach(); }
}

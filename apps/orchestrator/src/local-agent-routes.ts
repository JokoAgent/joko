import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { LocalAgentModelRouteSchema } from "@joko/contracts";
import type { ProviderModel } from "@joko/core";
import type { ProviderGroupMember } from "@joko/store";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { HostedAgentHostError, type HostedAgentOpen, type HostedAgentPrincipal } from "./hosted-agent-host.js";
import { toProtoModelDescriptor } from "./proto-mapper.js";
import { providerGroupDefaultMember, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import type { ProviderGroupNativeCapture } from "./provider-group-hosted.js";

type Directory = Pick<ProviderGroupRuntime, "directory" | "store">;

function allowed(source: ProviderGroupDirectorySource, controller: string): boolean {
  if (!source.available || source.agentKind === ACP_ENGINE_KIND
    || source.kind === "device" && source.controllerDeviceId !== controller
    || source.kind === "share" && !source.received
    || source.kind !== "local" && !source.remotelyEnabled) return false;
  try { source.assertCurrent(); return true; } catch { return false; }
}

function matches(member: ProviderGroupMember, source: ProviderGroupDirectorySource): boolean {
  return member.key === source.key && member.kind === source.kind && member.backendId === source.backendId
    && member.nativeBackendId === source.nativeBackendId && member.nodeId === source.nodeId
    && member.providerId === source.providerId && member.received?.generation === source.received?.generation;
}

function routeId(principal: HostedAgentPrincipal, anchor: ProviderGroupDirectorySource, revision: bigint) {
  return createHash("sha256").update(JSON.stringify([principal.id, principal.localApplicationController,
    anchor.key, anchor.backendId, anchor.providerId, anchor.nativeBackendInstanceGeneration,
    anchor.received?.generation, anchor.remoteGroup, revision.toString()])).digest("hex");
}

function routes(runtime: Directory, principal: HostedAgentPrincipal, selection?: HostedAgentOpen) {
  principal.assertCurrent();
  const controller = principal.localApplicationController;
  if (!principal.localApplication || !controller || principal.trust !== "guest" || principal.providerGrant) throw denied();
  const sources = runtime.directory.sources();
  const active = new Map(sources.filter(row => allowed(row, controller)).map(row => [row.key, row]));
  return sources.flatMap(anchor => {
    if (selection && (anchor.backendId !== selection.backendId || anchor.providerId !== selection.providerId)) return [];
    const snapshot = runtime.store.snapshot(anchor);
    const grouped = anchor.kind === "local";
    if (grouped && (!snapshot.config || anchor.agentKind === ACP_ENGINE_KIND)) return [];
    const candidates = grouped ? snapshot.config!.members : [providerGroupDefaultMember(anchor)];
    const models = new Map<string, ProviderModel>();
    const eligible = new Map<string, ProviderGroupDirectorySource>();
    for (const member of candidates) {
      const source = active.get(member.key);
      if (member.paused || !source || !matches(member, source) || source.agentKind !== anchor.agentKind) continue;
      for (const model of source.models) {
        const modelId = grouped ? model.logicalId ?? model.modelId : model.modelId;
        if (selection && selection.modelId !== modelId || !runtime.directory.modelEnabled(source, model.modelId)
          || !runtime.directory.modelEnabled(anchor, modelId)) continue;
        if (!models.has(modelId)) models.set(modelId, { ...model, modelId, providerId: anchor.providerId });
        eligible.set(member.key, source);
      }
    }
    if (!models.size) return [];
    const id = routeId(principal, anchor, snapshot.revision);
    return [{ id, anchor, models, grouped, revision: snapshot.revision, eligible, candidates }];
  });
}

export function localApplicationRoutes(runtime: Directory, principal: HostedAgentPrincipal) {
  return routes(runtime, principal).map(({ id, anchor, models, grouped }) => create(LocalAgentModelRouteSchema, {
    routeId: id, backendId: anchor.backendId, providerId: anchor.providerId, sourceName: anchor.displayName,
    providerName: anchor.providerName, group: grouped || anchor.remoteGroup === true, adapterKind: anchor.agentKind,
    models: [...models.values()].map(model => toProtoModelDescriptor(anchor.backendId, model))
  }));
}

export function captureLocalApplicationRoute(runtime: Directory, principal: HostedAgentPrincipal, input: HostedAgentOpen) {
  if (!input.localApplicationTools || !input.localApplicationRoute || input.groupMember !== undefined
    || input.groupSwitch !== undefined || input.permissionMode !== "ask") throw denied();
  const route = routes(runtime, principal, input).find(candidate => candidate.id === input.localApplicationRoute);
  if (!route) throw denied();
  const model = route.models.get(input.modelId)!;
  if (input.fastMode === "ultrafast" ? !model.supportsUltrafastMode : input.fastMode && !model.supportsFastMode) throw denied();
  if (input.effort && !model.thinkingLevels.includes(input.effort)) throw denied();
  const { anchor, grouped, revision, eligible } = route;
  return {
    direct: grouped ? undefined : providerGroupDefaultMember(anchor),
    resolveGroup: !grouped && anchor.kind === "device" && anchor.remoteGroup === true,
    exclude: route.candidates.filter(member => !eligible.has(member.key)).map(member => member.key),
    assertCurrent(member?: ProviderGroupMember, modelId?: string) {
      principal.assertCurrent();
      if (runtime.store.snapshot(anchor).revision !== revision || !runtime.directory.modelEnabled(anchor, input.modelId)) throw denied();
      if (!member) return;
      const original = eligible.get(member.key);
      const live = runtime.directory.sourceForMember(member);
      if (!original || !live || !matches(member, live) || !matches(member, original)
        || original.nativeBackendInstanceGeneration !== live.nativeBackendInstanceGeneration || live.remoteGroup !== original.remoteGroup
        || !allowed(live, principal.localApplicationController!) || !modelId || !runtime.directory.modelEnabled(live, modelId)
        || !live.models.some(row => row.modelId === modelId && (grouped ? row.logicalId ?? row.modelId : row.modelId) === input.modelId)) throw denied();
      original.assertCurrent();
    }
  };
}

function denied() { return new HostedAgentHostError("ACCESS_DENIED"); }

// A received Provider uses its original guest credential for all callers.
// Keep application-selected identifiers out of that shared run namespace,
// including reverse polling, replies, artifacts and terminal cleanup.
export function isolateSharedApplicationRun(capture: ProviderGroupNativeCapture, principalId: string, runId: string): ProviderGroupNativeCapture {
  const scoped = (kind: string, id: string) => createHash("sha256").update(JSON.stringify(["application", principalId, kind, id])).digest("hex");
  const remote = scoped("run", runId);
  const check = (id: string) => { if (id !== runId) throw denied(); return remote; };
  const source = capture.client;
  return {
    assertCurrent: () => capture.assertCurrent(),
    close: (run, signal) => capture.close(check(run), signal),
    client: {
      open: async (input, signal) => {
        const result = await source.open({ ...input, runId: check(input.runId),
          sessionId: scoped("session", input.sessionId), targetId: scoped("target", input.targetId),
          nativeSessionId: scoped("native", input.nativeSessionId) }, signal);
        return { virtualRoot: result.virtualRoot };
      },
      call: (run, id, command, signal) => source.call(check(run), id, command, signal),
      poll: async (cursors, signal) => {
        const runs = await source.poll(cursors.map(cursor => ({ ...cursor, runId: check(cursor.runId) })), signal);
        return runs.map(row => {
          if (row.runId !== remote) throw denied();
          return { ...row, runId };
        });
      },
      reply: (run, id, value, signal) => source.reply(check(run), id, value, signal),
      readArtifact: (run, id, offset, maximum, signal) => source.readArtifact(check(run), id, offset, maximum, signal)
    }
  };
}

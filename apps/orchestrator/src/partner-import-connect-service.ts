import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { AgentImportError, getGrokBotExportPrompt, type AgentImportPreview, type AgentImportResult, type AgentImportSource } from "@joko/agent-import";
import type { PartnerImportManager, PartnerImportController } from "./partner-import-manager.js";
import { partnerPackageRoutineRhythm } from "./partner-package-types.js";

export function createPartnerImportConnectService(manager: PartnerImportManager | undefined,
  authenticate: (context: HandlerContext) => { readonly id: string }): ServiceImpl<typeof contract.PartnerImportService> {
  const owner = () => { if (!manager) throw new ConnectError("Partner import is unavailable.", Code.Unimplemented); return manager; };
  const scope = (context: HandlerContext, controllerId = "saved"): PartnerImportController => {
    const id = authenticate(context).id;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(controllerId)) throw new ConnectError("Invalid import controller.", Code.InvalidArgument);
    const value = { ownerKey: `${id}:${controllerId}`, connectionId: id, assertCurrent: () => {
      context.signal.throwIfAborted(); if (authenticate(context).id !== id) throw new ConnectError("Import owner changed.", Code.Canceled);
    } }; value.assertCurrent(); return value;
  };
  const invoke = async <T>(context: HandlerContext, controllerId: string | undefined, action: (scope: PartnerImportController) => T | Promise<T>): Promise<T> => {
    const controller = scope(context, controllerId);
    try { const result = await action(controller); controller.assertCurrent(); return result; }
    catch (error) {
      if (error instanceof ConnectError) throw error;
      const code = error instanceof AgentImportError ? error.code : "IMPORT_FAILED";
      throw new ConnectError(code, code === "INVALID_SELECTION" ? Code.InvalidArgument : code === "REQUEST_ALREADY_USED" ? Code.AlreadyExists : Code.FailedPrecondition);
    }
  };
  const result = (value: AgentImportResult) => toProtoImportResult(value, owner().entryNames(value.requestId));
  return {
    listPartnerPackages: (request, context) => invoke(context, undefined, async controller =>
      create(contract.ListPartnerPackagesResponseSchema, { entries: (await owner().packages(request.locale, controller)).map(entry =>
        create(contract.PartnerPackageEntrySchema, { packageId: entry.packageId, packageVersion: entry.packageVersion, packageHash: entry.packageHash,
          name: entry.name, description: entry.description, avatar: entry.avatar, bubble: entry.bubble,
          capabilities: entry.capabilities.map(capability => create(contract.PartnerPackageCapabilitySchema, capability)),
          skills: entry.skills.map(module => create(contract.PartnerPackageModuleSchema, module)),
          knowledge: entry.knowledge.map(module => create(contract.PartnerPackageModuleSchema, { name: module.title, description: module.summary })),
          remembers: entry.remembers, tools: entry.tools.map(tool => create(contract.PartnerPackageToolSchema, tool)),
          routines: entry.routines.map(module => {
            const rhythm = partnerPackageRoutineRhythm(module.cron, request.locale);
            return create(contract.PartnerPackageModuleSchema, { name: module.name + (rhythm ? ` · ${rhythm}` : ""), description: module.summary,
              optionalToolIds: [...module.optionalToolIds] });
          }),
          ...(entry.installation ? { installation: result(entry.installation) } : {}) })) })),
    invitePartnerPackage: (request, context) => invoke(context, request.controllerId, async controller =>
      create(contract.InvitePartnerPackageResponseSchema, { result: result(await owner().invitePackage(request, request.locale, controller)) })),
    listPartnerImportSources: (request, context) => invoke(context, request.controllerId, async controller =>
      create(contract.ListPartnerImportSourcesResponseSchema, {
        sources: (await owner().sources(controller, request.includeGrokBot)).map(toProtoImportSource),
        ...(request.includeGrokBot && request.grokBotExportLocale !== undefined
          ? { grokBotExportPrompt: getGrokBotExportPrompt(request.grokBotExportLocale) } : {}),
      })),
    registerGrokBotExport: (request, context) => invoke(context, request.controllerId, async controller =>
      create(contract.RegisterGrokBotExportResponseSchema, {
        uploadId: request.uploadId, nextOffset: request.offset + request.chunk.byteLength,
        sources: (await owner().registerGrokBotExport(request, controller)).map(toProtoImportSource),
      })),
    previewPartnerImport: (request, context) => invoke(context, request.controllerId, async controller =>
      create(contract.PreviewPartnerImportResponseSchema, { preview: toProtoImportPage(await owner().preview(request.sourceId, controller), 0) })),
    readPartnerImportPreview: (request, context) => invoke(context, request.controllerId, controller =>
      create(contract.ReadPartnerImportPreviewResponseSchema, { preview: toProtoImportPage(owner().readPreview(request.previewId, controller), request.offset) })),
    startPartnerImport: (request, context) => invoke(context, request.controllerId, async controller => {
      const value = request.selection; if (!value) throw new AgentImportError("INVALID_SELECTION");
      const avatar = contract.readPartnerAvatarInput(value.avatar);
      if (value.avatar && avatar === undefined) throw new AgentImportError("INVALID_SELECTION");
      return create(contract.StartPartnerImportResponseSchema, { result: result(await owner().start({ previewId: value.previewId, requestId: value.requestId,
        name: value.name, avatar, entryIds: value.entryIds,
        ...(value.entryRanges.length ? { entryRanges: value.entryRanges.map(range => [range.first, range.last] as const) } : {}),
        takeover: value.takeover, ...(value.takeoverBots ? { takeoverBots: true } : {}), deferSetup: value.deferSetup }, controller)) });
    }),
    getPartnerImportStatus: (request, context) => invoke(context, undefined, async controller => {
      const value = await owner().status(request.requestId, controller);
      return create(contract.GetPartnerImportStatusResponseSchema, { ...(value ? { result: result(value) } : {}) });
    }),
    retryPartnerImport: (request, context) => invoke(context, undefined, async controller =>
      create(contract.RetryPartnerImportResponseSchema, { result: result(await owner().retry(request.requestId, controller, request.resumeSetup)) })),
  };
}

function toProtoImportSource(value: AgentImportSource): contract.PartnerImportSource {
  const kinds = {
    hermes: contract.PartnerImportSourceKind.HERMES, openclaw: contract.PartnerImportSourceKind.OPENCLAW,
    package: contract.PartnerImportSourceKind.PACKAGE, "grok-bot": contract.PartnerImportSourceKind.GROK_BOT,
  } satisfies Record<AgentImportSource["kind"], contract.PartnerImportSourceKind>;
  return create(contract.PartnerImportSourceSchema, { id: value.id, name: value.name, kind: kinds[value.kind] });
}
function toProtoImportPage(value: AgentImportPreview, offset: number): contract.PartnerImportPreviewPage {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > value.entries.length) throw new AgentImportError("INVALID_SELECTION");
  const categories = { personality: contract.PartnerImportCategory.PERSONALITY, memory: contract.PartnerImportCategory.MEMORY,
    skills: contract.PartnerImportCategory.SKILLS, connections: contract.PartnerImportCategory.CONNECTIONS,
    automations: contract.PartnerImportCategory.AUTOMATIONS, bots: contract.PartnerImportCategory.BOTS };
  return create(contract.PartnerImportPreviewPageSchema, { id: value.id, source: toProtoImportSource(value.source), name: value.name,
    avatar: contract.protoPartnerAvatar(value.avatar), total: value.entries.length,
    entries: value.entries.slice(offset, offset + 20).map((entry, index) => create(contract.PartnerImportEntrySchema, { ...entry, index: index + offset,
      category: categories[entry.category], dependsOn: [...(entry.dependsOn ?? [])], exclusiveWith: [...(entry.exclusiveWith ?? [])], issues: [...(entry.issues ?? [])] })),
    ...(offset + 20 < value.entries.length ? { nextOffset: offset + 20 } : {}) });
}
export function toProtoImportResult(value: AgentImportResult, names: Readonly<Record<string, string>> = {}): contract.PartnerImportResult {
  const checks = { copied: contract.PartnerImportCheckStatus.COPIED, verified: contract.PartnerImportCheckStatus.VERIFIED,
    "needs-attention": contract.PartnerImportCheckStatus.NEEDS_ATTENTION, "taken-over": contract.PartnerImportCheckStatus.TAKEN_OVER, paused: contract.PartnerImportCheckStatus.PAUSED };
  return create(contract.PartnerImportResultSchema, { ...value,
    status: value.status === "complete" ? contract.PartnerImportStatus.COMPLETE : value.status === "running" ? contract.PartnerImportStatus.RUNNING : contract.PartnerImportStatus.NEEDS_ATTENTION,
    checks: value.checks.map(check => create(contract.PartnerImportCheckSchema, { ...check, status: checks[check.status], ...(names[check.entryId] ? { name: names[check.entryId] } : {}) })),
    savedEntryIds: [...value.savedEntryIds] });
}

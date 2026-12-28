import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { OperationalStore, ConnectionRecord } from "@joko/store";
import { PluginSettingError, type ExtensionHostSettings, type HostSettingSnapshot } from "./extension-host-settings.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import type { SessionHost } from "./session-host.js";
import { SessionHelperError } from "./session-helper-error.js";

const prefix = "plugins.";
export const pluginRead = z.strictObject({ section: z.string().regex(/^plugins\.[^\s\u0000-\u001f]{1,512}$/u) });
export const pluginReset = pluginRead.extend({ expectedRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/u) });
export const pluginUpdate = pluginReset.extend({ patch: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  z.union([z.boolean(), z.number(), z.string().max(32768)])) });

interface Services {
  readonly store: OperationalStore;
  readonly plugins?: ExtensionHostSettings;
  readonly approve: SessionHost["requestOwnerToolApproval"];
  readonly locale: () => string;
}
interface Owner {
  connection: ConnectionRecord;
  assertCurrent: () => void;
  canUpdate: boolean;
}

export function pluginSection(section: unknown): section is `plugins.${string}` {
  return typeof section === "string" && section.startsWith(prefix);
}

const invalid = () => new SessionHelperError("INVALID_ARGS", "Use the declared plugin fields, types and revision.");
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The owner did not approve this plugin change.");

function describe(entry: { extensionId: string; title: string }, canUpdate: boolean, zh: boolean) {
  return { section: prefix + entry.extensionId, title: entry.title, scope: "local_node",
    effect: zh ? "立即修改此电脑上已批准插件的设置。" : "Changes this approved plugin on this computer immediately.",
    canUpdate, canReset: canUpdate, requiresOwnerApproval: true };
}

export function pluginSections(services: Services, term: string | undefined, canUpdate: boolean) {
  return (services.plugins?.entries() ?? []).map(row => describe(row, canUpdate, services.locale() === "zh-CN"))
    .filter(row => !term || [row.section, row.title].join(" ").toLowerCase().includes(term));
}

function response(snapshot: HostSettingSnapshot, canUpdate: boolean, zh: boolean) {
  const { fields, revision, value, defaults, overrides } = snapshot;
  const properties = Object.fromEntries(fields.map(field => [field.id, {
    type: field.type, title: field.title, ...(field.description && { description: field.description }),
    ...(field.min !== undefined && { minimum: field.min }), ...(field.max !== undefined && { maximum: field.max }),
    ...(field.type === "string" && { maxLength: field.maxLength ?? 32768 }),
    ...(field.options && { enum: field.options.map(option => option.value) })
  }]));
  return { ...describe(snapshot, canUpdate, zh), revision, value, defaults, overrides,
    customizedKeys: fields.filter(field => Object.hasOwn(overrides, field.id)).map(field => field.id),
    patchSchema: { type: "object", properties, additionalProperties: false } };
}

export async function callPluginSettings(services: Services, owner: Owner, context: BridgeToolCallContext,
  name: string, args: Readonly<Record<string, unknown>>, id?: string, signal?: AbortSignal) {
  const { plugins, store } = services, { connection, assertCurrent } = owner;
  if (!plugins) throw new SessionHelperError("HOST_NOT_READY", "Plugin settings are unavailable.");
  const zh = services.locale() === "zh-CN";
  try {
    if (name === "get_app_settings") {
      const parsed = pluginRead.safeParse(args);
      if (!parsed.success) throw invalid();
      plugins.refresh();
      assertCurrent();
      return response(plugins.read(parsed.data.section.slice(prefix.length)), owner.canUpdate, zh);
    }
    const input = context.inputQueueItem;
    if (!id || !owner.canUpdate || !input) throw denied();
    const parsed = name === "reset_app_settings" ? pluginReset.safeParse(args)
      : name === "update_app_settings" ? pluginUpdate.safeParse(args) : undefined;
    if (!parsed?.success) throw invalid();
    const change = parsed.data;
    const patch = "patch" in change ? pluginUpdate.parse(change).patch : undefined;
    const plugin = change.section.slice(prefix.length);
    const operation = { id, kind: name, body: { change, effectIdentity: context.effectIdentity, sessionId: context.sessionId,
      targetId: context.targetId, generation: context.generation, inputId: input.id, runId: input.runId, attemptId: input.attemptId } };
    let approved = false;
    if (!store.findOperation(id)) {
      plugins.refresh();
      const { snapshot, proposed } = plugins.plan(plugin, change.expectedRevision, patch);
      assertCurrent();
      approved = await services.approve({
        id: "helper-settings-permission-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation: context.generation,
        tool: name, risk: "high", assertCurrent,
        title: patch ? (zh ? "修改这台电脑的插件设置？" : "Change plugin settings on this computer?")
          : (zh ? "恢复此插件的默认设置？" : "Restore this plugin's defaults?"),
        summary: [snapshot.title, change.section, (zh ? "当前值 " : "Current ") + JSON.stringify(snapshot.value),
          (zh ? "新值 " : "Proposed ") + JSON.stringify(proposed)].join("\n")
      }, signal);
      assertCurrent();
      if (approved) plugins.refresh();
    }
    assertCurrent();
    const execution = store.runAuthorizedOperation(connection.id, connection.authKeyDigest, operation, () => {
      assertCurrent();
      if (!approved || signal?.aborted) return { approved: false as const };
      return { approved: true as const, snapshot: plugins.plan(plugin, change.expectedRevision, patch).commit() };
    });
    const saved = execution.value;
    if (!saved.approved) throw denied();
    let partial = false;
    if (!execution.replayed) {
      try { plugins.committed(saved.snapshot, assertCurrent); } catch { partial = true; }
    }
    assertCurrent();
    return { ...response(saved.snapshot, true, zh), operationId: id, approved: true, replayed: execution.replayed,
      ...(partial && { liveProjection: "partial" }) };
  } catch (error) {
    if (!(error instanceof PluginSettingError)) throw error;
    if (error.reason === "invalid") throw invalid();
    throw new SessionHelperError("PRECONDITION_FAILED", "Review the installed plugin and its current settings again.");
  }
}

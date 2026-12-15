import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AdapterContext, BlobRef, NativeSessionBinding, PromptInput, ToolCall, NativeToolAuthorization, NativeToolAuthorizationDecision } from "@joko/core";
import type { HostedAgentSourceController } from "@joko/adapter-hosted";
import type { CommandConcurrencyGate } from "@joko/runtime-governance";
import { HostedAgentController, type HostedAgentOperationOwner } from "./hosted-agent-controller.js";
import { HostedAgentExecutor, type HostedAgentExecutorOptions, type HostedAgentExecutorPolicy } from "./hosted-agent-executor.js";
import type { HostedAgentPoller } from "./hosted-agent-poller.js";
import { HostedAgentCodexExecServerRelay } from "./hosted-agent-codex-relay.js";
import { openHostedCodexHttp, type HostedCodexHttpRequest } from "./hosted-agent-codex-http.js";
import { HostedAgentClaudeExecutor } from "./hosted-agent-claude-executor.js";
import { createHostedAgentClaudeWebFetch, type HostedAgentClaudeWebFetchOptions } from "./hosted-agent-claude-web-network.js";
import { readHostedAgentClaudePdf } from "./hosted-agent-claude-pdf.js";
import { terminalEnvironment } from "@joko/tool-terminal";
import type { ExecutorPathAlias } from "./hosted-agent-workspace.js";
import type { SourceInputMount } from "./hosted-agent-source-attachments.js";
import type { HostedAgentSourceMcp } from "./hosted-agent-source-mcp.js";
import type { HostedAgentPeerWorkspace } from "./hosted-agent-peer-workspace.js";

/** Service-owned tool and Artifact ports behind the transport-only Adapter.
 * Each native occurrence retains the exact original SessionHost callbacks. */
export function createHostedAgentSourceController(options: {
  readonly poller: HostedAgentPoller; readonly runId: string; readonly shadow: string; readonly context: AdapterContext;
  readonly remote?: HostedAgentPeerWorkspace;
  readonly seedSearchPathsBeforeInputAliases?: boolean;
  readonly allowClaudeBackgroundCommand?: boolean;
  readonly binding: () => NativeSessionBinding; readonly temporaryRoot: string;
  readonly readPolicy: (context: AdapterContext) => HostedAgentExecutorPolicy;
  readonly aliases?: (context: AdapterContext) => readonly ExecutorPathAlias[];
  readonly inputFiles?: (context: AdapterContext) => readonly SourceInputMount[];
  readonly mcp?: HostedAgentSourceMcp;
  readonly reviewTool?: (context: AdapterContext, call: ToolCall, signal: AbortSignal, assertCurrent: () => void, policy: HostedAgentExecutorPolicy) => Promise<NativeToolAuthorizationDecision>;
  readonly assertContext: (context: AdapterContext) => void; readonly assertCurrent: () => void;
  readonly onGroupSwitch?: (offer: string) => void;
  readonly commandConcurrencyGate?: CommandConcurrencyGate;
  readonly codexExecutable?: string;
  readonly readBlob?: (blob: BlobRef, context: AdapterContext) => Promise<Uint8Array>;
  readonly resolveProxy?: HostedAgentClaudeWebFetchOptions["resolveProxy"];
  readonly environmentProxyForTarget?: HostedAgentClaudeWebFetchOptions["environmentProxyForTarget"];
  readonly credentialConsent?: HostedAgentExecutorOptions["credentialConsent"];
}): HostedAgentSourceController {
  const owners = new Map<string, HostedAgentOperationOwner>(), port = options.poller.attach(options.runId,
    () => nativeRelay?.busy === true || claudeExecutor.busy);
  const backgroundTasks = new Map<string, { readonly operationId: string; readonly context: AdapterContext;
    readonly authority: NativeToolAuthorization | undefined; readonly scopeId: string; readonly background: boolean; readonly title: string; executor: HostedAgentExecutor | undefined }>();
  const activeBackgroundScopes = new Map<string, string>();
  const backgroundResumes = new Map<string, string>();
  const executor = (context: AdapterContext) => new HostedAgentExecutor({ context, virtualRoot: options.shadow,
    ...(options.remote ? { remote: options.remote } : {}),
    seedSearchPathsBeforeInputAliases: options.seedSearchPathsBeforeInputAliases === true && !options.remote,
    ...(options.aliases === undefined ? {} : { aliases: options.aliases(context) }),
    ...(options.inputFiles === undefined ? {} : { inputFiles: () => options.inputFiles!(context) }),
    readPolicy: () => options.readPolicy(context), assertCurrent: () => { options.assertContext(context); options.assertCurrent(); },
    ...(options.reviewTool === undefined ? {} : { reviewTool: (call, signal, assertCurrent, policy) => options.reviewTool!(context, call, signal, assertCurrent, policy) }),
    ...(options.credentialConsent === undefined ? {} : { credentialConsent: options.credentialConsent }),
    ...(options.commandConcurrencyGate === undefined ? {} : { commandConcurrencyGate: options.commandConcurrencyGate }) });
  const initialExecutor = executor(options.context);
  const lifetime = new AbortController();
  const claudeExecutor = new HostedAgentClaudeExecutor({ workspaceRoot: options.shadow, signal: lifetime.signal,
    assertCurrent: () => { options.assertContext(options.context); options.assertCurrent(); } });
  let nativeRelay: HostedAgentCodexExecServerRelay | undefined;
  const executeTool = (ownerExecutor: HostedAgentExecutor, context: AdapterContext, prompt?: PromptInput) => {
    const images = prompt?.images.map(image => ({ ...image.blob })) ?? [], pending = new Map<string, Uint8Array>();
    const webFetch = createHostedAgentClaudeWebFetch({ context, readPolicy: () => options.readPolicy(context),
      assertCurrent: () => { options.assertContext(context); options.assertCurrent(); },
      ...(options.resolveProxy === undefined ? {} : { resolveProxy: options.resolveProxy }),
      ...(options.environmentProxyForTarget === undefined ? {} : { environmentProxyForTarget: options.environmentProxyForTarget }) });
    const claudeAuthorization = { execute: (value: unknown, active?: AbortSignal, effects?: Parameters<HostedAgentExecutor["execute"]>[2]) => ownerExecutor.execute(value, active, effects), webFetch,
      ...(options.allowClaudeBackgroundCommand && context.openHostedBackgroundCommand ? {
        backgroundCommand: (id: string, wakeOnExit: boolean) => {
          const receipt = context.openHostedBackgroundCommand!(id, wakeOnExit, () => { options.assertContext(context); options.assertCurrent(); });
          if (!receipt) return;
          const commandExecutor = executor({ ...context, nativeToolAuthorization: receipt.authorization });
          return {
            execute: commandExecutor.execute.bind(commandExecutor),
            exited: (code: number | null) => { commandExecutor.dispose(); receipt.exited(code); },
            observed: receipt.observed,
            close: () => { commandExecutor.dispose(); receipt.close(); }
          };
        }
      } : {}),
      readPdf: async (bytes: Buffer, pages: string | undefined, signal: AbortSignal) => {
        ownerExecutor.assertCurrent(signal); const result = await readHostedAgentClaudePdf(bytes, pages, signal); ownerExecutor.assertCurrent(signal); return result;
      } };
    return async (input: unknown, signal: AbortSignal): Promise<Record<string, unknown>> => {
    if ((input as { operation?: unknown } | null)?.operation === "mcp.request") {
      if (!options.mcp || !input || Object.keys(input).some(key => key !== "operation" && key !== "request")) throw new Error("The original MCP runtime is unavailable.");
      options.assertContext(context); options.assertCurrent();
      return options.mcp.execute((input as { request: unknown }).request, context, ownerExecutor.workspace, signal, () => { options.assertContext(context); options.assertCurrent(); });
    }
    if ((input as { operation?: unknown } | null)?.operation === "input.blob") {
      const request = input as { blob?: BlobRef; offset?: number; maximum?: number }, blob = request.blob;
      const expected = blob && images.find(candidate => candidate.id === blob.id && candidate.sha256 === blob.sha256 && candidate.byteLength === blob.byteLength && candidate.mimeType === blob.mimeType);
      if (!options.readBlob || !expected || !Number.isSafeInteger(request.offset) || request.offset! < 0 || !Number.isSafeInteger(request.maximum)
        || request.maximum! < 1 || request.maximum! > 1024 * 1024 || request.offset! >= expected.byteLength) throw new Error("The input image belongs to another Source dispatch.");
      ownerExecutor.assertCurrent(signal);
      let bytes = pending.get(expected.id);
      if (!bytes) {
        bytes = await options.readBlob(expected, context); ownerExecutor.assertCurrent(signal);
        if (bytes.byteLength !== expected.byteLength || createHash("sha256").update(bytes).digest("hex") !== expected.sha256) throw new Error("The Source input image failed integrity validation.");
        if ([...pending.values()].reduce((size, value) => size + value.byteLength, 0) + bytes.byteLength > 64 * 1024 * 1024) throw new Error("The native input image capacity is exhausted.");
        pending.set(expected.id, bytes);
      }
      const end = Math.min(bytes.byteLength, request.offset! + request.maximum!);
      const data = Buffer.from(bytes.subarray(request.offset!, end)).toString("base64");
      if (end === bytes.byteLength) pending.delete(expected.id);
      return { data };
    }
    if ((input as { operation?: unknown } | null)?.operation === "codex.exec_server") {
      if (!options.codexExecutable) throw new Error("The Source native execution runtime is unavailable.");
      const authorization = { assertCurrent: () => ownerExecutor.assertCurrent(signal),
        prepareParams: (method: string, params: unknown, actions: Parameters<HostedAgentExecutor["authorizeNativeActions"]>[0], active: AbortSignal) => ownerExecutor.prepareNativeParams(method, params, actions, active),
        authorize: (actions: Parameters<HostedAgentExecutor["authorizeNativeActions"]>[0], active: AbortSignal) => ownerExecutor.authorizeNativeActions(actions, active),
        openHostedHttp: (request: HostedCodexHttpRequest, active: AbortSignal) => openHostedCodexHttp(request, active, {
          authorize: (input, resolvedAddresses, requestSignal) => ownerExecutor.authorizeNativeActions(
            [{ kind: "network", url: input.url.href, method: input.method, resolvedAddresses }], requestSignal),
          ...(options.resolveProxy === undefined ? {} : { resolveProxy: options.resolveProxy }),
          ...(options.environmentProxyForTarget === undefined ? {} : { environmentProxyForTarget: options.environmentProxyForTarget }),
        }) };
      nativeRelay ??= new HostedAgentCodexExecServerRelay({ codexExecutable: options.codexExecutable,
        cwd: options.context.target.workspaceRoot, workspace: initialExecutor.workspace, sessionId: options.context.sessionId,
        ...(options.remote ? { openProcess: active => options.remote!.openCodex(active), pathStyle: options.remote.authority.pathStyle } : { env: terminalEnvironment() }),
        assertCurrent: () => { options.assertContext(options.context); options.assertCurrent(); },
        prepareParams: (method, params, actions, active) => initialExecutor.prepareNativeParams(method, params, actions, active),
        authorize: (actions, active) => initialExecutor.authorizeNativeActions(actions, active),
        ...(options.commandConcurrencyGate === undefined ? {} : { commandConcurrencyGate: options.commandConcurrencyGate }) });
      return nativeRelay.execute(input, signal, authorization);
    }
    return await claudeExecutor.execute(input, signal, claudeAuthorization) ?? ownerExecutor.execute(input, signal);
    };
  };
  const ownedTools = (operationId: string, ownerExecutor: HostedAgentExecutor, context: AdapterContext, prompt?: PromptInput) => {
    const ordinary = executeTool(ownerExecutor, context, prompt);
    return async (input: unknown, signal: AbortSignal): Promise<Record<string, unknown>> => {
      const value = input as Record<string, unknown> | null;
      if (value?.operation === "background.register") {
        const registration = value as { taskId?: unknown; scopeId?: unknown; originalOperationId?: unknown; title?: unknown; parentTaskId?: unknown; background?: unknown };
        const { taskId, scopeId, originalOperationId, title, parentTaskId } = registration;
        if (typeof taskId !== "string" || !taskId || taskId.length > 256 || /[\0\r\n]/u.test(taskId)
          || typeof scopeId !== "string" || !/^[0-9a-f-]{36}$/iu.test(scopeId)
          || typeof originalOperationId !== "string" || !owners.has(originalOperationId)
          || typeof title !== "string" || !title || title.length > 512 || typeof registration.background !== "boolean"
          || parentTaskId !== undefined && (typeof parentTaskId !== "string" || parentTaskId.length > 256)) throw new Error("The original background task identity is unavailable.");
        options.assertContext(context); options.assertCurrent();
        const previous = backgroundTasks.get(taskId);
        if (previous?.scopeId === scopeId) {
          if (previous.operationId !== originalOperationId) throw new Error("The original background task owner conflicts.");
          return { registered: true };
        }
        if (previous ? previous.operationId !== originalOperationId || backgroundResumes.get(operationId) !== taskId
          : originalOperationId !== operationId) throw new Error("The original background task owner conflicts.");
        // Resume is an explicitly authorized child-control occurrence. Its
        // context retains the completed parent for event ownership; it is not
        // an ordinary foreground native-tool grant. Child tools retain the
        // original scoped authority below and recheck it on every effect.
        if (!previous) context.nativeToolAuthorization?.assertCurrent();
        if (!previous && backgroundTasks.size >= 65_536) throw new Error("The original background task capacity is unavailable.");
        const originalContext = previous?.context ?? context;
        const backgroundAuthority = previous?.authority ?? originalContext.nativeToolAuthorization?.forBackgroundTask?.(taskId);
        const authority = registration.background ? backgroundAuthority : originalContext.nativeToolAuthorization;
        if (registration.background && originalContext.nativeToolAuthorization && !authority) throw new Error("The original background task authorization is unavailable.");
        const assertScope = () => {
          if (backgroundTasks.get(taskId)?.scopeId !== scopeId || activeBackgroundScopes.get(scopeId) !== taskId) throw new Error("The native background runner was retired.");
          options.assertContext(originalContext); options.assertCurrent();
        };
        const scopedContext: AdapterContext = { ...originalContext, ...(authority === undefined ? {} : { nativeToolAuthorization: {
          required: authority.required, capture: authority.capture,
          ...(authority.snapshot === undefined ? {} : { snapshot: () => { assertScope(); return authority.snapshot!(); } }),
          assertCurrent: revision => { assertScope(); authority.assertCurrent(revision); },
          review: async request => { assertScope(); const decision = await authority.review(request); assertScope(); return decision; }
        } }) };
        const childExecutor = executor(scopedContext);
        backgroundTasks.set(taskId, { operationId: originalOperationId, context: originalContext, authority: backgroundAuthority,
          scopeId, background: registration.background, title, executor: childExecutor });
        if (previous) activeBackgroundScopes.delete(previous.scopeId);
        activeBackgroundScopes.set(scopeId, taskId);
        previous?.executor?.dispose();
        if (registration.background) await originalContext.emit({ type: "background_task", taskId, title, state: "queued",
          ...(parentTaskId === undefined ? {} : { parentTaskId }) });
        options.assertContext(context); options.assertCurrent();
        return { registered: true };
      }
      if (value?.backgroundScope !== undefined) {
        const taskId = typeof value.backgroundScope === "string" ? activeBackgroundScopes.get(value.backgroundScope) : undefined;
        const task = taskId === undefined ? undefined : backgroundTasks.get(taskId);
        if (!task?.executor || task.operationId !== operationId) throw new Error("The native background runner was retired.");
        const { backgroundScope: _scope, ...request } = value;
        return task.executor.execute(request, signal);
      }
      return ordinary(input, signal);
    };
  };
  const controller = new HostedAgentController({ port, context: options.context, executor: initialExecutor, binding: options.binding,
    ...(options.onGroupSwitch === undefined ? {} : { onGroupSwitch: options.onGroupSwitch }),
    onEvent: async event => {
      if (event.type !== "subagent_run" || !["completed", "failed", "stopped"].includes(event.run.state)) return;
      const task = backgroundTasks.get(event.run.id);
      if (!task || event.run.providerRunIds[0] !== task.scopeId) return;
      activeBackgroundScopes.delete(task.scopeId); task.executor?.dispose(); task.executor = undefined;
      if (task.background) await task.context.emit({ type: "background_task", taskId: event.run.id, title: event.run.title ?? task.title,
        state: event.run.state === "stopped" ? "aborted" : event.run.state === "failed" ? "failed" : "completed",
        ...(event.run.parentTaskId === undefined ? {} : { parentTaskId: event.run.parentTaskId }),
        ...(event.run.startedAt === undefined ? {} : { startedAt: event.run.startedAt }), endedAt: event.run.endedAt ?? Date.now(),
        ...(event.run.error === undefined ? {} : { error: event.run.error }) });
    },
    temporaryRoot: join(options.temporaryRoot, options.runId), assertCurrent: options.assertCurrent, resolveOperation: id => {
      const owner = owners.get(id); if (!owner) throw new Error("The original native dispatch is unavailable."); return owner;
    } });
  return {
    registerOperation: (id, context, fence, input, backgroundResume) => {
      options.assertContext(context); options.assertCurrent();
      if (!id || id.length > 512 || /[\0\r\n]/u.test(id) || context.sessionId !== options.context.sessionId || context.generation !== options.context.generation
        || context.target.id !== options.context.target.id || context.target.workspaceRoot !== options.context.target.workspaceRoot) throw new Error("The native operation belongs to another Source task.");
      if (owners.has(id)) return;
      if (owners.size >= 65_536) throw new Error("The original native operation capacity is unavailable.");
      if (backgroundResume?.action === "resume") backgroundResumes.set(id, backgroundResume.runId);
      // New input aliases must project identically in live events and after
      // native history is reloaded with the accepted input receipts.
      if (options.aliases) initialExecutor.workspace.addAliases(options.aliases(context));
      const sourceExecutor = id === options.runId ? initialExecutor : executor(context);
      owners.set(id, { context, executor: sourceExecutor, executeTool: ownedTools(id, sourceExecutor, context, input), ...(fence === undefined ? {} : {
        persistFence: async (operationId, preparation) => {
          if (operationId !== id) throw new Error("The native dispatch confirmation belongs to another operation.");
          options.assertContext(context); options.assertCurrent(); await fence(preparation); options.assertContext(context); options.assertCurrent();
        }
      }) });
    },
    start: () => controller.start(), abortPending: () => { claudeExecutor.stopNotifications(); controller.abortPending(); },
    get idleReclaimed() { return controller.idleReclaimed; },
    projectResult: value => controller.projectResult(value), projectState: state => controller.projectState(state), projectHistory: history => controller.projectHistory(history),
    stop: async () => { lifetime.abort(); await claudeExecutor.dispose(); await controller.stop(); await nativeRelay?.close(); port.detach(); initialExecutor.dispose(); for (const owner of owners.values()) owner.executor.dispose(); owners.clear();
      for (const task of backgroundTasks.values()) task.executor?.dispose(); backgroundTasks.clear(); activeBackgroundScopes.clear(); backgroundResumes.clear(); }
  };
}

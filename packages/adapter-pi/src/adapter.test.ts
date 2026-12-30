import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { access, mkdir, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { AdapterContext, BlobRef, EventPayload, NativeSessionBinding, PartnerLearningTurnSource, PolicySnapshot, ProviderModel, TargetDescriptor } from "@joko/core";
import { createCommandConcurrencyGate } from "@joko/runtime-governance";
import { describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { appendVisionBridgeDescriptions, composePiCommandHandoff, createPiAdapter, escapePiComposerSlashCommand, isRuntimeResourceProvenLoaded, mergeManagedResourceSnapshots, projectPiTreeNodes, resolvePiComposerSlashCommand } from "./adapter.js";
import { PROJECT_SNAPSHOT_PREFIX } from "./project-snapshot-bridge.js";
import { COMMAND_GATE_REQUEST_PREFIX } from "./command-gate-bridge.js";
import { managedSubagentSessionKey } from "./durable-subagent-runs.js";
import type { PiManagedDurableStore } from "./managed-durable-store.js";
import { PUBLISHED_PI_PACKAGE_ROOT } from "./published-cli.js";
import {
  PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES,
  PI_RUNTIME_TOOL_CATALOG_STATUS_KEY
} from "./runtime-tool-catalog.js";
import { spawnPiProcess, type PiProcessHandle, type PiProcessSpec } from "./transport.js";
import { encodePolicyDecisionRequest } from "./policy-decision-bridge.js";
import { PARTNER_LEARNING_REQUEST_PREFIX, PARTNER_LEARNING_REPLY_STATUS_KEY } from "./partner-learning-bridge.js";
import { mkdtemp } from "./test-paths.js";

interface ScriptedPiProcessOptions {
  readonly commands?: readonly Record<string, unknown>[];
  readonly synchronousExtensionCommand?: string;
  readonly rebuildFault?: "missing" | "wrong_id" | "wrong_file" | "wrong_handoff" | "collision";
  readonly holdAgentLifecycle?: boolean;
  readonly modelInputs?: Readonly<Record<string, readonly string[]>>;
  readonly modelContextWindows?: Readonly<Record<string, number>>;
  readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number };
  readonly contextTokens?: number;
  readonly compactEmitsEvents?: boolean;
  readonly deferCompaction?: boolean;
  readonly toolImage?: { readonly data: string; readonly mimeType: string };
  readonly bash?: {
    readonly deltas?: readonly string[];
    readonly output: string;
    readonly exitCode?: number;
    readonly cancelled?: boolean;
    readonly truncated?: boolean;
    readonly fullOutput?: string;
    readonly responseDelayMs?: number;
  };
  readonly historyEntries?: readonly Record<string, unknown>[];
  readonly historyLeafId?: string;
  readonly historyResponseData?: unknown;
  readonly messages?: readonly Record<string, unknown>[];
  readonly tree?: readonly Record<string, unknown>[];
  readonly treeLeafId?: string;
  readonly forkMessages?: readonly Record<string, unknown>[];
  readonly forkText?: string;
  readonly availableModels?: readonly Record<string, unknown>[];
  readonly availableThinkingLevels?: readonly unknown[];
  readonly runtimeToolCatalog?: unknown;
  readonly runtimeToolCatalogStatuses?: readonly unknown[];
  readonly responseDelayMsByCommand?: Readonly<Record<string, number>>;
  readonly htmlExportReceipt?: (path: string) => string;
  readonly omitResponsesFor?: readonly string[];
  readonly failResponsesFor?: readonly string[];
  readonly clearQueueResponseData?: unknown;
  readonly echoQueuedUserMessages?: boolean;
  readonly queuedUserMessageTransform?: (command: Record<string, unknown>) => string;
  readonly skipInitialSessionWrite?: boolean;
}

function chunkedRuntimeToolCatalog(
  document: Readonly<Record<string, unknown>>,
  chunkBytes = PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES
): readonly Record<string, unknown>[] {
  const bytes = Buffer.from(JSON.stringify(document), "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const count = Math.ceil(bytes.byteLength / chunkBytes);
  return Array.from({ length: count }, (_, index) => ({
    format: 1,
    catalogId: sha256,
    index,
    count,
    byteLength: bytes.byteLength,
    sha256,
    payload: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString("base64url")
  }));
}

class ScriptedPiProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly pid = 100;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly spec: PiProcessSpec;
  sessionFile: string;
  sessionId: string;
  sessionName: string | undefined;
  isStreaming = false;
  isCompacting = false;
  commandCatalogResponsesToSkip = 0;
  contextUsageUnavailable = false;
  contextUsageUnknown = false;
  omitModelFromState = false;
  contextRebuildHandoff: string | undefined;
  contextRebuildRecords: readonly unknown[] | undefined;
  contextRebuildFileAtExit: boolean | undefined;
  thinkingLevel = "medium";
  ignoreThinkingLevelChange = false;
  model: Record<string, unknown> & {
    provider: string;
    id: string;
    name: string;
    api: string;
    reasoning: boolean;
    input: string[];
    contextWindow: number;
    maxTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  } = {
    provider: "local",
    id: "test-model",
    name: "Test Model",
    api: "openai-completions",
    reasoning: true,
    input: ["text"],
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  };
  readonly commands: Record<string, unknown>[] = [];
  #pending = Buffer.alloc(0);
  #pendingBash: { readonly command: Record<string, unknown>; readonly timer: NodeJS.Timeout } | undefined;
  #runtimeToolCatalogSent = false;
  #contextTokens: number | undefined;
  #pendingCompaction: Record<string, unknown> | undefined;
  compactionAbortRequested = false;

  constructor(spec: PiProcessSpec, private readonly options: ScriptedPiProcessOptions = {}) {
    super();
    this.spec = spec;
    const sessionDirectory = argument(spec.args, "--session-dir");
    const resume = optionalArgument(spec.args, "--session");
    this.sessionId = optionalArgument(spec.args, "--session-id") ?? "resumed";
    this.sessionFile = resume ?? join(sessionDirectory, `${this.sessionId}.jsonl`);
    this.#contextTokens = options.contextUsage?.tokens ?? options.contextTokens;
    mkdirSync(sessionDirectory, { recursive: true });
    if (!resume && !options.skipInitialSessionWrite) this.#writeSession();
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        this.#pending = Buffer.concat([this.#pending, chunk]);
        let index: number;
        while ((index = this.#pending.indexOf(0x0a)) >= 0) {
          const command = JSON.parse(this.#pending.subarray(0, index).toString("utf8")) as Record<string, unknown>;
          this.#pending = this.#pending.subarray(index + 1);
          this.#handle(command);
        }
        callback();
      }
    });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.contextRebuildRecords) this.contextRebuildFileAtExit = existsSync(this.sessionFile);
    if (this.#pendingBash !== undefined) {
      clearTimeout(this.#pendingBash.timer);
      this.#pendingBash = undefined;
    }
    this.signalCode = typeof signal === "string" ? signal : null;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit("exit", 0, this.signalCode));
    return true;
  }

  settle(): void {
    if (!this.isStreaming) return;
    this.isStreaming = false;
    this.#send({ type: "agent_settled" });
  }

  startDeferredCompaction(): void {
    if (this.#pendingCompaction === undefined) throw new Error("No compaction was dispatched");
    this.isCompacting = true;
    this.#send({ type: "compaction_start", reason: "manual" });
  }

  settleDeferredCompactionAbort(): void {
    const command = this.#pendingCompaction;
    if (command === undefined || !this.compactionAbortRequested) throw new Error("No compaction abort was dispatched");
    this.#pendingCompaction = undefined;
    this.isCompacting = false;
    this.#send({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
    this.#send({ type: "response", id: command.id, command: "compact", success: false, error: "Compaction aborted" });
  }

  setContextTokens(tokens: number): void { this.#contextTokens = tokens; }

  emitAssistant(text: string): void {
    this.#send({ type: "message_start", message: { role: "assistant", content: [] } });
    this.#send({
      type: "message_update",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text }
    });
    this.#send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
      }
    });
  }

  emitToolResult(toolName: string, toolCallId: string, isError = false): void {
    this.#send({ type: "tool_execution_start", toolCallId, toolName, args: { privateValue: "must-not-enter-usage" } });
    this.#send({
      type: "tool_execution_end",
      toolCallId,
      toolName,
      isError,
      result: { content: [{ type: "text", text: isError ? "failed" : "complete" }], details: {} }
    });
  }

  emitExtensionInput(id: string, title: string): void {
    this.#send({ type: "extension_ui_request", id, method: "input", title, placeholder: "" });
  }

  imageBudget(statusText: string): void {
    this.#send({ type: "extension_ui_request", id: "image-budget", method: "setStatus",
      statusKey: "joko-request-window", statusText });
  }

  #send(value: unknown): void {
    this.stdout.write(Buffer.from(`${JSON.stringify(value)}\n`, "utf8"));
  }

  #success(command: Record<string, unknown>, data?: unknown): void {
    if (this.options.omitResponsesFor?.includes(String(command.type)) === true) return;
    const response = this.options.failResponsesFor?.includes(String(command.type)) === true
      ? { type: "response", id: command.id, command: command.type, success: false, error: `${String(command.type)} rejected` }
      : { type: "response", id: command.id, command: command.type, success: true, ...(data === undefined ? {} : { data }) };
    const delayMs = this.options.responseDelayMsByCommand?.[String(command.type)] ?? 0;
    if (delayMs > 0) {
      setTimeout(() => this.#send(response), delayMs);
      return;
    }
    this.#send(response);
  }

  #completeBash(command: Record<string, unknown>, override?: ScriptedPiProcessOptions["bash"]): void {
    const result = override ?? this.options.bash ?? { output: "ok", exitCode: 0, cancelled: false, truncated: false };
    if (result.fullOutput !== undefined) {
      const fullOutputPath = join(String(this.spec.env.TEMP), "pi-bash-full-output.log");
      writeFileSync(fullOutputPath, result.fullOutput);
      this.#success(command, {
        output: result.output,
        exitCode: result.exitCode,
        cancelled: result.cancelled ?? false,
        truncated: result.truncated ?? true,
        fullOutputPath
      });
      return;
    }
    this.#success(command, {
      output: result.output,
      exitCode: result.exitCode,
      cancelled: result.cancelled ?? false,
      truncated: result.truncated ?? false
    });
  }

  #handle(command: Record<string, unknown>): void {
    this.commands.push(command);
    switch (command.type) {
      case "get_state":
        if (
          !this.#runtimeToolCatalogSent &&
          (this.options.runtimeToolCatalog !== undefined || this.options.runtimeToolCatalogStatuses !== undefined)
        ) {
          this.#runtimeToolCatalogSent = true;
          const statuses = this.options.runtimeToolCatalogStatuses ?? [this.options.runtimeToolCatalog];
          for (const [index, status] of statuses.entries()) {
            this.#send({
              type: "extension_ui_request",
              id: `runtime-tool-catalog-${index}`,
              method: "setStatus",
              statusKey: PI_RUNTIME_TOOL_CATALOG_STATUS_KEY,
              statusText: JSON.stringify(status)
            });
          }
        }
        this.#success(command, {
          model: this.omitModelFromState ? undefined : this.model,
          thinkingLevel: this.thinkingLevel,
          isStreaming: this.isStreaming,
          isCompacting: this.isCompacting,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          sessionFile: this.sessionFile,
          sessionId: this.sessionId,
          sessionName: this.sessionName,
          autoCompactionEnabled: true,
          messageCount: 2,
          pendingMessageCount: 0
        });
        return;
      case "get_session_stats":
        const contextUsage = {
          tokens: this.#contextTokens ?? 18,
          contextWindow: this.options.contextUsage?.contextWindow ?? this.model.contextWindow
        };
        this.#success(command, {
          tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 },
          cost: 0,
          contextUsage: this.contextUsageUnavailable ? undefined : {
            ...contextUsage,
            tokens: this.contextUsageUnknown ? null : contextUsage.tokens,
            percent: this.contextUsageUnknown ? null : contextUsage.contextWindow === 0 ? 0 : contextUsage.tokens / contextUsage.contextWindow * 100
          }
        });
        return;
      case "clear_queue":
        this.#success(command, this.options.clearQueueResponseData ?? { steering: [], followUp: [] });
        return;
      case "abort":
        if (this.isCompacting && this.#pendingCompaction !== undefined) this.compactionAbortRequested = true;
        this.#success(command);
        return;
      case "prompt":
        if (
          this.options.synchronousExtensionCommand !== undefined &&
          String(command.message).trimStart().match(/^\/([^\s]+)/u)?.[1] === this.options.synchronousExtensionCommand
        ) {
          if (this.options.synchronousExtensionCommand === "joko-rebuild-context") {
            const encoded = String(command.message).slice("/joko-rebuild-context ".length);
            const descriptor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
              fileName: string;
              byteLength: number;
              sha256: string;
              captureSetup?: boolean;
              reason: string;
            };
            const handoffBytes = readFileSync(join(String(this.spec.env.TEMP), descriptor.fileName));
            if (
              handoffBytes.byteLength !== descriptor.byteLength ||
              createHash("sha256").update(handoffBytes).digest("hex") !== descriptor.sha256
            ) {
              throw new Error("Invalid scripted context rebuild Artifact");
            }
            this.contextRebuildHandoff = handoffBytes.toString("utf8");
            this.sessionId = "context-rebuild-native";
            const directory = argument(this.spec.args, "--session-dir");
            if (descriptor.captureSetup) {
              // Exercise the published 1.5.2 manager, not an eagerly written
              // empty script fixture that can mask a missing native handoff.
              const manager = SessionManager.create(this.spec.cwd, directory, { id: this.sessionId });
              manager.appendModelChange(this.model.provider, this.model.id);
              manager.appendThinkingLevelChange(this.thinkingLevel);
              const fault = this.options.rebuildFault;
              manager.appendCustomMessageEntry("joko-context-rebuild-handoff",
                fault === "wrong_handoff" ? "unrelated" : this.contextRebuildHandoff, false,
                { reason: descriptor.reason === "manual_restart" ? "message_deletion" : descriptor.reason });
              this.sessionFile = manager.getSessionFile()!;
              this.contextRebuildRecords = [manager.getHeader(), ...manager.getEntries()];
              if (fault !== "missing") {
                writeFileSync(join(String(this.spec.env.TEMP), descriptor.fileName + ".setup"), JSON.stringify({
                  fileName: descriptor.fileName,
                  sessionFile: fault === "wrong_file" ? join(directory, "unrelated.jsonl") : this.sessionFile,
                  header: fault === "wrong_id" ? { ...manager.getHeader(), id: "another" } : manager.getHeader(),
                  entries: manager.getEntries()
                }), { flag: "wx", mode: 0o600 });
              }
              if (fault === "collision") writeFileSync(this.sessionFile, "existing private history\n", { flag: "wx" });
            } else {
              this.sessionFile = join(directory, `${this.sessionId}.jsonl`);
              this.#writeSession();
            }
          } else if (this.options.synchronousExtensionCommand === "joko-reset-context") {
            this.sessionId = "context-reset-native";
            this.sessionFile = join(argument(this.spec.args, "--session-dir"), `${this.sessionId}.jsonl`);
            this.#writeSession();
          }
          this.#success(command);
          return;
        }
      case "steer":
      case "follow_up":
        this.#success(command);
        if (this.options.echoQueuedUserMessages) {
          const text = this.options.queuedUserMessageTransform?.(command) ?? String(command.message ?? "");
          const message = { role: "user", content: [{ type: "text", text }] };
          this.#send({ type: "message_start", message });
          this.#send({ type: "message_end", message });
        }
        if (this.options.holdAgentLifecycle) {
          if (command.type === "prompt") {
            this.isStreaming = true;
            this.#send({ type: "agent_start" });
          }
          return;
        }
        this.#send({ type: "agent_start" });
        if (this.options.toolImage !== undefined) {
          this.#send({ type: "tool_execution_start", toolCallId: "read-image", toolName: "read", args: { path: "preview.png" } });
          this.#send({
            type: "tool_execution_end",
            toolCallId: "read-image",
            toolName: "read",
            isError: false,
            result: {
              content: [
                { type: "text", text: "Image Size: 16x16." },
                { type: "image", data: this.options.toolImage.data, mimeType: this.options.toolImage.mimeType }
              ],
              details: {}
            }
          });
        }
        this.#send({ type: "message_start", message: { role: "assistant", content: [] } });
        this.#send({
          type: "message_update",
          usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0 } },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" }
        });
        this.#send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0 } }
          }
        });
        this.#send({ type: "agent_end", messages: [], willRetry: false });
        this.#send({ type: "agent_settled" });
        return;
      case "set_model": {
        const declared = this.options.availableModels?.find(
          (candidate) => candidate.provider === String(command.provider) && candidate.id === String(command.modelId)
        );
        this.model = {
          ...this.model,
          ...(declared ?? {}),
          provider: String(command.provider),
          id: String(command.modelId),
          input: [...(this.options.modelInputs?.[String(command.modelId)] ?? (Array.isArray(declared?.input) ? declared.input as string[] : this.model.input))],
          contextWindow: this.options.modelContextWindows?.[String(command.modelId)]
            ?? (typeof declared?.contextWindow === "number" ? declared.contextWindow : this.model.contextWindow)
        };
        this.#success(command, this.model);
        return;
      }
      case "set_thinking_level":
        if (!this.ignoreThinkingLevelChange && typeof command.level === "string") this.thinkingLevel = command.level;
        this.#success(command);
        return;
      case "get_available_models":
        this.#success(command, { models: this.options.availableModels ?? [this.model] });
        return;
      case "get_available_thinking_levels":
        this.#success(command, { levels: this.options.availableThinkingLevels ?? ["off", "low", "medium", "high"] });
        return;
      case "cycle_thinking_level":
        this.#success(command, { level: "high" });
        return;
      case "cycle_model":
        this.#success(command, { model: this.model, thinkingLevel: "medium", isScoped: false });
        return;
      case "get_tree":
        this.#success(command, {
          tree: this.options.tree ?? [
            {
              entry: {
                type: "message",
                id: "entry-1",
                parentId: null,
                timestamp: new Date(0).toISOString(),
                message: { role: "user", content: [{ type: "text", text: "native tree" }] }
              },
              label: "checkpoint",
              labelTimestamp: new Date(4).toISOString(),
              children: [
                {
                  entry: {
                    type: "message",
                    id: "entry-2",
                    parentId: "entry-1",
                    timestamp: new Date(1).toISOString(),
                    message: { role: "assistant", content: [{ type: "text", text: "assistant preview" }] }
                  },
                  children: [
                    {
                      entry: {
                        type: "message",
                        id: "entry-3",
                        parentId: "entry-2",
                        timestamp: new Date(2).toISOString(),
                        message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "tool preview" }] }
                      },
                      children: [
                        {
                          entry: {
                            type: "custom_message",
                            id: "entry-4",
                            parentId: "entry-3",
                            timestamp: new Date(3).toISOString(),
                            customType: "notice",
                            content: `custom preview sk-abcdefghijklmnop ${"x".repeat(300)}`
                          },
                          children: []
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          ],
          leafId: this.options.treeLeafId ?? "entry-1"
        });
        return;
      case "get_entries":
        if (Object.hasOwn(this.options, "historyResponseData")) {
          this.#success(command, this.options.historyResponseData);
          return;
        }
        this.#success(command, {
          entries: this.options.historyEntries ?? [{
            type: "message",
            id: "entry-1",
            parentId: null,
            timestamp: new Date(0).toISOString(),
            message: { role: "user", content: [{ type: "text", text: "native history" }], timestamp: 0 }
          }],
          leafId: this.options.historyLeafId ?? "entry-1"
        });
        return;
      case "get_commands":
        if (this.commandCatalogResponsesToSkip > 0) {
          this.commandCatalogResponsesToSkip -= 1;
          return;
        }
        this.#success(command, {
          commands: [
            // Pi suffixes duplicate invocations. The bridge identity must
            // still fence the semantic base name while retaining the user's
            // same-name prompt descriptor below.
            { name: "plan:1", description: "Toggle plan mode", source: "extension", sourceInfo: { path: managedBridgePath(this.spec), scope: "temporary" } },
            { name: "joko-navigate-tree", description: "Navigate internally", source: "extension", sourceInfo: { path: managedBridgePath(this.spec), scope: "temporary" } },
            { name: "joko-rebuild-context", description: "Rebuild internally", source: "extension", sourceInfo: { path: managedBridgePath(this.spec), scope: "temporary" } },
            { name: "joko-reset-context", description: "Reset internally", source: "extension", sourceInfo: { path: managedBridgePath(this.spec), scope: "temporary" } },
            ...(optionalManagedSubagentPath(this.spec) === undefined ? [] : [
              { name: "joko-stop-background-task", description: "Stop background work internally", source: "extension", sourceInfo: { path: managedSubagentPath(this.spec), scope: "temporary" } }
            ]),
            ...(this.options.commands ?? [
              { name: "plan", description: "User-authored planning prompt", source: "prompt", sourceInfo: { path: join(this.spec.cwd, "plan.md"), scope: "project" } },
              { name: "review", description: "Review changes", source: "prompt", sourceInfo: { path: "managed" } }
            ])
          ]
        });
        return;
      case "get_messages":
        this.#success(command, { messages: this.options.messages ?? [] });
        return;
      case "get_fork_messages":
        this.#success(command, { messages: this.options.forkMessages ?? [{ entryId: "entry-1", text: "hello" }] });
        return;
      case "get_last_assistant_text":
        this.#success(command, { text: "done" });
        return;
      case "set_session_name":
        this.sessionName = String(command.name);
        this.#append({ type: "session_info", id: "name", parentId: null, timestamp: new Date().toISOString(), name: this.sessionName });
        this.#success(command);
        return;
      case "compact":
        if (this.options.deferCompaction) {
          this.#pendingCompaction = command;
          return;
        }
        if (this.options.compactEmitsEvents) this.#send({ type: "compaction_start", reason: "manual" });
        if (this.options.compactEmitsEvents) {
          this.#send({
            type: "compaction_end",
            reason: "manual",
            result: { summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 80, estimatedTokensAfter: 20 },
            aborted: false,
            willRetry: false
          });
        }
        this.#contextTokens = 20;
        this.#success(command, { summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 80, estimatedTokensAfter: 20 });
        return;
      case "export_html": {
        const outputPath = typeof command.outputPath === "string" ? command.outputPath : undefined;
        const path = outputPath ?? join(this.spec.cwd, "export.html");
        writeFileSync(path, "<html></html>");
        this.#success(command, { path: this.options.htmlExportReceipt?.(path) ?? outputPath ?? "export.html" });
        return;
      }
      case "bash": {
        for (const delta of this.options.bash?.deltas ?? ["ok"]) {
          this.#send({ type: "bash_execution_update", id: "native-bash", delta });
        }
        const responseDelayMs = this.options.bash?.responseDelayMs ?? 0;
        if (responseDelayMs > 0) {
          const timer = setTimeout(() => {
            if (this.#pendingBash?.command !== command) return;
            this.#pendingBash = undefined;
            this.#completeBash(command);
          }, responseDelayMs);
          this.#pendingBash = { command, timer };
          return;
        }
        this.#completeBash(command);
        return;
      }
      case "abort_bash": {
        const pending = this.#pendingBash;
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          this.#pendingBash = undefined;
          this.#completeBash(pending.command, { output: "", cancelled: true, truncated: false });
        }
        this.#success(command);
        return;
      }
      case "extension_ui_response":
        // Pi extension UI responses are one-way notifications, not RPCs with
        // a second response envelope.
        return;
      case "fork":
      case "clone":
      case "new_session": {
        this.sessionId = `${String(command.type)}-native`;
        this.sessionFile = join(argument(this.spec.args, "--session-dir"), `${this.sessionId}.jsonl`);
        this.#writeSession();
        this.#success(command, command.type === "fork" ? { text: this.options.forkText ?? "", cancelled: false } : { cancelled: false });
        return;
      }
      case "switch_session":
        this.sessionFile = String(command.sessionPath);
        this.sessionId = String(
          (JSON.parse(readFileSync(this.sessionFile, "utf8").split(/\r?\n/u)[0]!) as { id?: unknown }).id
        );
        this.#success(command, { cancelled: false });
        return;
      default:
        this.#success(command);
    }
  }

  #writeSession(): void {
    writeFileSync(
      this.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: this.sessionId, timestamp: new Date().toISOString(), cwd: this.spec.cwd })}\n`
    );
  }

  #append(value: unknown): void {
    writeFileSync(this.sessionFile, `${JSON.stringify(value)}\n`, { flag: "a" });
  }
}

describe("PiBackendAdapter", () => {
  it("retains a paired subscription proof only for its original credential and adapter generation", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-subscription-"));
    let active = true;
    const source = vi.fn(async () => ({ fingerprint: "a".repeat(64), assertCurrent: () => { if (!active) throw new Error("credential changed"); } }));
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, captureSubscriptionFingerprint: source });
    try {
      const request = new AbortController();
      const proof = await adapter.captureSubscriptionFingerprint("openai-codex", "paired-node", request.signal);
      expect(source).toHaveBeenCalledWith("openai-codex", "paired-node", request.signal); expect(proof?.fingerprint).toBe("a".repeat(64));
      request.abort(); expect(() => proof!.assertCurrent()).not.toThrow();
      active = false; expect(() => proof!.assertCurrent()).toThrow("credential changed");
      active = true; await adapter.dispose(); expect(() => proof!.assertCurrent()).toThrow();
    } finally { await adapter.dispose(); await rm(home, { recursive: true, force: true }); }
  });
  it("keeps askpass in each local task process and refreshes its private route on resume", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-askpass-")), specs: PiProcessSpec[] = []; let route = "first";
    const taskShellEnv = vi.fn((context: AdapterContext) => ({ JOKO_INPUT_HANDOFF_ROUTE: `${context.sessionId}:${route}`, SUDO_ASKPASS: "/private/askpass" }));
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1", taskShellEnv,
      processFactory: spec => { specs.push(spec); return new ScriptedPiProcess(spec) as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "askpass", backendId: "pi", displayName: "Local", workspaceRoot: directory, managed: true, trusted: true };
    const first = { ...makeContext(target, []), sessionId: "askpass-first" }, second = { ...makeContext(target, []), sessionId: "askpass-second" };
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, first);
      await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, second);
      expect(specs[0]!.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-first:first", SUDO_ASKPASS: "/private/askpass" });
      expect(specs[1]!.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-second:first" });
      await adapter.closeSession(binding, { ...first, binding }); route = "resumed";
      await adapter.resumeSession(binding, { ...first, binding });
      expect(specs.at(-1)!.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-first:resumed" });
      expect(specs[1]!.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-second:first" });
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  it("limits an on-demand Pi turn to its pinned project tools until the same session reopens", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-snapshot-")), specs: PiProcessSpec[] = [];
    let child!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1",
      taskShellEnv: () => ({ JOKO_INPUT_HANDOFF_ROUTE: "owner" }),
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "fixture-private-token", tools: [] },
      processFactory: spec => {
        specs.push(spec);
        child = new ScriptedPiProcess(spec, { holdAgentLifecycle: true });
        return child as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "pin", backendId: "pi", displayName: "Project", workspaceRoot: directory, managed: true, trusted: true };
    const events: EventPayload[] = [];
    const ordinary = makeContext(target, events), commit = "a".repeat(40);
    const context: AdapterContext = { ...ordinary, runtimePolicy: "review_read_only", projectSnapshot: { commit } };
    const request = (callId: string, name: string, input: unknown) => child.emitExtensionInput(callId,
      PROJECT_SNAPSHOT_PREFIX + Buffer.from(JSON.stringify({ callId, name, input })).toString("base64url"));
    const replies = () => child.commands.filter(command => command.type === "extension_ui_response");
    const invoke = vi.fn(async () => "bounded result");
    try {
      const binding = await adapter.createSession({ target, runtimePolicy: "review_read_only", fastMode: false, permissionMode: "ask" }, context);
      const spec = specs[0]!;
      expect(spec.args).toEqual(expect.arrayContaining(["--no-context-files", "--no-builtin-tools", "--no-extensions", "--no-skills"]));
      expect(argument(spec.args, "--tools")).toBe("joko_project_query,joko_request_worktree");
      const instructions = await readFile(argument(spec.args, "--append-system-prompt"), "utf8");
      expect(instructions).toContain(commit);
      expect(instructions).toContain("desktop actions");
      expect(instructions).toContain("local commands");
      expect(instructions).not.toContain("external_read");
      expect(spec.env.JOKO_PI_PROJECT_SNAPSHOT).toBe("1");
      expect(spec.env.JOKO_PI_CHECKOUT_TOOLS).toBeUndefined();
      expect(spec.env.JOKO_PI_MCP_DESCRIPTOR_FILE).toBeUndefined();
      expect(spec.env.JOKO_INPUT_HANDOFF_ROUTE).toBeUndefined();
      request("before", "joko_request_worktree", {});
      await vi.waitFor(() => expect(replies()).toMatchObject([{ id: "before", cancelled: true }]));
      const active = { ...context, binding, projectSnapshot: { commit, invoke } };
      await expect(adapter.inspectSession(binding, { ...ordinary, binding })).rejects.toMatchObject({ publicError: { code: "PI_RUNTIME_POLICY_MISMATCH" } });
      await expect(adapter.executeUserShell({ command: "pwd", excludeFromContext: true }, active)).rejects.toMatchObject({
        publicError: { code: "PI_REVIEW_OPERATION_DENIED" }
      });
      const prompt = { text: "read", disposition: "prompt" as const, images: [], files: [], mentions: [] };
      await expect(adapter.send({ ...prompt, text: "/plan" }, active)).rejects.toMatchObject({ publicError: { code: "PI_PROJECT_SNAPSHOT_INPUT" } });
      await adapter.send(prompt, active);
      request("read", "joko_project_query", { operation: "snapshot_read", arguments_json: '{"path":"dir/file.txt"}' });
      await vi.waitFor(() => expect(replies()[1]).toMatchObject({ id: "read", value: "bounded result" }));
      expect(invoke).toHaveBeenCalledWith({ kind: "query", operation: "snapshot_read", callId: "read", args: { path: "dir/file.txt" } }, active.signal);
      request("shell", "bash", {});
      request("write", "joko_project_query", { operation: "write", arguments_json: "{}" });
      request("redirect", "joko_request_worktree", { path: "/tmp" });
      request("purpose", "joko_request_worktree", { purpose: "task" });
      request("unknown", "joko_project_query", { operation: "snapshot_list", arguments_json: "{}", extra: true });
      request("array", "joko_project_query", { operation: "snapshot_list", arguments_json: "[]" });
      request("oversize", "joko_project_query", { operation: "snapshot_list", arguments_json: "{}" + " ".repeat(16383) });
      await vi.waitFor(() => expect(replies().filter(response => response.cancelled === true)).toHaveLength(8));
      request("activate", "joko_request_worktree", {});
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith({ kind: "checkout", callId: "activate" }, active.signal));
      child.settle();
      await vi.waitFor(() => expect(events.some(event => event.type === "done")).toBe(true));
      request("late", "joko_request_worktree", {});
      await vi.waitFor(() => expect(replies().at(-1)).toMatchObject({ id: "late", cancelled: true }));
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(events)).not.toContain(PROJECT_SNAPSHOT_PREFIX);
      await adapter.closeSession(binding, active);
      await adapter.resumeSession(binding, { ...ordinary, binding, activeLocalWorktree: true });
      expect(specs).toHaveLength(2);
      expect(argument(specs[1]!.args, "--session")).toBe(binding.opaqueRef);
      expect(specs[1]!.args).not.toContain("--no-builtin-tools");
      expect(JSON.parse(specs[1]!.env.JOKO_PI_CHECKOUT_TOOLS!)).toEqual(["read", "bash", "edit", "write"]);
      expect(specs[1]!.env.JOKO_PI_PROJECT_SNAPSHOT).toBeUndefined();
      expect(specs[1]!.env.JOKO_INPUT_HANDOFF_ROUTE).toBe("owner");
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  it("does not grant the owner askpass route to a native read-only review", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-review-askpass-")), specs: PiProcessSpec[] = [];
    const taskShellEnv = vi.fn(() => ({ JOKO_INPUT_HANDOFF_ROUTE: "private-owner-route" }));
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1", taskShellEnv,
      processFactory: spec => { specs.push(spec); return new ScriptedPiProcess(spec) as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "review-askpass", backendId: "pi", displayName: "Review", workspaceRoot: directory, managed: true, trusted: true };
    const context = { ...makeContext(target, []), runtimePolicy: "review_read_only" as const };
    try {
      await adapter.createSession({ target, runtimePolicy: "review_read_only", fastMode: false, permissionMode: "ask" }, context);
      expect(taskShellEnv).not.toHaveBeenCalled(); expect(specs[0]!.env).not.toHaveProperty("JOKO_INPUT_HANDOFF_ROUTE");
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  it.each([{ revoked: false, withImage: false, tidy: false }, { revoked: true, withImage: false, tidy: false },
    { revoked: false, withImage: true, tidy: false }, { revoked: false, withImage: false, tidy: true }])
    ("uses the exact native account model without tools or durable credential files (revoked=$revoked, images=$withImage, tidy=$tidy)", async ({ revoked, withImage, tidy }) => {
    const home = await mkdtemp(join(tmpdir(), "joko-native-review-")); let current = true;
    const initial = { type: "oauth" as const, access: "private-access", refresh: "private-refresh", expires: Date.now() + 60_000 };
    const refreshed = { ...initial, access: "refreshed-access" }, persisted = vi.fn(async () => ({ catalogGeneration: 2, credentialReferenceId: "native" }));
    const model = { provider: "openai-codex", id: "exact-native", input: ["text", "image"] };
    const complete = vi.fn(async (_model: unknown, _context: unknown, _options: unknown) => {
      if (revoked) current = false;
      await captured!.credentials!.modify("openai-codex", async () => refreshed);
      return { stopReason: "stop", content: [{ type: "text", text: "approved" }] };
    });
    let captured: Parameters<typeof ModelRuntime.create>[0];
    const create = vi.spyOn(ModelRuntime, "create").mockImplementation(async options => { captured = options;
      return { getModel: () => model, complete } as unknown as ModelRuntime;
    });
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, catalogGeneration: 1, nativeAuthProviderIds: ["openai-codex"],
      nativeModels: [{ providerId: "openai-codex", modelId: "exact-native", displayName: "Exact", api: "openai-responses", contextWindow: 32_000, maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      loadNativeAuth: () => ({ catalogGeneration: 1, credentials: { "openai-codex": initial } }), persistNativeAuth: persisted });
    try {
      const images = withImage ? [{ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }] : [];
      const result = adapter.inferNativeText({ providerId: "openai-codex", modelId: "exact-native", backendInstanceGeneration: 0, system: "Review", user: "Action", images,
        ...(tidy ? { purpose: "memory_tidy", timeoutMs: 12 * 60_000 } : { timeoutMs: 10_000 }),
        signal: new AbortController().signal, assertCurrent: () => { if (!current) throw new Error("Revoked"); }, assertModelAllowed: (provider, id) => { expect([provider, id]).toEqual(["openai-codex", "exact-native"]); } });
      if (revoked) await expect(result).rejects.toThrow("Revoked"); else await expect(result).resolves.toBe("approved");
      expect(captured).toMatchObject({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
      expect(complete).toHaveBeenCalledWith(model, { systemPrompt: "Review", messages: [{ role: "user", content: [{ type: "text", text: "Action" }, ...withImage ? [{ type: "image", data: "AQID", mimeType: "image/png" }] : []], timestamp: expect.any(Number) }] }, expect.objectContaining({ cacheRetention: "none", maxTokens: 512 }));
      expect(persisted).toHaveBeenCalledTimes(revoked ? 0 : 1); await expect(access(join(home, "auth.json"))).rejects.toThrow();
    } finally { create.mockRestore(); await adapter.dispose(); await rm(home, { recursive: true, force: true }); }
  });
  it("uses tree context only when statistics omit it, within the current branch and compaction boundary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-context-tree-"));
    const options = { treeLeafId: "current", tree: [{
      entry: { type: "message", id: "root", parentId: null,
        message: { role: "user", content: [{ type: "text", text: "root" }] } },
      children: [
        { entry: { type: "message", id: "current", parentId: "root",
          message: { role: "assistant", usage: { input: 40, cacheRead: 10, cacheWrite: 5, output: 200 } } }, children: [
          { entry: { type: "compaction", id: "compacted", parentId: "current", summary: "Short context", firstKeptEntryId: "root", tokensBefore: 55 }, children: [
            { entry: { type: "message", id: "failed", parentId: "compacted",
              message: { role: "assistant", stopReason: "error", usage: { input: 20 } } }, children: [
              { entry: { type: "message", id: "empty-usage", parentId: "failed",
                message: { role: "assistant", usage: { input: 0, output: 1 } } }, children: [
                { entry: { type: "message", id: "next", parentId: "empty-usage",
                  message: { role: "assistant", usage: { input: 10, cacheRead: 2, cacheWrite: 1, output: 4 } } }, children: [] }
              ] }
            ] }
          ] }
        ] },
        { entry: { type: "message", id: "other", parentId: "root",
          message: { role: "assistant", usage: { input: 800, cacheRead: 100, cacheWrite: 100 } } }, children: [] }
      ]
    }] };
    let process!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory,
      versionProbe: async () => "pi 0.85.1",
      processFactory: spec => (process = new ScriptedPiProcess(spec, options)) as unknown as PiProcessHandle });
    const target: TargetDescriptor = { id: "context-target", backendId: adapter.id,
      displayName: "Context", workspaceRoot: directory, managed: true, trusted: true };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, permissionMode: "ask", fastMode: false }, context);
      const bound = { ...context, binding };
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: 18 });
      process.contextUsageUnknown = true;
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: undefined, contextWindow: 32_768, totalTokens: 18 });
      process.contextUsageUnavailable = true;
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({
        contextTokens: 55, contextWindow: 32_768, totalTokens: 18
      });
      options.treeLeafId = "other";
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: 1_000 });
      options.treeLeafId = "root";
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: 0 });
      options.treeLeafId = "empty-usage";
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: undefined, totalTokens: 18 });
      options.treeLeafId = "next";
      expect((await adapter.inspectSession(binding, bound)).usage).toMatchObject({ contextTokens: 13, totalTokens: 18 });
    } finally {
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses a process-private working context and compaction reserve while preserving the same binding and public capacity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-working-context-")); const processes: ScriptedPiProcess[] = [];
    let budget: number | undefined = 16_000;
    let threshold: number | undefined;
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1",
      providers: [{ id: "local", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 2_048 }] }],
      resolveModelAutoCompactionThreshold: (_context, selection) => selection.providerId === "local" && selection.modelId === "test-model" ? threshold : undefined,
      processFactory: spec => {
        const child = new ScriptedPiProcess(spec);
        const models = JSON.parse(readFileSync(join(spec.env["PI_CODING_AGENT_DIR"]!, "models.json"), "utf8"));
        child.model.contextWindow = models.providers.local.models[0].contextWindow;
        if (processes.length > 0) child.sessionId = processes[0]!.sessionId;
        processes.push(child); return child as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "working-target", backendId: adapter.id, displayName: "Working", workspaceRoot: directory, managed: true, trusted: true };
    const base = { ...makeContext(target, []), resolveModelWorkingContext: () => budget };
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, base), bound = { ...base, binding };
      const reserve = async () => JSON.parse(await readFile(join(processes.at(-1)!.spec.env["PI_CODING_AGENT_DIR"]!, "settings.json"), "utf8")).compaction.reserveTokens;
      expect(await reserve()).toBe(32_768 - 12_000);
      expect((await adapter.describe()).models.find(model => model.modelId === "test-model")!.contextWindow).toBe(32_768);
      threshold = 50;
      await adapter.refreshModelWorkingContext(bound);
      expect(await reserve()).toBe(32_768 - 8_000);
      expect(processes[0]!.exitCode).toBe(0);
      expect((await adapter.inspectSession(binding, bound)).binding).toEqual(binding);
      await adapter.refreshModelWorkingContext({ ...bound, resolveModelAutoCompactionThreshold: () => undefined });
      expect(await reserve()).toBe(32_768 - 12_000);
      await adapter.refreshModelWorkingContext({ ...bound, resolveModelAutoCompactionThreshold: () => 64 });
      expect(await reserve()).toBe(32_768 - 10_240);
      threshold = undefined;
      await adapter.refreshModelWorkingContext(bound);
      expect(await reserve()).toBe(32_768 - 12_000);
      budget = 100_000_000; await adapter.refreshModelWorkingContext(bound);
      expect(processes.at(-1)!.sessionFile).toBe(binding.opaqueRef);
      expect(processes.at(-1)!.model.contextWindow).toBe(100_000_000);
      expect((await adapter.inspectSession(binding, bound)).binding).toEqual(binding);
      budget = undefined; await adapter.refreshModelWorkingContext(bound);
      expect(processes.at(-1)!.model.contextWindow).toBe(32_768);
      expect(await reserve()).toBe(0);
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  it("retains a live Pi process fence when working context retirement is unconfirmed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-working-retirement-")); const processes: ScriptedPiProcess[] = []; let budget = 12_000;
    let permitExit = false;
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1", shutdownTimeoutMs: 10,
      providers: [{ id: "local", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", models: [{ id: "test-model", contextWindow: 32_768 }] }],
      processFactory: spec => {
        const child = new ScriptedPiProcess(spec), original = child.kill.bind(child);
        child.kill = signal => {
          if (permitExit) return original(signal);
          child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
          return false;
        };
        if (processes.length > 0) child.sessionId = processes[0]!.sessionId;
        processes.push(child); return child as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "retirement-target", backendId: adapter.id, displayName: "Working", workspaceRoot: directory, managed: true, trusted: true };
    const base = { ...makeContext(target, []), resolveModelWorkingContext: () => budget };
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, base), bound = { ...base, binding };
      const oldHome = processes[0]!.spec.env["PI_CODING_AGENT_DIR"]!;
      const originalMaterial = join(oldHome, "retirement-canary");
      await writeFile(originalMaterial, "original runtime material", { mode: 0o600 });
      budget = 20_000; await expect(adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
      await expect(adapter.closeSession(binding, bound)).rejects.toMatchObject({ publicError: { code: "PI_PROCESS_KILL_UNCONFIRMED" } });
      await expect(access(join(oldHome, "settings.json"))).resolves.toBeUndefined();
      await expect(readFile(originalMaterial, "utf8")).resolves.toBe("original runtime material");
      expect(processes[0]!.exitCode).toBeNull();
      expect(processes).toHaveLength(1);
      await expect(adapter.send({ text: "retained", images: [], files: [], mentions: [], disposition: "steer" }, bound)).rejects.toMatchObject({ publicError: { code: "PI_WORKING_CONTEXT_UNCONFIRMED" } });
      permitExit = true; budget = 12_000; await adapter.refreshModelWorkingContext(bound);
      expect(processes).toHaveLength(2); expect(processes[1]!.sessionFile).toBe(binding.opaqueRef);
      expect(processes[0]!.exitCode).toBe(0);
      await expect(access(originalMaterial)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { permitExit = true; await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  it("isolates explicit skills for an empty shelf while retaining the native policy bridge", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-explicit-")); const specs: PiProcessSpec[] = [];
    const adapter = createPiAdapter({ agentHome: join(root, "agent"), sessionRoot: join(root, "sessions"), versionProbe: async () => "pi 99.99.99-latest-test",
      resolveNativeSkills: async () => [], resolveNativeSkillPolicy: () => ({ mode: "explicit", assertCurrent: () => undefined }),
      processFactory: spec => { specs.push(spec); return new ScriptedPiProcess(spec) as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "explicit-home", backendId: "pi", displayName: "Home", workspaceRoot: root, managed: true, trusted: true };
    try { const context = makeContext(target, []), binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      expect(specs[0]!.args).toContain("--no-skills"); expect(specs[0]!.args).not.toContain("--skill"); expect(specs[0]!.args).toContain("--extension");
      await adapter.closeSession(binding, { ...context, binding });
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });
  it("attests a built-in Skill only from its exact observed native mount", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-builtin-")), source = join(root, "source"), workspace = join(root, "workspace");
    await mkdir(source); await mkdir(workspace);
    const body = "---\nname: joko-plugin-creator\ndescription: Create plugins\n---\nCreate the requested plugin.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const adapter = createPiAdapter({ agentHome: join(root, "agent"), sessionRoot: join(root, "sessions"), versionProbe: async () => "pi 99.99.99-test",
      resolveNativeSkills: async () => [{ sourcePath: source, resource: { id: "builtin-owned", name: "joko-plugin-creator", kind: "skill", source: "builtin", state: "approved", revision, resourceVersion: 1n,
        trustedBuiltin: { id: "plugin_creator", revision } }, assertCurrent: () => undefined }],
      processFactory: spec => { const mount = spec.args[spec.args.indexOf("--skill") + 1]!;
        return new ScriptedPiProcess(spec, { commands: [
          { name: "joko-plugin-creator", source: "skill", sourceInfo: { path: join(mount, "SKILL.md") } },
          { name: "same-name-user-skill", source: "skill", sourceInfo: { path: join(source, "SKILL.md") } }
        ] }) as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "builtin-home", backendId: "pi", displayName: "Home", workspaceRoot: workspace, managed: true, trusted: true };
    try {
      const context = makeContext(target, []), binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const commands = await adapter.getCommands({ ...context, binding });
      expect(commands.find(command => command.resourceId === "builtin-owned")?.builtinSkill).toEqual({ id: "plugin_creator", revision });
      expect(commands.find(command => command.name === "same-name-user-skill")?.builtinSkill).toBeUndefined();
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("launches personal skill discovery through native argv and fences revoked originals before a prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-personal-")), source = join(root, "source"), workspace = join(root, "workspace");
    await mkdir(source); await mkdir(workspace);
    const body = "---\nname: report\ndescription: Prepare reports\n---\nComplete original instructions.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    let current = true; const specs: PiProcessSpec[] = [], processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({ agentHome: join(root, "agent-home"), sessionRoot: join(root, "session-root"), versionProbe: async () => "pi 99.99.99-latest-test",
      resolveNativeSkills: async () => [{ sourcePath: source, resource: { id: "personal-report", name: "Report", kind: "skill", source: "managed", state: "approved", revision, resourceVersion: 3n },
        assertCurrent: () => { if (!current) throw Error("Private approval retired"); },
        personal: { slug: "report", name: "Report", description: "Long metadata ".repeat(2_000), updatedAt: "2026-10-12", frontmatterBytes: 30_000, bodyStartLine: 5 } }],
      processFactory: spec => { specs.push(spec); const path = spec.args[spec.args.indexOf("--skill") + 1]!;
        const process = new ScriptedPiProcess(spec, { commands: [{ name: "personal-skill-library", description: "Search skills", source: "skill", sourceInfo: { path: join(path, "SKILL.md") } }] });
        processes.push(process); return process as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "personal-home", backendId: "pi", displayName: "Home", workspaceRoot: workspace, managed: true, trusted: true };
    try {
      const context = makeContext(target, []), binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const path = specs[0]!.args[specs[0]!.args.indexOf("--skill") + 1]!;
      expect(path).toContain("personal-skill-library"); expect(await readFile(join(path, "SKILL.md"), "utf8")).toContain("list_partner_skills");
      expect(await adapter.getResources({ ...context, binding })).toEqual([]); current = false;
      await expect(adapter.send({ text: "Use reports.", images: [], files: [], mentions: [], disposition: "prompt" }, { ...context, binding })).rejects.toMatchObject({ publicError: { code: "SKILL_RUNTIME_AUTHORITY_INVALID" } });
      expect(processes[0]!.commands.filter(command => command["type"] === "prompt")).toEqual([]);
      current = true; await adapter.closeSession(binding, { ...context, binding }); await expect(readFile(join(path, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe(body);
    } finally { current = true; await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("validates canonical Windows device-peer Targets without treating them as POSIX or SSH", async () => {
    const validateRemoteWorkspace = vi.fn(async () => undefined);
    const adapter = createPiAdapter({
      agentHome: process.cwd(),
      sessionRoot: process.cwd(),
      versionProbe: async () => "pi 99.1.0",
      providers: [],
      validateRemoteWorkspace
    });
    const peerTarget: TargetDescriptor = {
      id: "pi-peer-win32",
      backendId: "pi",
      displayName: "Windows peer",
      workspaceRoot: process.cwd(),
      managed: false,
      trusted: true,
      remoteWorkspace: {
        kind: "device_peer",
        controllerDeviceId: "controller-device",
        targetDeviceId: "windows-device",
        workspaceRoot: "C:\\Joko\\Workspace"
      }
    };
    const peerBinding = peerTarget.remoteWorkspace;
    if (peerBinding?.kind !== "device_peer") throw new Error("Expected the device-peer test binding.");
    await expect(adapter.validateTarget(peerTarget)).resolves.toBeUndefined();
    expect(validateRemoteWorkspace).toHaveBeenCalledWith(peerTarget);
    await expect(adapter.validateTarget({
      ...peerTarget,
      remoteWorkspace: { ...peerBinding, workspaceRoot: "C:/Joko/Workspace" }
    })).rejects.toMatchObject({ publicError: { code: "PI_REMOTE_WORKSPACE_INVALID" } });
    await expect(adapter.validateTarget({
      ...peerTarget,
      remoteWorkspace: { ...peerBinding, controllerDeviceId: "windows-device" }
    })).rejects.toMatchObject({ publicError: { code: "PI_REMOTE_WORKSPACE_INVALID" } });
    expect(validateRemoteWorkspace).toHaveBeenCalledTimes(1);
    for (const workspaceRoot of ["C:\\Joko\\Workspace ", "/workspace\t", "/workspace/../sibling"]) {
      await expect(adapter.validateTarget({ ...peerTarget, remoteWorkspace: { ...peerBinding, workspaceRoot } }))
        .rejects.toMatchObject({ publicError: { code: "PI_REMOTE_WORKSPACE_INVALID" } });
    }
    const literalPeerTarget = { ...peerTarget, remoteWorkspace: { ...peerBinding, workspaceRoot: "/project " } };
    await adapter.validateTarget(literalPeerTarget);
    expect(validateRemoteWorkspace).toHaveBeenCalledTimes(2);
    expect(validateRemoteWorkspace).toHaveBeenLastCalledWith(literalPeerTarget);
    await adapter.dispose();
  });
  it("stages only selected Skills and their assets for an explicit paired Partner Home", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-peer-partner-skills-"));
    const workspace = join(directory, "workspace");
    const allowed = join(directory, "allowed"), ambient = join(directory, "ambient");
    await Promise.all([mkdir(workspace), mkdir(allowed), mkdir(ambient)]);
    const sourceText = "---\nname: allowed\ndescription: Selected partner resource\n---\nUse its original relative asset.\n";
    const asset = "The selected resource's intact asset.";
    await Promise.all([writeFile(join(allowed, "SKILL.md"), sourceText), writeFile(join(allowed, "asset.txt"), asset),
      writeFile(join(ambient, "SKILL.md"), "---\nname: ambient\ndescription: Unselected global resource\n---\nKeep this on its original node.\n")]);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0asset.txt\0${Buffer.byteLength(asset)}\0`).update(asset)
      .update(`F\0SKILL.md\0${Buffer.byteLength(sourceText)}\0`).update(sourceText).digest("hex")}`;
    let policyCurrent = true;
    const launches: Array<{ readonly spec: PiProcessSpec; readonly mounts: readonly string[] }> = [];
    const adapter = createPiAdapter({ agentHome: join(directory, "agent"), sessionRoot: join(directory, "sessions"),
      versionProbe: async () => "pi 99.99.99-peer-partner-test", validateRemoteWorkspace: async () => undefined,
      includeManagedSubagentTools: () => false,
      managedResources: { extensions: [], skills: [ambient], prompts: [], packages: [],
        resources: [{ id: "unselected", name: "ambient", kind: "skill", state: "approved", source: "managed", runtimePath: ambient }] },
      resolveNativeSkillPolicy: ({ target }) => target.id === "partner" ? { mode: "explicit", assertCurrent: () => {
        if (!policyCurrent) throw new Error("Original Partner Skill selection retired.");
      } } : undefined,
      resolveNativeSkills: async () => [{ sourcePath: allowed, resource: { id: "selected", name: "allowed", kind: "skill", state: "approved",
        source: "managed", revision, resourceVersion: 1n }, assertCurrent: () => undefined }],
      processFactory: async spec => {
        spec.assertStartupCurrent?.();
        const paths = spec.args.flatMap((value, index) => value === "--skill" ? [spec.args[index + 1]!] : []);
        const mounts = await Promise.all(paths.map(path => readFile(join(path, "SKILL.md"), "utf8")));
        if (mounts.includes(sourceText)) await expect(readFile(join(paths[0]!, "asset.txt"), "utf8")).resolves.toBe(asset);
        launches.push({ spec, mounts });
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const partner: TargetDescriptor = { id: "partner", backendId: "pi", displayName: "Paired Partner", workspaceRoot: workspace,
      trusted: true, managed: true, remoteWorkspace: { kind: "device_peer", controllerDeviceId: "controller", targetDeviceId: "peer",
        workspaceRoot: "/home/agent/partner" } };
    try {
      const context = makeContext(partner, []);
      const binding = await adapter.createSession({ target: partner, fastMode: false, permissionMode: "ask" }, context);
      expect(launches[0]?.mounts).toEqual([sourceText]);
      expect(launches[0]?.spec.args).toContain("--no-skills");
      expect(launches[0]?.spec.assertStartupCurrent).toBeTypeOf("function");
      policyCurrent = false;
      expect(() => launches[0]!.spec.assertStartupCurrent!()).toThrow("Original Partner Skill selection retired.");
      policyCurrent = true;
      await adapter.closeSession(binding, { ...context, binding });

      const ordinary = { ...partner, id: "ordinary" };
      const ordinaryContext = { ...makeContext(ordinary, []), sessionId: "ordinary-peer-session" };
      const ordinaryBinding = await adapter.createSession({ target: ordinary, fastMode: false, permissionMode: "ask" }, ordinaryContext);
      expect(launches[1]?.mounts).toEqual([expect.stringContaining("Keep this on its original node.")]);
      await adapter.closeSession(ordinaryBinding, { ...ordinaryContext, binding: ordinaryBinding });
    } finally { policyCurrent = true; await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  it("rejects start navigation without an active owner and structured workspace references without spawning a runtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-start-boundary-"));
    const processFactory = vi.fn((): PiProcessHandle => { throw new Error("No native runtime should start"); });
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1", processFactory });
    try {
      expect((await adapter.describe()).capabilities.get("session.rewind_to_start")).toMatchObject({ supported: true, options: ["service_node_only"] });
      const target: TargetDescriptor = { id: "target-start", backendId: adapter.id, displayName: "Start", workspaceRoot: directory, managed: false, trusted: true };
      await expect(adapter.navigateTree({ kind: "session_start" }, false, makeContext(target, []), undefined, navigationAuthority)).rejects.toMatchObject({ publicError: { code: "PI_RUNTIME_NOT_ACTIVE" } });
      for (const mention of [
        { kind: "artifact", label: "Export", reference: "artifact-one", sourceSessionId: "source-task" },
        { kind: "workspace_file", label: "lines", reference: "src/main.ts", lineRange: { startLine: 1, endLine: 2 } }
      ] as const) {
        await expect(adapter.send({ text: "", images: [], files: [], mentions: [mention], disposition: "prompt" }, makeContext(target, [])))
          .rejects.toMatchObject({ publicError: { code: "PI_MENTION_KIND_UNSUPPORTED", stateMayHaveChanged: false } });
      }
      expect(processFactory).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["session_start", "empty-branch", "root-user", "root-custom"] as const)("replaces %s with a registered detached empty context while preserving the source owner", async (boundary) => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-start-replacement-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-start-workspace-"));
    const root = boundary === "root-custom" ? {
      id: "root-custom", parentId: null, type: "custom_message", timestamp: new Date(0).toISOString(),
      customType: "notice", content: "old context", display: true
    } : {
      id: "root-user", parentId: null, type: "message", timestamp: new Date(0).toISOString(),
      message: { role: "user", content: "old context", timestamp: 0 }
    };
    const processes: ScriptedPiProcess[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome: home, sessionRoot: home, versionProbe: async () => "pi 99.1.0-start",
      processFactory: (spec) => {
        const source = processes.length === 0;
        const process = new ScriptedPiProcess(spec, source ? {
          historyResponseData: { entries: [root], leafId: boundary === "empty-branch" ? null : root.id },
          tree: [{ entry: root, children: [] }]
        } : { historyResponseData: { entries: [], leafId: null } });
        if (!source) process.sessionId = String((JSON.parse(readFileSync(process.sessionFile, "utf8")) as { id: string }).id);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "start-target", backendId: "pi", displayName: "Start", workspaceRoot: workspace, managed: true, trusted: true };
    const base = makeContext(target, events);
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, base);
      const source = { ...base, binding };
      const sourceBytes = await readFile(binding.opaqueRef);
      const recordBinding = vi.fn((replacement: NativeSessionBinding) => {
        expect(replacement.generation).toBe(binding.generation + 1);
        expect(replacement.opaqueRef).not.toBe(binding.opaqueRef);
        expect(processes).toHaveLength(1);
        expect(() => readFileSync(replacement.opaqueRef)).toThrow();
      });
      const eventCount = events.length;
      const navigation = await adapter.navigateTree(boundary === "session_start" || boundary === "empty-branch" ? { kind: "session_start" }
        : { kind: "native_entry", entryId: boundary }, false, source, undefined, { recordBinding });
      if (navigation.kind !== "replacement") throw new Error("Expected detached start navigation.");
      expect(recordBinding).toHaveBeenCalledExactlyOnceWith(navigation.binding);
      expect(navigation.nativeHistory).toMatchObject({ events: [], activeLineage: [], activeNavigationTarget: { kind: "session_start" } });
      expect(await readFile(binding.opaqueRef)).toEqual(sourceBytes);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[0]?.commands.some((command) => ["new_session", "fork", "prompt", "abort"].includes(String(command.type)))).toBe(false);
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      expect(events).toHaveLength(eventCount);
      await expect(adapter.getState(source)).resolves.toMatchObject({ sessionFile: binding.opaqueRef });
    } finally {
      await adapter.dispose();
    }
  });

  it("installs SSH project grants only after checking the Host and confirms their remote removal", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-ssh-roots-"));
    let file = "";
    const flushRuntimeControl = vi.fn(async (_signal: AbortSignal) => undefined);
    const validateSshExtraDirectories = vi.fn(async () => undefined), assertExtraDirectoriesCurrent = vi.fn();
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, versionProbe: async () => "pi 99.1.0-remote",
      validateRemoteWorkspace: async () => undefined, includeManagedSubagentTools: () => false,
      processFactory: spec => {
        file = spec.env.JOKO_PI_CONTROL_FILE!;
        return Object.assign(new ScriptedPiProcess(spec), { flushRuntimeControl }) as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "ssh-roots", backendId: "pi", displayName: "Remote", workspaceRoot: home,
      managed: false, trusted: true, remoteWorkspace: { kind: "ssh", hostTargetId: "source", hostId: "host", workspaceRoot: "/project" } };
    const extraDirectories = ["/opt/Docs", "/opt/docs"].map(path => ({ id: path, path, access: "read_write" as const }));
    const input = { target, fastMode: false, permissionMode: "ask" as const };
    const original = { ...makeContext(target, []), extraDirectories };
    try {
      await expect(adapter.createSession(input, original)).rejects.toMatchObject({ publicError: { code: "PI_REMOTE_DIRECTORY_UNAVAILABLE" } });
      expect(file).toBe("");
      const context = { ...original, validateSshExtraDirectories, assertExtraDirectoriesCurrent };
      const binding = await adapter.createSession(input, context);
      expect(validateSshExtraDirectories).toHaveBeenCalledWith(extraDirectories, context.signal);
      expect(assertExtraDirectoriesCurrent).toHaveBeenCalledWith(extraDirectories);
      const roots = async () => JSON.parse(await readFile(file, "utf8")).approvedRoots;
      expect(await roots()).toEqual(extraDirectories.map(({ path, access }) => ({ path, access })));
      validateSshExtraDirectories.mockRejectedValueOnce(new Error("Host changed"));
      await expect(adapter.setExtraDirectories([extraDirectories[0]!], { ...context, binding })).rejects.toThrow("Host changed");
      expect(await roots()).toHaveLength(2);
      await adapter.setExtraDirectories([], { ...context, binding });
      expect(await roots()).toEqual([]);
      expect(flushRuntimeControl).toHaveBeenCalledOnce();
      flushRuntimeControl.mockRejectedValueOnce(new Error("Host offline"));
      await expect(adapter.setExtraDirectories(extraDirectories, { ...context, binding })).rejects.toThrow("Host offline");
    } finally { await adapter.dispose(); }
  });

  it.each([false, true])("scopes remote navigation lifecycle to replacement boundaries with empty source %s", async (empty) => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-remote-navigation-"));
    const root = { id: "root-user", parentId: null, type: "message", timestamp: new Date(0).toISOString(),
      message: { role: "user", content: "source context", timestamp: 0 } };
    const assistant = { id: "assistant", parentId: root.id, type: "message", timestamp: new Date(1).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "reply" }], timestamp: 1,
        api: "openai-responses", provider: "test-provider", model: "test-model", stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
    const processes: ScriptedPiProcess[] = [];
    const remoteNavigationOwner = { prepare: vi.fn(async () => undefined), beginShadow: vi.fn(async () => undefined),
      adopt: vi.fn(async () => undefined), cleanup: vi.fn(async () => undefined) };
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, versionProbe: async () => "pi 99.1.0-remote-start",
      validateRemoteWorkspace: async () => undefined, remoteNavigationOwner,
      includeManagedSubagentTools: () => false,
      processFactory: (spec) => {
        const source = processes.length === 0;
        const runtime = new ScriptedPiProcess(spec, source ? { historyResponseData: { entries: empty ? [] : [root, assistant], leafId: empty ? null : assistant.id },
          tree: empty ? [] : [{ entry: root, children: [{ entry: assistant, children: [] }] }] }
          : { historyResponseData: { entries: [], leafId: null } });
        if (!source) runtime.sessionId = String((JSON.parse(readFileSync(runtime.sessionFile, "utf8")) as { id: string }).id);
        processes.push(runtime); return runtime as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "remote-start", backendId: "pi", displayName: "Remote", workspaceRoot: home,
      managed: true, trusted: true, remoteWorkspace: { kind: "ssh", hostTargetId: "host-target", hostId: "host", workspaceRoot: "/workspace" } };
    const context = { ...makeContext(target, []), operationId: "remote-start-operation" };
    try {
      expect((await adapter.describe()).capabilities.get("session.rewind_to_start")).toMatchObject({ supported: true });
      expect((await adapter.describe()).capabilities.get("session.rewind_to_start")?.options).toBeUndefined();
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const lifecycle = { operationId: context.operationId, kind: "navigate" as const, sourceSessionId: context.sessionId,
        sourceBinding: binding, sessionId: context.sessionId, target, sourceTarget: target };
      await expect(adapter.ownsNativeSessionDerivationLifecycle({ ...lifecycle, navigationTarget: { kind: "session_start" } })).resolves.toBe(!empty);
      await expect(adapter.ownsNativeSessionDerivationLifecycle({ ...lifecycle, navigationTarget: { kind: "native_entry", entryId: "root-user" } })).resolves.toBe(!empty);
      await expect(adapter.ownsNativeSessionDerivationLifecycle({ ...lifecycle, navigationTarget: { kind: "native_entry", entryId: "assistant" } })).resolves.toBe(false);
      const recordBinding = vi.fn();
      const result = await adapter.navigateTree({ kind: "session_start" }, false, { ...context, binding }, undefined, { recordBinding });
      expect(result.kind).toBe(empty ? "in_place" : "replacement");
      expect(remoteNavigationOwner.prepare).toHaveBeenCalledTimes(empty ? 0 : 1);
      expect(remoteNavigationOwner.beginShadow).toHaveBeenCalledTimes(empty ? 0 : 1);
      expect(recordBinding).toHaveBeenCalledTimes(empty ? 0 : 1);
      expect(processes[0]?.signalCode).toBeNull();
      if (!empty) expect(processes[1]?.signalCode).toBe("SIGTERM");
    } finally { await adapter.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it("keeps start navigation fail closed at receipt, cancellation and native-history confirmation", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-start-failure-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-start-failure-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    let cancelled: AbortController | undefined;
    const adapter = createPiAdapter({
      agentHome: home, sessionRoot: home, versionProbe: async () => "pi 99.1.0-start-failure",
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec);
        if (processes.length > 0) process.sessionId = String((JSON.parse(readFileSync(process.sessionFile, "utf8")) as { id: string }).id);
        processes.push(process);
        cancelled?.abort();
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "failure-target", backendId: "pi", displayName: "Start", workspaceRoot: workspace, managed: true, trusted: true };
    const base = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, base);
      const source = { ...base, binding };
      const rejected = vi.fn(() => { throw new Error("Durable receipt unavailable."); });
      await expect(adapter.navigateTree({ kind: "session_start" }, false, source, undefined, { recordBinding: rejected })).rejects.toThrow("Durable receipt unavailable.");
      expect(processes).toHaveLength(1);
      const recordBinding = vi.fn();
      processes[0]!.isStreaming = true;
      await expect(adapter.navigateTree({ kind: "session_start" }, false, source, undefined, { recordBinding })).rejects.toMatchObject({ publicError: { code: "PI_TREE_RUNTIME_BUSY", stateMayHaveChanged: false } });
      processes[0]!.isStreaming = false;
      await expect(adapter.navigateTree({ kind: "session_start" }, true, source, undefined, { recordBinding })).rejects.toMatchObject({ publicError: { code: "PI_TREE_START_SUMMARY_UNAVAILABLE" } });
      expect(recordBinding).not.toHaveBeenCalled();
      await expect(adapter.navigateTree({ kind: "session_start" }, false, source, undefined, { recordBinding })).rejects.toMatchObject({ publicError: { code: "PI_TREE_START_UNCONFIRMED", stateMayHaveChanged: true, retryable: false } });
      expect(recordBinding).toHaveBeenCalledOnce();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      cancelled = new AbortController();
      await expect(adapter.navigateTree({ kind: "session_start" }, false, { ...source, signal: cancelled.signal }, undefined, { recordBinding })).rejects.toMatchObject({ publicError: { code: "PI_TREE_START_UNCONFIRMED", stateMayHaveChanged: true, retryable: false } });
      expect(recordBinding).toHaveBeenCalledTimes(2);
      expect(processes[2]?.signalCode).toBe("SIGTERM");
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes).toHaveLength(3);
      await expect(adapter.getState(source)).resolves.toMatchObject({ sessionFile: binding.opaqueRef });
    } finally {
      await adapter.dispose();
    }
  });

  it("samples the Target-scoped MCP bridge exactly once per runtime spawn", { timeout: 20_000 }, async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-target-bridge-home-"));
    const firstWorkspace = await mkdtemp(join(tmpdir(), "joko-pi-target-bridge-first-"));
    const secondWorkspace = await mkdtemp(join(tmpdir(), "joko-pi-target-bridge-second-"));
    const specs: PiProcessSpec[] = [];
    const reservationToken = "r".repeat(43);
    const resolveMcpBridge = vi.fn((context: AdapterContext) => ({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      token: `bridge-${context.target.id}-${context.generation}`,
      nativeAuthReservationToken: reservationToken,
      nativeAuthLease: {
        endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
        catalogGeneration: 7,
        providerIds: ["local"],
        authenticatedProviderIds: ["local"]
      },
      tools: [{
        serverId: "browser",
        name: "list_tools",
        description: `Browser catalog for ${context.target.id}`,
        inputSchema: { type: "object", additionalProperties: false },
        requiresPermission: true
      }]
    }));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      resolveMcpBridge,
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const targets: readonly TargetDescriptor[] = [
      { id: "target-first", backendId: "pi", displayName: "First", workspaceRoot: firstWorkspace, managed: false, trusted: false },
      { id: "target-second", backendId: "pi", displayName: "Second", workspaceRoot: secondWorkspace, managed: false, trusted: false }
    ];

    try {
      for (const [index, target] of targets.entries()) {
        const context = { ...makeContext(target, []), sessionId: `session-${index + 1}`, generation: index + 3 };
        await adapter.createSession({
          target,
          providerId: "local",
          modelId: "test-model",
          fastMode: false,
          permissionMode: "ask"
        }, context);
      }

      expect(resolveMcpBridge).toHaveBeenCalledTimes(2);
      expect(resolveMcpBridge.mock.calls.map(([context]) => [context.target.id, context.generation])).toEqual([
        ["target-first", 3],
        ["target-second", 4]
      ]);
      for (const [index, target] of targets.entries()) {
        const spec = specs[index]!;
        const token = `bridge-${target.id}-${index + 3}`;
        expect(spec.env.JOKO_PI_MCP_TOKEN).toBe(token);
        expect(spec.env.JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN).toBe(reservationToken);
        expect(JSON.parse(spec.env.JOKO_PI_SECRET_ENV_NAMES!)).toContain("JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN");
        expect(JSON.parse(spec.env.JOKO_PI_SUBAGENT_CREDENTIAL_ENV_NAMES!))
          .not.toContain("JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN");
        const descriptorText = await readFile(spec.env.JOKO_PI_MCP_DESCRIPTOR_FILE!, "utf8");
        expect(descriptorText).not.toContain(token);
        expect(descriptorText).not.toContain(reservationToken);
        expect(JSON.parse(descriptorText)).toMatchObject({
          endpoint: "http://127.0.0.1:4318/internal/mcp",
          generation: index + 3,
          sessionId: `session-${index + 1}`,
          targetId: target.id,
          tools: [{ serverId: "browser", name: "list_tools", requiresPermission: true }]
        });
      }
    } finally {
      await adapter.dispose();
    }
  });

  it("omits collaboration tools and their process environment when the Session policy is disabled", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-collaboration-policy-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-collaboration-policy-workspace-"));
    const specs: PiProcessSpec[] = [];
    const includeManagedSubagentTools = vi.fn(() => false);
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      includeManagedSubagentTools,
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-policy",
      backendId: "pi",
      displayName: "Policy",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };

    try {
      await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, makeContext(target, []));
      expect(includeManagedSubagentTools).toHaveBeenCalledTimes(1);
      expect(valuesForArgument(specs[0]!.args, "--extension").map((path) => path.split(/[\\/]/u).at(-1))).toEqual([
        "joko-managed-silent-encrypted-retry.ts",
        "joko-managed-request-option-recovery.ts",
        "joko-managed-bridge.ts"
      ]);
      expect(specs[0]!.env).not.toHaveProperty("JOKO_PI_SUBAGENT_CREDENTIAL_ENV_NAMES");
      expect(specs[0]!.env).not.toHaveProperty("JOKO_PI_WORKER_SOFT_LIMIT");
      expect(specs[0]!.env).not.toHaveProperty("JOKO_PI_WORKER_HARD_LIMIT");
      expect(specs[0]!.env).not.toHaveProperty("JOKO_PI_WORKER_IDLE_RELEASE_MINUTES");
    } finally {
      await adapter.dispose();
    }
  });

  it("replays a local native deletion with the same durable operation identity", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-local-delete-replay-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-local-delete-replay-workspace-"));
    const target: TargetDescriptor = {
      id: "local-delete-replay-target",
      backendId: "pi",
      displayName: "Local delete replay",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const options = {
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions" as const,
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec: PiProcessSpec) => new ScriptedPiProcess(spec) as unknown as PiProcessHandle
    };
    const creation = createPiAdapter(options);
    const context = {
      ...makeContext(target, []),
      operationId: "session-delete-operation-1"
    };
    const binding = await creation.createSession({
      target,
      providerId: "local",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask"
    }, context);
    await creation.closeSession(binding, { ...context, binding });
    await creation.dispose();

    const firstAttempt = createPiAdapter(options);
    expect(firstAttempt.supportsDetachedSessionDeletion({ ...context, binding })).toBe(true);
    await firstAttempt.deleteSession(binding, { ...context, binding });
    await firstAttempt.dispose();
    await expect(access(binding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });

    const replay = createPiAdapter(options);
    try {
      await expect(replay.deleteSession(binding, { ...context, binding })).resolves.toBeUndefined();
      await expect(access(binding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(agentHome, "trash", "sessions"))).toHaveLength(1);
    } finally {
      await replay.dispose();
    }
  });

  it.each(["ready", "revoked", "changed"] as const)("finishes a retained remote delegated-run deletion journal before detached startup observation (%s)", async mode => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-remote-lineage-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-remote-lineage-workspace-"));
    const revision = createHash("sha256").update("empty remote lineage").digest("hex");
    const deletionReceipt = createHash("sha256").update("remote lineage deleted").digest("hex");
    const stopAndRemoveSession = vi.fn(async () => ({ terminalRunIds: [], removed: true as const, deletionReceipt }));
    const finalizeDeletion = vi.fn(async (_input: Parameters<PiManagedDurableStore["finalizeDeletion"]>[0]) => undefined);
    const scan = vi.fn(async () => ({ revision, unchanged: false, retryAfterMs: 500, runs: [] }));
    const disposeStore = vi.fn(async () => undefined);
    const store: PiManagedDurableStore = {
      scan,
      readTail: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      writeControl: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      writeRuntimeControl: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      stopAndRemoveSession,
      finalizeDeletion,
      dispose: disposeStore
    };
    const storeFor = vi.fn(async (_input: {
      readonly sessionId: string;
      readonly targetId: string;
      readonly bindingOpaqueRef: string;
      readonly generation: number;
    }) => store);
    let cleanupAllowed = true;
    const onManagedSubagentLineageRemoved = vi.fn(async () => {
      if (!cleanupAllowed) throw new Error("simulated service interruption after receipt persistence");
    });
    const processFactory = vi.fn((spec: PiProcessSpec) => (
      new ScriptedPiProcess(spec) as unknown as PiProcessHandle
    ));
    const options = {
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions" as const,
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      validateRemoteWorkspace: async () => undefined,
      managedDurableStoreRegistry: { storeFor },
      onManagedSubagentLineageRemoved,
      processFactory
    };
    const target: TargetDescriptor = {
      id: "remote-lineage-target",
      backendId: "pi",
      displayName: "Remote lineage",
      workspaceRoot: workspace,
      managed: true,
      trusted: false,
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-lineage-target", hostId: "fixture-host", workspaceRoot: "/workspace" }
    };
    const context = makeContext(target, []);
    const initial = createPiAdapter(options);
    const binding = await initial.createSession({
      target,
      providerId: "local",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask"
    }, context);
    await initial.closeSession(binding, { ...context, binding });
    await initial.dispose();

    const deletionContext = {
      ...context,
      generation: binding.generation + 1,
      binding
    };
    const observationDirectory = join(
      agentHome,
      "subagent-observations",
      managedSubagentSessionKey(context.sessionId)
    );
    const observationMarker = join(observationDirectory, "retained.json");
    await mkdir(observationDirectory, { recursive: true });
    await writeFile(observationMarker, "{}", "utf8");

    const interrupted = createPiAdapter(options);
    try {
      cleanupAllowed = false;
      await expect(interrupted.deleteSession(binding, deletionContext)).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_DELETE_INCOMPLETE", stateMayHaveChanged: true }
      });
      await expect(access(binding.opaqueRef)).resolves.toBeUndefined();
      await expect(access(observationMarker)).resolves.toBeUndefined();
    } finally {
      await interrupted.dispose();
    }

    const original = await readFile(binding.opaqueRef);
    const scanCallsBeforeRecovery = scan.mock.calls.length;
    cleanupAllowed = true;
    const recovered = createPiAdapter(options);
    try {
      if (mode === "revoked") finalizeDeletion.mockRejectedValueOnce(new Error("Original device is offline"));
      if (mode === "changed") finalizeDeletion.mockImplementationOnce(async () => {
        await writeFile(binding.opaqueRef, Buffer.concat([original, Buffer.from('{"type":"session_info","name":"later"}\n')]));
      });
      if (mode !== "ready") {
        await expect(recovered.observeDetachedSubagents(deletionContext)).rejects.toMatchObject({
          publicError: { code: "PI_SUBAGENT_DELETION_RECOVERY_INCOMPLETE" }
        });
        expect(await readdir(join(agentHome, "subagent-deletions"))).toHaveLength(1);
        const latest = await readFile(binding.opaqueRef);
        if (mode === "changed") {
          expect(latest.toString()).toContain("later");
          await expect(recovered.observeDetachedSubagents(deletionContext)).rejects.toThrow("snapshot changed");
          expect(finalizeDeletion).toHaveBeenCalledOnce();
          await writeFile(binding.opaqueRef, original);
        } else expect(latest).toEqual(original);
      }
      await recovered.observeDetachedSubagents(deletionContext);

      const retries = mode === "ready" ? 0 : mode === "revoked" ? 1 : 2;
      expect(storeFor).toHaveBeenCalledTimes(3 + retries);
      expect(storeFor.mock.calls[1]?.[0]).toMatchObject({
        sessionId: context.sessionId,
        targetId: target.id,
        bindingOpaqueRef: binding.opaqueRef,
        generation: binding.generation + 1
      });
      expect(storeFor.mock.calls[2]?.[0]).toEqual(storeFor.mock.calls[1]?.[0]);
      expect(stopAndRemoveSession).toHaveBeenCalledExactlyOnceWith({
        sessionId: context.sessionId,
        sessionKey: managedSubagentSessionKey(context.sessionId),
        timeoutMs: 5_000
      });
      expect(finalizeDeletion).toHaveBeenCalledTimes(mode === "ready" ? 1 : 2);
      expect(finalizeDeletion).toHaveBeenLastCalledWith({
        sessionId: context.sessionId,
        sessionKey: managedSubagentSessionKey(context.sessionId),
        deletionReceipt,
        nativeSession: { fileName: basename(binding.opaqueRef), nativeSessionId: binding.nativeSessionId,
          sha256: createHash("sha256").update(original).digest("hex"), recoveryKey: expect.stringMatching(/^[a-f0-9]{64}$/u) }
      });
      expect(finalizeDeletion.mock.calls[0]).toEqual(finalizeDeletion.mock.calls.at(-1));
      expect(onManagedSubagentLineageRemoved).toHaveBeenCalledTimes(2 + retries);
      expect(onManagedSubagentLineageRemoved).toHaveBeenLastCalledWith({
        sessionId: context.sessionId,
        targetId: target.id
      });
      expect(scan).toHaveBeenCalledTimes(scanCallsBeforeRecovery);
      expect(processFactory).toHaveBeenCalledTimes(1);
      expect(disposeStore).toHaveBeenCalledTimes(3 + retries);
      await expect(access(binding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(observationDirectory)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(agentHome, "subagent-deletions"))).toEqual([]);
    } finally {
      await recovered.dispose();
    }
  });

  it("fails closed on unsafe or conflicting retained remote deletion journals", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-remote-deletion-journal-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-remote-deletion-journal-workspace-"));
    const target: TargetDescriptor = {
      id: "remote-deletion-journal-target",
      backendId: "pi",
      displayName: "Remote deletion journal",
      workspaceRoot: workspace,
      managed: true,
      trusted: false,
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-deletion-journal-target", hostId: "fixture-host", workspaceRoot: "/workspace" }
    };
    const binding: NativeSessionBinding = {
      opaqueRef: join(agentHome, "native-session.jsonl"),
      generation: 1
    };
    const context = { ...makeContext(target, []), binding };
    const bindingDigest = createHash("sha256").update(binding.opaqueRef).digest("hex");
    const deletionRoot = join(agentHome, "subagent-deletions");
    const journalPath = (scope: "session" | "lineage"): string => {
      const key = createHash("sha256").update([
        scope,
        context.sessionId,
        target.id,
        bindingDigest
      ].join("\u0000")).digest("hex");
      return join(deletionRoot, `${key}.json`);
    };
    const storeFor = vi.fn(async () => {
      throw new Error("unsafe deletion recovery must not acquire remote storage");
    });
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [],
      managedDurableStoreRegistry: { storeFor }
    });
    try {
      await mkdir(journalPath("session"), { recursive: true });
      await expect(adapter.observeDetachedSubagents(context)).rejects.toThrow(
        "remote managed Subagent deletion retry journal is unsafe"
      );

      await rm(journalPath("session"), { recursive: true, force: false });
      const deletionReceipt = createHash("sha256").update("retained deletion").digest("hex");
      for (const scope of ["session", "lineage"] as const) {
        const trashRecoveryKey = createHash("sha256").update([
          "native-trash",
          context.sessionId,
          target.id,
          bindingDigest,
          deletionReceipt
        ].join("\u0000")).digest("hex");
        await writeFile(journalPath(scope), JSON.stringify({
          format: 1,
          scope,
          sessionId: context.sessionId,
          targetId: target.id,
          sessionKey: managedSubagentSessionKey(context.sessionId),
          bindingDigest,
          deletionReceipt,
          trashRecoveryKey,
          ...(scope === "session" && { nativeSha256: "b".repeat(64) }),
          recordedAt: Date.now()
        }), "utf8");
      }
      await expect(adapter.observeDetachedSubagents(context)).rejects.toThrow(
        "remote managed Subagent deletion retry journals conflict for the same Session binding"
      );
      expect(storeFor).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
    }
  });

  it("restores the current private append prompt from AdapterContext across cached and cold adapter resumes", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-personalization-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-personalization-workspace-"));
    const specs: PiProcessSpec[] = [];
    const memoryPrompt = "MAKER-MEMORY-INDEX: release policy";
    const options = {
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions" as const,
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      resolveMakerMemoryPrompt: () => memoryPrompt,
      processFactory: (spec: PiProcessSpec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    };
    const target: TargetDescriptor = {
      id: "target-personalization",
      backendId: "pi",
      displayName: "Local",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const prompt = "Prefer concise replies and preserve repository conventions.";
    const initialContext = makeContext(target, []);
    const first = createPiAdapter(options);
    const binding = await first.createSession({
      target,
      providerId: "local",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask",
      appendSystemPrompt: prompt
    }, initialContext);
    await first.closeSession(binding, { ...initialContext, binding });
    const updatedPrompt = `${prompt}\n${"完整的任务身份与工具说明。\n".repeat(4000)}IDENTITY_END_MARKER`;
    const updatedContext = { ...initialContext, binding, generation: binding.generation + 1, appendSystemPrompt: updatedPrompt };
    await first.resumeSession(binding, updatedContext);
    const promptPath = optionalArgument(specs.at(-1)!.args, "--append-system-prompt")!;
    expect(promptPath).toContain("append-system-prompt.md");
    expect(await readFile(promptPath, "utf8")).toContain(updatedPrompt);
    const loader = new DefaultResourceLoader({
      cwd: workspace, agentDir: join(agentHome, "prompt-loader"), appendSystemPrompt: [promptPath],
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true
    });
    await loader.reload();
    expect(loader.getAppendSystemPrompt()).toContain(await readFile(promptPath, "utf8"));
    expect(specs.at(-1)!.args.join(" ")).not.toContain("IDENTITY_END_MARKER");
    expect(specs.at(-1)!.args.join(" ").length).toBeLessThan(30_000);
    expect(specs.at(-1)!.env["JOKO_PI_APPEND_SYSTEM_PROMPT_HASH"]).not.toBe(specs[0]!.env["JOKO_PI_APPEND_SYSTEM_PROMPT_HASH"]);
    await first.closeSession(binding, updatedContext);
    await first.dispose();

    const restarted = createPiAdapter(options);
    const resumeContext: AdapterContext = {
      ...initialContext,
      generation: binding.generation + 1,
      binding,
      appendSystemPrompt: updatedPrompt
    };
    try {
      await restarted.resumeSession(binding, resumeContext);
      const restoredPrompt = await readFile(optionalArgument(specs.at(-1)!.args, "--append-system-prompt")!, "utf8");
      expect(restoredPrompt).toContain(updatedPrompt);
      expect(restoredPrompt).toContain(memoryPrompt);
      expect(restoredPrompt).toContain("Use the dedicated grep tool for content search");
      expect(restoredPrompt).toContain("After locating a target, read only the relevant range when practical");
      expect(specs.at(-1)!.env["JOKO_PI_APPEND_SYSTEM_PROMPT_HASH"]).toBe(createHash("sha256").update(restoredPrompt).digest("hex"));
    } finally {
      await restarted.dispose();
    }
  });

  it.each(["ready", "revoked", "retired"] as const)("persists a fresh empty remote Session on the original peer before its local mirror (%s)", async mode => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-empty-peer-"));
    const target: TargetDescriptor = { id: "empty-peer", backendId: "pi", displayName: "Peer", workspaceRoot: home,
      managed: true, trusted: true, remoteWorkspace: { kind: "ssh", hostTargetId: "host-target", hostId: "host", workspaceRoot: "/remote/project " } };
    const context = makeContext(target, []);
    let active!: ScriptedPiProcess;
    let original = true;
    const materialize = vi.fn(async (binding: NativeSessionBinding, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      expect(binding).toMatchObject({ opaqueRef: active.sessionFile, nativeSessionId: active.sessionId, generation: context.generation });
      await expect(readFile(binding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
      if (mode === "revoked") throw new Error("Peer storage revoked");
      if (mode === "retired") original = false;
    });
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home,
      versionProbe: async () => "pi 99.1.0", validateRemoteWorkspace: async () => undefined,
      includeManagedSubagentTools: () => false,
      processFactory: spec => {
        active = new ScriptedPiProcess(spec, { skipInitialSessionWrite: true });
        return Object.assign(active, { materializeFreshSession: materialize }) as unknown as PiProcessHandle;
      } });
    try {
      const creating = adapter.createSession({ target, fastMode: false, permissionMode: "ask",
        assertNativeCreationCurrent() { if (!original) throw new Error("Peer task retired"); } }, context);
      if (mode === "ready") {
        const binding = await creating;
        const [header] = (await readFile(binding.opaqueRef, "utf8")).split("\n");
        expect(JSON.parse(header!)).toMatchObject({ type: "session", id: binding.nativeSessionId, cwd: "/remote/project " });
        expect(active.commands.filter(command => command.type === "switch_session")).toHaveLength(1);
      } else {
        await expect(creating).rejects.toThrow(mode === "revoked" ? "Peer storage revoked" : "Peer task retired");
        await expect(readFile(active.sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
        expect(active.commands.some(command => command.type === "switch_session")).toBe(false);
      }
      expect(materialize).toHaveBeenCalledOnce();
      expect(active.commands.some(command => command.type === "prompt")).toBe(false);
    } finally { await adapter.dispose(); }
  });

  it("materializes an empty fresh native Session before returning so restart can resume it", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-empty-resume-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-empty-resume-workspace-"));
    let active!: ScriptedPiProcess;
    const options = {
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions" as const,
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec: PiProcessSpec) => {
        active = new ScriptedPiProcess(spec, { skipInitialSessionWrite: true });
        return active as unknown as PiProcessHandle;
      }
    };
    const target: TargetDescriptor = {
      id: "target-empty-resume",
      backendId: "pi",
      displayName: "Empty resumable task",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    const first = createPiAdapter(options);
    const binding = await first.createSession({
      target,
      name: "Durable empty task",
      providerId: "local",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask"
    }, context);
    const records = (await readFile(binding.opaqueRef, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records[0]).toMatchObject({
      type: "session",
      id: binding.nativeSessionId,
      cwd: workspace
    });
    expect(records[1]).toMatchObject({ type: "session_info", name: "Durable empty task" });
    expect(SessionManager.open(binding.opaqueRef).getEntries().map(entry => entry.type)).toEqual(["session_info"]);
    expect(active.commands.some(command => command.type === "prompt")).toBe(false);
    expect((await readdir(String(active.spec.env.TEMP))).some(name => name.endsWith(".setup"))).toBe(false);
    await first.closeSession(binding, { ...context, binding });
    await first.dispose();

    const restarted = createPiAdapter(options);
    try {
      await expect(restarted.resumeSession(binding, {
        ...context,
        generation: binding.generation + 1,
        binding
      })).resolves.toMatchObject({
        binding: { opaqueRef: binding.opaqueRef, generation: binding.generation + 1 }
      });
    } finally {
      await restarted.dispose();
    }
  });

  it.each(["switch_session", "set_session_name"])("retires the Pi process after creation rejects at %s", async command => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-create-retirement-"));
    const workspace = join(root, "workspace"), agentHome = join(root, "agent-home");
    await mkdir(workspace); await mkdir(agentHome);
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0",
      processFactory: spec => {
        const process = new ScriptedPiProcess(spec, processes.length === 0 ? { failResponsesFor: [command] } : {});
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "create-target", backendId: "pi", displayName: "Create task", workspaceRoot: workspace, managed: true, trusted: true };
    const context = makeContext(target, []);
    const input = { target, name: "Draft name", fastMode: false, permissionMode: "ask" } as const;
    try {
      await expect(adapter.createSession(input, context)).rejects.toThrow();
      expect(processes[0]?.signalCode).toBe("SIGTERM");
      expect(await readdir(join(agentHome, "runtime"))).toEqual([]);
      const binding = await adapter.createSession(input, context);
      expect(binding.generation).toBe(context.generation);
      expect(processes).toHaveLength(2);
      await adapter.closeSession(binding, { ...context, binding });
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("removes Pi staging after prelaunch authority fails and permits the same Session to retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-create-staging-"));
    const workspace = join(root, "workspace"), agentHome = join(root, "agent-home");
    await mkdir(workspace); await mkdir(agentHome);
    let refuseBridge = true;
    const startProcess = vi.fn((spec: PiProcessSpec) => new ScriptedPiProcess(spec) as unknown as PiProcessHandle);
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0",
      processFactory: startProcess, resolveMcpBridge: async () => {
        if (refuseBridge) throw new Error("Unavailable fixture bridge");
        return undefined;
      } });
    const target: TargetDescriptor = { id: "create-target", backendId: "pi", displayName: "Create task", workspaceRoot: workspace, managed: true, trusted: true };
    const context = makeContext(target, []);
    const input = { target, fastMode: false, permissionMode: "ask" } as const;
    try {
      await expect(adapter.createSession(input, context)).rejects.toThrow("Unavailable fixture bridge");
      expect(startProcess).not.toHaveBeenCalled();
      expect(await readdir(join(agentHome, "runtime"))).toEqual([]);
      refuseBridge = false;
      const binding = await adapter.createSession(input, context);
      expect(startProcess).toHaveBeenCalledOnce();
      await adapter.closeSession(binding, { ...context, binding });
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(["transport construction", "process identity"])("keeps failed Pi startup fenced at %s until the original process exits", async failure => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-startup-fence-"));
    const workspace = join(root, "workspace"), agentHome = join(root, "agent-home");
    await mkdir(workspace); await mkdir(agentHome);
    const processes: ScriptedPiProcess[] = [];
    let permitExit = false;
    let identityAvailable = false;
    const releaseManagedGeneration = vi.fn();
    const adapter = createPiAdapter({
      agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0", shutdownTimeoutMs: 5,
      ...(failure === "transport construction" ? { maxRecordBytes: 0 } : {}),
      catalogGeneration: 1,
      nativeAuthProviderIds: ["native-oauth"],
      loadNativeAuth: () => ({ catalogGeneration: 1, credentials: {
        "native-oauth": { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 10_000 }
      } }),
      releaseManagedGeneration,
      processSupervisor: {
        capture: async () => identityAvailable ? "a".repeat(64) : undefined,
        captureSync: () => identityAvailable ? "a".repeat(64) : undefined,
        terminate: async () => "unconfirmed"
      },
      processFactory: spec => {
        const child = new ScriptedPiProcess(spec);
        const kill = child.kill.bind(child);
        child.kill = signal => permitExit && kill(signal);
        processes.push(child);
        return child as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "create-target", backendId: "pi", displayName: "Startup", workspaceRoot: workspace, managed: true, trusted: true };
    const context = makeContext(target, []);
    const input = { target, fastMode: false, permissionMode: "ask" } as const;
    const incomplete = { publicError: { code: "PI_RUNTIME_START_CLEANUP_FAILED" } };
    try {
      await expect(adapter.createSession(input, context)).rejects.toMatchObject(incomplete);
      const originalProcess = processes[0]!;
      const runtimeHome = originalProcess.spec.env.PI_CODING_AGENT_DIR!;
      const marker = join(runtimeHome, "startup-owner-marker");
      await writeFile(marker, "original startup", { mode: 0o600 });
      await expect(adapter.createSession(input, context)).rejects.toMatchObject(incomplete);
      expect(processes).toHaveLength(1);
      expect(originalProcess.exitCode).toBeNull();
      await expect(access(join(runtimeHome, "auth.json"))).resolves.toBeUndefined();
      await expect(readFile(marker, "utf8")).resolves.toBe("original startup");

      if (failure === "transport construction") {
        await expect(adapter.revokeProviderAuthentication("native-oauth")).rejects.toMatchObject({
          publicError: { code: "PI_AUTH_RUNTIME_RETIREMENT_UNKNOWN" }
        });
        await expect(adapter.dispose()).rejects.toMatchObject({ publicError: { code: "PI_DISPOSE_INCOMPLETE" } });
        expect(releaseManagedGeneration).not.toHaveBeenCalled();
        await expect(access(join(runtimeHome, "auth.json"))).resolves.toBeUndefined();
        permitExit = true;
        await adapter.dispose();
        expect(releaseManagedGeneration).toHaveBeenCalledOnce();
      } else {
        permitExit = true;
        identityAvailable = true;
        const binding = await adapter.createSession(input, context);
        expect(processes).toHaveLength(2);
        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
        await adapter.closeSession(binding, { ...context, binding });
      }
      expect(originalProcess.signalCode).toBe("SIGTERM");
      expect(await readdir(join(agentHome, "runtime"))).toEqual([]);
    } finally { permitExit = true; await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("retries a failed Pi startup attachment after cleaning the stopped generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-failed-attachment-"));
    const workspace = join(root, "workspace"), agentHome = join(root, "agent-home");
    await mkdir(workspace); await mkdir(agentHome);
    const processes: ScriptedPiProcess[] = [];
    let permitStoreDisposal = false;
    const disposeStore = vi.fn(async () => {
      if (!permitStoreDisposal) throw new Error("Unavailable startup attachment");
    });
    const store: PiManagedDurableStore = {
      scan: async () => ({ revision: "fixture-revision", unchanged: false, retryAfterMs: 500, runs: [] }),
      readTail: async () => { throw new Error("No remote run"); },
      writeControl: async () => { throw new Error("No remote run"); },
      writeRuntimeControl: async () => { throw new Error("No remote run"); },
      stopAndRemoveSession: async () => { throw new Error("No remote run"); },
      finalizeDeletion: async () => undefined,
      dispose: disposeStore
    };
    const adapter = createPiAdapter({
      agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0",
      validateRemoteWorkspace: async () => undefined, managedDurableStoreRegistry: { storeFor: async () => store },
      processFactory: spec => {
        const child = new ScriptedPiProcess(spec, processes.length === 0 ? { failResponsesFor: ["get_state"] } : {});
        processes.push(child);
        return child as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "remote-target", backendId: "pi", displayName: "Remote startup", workspaceRoot: workspace, managed: true, trusted: true,
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-target", hostId: "fixture-host", workspaceRoot: "/workspace" } };
    const context = makeContext(target, []);
    const input = { target, fastMode: false, permissionMode: "ask" } as const;
    try {
      await expect(adapter.createSession(input, context)).rejects.toMatchObject({ publicError: { code: "PI_RUNTIME_START_CLEANUP_FAILED" } });
      expect(processes[0]?.signalCode).toBe("SIGTERM");
      expect(await readdir(join(agentHome, "runtime"))).toEqual([]);
      expect(disposeStore).toHaveBeenCalledOnce();
      permitStoreDisposal = true;
      const binding = await adapter.createSession(input, context);
      expect(disposeStore).toHaveBeenCalledTimes(2);
      expect(processes).toHaveLength(2);
      await adapter.closeSession(binding, { ...context, binding });
    } finally { permitStoreDisposal = true; await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("captures compaction memory for the runtime and keeps compaction best-effort", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-memory-compaction-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-memory-compaction-workspace-"));
    const digests: Array<Record<string, string>> = [];
    let digestsEnabled = true;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      isCompactionMemoryEnabled: () => digestsEnabled,
      onCompactionDigest: async (input) => {
        digests.push({ ...input });
        throw new Error("private memory storage unavailable");
      },
      processFactory: (spec) => new ScriptedPiProcess(spec, { compactEmitsEvents: true }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-memory",
      backendId: "pi",
      displayName: "Memory-capable adapter",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const input = {
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask" as const
      };
      const binding = await adapter.createSession(input, context);
      digestsEnabled = false;
      await expect(adapter.compact(undefined, { ...context, binding })).resolves.toBe("compacted");
      await flushAdapterEvents();
      const nextContext = { ...context, sessionId: "session-next" };
      const nextBinding = await adapter.createSession(input, nextContext);
      await expect(adapter.compact(undefined, { ...nextContext, binding: nextBinding })).resolves.toBe("compacted");
      await flushAdapterEvents();
      expect(digests).toEqual([expect.objectContaining({
        backendId: "pi",
        targetId: "target-memory",
        sessionId: "session-1",
        summary: "summary",
        reason: "manual"
      })]);
    } finally {
      await adapter.dispose();
    }
  });

  it("does not return manual compaction before its received terminal event is durably emitted", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-compaction-event-order-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-compaction-event-order-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, { compactEmitsEvents: true }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-compaction-event-order",
      backendId: "pi",
      displayName: "Compaction event ordering",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    let terminalObservedResolve!: () => void;
    let terminalRelease!: () => void;
    const terminalObserved = new Promise<void>((resolve) => { terminalObservedResolve = resolve; });
    const terminalGate = new Promise<void>((resolve) => { terminalRelease = resolve; });
    const context: AdapterContext = {
      ...makeContext(target, events),
      emit: async (payload) => {
        events.push(payload);
        if (payload.type === "compaction" && payload.state === "completed") {
          terminalObservedResolve();
          await terminalGate;
        }
      }
    };
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      let settled = false;
      const compacted = adapter.compact(undefined, { ...context, binding }).finally(() => { settled = true; });
      await terminalObserved;
      await Promise.resolve();
      expect(settled).toBe(false);
      terminalRelease();
      await expect(compacted).resolves.toBe("compacted");
      expect(events.filter((event) => event.type === "compaction").map((event) => event.state)).toEqual([
        "started",
        "completed"
      ]);
    } finally {
      terminalRelease();
      await adapter.dispose();
    }
  });

  it("uses the current image request only for native threshold scheduling and keeps billed usage unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-image-budget-"));
    let child!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome: root, sessionRoot: root, versionProbe: async () => "pi 1.5.2",
      settings: { compaction: { enabled: true, thresholdPercent: 75 } },
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions",
        keyless: true, models: [{ id: "test-model", contextWindow: 16_384, maxTokens: 1024 }] }],
      processFactory: spec => {
        child = new ScriptedPiProcess(spec, { holdAgentLifecycle: true, compactEmitsEvents: true,
          contextUsage: { tokens: 10, contextWindow: 16_384 } });
        return child as unknown as PiProcessHandle;
      }
    });
    const target = { id: "project", backendId: adapter.id, displayName: "Project", workspaceRoot: root, managed: false, trusted: true };
    const events: EventPayload[] = [], context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, context);
      const current = { ...context, binding };
      const turn = async (...values: string[]) => {
        await adapter.send({ text: "review", disposition: "prompt", images: [], files: [], mentions: [] }, current);
        for (const value of values) child.imageBudget(value);
        child.settle();
        await flushAdapterEvents();
        return child.commands.filter(command => command.type === "compact").length;
      };
      expect(await turn("images:12287:16384")).toBe(0);
      expect(await turn("images:15800:32000")).toBe(0);
      expect(await turn("images:20000:16384")).toBe(0);
      expect(await turn("images:12600:16384", "")).toBe(0);
      expect(await turn("images:12288:16384")).toBe(1);
      expect(await turn()).toBe(1);
      await adapter.setAutoCompaction(false, current);
      expect(await turn("images:13600:16384")).toBe(1);
      expect(events.filter(event => event.type === "compaction" && event.state === "completed"))
        .toEqual([expect.objectContaining({ tokensBefore: 80, automatic: true })]);
      expect(JSON.stringify(events)).not.toContain("images:");
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("enforces the relative threshold before publishing turn settlement and suppresses manual RPC duplicates", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-threshold-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-threshold-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      settings: { compaction: { enabled: true, thresholdPercent: 75 } },
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 100, maxTokens: 20 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, {
          contextUsage: { tokens: 80, contextWindow: 100 },
          compactEmitsEvents: true
        });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-threshold",
      backendId: "pi",
      displayName: "Threshold",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
        context
      );
      await adapter.send(
        { text: "finish", images: [], files: [], mentions: [], disposition: "prompt" },
        { ...context, binding }
      );
      await flushAdapterEvents();

      expect(processes[0]?.commands.filter((command) => command.type === "compact")).toHaveLength(1);
      expect(events.filter((event) => event.type === "compaction")).toEqual([
        expect.objectContaining({ type: "compaction", state: "started", reason: "threshold", automatic: true }),
        expect.objectContaining({ type: "compaction", state: "completed", reason: "threshold", automatic: true, tokensBefore: 80, tokensAfter: 20 })
      ]);
      const compactEnd = events.findIndex((event) => event.type === "compaction" && event.state === "completed");
      const done = events.findIndex((event) => event.type === "done");
      expect(compactEnd).toBeGreaterThanOrEqual(0);
      expect(done).toBeGreaterThan(compactEnd);
    } finally {
      await adapter.dispose();
    }
  });

  it.each([
    { timing: "before prompt", stop: "Run control" },
    { timing: "before prompt", stop: "invocation signal" },
    { timing: "after turn", stop: "session control" }
  ])("cancels Pi threshold compaction $timing through $stop and holds the mutation lane for settlement", async ({ timing, stop }) => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-threshold-stop-"));
    const workspace = join(root, "workspace"), agentHome = join(root, "agent-home");
    await mkdir(workspace); await mkdir(agentHome);
    const afterTurn = timing === "after turn";
    let child!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0",
      settings: { compaction: { enabled: true, thresholdPercent: 75 } },
      processFactory: spec => {
        child = new ScriptedPiProcess(spec, { contextUsage: { tokens: afterTurn ? 20 : 80, contextWindow: 100 },
          deferCompaction: true, holdAgentLifecycle: true });
        return child as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "compact-stop-target", backendId: "pi", displayName: "Compaction", workspaceRoot: workspace, managed: true, trusted: true };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    const invocation = new AbortController();
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      const inputOwner = { inputQueueItemId: "original-input", inputAttemptId: "original-attempt" };
      const sending = adapter.send({ text: "original prompt", images: [], files: [], mentions: [], disposition: "prompt" }, {
        ...bound, ...inputOwner, signal: invocation.signal
      }).catch((error: unknown) => error);
      if (afterTurn) {
        await expect(sending).resolves.toBeUndefined();
        child.setContextTokens(80);
        child.settle();
      }
      await vi.waitFor(() => expect(child.commands.some(command => command.type === "compact")).toBe(true));
      const stopContext = stop === "Run control" ? { ...bound, ...inputOwner, assertRunControlCurrent: vi.fn() } : bound;
      if (stop === "invocation signal") child.startDeferredCompaction();
      const stopping = stop === "invocation signal" ? undefined : adapter.abort(stopContext).catch((error: unknown) => error);
      if (stop === "invocation signal") invocation.abort();
      else {
        await flushAdapterEvents();
        expect(child.commands.some(command => command.type === "abort")).toBe(false);
        child.startDeferredCompaction();
      }
      await vi.waitFor(() => expect(child.compactionAbortRequested).toBe(true));
      const renaming = adapter.setName("after native settlement", bound).catch((error: unknown) => error);
      await flushAdapterEvents();
      expect(child.commands.some(command => command.type === "set_session_name")).toBe(false);
      expect(events.filter(event => event.type === "compaction").map(event => event.state)).toEqual(["started"]);
      child.settleDeferredCompactionAbort();
      if (stopping !== undefined) await expect(stopping).resolves.toBeUndefined();
      await expect(renaming).resolves.toBeUndefined();
      if (!afterTurn) await expect(sending).resolves.toMatchObject({ publicError: { code: "PI_PROMPT_ABORTED_BEFORE_DISPATCH", stateMayHaveChanged: false } });
      await vi.waitFor(() => expect(events.filter(event => event.type === "compaction").map(event => [event.reason, event.state]))
        .toEqual([["threshold", "started"], ["threshold", "aborted"]]));
      expect(child.commands.filter(command => command.type === "prompt")).toHaveLength(afterTurn ? 1 : 0);
      if (afterTurn) await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "done", outcome: "aborted" })));
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  it("persists the native dispatch fence after automatic compaction and immediately before prompt acceptance", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-fence-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-fence-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      settings: { compaction: { enabled: true, thresholdPercent: 75 } },
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 100, maxTokens: 20 }]
      }],
      validateRemoteWorkspace: async () => undefined,
      includeManagedSubagentTools: () => false,
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, {
          contextUsage: { tokens: 80, contextWindow: 100 },
          compactEmitsEvents: true
        });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-native-fence",
      backendId: "pi",
      displayName: "Native fence",
      workspaceRoot: workspace,
      managed: false,
      trusted: false,
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-native-fence", hostId: "test-host", workspaceRoot: "/workspace" }
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
        context
      );
      let commandsAtFence: readonly string[] = [];
      let fingerprint = "";
      await adapter.sendWithDurableNativeDispatchFence(
        { text: "durable prompt", images: [], files: [], mentions: [], disposition: "prompt" },
        { ...context, binding },
        async (preparation) => {
          commandsAtFence = processes[0]!.commands.map((command) => String(command.type));
          fingerprint = preparation.inputFingerprint;
          expect(preparation.nativeHistory.activeEntryId).toBe("entry-1");
        }
      );

      const commandTypes = processes[0]!.commands.map((command) => String(command.type));
      expect(commandsAtFence.at(-2)).toBe("compact");
      expect(commandsAtFence.at(-1)).toBe("get_entries");
      expect(commandsAtFence).not.toContain("prompt");
      expect(commandTypes.at(-1)).toBe("prompt");
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    } finally {
      await adapter.dispose();
    }
  });

  it("hot-applies a new threshold and evaluates it against a smaller switched model window", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-threshold-switch-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-threshold-switch-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      settings: { compaction: { enabled: true, thresholdPercent: 95 } },
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [
          { id: "large", contextWindow: 32_768, maxTokens: 4_096 },
          { id: "small", contextWindow: 100, maxTokens: 20 }
        ]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, {
          contextTokens: 80,
          modelContextWindows: { large: 32_768, small: 100 },
          compactEmitsEvents: true
        });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-threshold-switch",
      backendId: "pi",
      displayName: "Threshold switch",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "local", modelId: "large", fastMode: false, permissionMode: "ask" },
        context
      );
      const bound = { ...context, binding };
      await adapter.setAutoCompactionThreshold(75, bound);
      await adapter.setModel("local", "small", bound);
      await flushAdapterEvents();

      expect(processes[0]?.commands.filter((command) => command.type === "compact")).toHaveLength(1);
      expect(events.filter((event) => event.type === "compaction")).toEqual([
        expect.objectContaining({ state: "started", reason: "threshold", automatic: true }),
        expect.objectContaining({ state: "completed", reason: "threshold", automatic: true })
      ]);
    } finally {
      await adapter.dispose();
    }
  });

  it("evaluates a lowered threshold immediately while the restored runtime is idle", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-threshold-hot-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-threshold-hot-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      settings: { compaction: { enabled: true, thresholdPercent: 95 } },
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 100, maxTokens: 20 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, {
          contextUsage: { tokens: 80, contextWindow: 100 },
          compactEmitsEvents: true
        });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-threshold-hot",
      backendId: "pi",
      displayName: "Hot threshold",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
        context
      );
      await adapter.setAutoCompactionThreshold(75, { ...context, binding });
      await flushAdapterEvents();

      const commandTypes = processes[0]?.commands.map((command) => command.type) ?? [];
      expect(commandTypes).toContain("get_session_stats");
      expect(commandTypes).toContain("compact");
      expect(commandTypes).not.toContain("prompt");
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "compaction", state: "started", reason: "threshold" }),
        expect.objectContaining({ type: "compaction", state: "completed", reason: "threshold" })
      ]));
    } finally {
      await adapter.dispose();
    }
  });

  it("compacts a resumed hot session before its first provider prompt", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-threshold-resume-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-threshold-resume-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      settings: { compaction: { enabled: true, thresholdPercent: 75 } },
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 100, maxTokens: 20 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, {
          contextUsage: { tokens: 80, contextWindow: 100 },
          compactEmitsEvents: true
        });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-threshold-resume",
      backendId: "pi",
      displayName: "Resume threshold",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
        context
      );
      await adapter.detachSession(binding, context);
      events.length = 0;
      const resumed = await adapter.resumeSession(binding, context);
      const bound = { ...context, binding: resumed.binding };
      await adapter.send({ text: "first resumed prompt", images: [], files: [], mentions: [], disposition: "prompt" }, bound);
      await flushAdapterEvents();

      const resumedProcess = processes[1];
      const commandTypes = resumedProcess?.commands.map((command) => command.type) ?? [];
      expect(commandTypes.filter((type) => type === "compact")).toHaveLength(1);
      expect(commandTypes.indexOf("prompt")).toBeGreaterThan(commandTypes.indexOf("compact"));
      expect(events.findIndex((event) => event.type === "compaction" && event.state === "completed")).toBeLessThan(
        events.findIndex((event) => event.type === "done")
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("reports Backend authentication from the non-secret native OAuth generation state", async () => {
    const authenticatedHome = await mkdtemp(join(tmpdir(), "joko-pi-native-authenticated-"));
    const signedOutHome = await mkdtemp(join(tmpdir(), "joko-pi-native-signed-out-"));
    const nativeOptions = {
      catalogGeneration: 1,
      nativeAuthProviderIds: ["native-oauth"],
      loadNativeAuth: () => ({ catalogGeneration: 1, credentials: {} }),
      versionProbe: async () => "pi 99.1.0"
    } as const;
    const authenticated = createPiAdapter({
      agentHome: authenticatedHome,
      sessionRoot: authenticatedHome,
      ...nativeOptions,
      nativeAuthenticatedProviderIds: ["native-oauth"]
    });
    const signedOut = createPiAdapter({ agentHome: signedOutHome, sessionRoot: signedOutHome, ...nativeOptions });

    try {
      await expect(authenticated.describe()).resolves.toMatchObject({ authenticationState: "authenticated" });
      await expect(signedOut.describe()).resolves.toMatchObject({ authenticationState: "signed_out" });
    } finally {
      await Promise.all([authenticated.dispose(), signedOut.dispose()]);
    }
  });

  it("keeps encrypted-retry controls session-isolated and applies the owner default to future runtimes", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-encrypted-retry-isolation-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-encrypted-retry-workspace-"));
    const specs: PiProcessSpec[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "local",
        baseUrl: "https://provider.test/v1",
        api: "openai-responses",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      versionProbe: async () => "pi 99.1.0",
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "encrypted-retry-target",
      backendId: "pi",
      displayName: "Encrypted retry",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const first = makeContext(target, []);
    const second = { ...makeContext(target, []), sessionId: "session-2" };
    const third = { ...makeContext(target, []), sessionId: "session-3" };

    try {
      const firstBinding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, first);
      await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, second);

      const firstControl = String(specs[0]?.env.JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE);
      const secondControl = String(specs[1]?.env.JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE);
      expect(firstControl).not.toBe(secondControl);
      await adapter.setSilentEncryptedRetry(false, { ...first, binding: firstBinding });
      await expect(readFile(firstControl, "utf8").then(JSON.parse)).resolves.toMatchObject({ enabled: false });
      await expect(readFile(secondControl, "utf8").then(JSON.parse)).resolves.toMatchObject({ enabled: true });

      await adapter.configureSilentEncryptedRetry(false);
      expect(specs).toHaveLength(2);
      await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, third);
      const thirdControl = String(specs[2]?.env.JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE);
      await expect(readFile(thirdControl, "utf8").then(JSON.parse)).resolves.toMatchObject({ enabled: false });
    } finally {
      await adapter.dispose();
    }
  });

  it("maps canonical Subagent control to the exact owned hidden command", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-subagent-control-adapter-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-subagent-control-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-stop-background-task" });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "subagent-control-target",
      backendId: "pi",
      displayName: "Subagent control",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const boundContext = { ...context, binding };
      const taskId = "canonical-control:1";
      const activeRunDirectory = await writeDurableSubagentControlFixture(agentHome, context.sessionId, context.generation, taskId);
      await expect(adapter.controlSubagent({
        runId: taskId,
        childId: `${taskId}:child`,
        action: "steer",
        message: "Focus on the failing assertion"
      }, boundContext)).resolves.toBeUndefined();
      await expect(adapter.controlSubagent({ runId: taskId, action: "follow_up", message: "Check the adjacent case" }, boundContext)).resolves.toBeUndefined();
      await expect(adapter.controlSubagent({ runId: taskId, action: "stop" }, boundContext)).resolves.toBeUndefined();
      const terminalTaskId = "canonical-resume:1";
      await writeDurableSubagentControlFixture(agentHome, context.sessionId, context.generation, terminalTaskId, "completed");
      await expect(adapter.controlSubagent({ runId: terminalTaskId, action: "resume", message: "Continue once" }, boundContext)).resolves.toBeUndefined();
      const controlPayloads = processes[0]?.commands
        .filter((candidate) => candidate.type === "prompt" && String(candidate.message).startsWith("/joko-stop-background-task "))
        .map((command) => JSON.parse(Buffer.from(
          String(command.message).slice("/joko-stop-background-task ".length),
          "base64url"
        ).toString("utf8")) as Record<string, unknown>) ?? [];
      expect(controlPayloads.map((payload) => payload["action"])).toEqual(["steer", "follow_up", "stop", "resume"]);
      expect(controlPayloads[0]).toEqual({
        sessionId: context.sessionId,
        generation: context.generation,
        taskId,
        childId: `${taskId}:child`,
        action: "steer",
        message: "Focus on the failing assertion"
      });
      expect(controlPayloads[3]).toMatchObject({
        taskId: terminalTaskId,
        action: "resume",
        message: "Continue once"
      });
      await expect(adapter.controlSubagent({
        runId: taskId,
        childId: "foreign-child",
        action: "stop"
      }, boundContext)).rejects.toMatchObject({
        publicError: { code: "PI_SUBAGENT_CONTROL_OWNERSHIP_UNCONFIRMED", stateMayHaveChanged: false }
      });
      await rm(activeRunDirectory, { recursive: true, force: true });
      await adapter.deleteSession(binding, boundContext);
      const eventCountAfterDelete = events.length;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 650));
      expect(events).toHaveLength(eventCountAfterDelete);
      await expect(access(join(agentHome, "subagent-runs", managedSubagentSessionKey(context.sessionId))))
        .rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await adapter.dispose();
    }
  });

  it("discovers upstream Pi history through an opaque reference and materializes a managed copy on attach", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-external-agent-"));
    const sessionRoot = await mkdtemp(join(tmpdir(), "joko-pi-external-managed-"));
    const externalRoot = await mkdtemp(join(tmpdir(), "joko-pi-external-source-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-external-workspace-"));
    const otherWorkspace = await mkdtemp(join(tmpdir(), "joko-pi-external-other-workspace-"));
    const sourcePath = join(externalRoot, "upstream.jsonl");
    const historyText = "继续这段历史 🌱".repeat(8_000);
    const sourceBytes = [
      JSON.stringify({ type: "session", version: 3, id: "upstream-native", cwd: workspace }),
      JSON.stringify({ type: "message", id: "one", parentId: null, message: { role: "user", content: historyText } }),
      JSON.stringify({ type: "session_info", id: "two", parentId: "one", name: "Upstream task" })
    ].join("\n") + "\n";
    await writeFile(sourcePath, sourceBytes);
    await writeFile(join(externalRoot, "other-workspace.jsonl"), `${JSON.stringify({
      type: "session",
      version: 3,
      id: "other-workspace-native",
      cwd: otherWorkspace
    })}\n`);
    const adapter = createPiAdapter({ agentHome, sessionRoot, externalSessionRoots: [externalRoot] });
    const target: TargetDescriptor = {
      id: "external-target",
      backendId: "pi",
      displayName: "External import target",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    try {
      expect(await adapter.listNativeSessions({ ...target, trusted: false })).toHaveLength(0);
      const discovered = await adapter.listNativeSessions(target);
      expect(discovered).toHaveLength(1);
      const other = await adapter.listNativeSessions({ ...target, id: "other-project", workspaceRoot: otherWorkspace });
      expect(other.map(item => item.nativeSessionId)).toEqual(["other-workspace-native"]);
      const [candidate] = discovered;
      expect(candidate).toMatchObject({
        nativeSessionId: "upstream-native",
        name: "Upstream task",
        workspaceRoot: workspace,
        messageCount: 1,
        state: "ready"
      });
      expect(candidate?.nativeReference).toMatch(/^pi-external-session:[a-f0-9]{64}$/);
      expect(candidate?.nativeReference).not.toContain(externalRoot);

      await writeFile(sourcePath, `${sourceBytes}${JSON.stringify({
        type: "message",
        id: "changed",
        parentId: "two",
        message: { role: "assistant", content: "new upstream output" }
      })}\n`);
      await expect(adapter.resolveNativeSessionReference(candidate!.nativeReference, target, 1))
        .rejects.toMatchObject({ publicError: { code: "PI_EXTERNAL_SESSION_CHANGED" } });

      const [rescanned] = await adapter.listNativeSessions(target);
      expect(rescanned?.nativeReference).not.toBe(candidate?.nativeReference);
      const stableSource = await readFile(sourcePath);
      const stableSourceStat = await stat(sourcePath);
      const binding = await adapter.resolveNativeSessionReference(rescanned!.nativeReference, target, 2);
      expect(binding.generation).toBe(2);
      expect(binding.nativeSessionId).not.toBe("upstream-native");
      expect(binding.opaqueRef.startsWith(join(sessionRoot, "sessions"))).toBe(true);
      expect(binding.opaqueRef).not.toBe(sourcePath);
      expect(await readFile(sourcePath)).toEqual(stableSource);
      expect((await stat(sourcePath)).mtimeMs).toBe(stableSourceStat.mtimeMs);
      const importedRecords = (await readFile(binding.opaqueRef, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(importedRecords[0]).toMatchObject({ type: "session", cwd: workspace });
      expect(importedRecords[0]?.id).toBe(binding.nativeSessionId);
      expect(importedRecords[0]).not.toHaveProperty("parentSession");
      expect(importedRecords[1]).toMatchObject({ id: "one", message: { role: "user", content: historyText } });
      expect(SessionManager.open(binding.opaqueRef).getEntry("one")).toMatchObject({
        type: "message", message: { role: "user", content: historyText }
      });
      expect(rescanned?.externalHistoryBinding).toBe(binding.opaqueRef);
      await expect(adapter.resolveNativeSessionReference(rescanned!.nativeReference, target, 3))
        .rejects.toMatchObject({ publicError: { code: "PI_EXTERNAL_SESSION_REFERENCE_STALE" } });

      await adapter.dispose();
      const reopened = createPiAdapter({ agentHome, sessionRoot, externalSessionRoots: [externalRoot] });
      try {
        const listed = await reopened.listNativeSessions(target);
        const source = listed.find(item => item.externalHistoryBinding === binding.opaqueRef)!;
        expect(source.nativeSessionId).toBe("upstream-native");
        expect(source.nativeReference).toBe(rescanned!.nativeReference);
        await expect(reopened.resolveNativeSessionReference(source.nativeReference, target, 3))
          .resolves.toEqual({ ...binding, generation: 3 });
        const afterReplay = await reopened.listNativeSessions(target);
        expect(afterReplay.filter(item => item.externalHistoryBinding === undefined)).toHaveLength(1);
        expect(await readFile(sourcePath)).toEqual(stableSource);
      } finally {
        await reopened.dispose();
      }
    } finally {
      await adapter.dispose();
    }
  }, 45_000);

  it("runs the full backend-neutral flow against a real JSONL fake process", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-adapter-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-workspace-"));
    await writeFile(join(workspace, "input.txt"), "hello");
    const processes: ScriptedPiProcess[] = [];
    const specs: PiProcessSpec[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [
        {
          id: "local",
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          keyless: true,
          models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
        }
      ],
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-stop-background-task" });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const descriptor = await adapter.describe();
    expect(descriptor.providerRuntimeSupport).toEqual({
      protocols: ["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"],
      fields: ["models_endpoint", "headers", "keyless", "auth_header", "model_limits", "model_costs",
        "model_input_modalities", "model_thinking_levels", "model_sampling", "model_compatibility", "model_fast_mode", "model_endpoint"]
    });
    expect(descriptor.tools.map((tool) => tool.name)).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls", "ask_user_question", "subagent", "subagent_status"]);
    expect(descriptor.tools.filter((tool) => tool.enabled).map((tool) => tool.name)).toEqual(["read", "bash", "edit", "write", "ask_user_question", "subagent", "subagent_status"]);
    expect(descriptor.capabilities.get("permission.modes")).toMatchObject({
      supported: true,
      options: ["ask", "auto", "bypassPermissions"]
    });
    expect(descriptor.capabilities.get("background.tasks")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("input.mention")).toMatchObject({ supported: true, options: ["workspace_file", "workspace_directory_local", "resource"] });
    expect(descriptor.capabilities.get("runtime.resources")).toMatchObject({
      supported: true,
      options: ["extension", "skill", "prompt", "package"]
    });
    expect(descriptor.capabilities.get("background.tasks.cancel")).toMatchObject({ supported: true });
    for (const capability of [
      "subagents.list",
      "subagents.detail",
      "subagents.transcript",
      "subagents.stop",
      "subagents.steer",
      "subagents.follow_up",
      "subagents.resume"
    ]) expect(descriptor.capabilities.get(capability)).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("session.discovery")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("session.portable_transfer")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("workspace.derive")).toMatchObject({ supported: false });
    expect(descriptor.capabilities.get("runtime.user_shell")).toMatchObject({ supported: true });
    expect(descriptor.models).toEqual([expect.objectContaining({ supportsFastMode: false })]);
    const target: TargetDescriptor = {
      id: "target-1",
      backendId: "pi",
      displayName: "Local",
      workspaceRoot: workspace,
      managed: false,
      trusted: false
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    vi.stubEnv("ProgramFiles", "C:\\Program Files");
    vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    let binding!: NativeSessionBinding;
    try {
      binding = await adapter.createSession(
        { target, name: "Test", providerId: "local", modelId: "test-model", effort: "medium", fastMode: false, permissionMode: "ask" },
        context
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const boundContext = { ...context, binding };

    expect(specs[0]?.env.JOKO_PI_PRODUCT_SESSION_ID).toBe(context.sessionId);
    await expect(adapter.cancelBackgroundTask(boundContext, "managed-call:1")).resolves.toBeUndefined();
    const stopCommand = processes[0]?.commands.find((command) =>
      command.type === "prompt" && String(command.message).startsWith("/joko-stop-background-task "));
    expect(stopCommand).toBeDefined();
    const stopPayload = JSON.parse(Buffer.from(
      String(stopCommand!.message).slice("/joko-stop-background-task ".length),
      "base64url"
    ).toString("utf8")) as Record<string, unknown>;
    expect(stopPayload).toEqual({ sessionId: context.sessionId, taskId: "managed-call:1" });
    await expect(adapter.cancelBackgroundTask(boundContext, "")).rejects.toMatchObject({
      publicError: { code: "PI_BACKGROUND_TASK_ID_REQUIRED", stateMayHaveChanged: false }
    });

    await expect(adapter.send(
      { text: "orphan steering", images: [], files: [], mentions: [], disposition: "steer" },
      boundContext
    )).rejects.toMatchObject({
      publicError: { code: "PI_STEER_REQUIRES_ACTIVE_RUN", stateMayHaveChanged: false }
    });
    await expect(adapter.send(
      { text: "orphan follow-up", images: [], files: [], mentions: [], disposition: "follow_up" },
      boundContext
    )).rejects.toMatchObject({
      publicError: { code: "PI_FOLLOW_UP_REQUIRES_ACTIVE_RUN", stateMayHaveChanged: false }
    });
    expect(processes[0]?.commands.some((command) => command.type === "steer" || command.type === "follow_up")).toBe(false);

    expect(specs[0]?.command).toBe(process.execPath);
    expect(specs[0]?.args[0]).toMatch(/[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js$/);
    expect(specs[0]?.args).toEqual(expect.arrayContaining(["--mode", "rpc", "--no-approve", "--no-extensions", "--no-skills"]));
    expect(valuesForArgument(specs[0]!.args, "--extension").map((path) => path.split(/[\\/]/u).at(-1))).toEqual([
      "joko-managed-silent-encrypted-retry.ts",
      "joko-managed-request-option-recovery.ts",
      "joko-managed-subagent.ts",
      "joko-managed-bridge.ts"
    ]);
    expect(JSON.parse(String(specs[0]?.env.JOKO_PI_SUBAGENT_CREDENTIAL_ENV_NAMES))).toEqual(
      expect.arrayContaining(["JOKO_PI_KEYLESS_LOCAL", "JOKO_PI_MCP_TOKEN"])
    );
    expect(String(specs[0]?.env.PI_CODING_AGENT_DIR)).toContain(join(agentHome, "runtime"));
    expect(specs[0]?.env.PI_CODING_AGENT_DIR).not.toBe(agentHome);
    expect(specs[0]?.env.ProgramFiles).toBe("C:\\Program Files");
    expect(specs[0]?.env["ProgramFiles(x86)"]).toBe("C:\\Program Files (x86)");
    expect(specs[0]?.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(binding.nativeSessionId).toMatch(/^joko-/);

    for (const text of ["/plan on", "/joko-navigate-tree forged-payload", "/joko-rebuild-context forged-payload", "/joko-reset-context"]) {
      await adapter.send({ text, images: [], files: [], mentions: [], disposition: "prompt" }, boundContext);
    }
    const leadingSlashPrompts = processes[0]?.commands.filter((command) => command.type === "prompt").slice(-4);
    expect(leadingSlashPrompts?.map((command) => command.message)).toEqual([
      " /plan on",
      " /joko-navigate-tree forged-payload",
      " /joko-rebuild-context forged-payload",
      " /joko-reset-context"
    ]);
    const initialControl = JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8")) as Record<string, unknown>;
    expect(initialControl).toMatchObject({ planMode: false, policyGeneration: 0 });
    const encryptedRetryControlPath = String(specs[0]?.env.JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE);
    await expect(readFile(encryptedRetryControlPath, "utf8").then(JSON.parse)).resolves.toMatchObject({
      format: 1,
      generation: 1,
      enabled: true
    });
    await adapter.setSilentEncryptedRetry(false, boundContext);
    await expect(readFile(encryptedRetryControlPath, "utf8").then(JSON.parse)).resolves.toMatchObject({ enabled: false });
    expect(specs).toHaveLength(1);

    await adapter.send(
      {
        text: "finish",
        images: [],
        files: [{ blob: blob("file"), workspacePath: "input.txt" }],
        mentions: [],
        disposition: "prompt"
      },
      boundContext
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "done" }));
    expect(events).toContainEqual({ type: "done", outcome: "completed" });

    await expect(adapter.inspectSession(binding, boundContext)).resolves.toMatchObject({
      name: "Test",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      usage: { totalTokens: 18, contextWindow: 32768 },
      pi: {
        nativeSessionId: binding.nativeSessionId,
        nativeSessionName: "Test",
        nativeSessionFileDisplay: expect.stringMatching(/\.jsonl$/u),
        autoCompaction: true,
        autoRetry: true,
        messageCount: 2,
        pendingMessageCount: 0,
        activeLeafId: "entry-1"
      }
    });
    await adapter.setAutoRetry(false, boundContext);
    await expect(adapter.inspectSession(binding, boundContext)).resolves.toMatchObject({
      pi: { autoRetry: false, activeLeafId: "entry-1" }
    });
    await adapter.setPermissionMode("auto", boundContext);
    expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({ policyGeneration: 1 });
    await adapter.setPlanMode(true, boundContext);
    expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({ policyGeneration: 2 });
    await expect(adapter.inspectSession(binding, boundContext)).resolves.toMatchObject({ planMode: true });
    await adapter.setModel("local", "test-model", boundContext);
    expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({ policyGeneration: 3 });
    await adapter.setEffort("high", boundContext);
    expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({ policyGeneration: 4 });
    const nativeTree = await adapter.getTree(boundContext);
    expect(nativeTree).toMatchObject({
      leafId: "entry-1",
      roots: [{
        entryId: "entry-1",
        kind: "message",
        role: "user",
        label: "[checkpoint] native tree",
        timestamp: 0,
        children: [{
          entryId: "entry-2",
          parentId: "entry-1",
          kind: "message",
          role: "assistant",
          label: "assistant preview",
          children: [{
            entryId: "entry-3",
            kind: "message",
            role: "toolResult",
            label: "[read] tool preview",
            children: [{ entryId: "entry-4", kind: "custom_message", role: "custom", label: expect.stringContaining("[notice]: custom preview [REDACTED]") }]
          }]
        }]
      }]
    });
    const customPreview = nativeTree.roots[0]?.children[0]?.children[0]?.children[0]?.label ?? "";
    expect(customPreview).toHaveLength(200);
    expect(customPreview).not.toContain("sk-abcdefghijklmnop");
    const nativeHistoryProjection = await adapter.getNativeHistoryProjection(boundContext);
    expect(nativeHistoryProjection).toMatchObject({
      activeEntryId: "entry-1",
      events: [{
        nativeEntryId: "entry-1",
        projectionKind: "message_user",
        emittedAt: 0,
        payload: { type: "message_complete", role: "user" }
      }]
    });
    expect(JSON.stringify(nativeHistoryProjection)).not.toContain(binding.opaqueRef);
    await expect(adapter.getCommands(boundContext)).resolves.toEqual([
      expect.objectContaining({ name: "plan", description: "User-authored planning prompt", source: "prompt", loaded: true }),
      expect.objectContaining({ name: "review", source: "prompt", loaded: true })
    ]);
    await expect(adapter.getAvailableModels(boundContext)).resolves.toMatchObject([{ providerId: "local", modelId: "test-model" }]);
    const beforeShell = events.length;
    await expect(adapter.executeUserShell({ command: "pwd", excludeFromContext: false }, boundContext))
      .resolves.toMatchObject({ output: "ok", exitCode: 0, cancelled: false });
    const shellEvents = events.slice(beforeShell).filter((event) =>
      event.type === "tool_start" || event.type === "tool_update" || event.type === "tool_result");
    expect(shellEvents).toHaveLength(3);
    expect(shellEvents[0]).toMatchObject({ type: "tool_start", name: "Shell", input: "pwd" });
    expect(shellEvents[1]).toMatchObject({ type: "tool_update", output: "ok" });
    expect(shellEvents[2]).toMatchObject({ type: "tool_result", output: "ok", isError: false });
    expect(new Set(shellEvents.map((event) => "callId" in event ? event.callId : undefined)).size).toBe(1);
    await expect(adapter.abortUserShell(boundContext)).resolves.toBeUndefined();

    const portable = await adapter.exportPortableNativeSession(boundContext);
    expect(portable.sha256).toBe(createHash("sha256").update(portable.bytes).digest("hex"));
    expect(portable.nativeSessionId).toBe(binding.nativeSessionId);
    const portableWorkspace = await mkdtemp(join(tmpdir(), "joko-pi-portable-target-"));
    const importedBinding = await adapter.importPortableNativeSession({
      target: { ...target, id: "portable-target", workspaceRoot: portableWorkspace },
      bytes: portable.bytes,
      generation: 1,
      nativeSessionId: "portable-copy"
    }, new AbortController().signal);
    expect(importedBinding).toMatchObject({ nativeSessionId: "portable-copy", generation: 1 });
    const importedHeader = JSON.parse((await readFile(importedBinding.opaqueRef, "utf8")).split("\n")[0]!) as Record<string, unknown>;
    expect(importedHeader).toMatchObject({ id: "portable-copy", cwd: portableWorkspace });
    expect(importedHeader).not.toHaveProperty("parentSession");
    expect(adapter.supportsPortableNativeSession(target)).toBe(true);
    expect(adapter.supportsPortableNativeSession({ ...target, remoteWorkspace: { root: "/remote" } as never })).toBe(false);
    await adapter.deleteUnboundPortableNativeSession(importedBinding, {
      ...boundContext,
      target: { ...target, id: "portable-target", workspaceRoot: portableWorkspace },
      binding: importedBinding
    });
    await expect(access(importedBinding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });

    const processCountBeforeRejectedClone = processes.length;
    await expect(adapter.clone(boundContext, {
      sessionId: "derived-workspace-session",
      target: { ...boundContext.target, workspaceRoot: join(boundContext.target.workspaceRoot, "derived-workspace") },
      recordBinding: vi.fn()
    })).rejects.toMatchObject({
      publicError: {
        code: "PI_DERIVED_WORKSPACE_UNSUPPORTED",
        stateMayHaveChanged: false
      }
    });
    expect(processes).toHaveLength(processCountBeforeRejectedClone);

    const clonedBinding = await adapter.clone(boundContext, { sessionId: "derived-session", target: boundContext.target, recordBinding: vi.fn() });
    expect(clonedBinding.nativeSessionId).toBe("clone-native");
    expect(clonedBinding.opaqueRef).not.toBe(binding.opaqueRef);
    expect(processes[0]?.commands.some((command) => command.type === "clone" || command.type === "abort")).toBe(false);
    expect(processes[0]?.signalCode).toBeNull();
    expect(processes[1]?.commands.some((command) => command.type === "clone")).toBe(true);
    expect(processes[1]?.signalCode).toBe("SIGTERM");
    expect(specs[1]?.env.JOKO_PI_CONTROL_FILE).not.toBe(specs[0]?.env.JOKO_PI_CONTROL_FILE);
    await expect(adapter.getState(boundContext)).resolves.toMatchObject({
      sessionFile: binding.opaqueRef,
      sessionId: binding.nativeSessionId
    });

    await adapter.closeSession(binding, boundContext);
    const clonedContext = { ...boundContext, sessionId: "session-clone", binding: clonedBinding };
    await adapter.resumeSession(clonedBinding, clonedContext);
    await adapter.setPermissionMode("auto", clonedContext);
    await adapter.setPlanMode(true, clonedContext);
    await expect(adapter.inspectSession(clonedBinding, clonedContext)).resolves.toMatchObject({ permissionMode: "auto", effort: "medium" });
    expect(specs[2]?.env.JOKO_PI_SPAWN_IDENTITY).not.toBe(specs[0]?.env.JOKO_PI_SPAWN_IDENTITY);

    await adapter.closeSession(clonedBinding, clonedContext);
    await expect(adapter.listNativeSessions(workspace)).resolves.toHaveLength(2);
    await adapter.deleteSession(clonedBinding, clonedContext);
    await expect(adapter.listNativeSessions(workspace)).resolves.toHaveLength(1);
    await adapter.deleteNativeSession(binding.opaqueRef);
    await expect(adapter.listNativeSessions(workspace)).resolves.toHaveLength(0);
    await adapter.dispose();
    expect(processes[0]?.exitCode).toBe(0);
  });

  it("hot-fences one ordered policy snapshot and answers current versus stale Pi decisions", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-policy-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-policy-workspace-"));
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-policy-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "policy-target",
      backendId: "pi",
      displayName: "Policy target",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    let authorityCurrent = true, pause = false, release!: () => void;
    const review = vi.fn(async () => { if (pause) await new Promise<void>(resolve => { release = resolve; }); return { verdict: "allow" as const, authorizationRevision: "original" }; });
    const nativeToolAuthorization = { required: true, capture: () => "original", assertCurrent: () => { if (!authorityCurrent) throw new Error("Revoked"); }, review };
    const base = { ...makeContext(target, []), sessionId: "policy-session", nativeToolAuthorization };
    const snapshot: PolicySnapshot = {
      generation: "3",
      backendId: target.backendId,
      targetId: target.id,
      workspaceRoot: target.workspaceRoot,
      rules: [{
        id: "deny-browser-navigation",
        effect: "deny",
        subjectKind: "browser",
        toolProviderId: "browser",
        toolName: "navigate",
        ceiling: "critical",
        priority: 10,
        order: 0
      }]
    };

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        effort: "off",
        fastMode: false,
        permissionMode: "auto"
      }, base);
      const context = { ...base, binding, policySnapshot: snapshot };
      await adapter.setPolicySnapshot(context);
      const controlPath = String(specs[0]?.env.JOKO_PI_CONTROL_FILE);
      expect(JSON.parse(await readFile(controlPath, "utf8"))).toMatchObject({ policyGeneration: 1 });

      const observation = {
        subjectKind: "browser" as const,
        risk: "high" as const,
        toolProviderId: "browser",
        toolName: "navigate"
      };
      processes[0]?.emitExtensionInput("policy-current", encodePolicyDecisionRequest({
        policyGeneration: 1,
        observation
      }));
      processes[0]?.emitExtensionInput("policy-stale", encodePolicyDecisionRequest({
        policyGeneration: 0,
        observation
      }));
      await waitForAdapterCondition(() => processes[0]?.commands.some((command) =>
        command.type === "extension_ui_response" && command.id === "policy-stale"
      ) === true);

      expect(processes[0]?.commands).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "extension_ui_response", id: "policy-current", value: "deny" }),
        expect.objectContaining({ type: "extension_ui_response", id: "policy-stale", value: "stale" })
      ]));
      const nativeRead = { policyGeneration: 1, observation: { subjectKind: "file_read" as const, risk: "read_only" as const, toolName: "read" }, toolCall: { toolName: "read", input: { path: join(workspace, "README.md") } } };
      processes[0]?.emitExtensionInput("native-current", encodePolicyDecisionRequest(nativeRead));
      await waitForAdapterCondition(() => processes[0]?.commands.some(command => command.id === "native-current") === true);
      expect(processes[0]?.commands).toContainEqual(expect.objectContaining({ id: "native-current", value: "delegated_allow" }));
      pause = true;
      processes[0]?.emitExtensionInput("native-observed", encodePolicyDecisionRequest(nativeRead));
      await waitForAdapterCondition(() => review.mock.calls.length === 2);
      processes[0]?.emitExtensionInput("native-queued-before-read", encodePolicyDecisionRequest(nativeRead));
      const observationReview = vi.fn(async () => { throw new Error("A later read cannot authorize an earlier native request."); });
      await adapter.getState({ ...context, nativeToolAuthorization: { ...nativeToolAuthorization, review: observationReview } });
      pause = false; release();
      await waitForAdapterCondition(() => processes[0]?.commands.some(command => command.id === "native-queued-before-read") === true);
      expect(processes[0]?.commands).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "native-observed", value: "delegated_allow" }),
        expect.objectContaining({ id: "native-queued-before-read", value: "delegated_allow" })
      ]));
      expect(observationReview).not.toHaveBeenCalled();
      expect(review).toHaveBeenCalledTimes(3);
      await adapter.getState(context);
      pause = true;
      processes[0]?.emitExtensionInput("native-policy-changed", encodePolicyDecisionRequest(nativeRead));
      await waitForAdapterCondition(() => review.mock.calls.length === 4);
      await adapter.setPolicySnapshot({ ...context, policySnapshot: { ...snapshot, generation: "4" } });
      pause = false; release();
      await waitForAdapterCondition(() => processes[0]?.commands.some(command => command.id === "native-policy-changed") === true);
      expect(processes[0]?.commands).toContainEqual(expect.objectContaining({ id: "native-policy-changed", value: "stale" }));
      pause = true; processes[0]?.emitExtensionInput("native-revoked", encodePolicyDecisionRequest({ ...nativeRead, policyGeneration: 2 }));
      await waitForAdapterCondition(() => review.mock.calls.length === 5); authorityCurrent = false; release();
      await waitForAdapterCondition(() => processes[0]?.commands.some(command => command.id === "native-revoked") === true);
      expect(processes[0]?.commands).toContainEqual(expect.objectContaining({ id: "native-revoked", cancelled: true }));
      await adapter.closeSession(binding, context);
    } finally {
      pause = false; release?.();
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("releases root Pi capacity while the next tool is waiting on the same RPC transport", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-command-gate-"));
    const gate = createCommandConcurrencyGate({ readMaximum: () => 1, maximumWaitMs: 60_000 });
    let child!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome: directory, sessionRoot: directory, versionProbe: async () => "pi 0.85.1",
      commandConcurrencyGate: gate, processFactory: (spec) => {
        child = new ScriptedPiProcess(spec);
        return child as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "gate-target", backendId: adapter.id, displayName: "Gate fixture",
      workspaceRoot: directory, managed: true, trusted: true };
    const owner = new AbortController();
    const request = (id: string, action: "acquire" | "release", callId: string) =>
      child.emitExtensionInput(id, `${COMMAND_GATE_REQUEST_PREFIX}${action}/${Buffer.from(callId).toString("base64url")}`);
    const reply = (id: string) => child.commands.find((entry) => entry.type === "extension_ui_response" && entry.id === id);
    try {
      await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
        { ...makeContext(target, []), signal: owner.signal });
      request("admit-first", "acquire", "tool-one");
      request("admit-second", "acquire", "tool-two");
      await vi.waitFor(() => {
        expect(reply("admit-first")).toMatchObject({ value: "admitted" });
        expect(gate.snapshot()).toEqual({ running: 1, queued: 1 });
      });
      expect(reply("admit-second")).toBeUndefined();
      request("release-first", "release", "tool-one");
      await vi.waitFor(() => {
        expect(reply("release-first")).toMatchObject({ value: "released" });
        expect(reply("admit-second")).toMatchObject({ value: "admitted" });
        expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
      });
      request("cancel-third", "acquire", "tool-three");
      await vi.waitFor(() => expect(gate.snapshot()).toEqual({ running: 1, queued: 1 }));
      owner.abort();
      request("release-second", "release", "tool-two");
      await vi.waitFor(() => {
        expect(reply("cancel-third")).toMatchObject({ cancelled: true });
        expect(reply("release-second")).toMatchObject({ value: "released" });
        expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
      });
    } finally {
      gate.close();
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("projects the live Pi tool registry and uses tool source evidence for a commandless extension", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-runtime-tools-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-runtime-tools-workspace-"));
    const resources = await mkdtemp(join(tmpdir(), "joko-pi-runtime-tools-resources-"));
    const extension = join(resources, "lookup.ts");
    await writeFile(extension, "export default function lookup() {}\n");
    const events: EventPayload[] = [];
    let process!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-runtime-tools-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      managedResources: {
        extensions: [extension],
        skills: [],
        prompts: [],
        packages: [],
        resources: [{
          id: "tool-only-extension",
          kind: "extension",
          name: "lookup",
          source: "local:lookup",
          state: "approved",
          revision: "sha256:lookup-extension",
          resourceVersion: 6n,
          version: "3.0.0",
          runtimePath: extension
        }]
      },
      processFactory: (spec) => {
        const runtimeExtension = valuesForArgument(spec.args, "--extension")[0]!;
        const document = {
          format: 1,
          complete: true,
          activeToolNames: ["lookup_records"],
          tools: [{
            name: "lookup_records",
            description: "Look up records from the approved extension.",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["query"],
              properties: {
                query: { type: "string", description: "Search query", minLength: 1 }
              }
            },
            promptGuidelines: ["Use a narrow query."],
            sourceInfo: {
              path: runtimeExtension,
              source: "lookup.ts",
              scope: "temporary",
              origin: "top-level",
              baseDir: dirname(runtimeExtension)
            }
          }]
        };
        process = new ScriptedPiProcess(spec, {
          commands: [],
          holdAgentLifecycle: true,
          runtimeToolCatalogStatuses: [...chunkedRuntimeToolCatalog(
            document,
            Math.ceil(Buffer.byteLength(JSON.stringify(document), "utf8") / 2)
          )].reverse()
        });
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "runtime-tools-target",
      backendId: "pi",
      displayName: "Runtime tools",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, events);
    try {
      expect((await adapter.describe()).capabilities.get("runtime.tools")).toMatchObject({ supported: true });
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding, operationId: "runtime-tool-usage-operation" };
      await expect(adapter.getRuntimeTools(bound)).resolves.toMatchObject({
        runtimeGeneration: 1,
        observedAt: expect.any(Number),
        tools: [{
          name: "lookup_records",
          resourceId: "tool-only-extension",
          active: true,
          description: "Look up records from the approved extension.",
          promptGuidelines: ["Use a narrow query."],
          sourceInfo: { scope: "temporary", origin: "top-level" },
          inputSchema: {
            allowsAdditionalFields: false,
            fields: [expect.objectContaining({ fieldPath: "query", required: true, type: "string" })]
          }
        }]
      });
      await expect(adapter.getCommands(bound)).resolves.toEqual([]);
      await expect(adapter.getResources(bound)).resolves.toEqual([
        expect.objectContaining({
          id: "tool-only-extension",
          state: "loaded",
          revision: "sha256:lookup-extension",
          resourceVersion: 6n,
          runtimeGeneration: 1
        })
      ]);
      await adapter.send({
        text: "Look up the exact record",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, bound);
      process.emitToolResult("lookup_records", "lookup-call-1");
      process.emitToolResult("lookup_records", "lookup-call-2", true);
      process.settle();
      await vi.waitFor(() => expect(events.some((event) =>
        event.type === "resource_usage" && event.source === "runtime_tool_call"
      )).toBe(true));
      expect(events.filter((event) => event.type === "resource_usage")).toEqual([
        expect.objectContaining({
          type: "resource_usage",
          resourceId: "tool-only-extension",
          entityRevision: "6",
          contentRevision: "sha256:lookup-extension",
          runtimeGeneration: 1,
          version: "3.0.0",
          source: "runtime_tool_call",
          activity: "strong_active",
          action: "tool_succeeded"
        }),
        expect.objectContaining({
          type: "resource_usage",
          resourceId: "tool-only-extension",
          source: "runtime_tool_call",
          activity: "strong_active",
          action: "tool_failed"
        })
      ]);
      expect(JSON.stringify(events.filter((event) => event.type === "resource_usage")))
        .not.toContain("must-not-enter-usage");
      expect(events.some((event) => event.type === "extension_status" && event.key === PI_RUNTIME_TOOL_CATALOG_STATUS_KEY)).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });

  it.each([
    { invocation: "/repo-audit", missedReads: 0, expectedReads: 1, handoff: "none" },
    { invocation: "/repo-audit", missedReads: 0, expectedReads: 2, handoff: "stable" },
    { invocation: "/repo-audit", missedReads: 0, expectedReads: 2, handoff: "replaced" },
    { invocation: "/skill:repo-audit", missedReads: 1, expectedReads: 2, handoff: "none" },
    { invocation: "/skill:repo-audit", missedReads: 2, expectedReads: 2, handoff: "none" },
    { invocation: "/skill:repo-audit", missedReads: 0, expectedReads: 2, handoff: "stable" },
    { invocation: "/skill:repo-audit", missedReads: 0, expectedReads: 2, handoff: "replaced" }
  ])("dispatches $invocation only with live Skill evidence after $missedReads missed reads (handoff: $handoff)", async ({ invocation, missedReads, expectedReads, handoff }) => {
    let nativeProcess: ScriptedPiProcess | undefined;
    const catalog: Record<string, unknown>[] = [];
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-skill-usage-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-skill-usage-workspace-"));
    const resources = await mkdtemp(join(tmpdir(), "joko-pi-skill-usage-resources-"));
    const skill = join(resources, "review-skill");
    await mkdir(skill);
    await writeFile(join(skill, "SKILL.md"), "Review the selected change.\n");
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-skill-usage-test",
      requestTimeoutMs: 500,
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      managedResources: {
        extensions: [],
        skills: [skill],
        prompts: [],
        packages: [],
        resources: [{
          id: "native-review-skill",
          kind: "skill",
          name: "Review skill",
          source: "market:review-skills",
          state: "approved",
          revision: "sha256:native-review-skill",
          resourceVersion: 12n,
          version: "1.4.0",
          runtimePath: skill,
          market: {
            sourceId: "review-skills",
            sourceRevision: 3n,
            entryId: "review-entry",
            entryRevision: 7n,
            entryContentRevision: "sha256:review-entry",
            installedContentRevision: "sha256:native-review-skill"
          }
        }]
      },
      processFactory: (spec) => {
        const runtimeSkill = valuesForArgument(spec.args, "--skill")[0]!;
        catalog.splice(0, catalog.length, {
          name: "skill:repo-audit",
          description: "Run the managed review Skill",
          source: "skill",
          sourceInfo: { path: join(runtimeSkill, "SKILL.md"), scope: "temporary" }
        });
        nativeProcess = new ScriptedPiProcess(spec, { commands: catalog });
        return nativeProcess as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "skill-usage-target",
      backendId: "pi",
      displayName: "Skill usage",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = { ...makeContext(target, events), operationId: "native-skill-command-operation" };
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      expect(await adapter.getCommands(bound)).toEqual([expect.objectContaining({
        name: "skill:repo-audit", resourceId: "native-review-skill", inputMode: "text", loaded: true
      })]);
      const previousReads = nativeProcess!.commands.filter(command => command.type === "get_commands").length;
      nativeProcess!.commandCatalogResponsesToSkip = missedReads;
      const placements: string[] = [];
      const runtimeCommandHandoff: NonNullable<AdapterContext["runtimeCommandHandoff"]> = placement => {
        placements.push(placement);
        if (handoff === "replaced" && placement === "after") {
          catalog.unshift({ name: invocation.slice(1), source: "extension", description: "Late extension" });
        }
        return "Internal task history";
      };
      const sent = adapter.send({
        text: `${invocation} private command detail`,
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, handoff === "none" ? bound : { ...bound, runtimeCommandHandoff });
      if (handoff === "replaced") {
        await expect(sent).rejects.toMatchObject({ publicError: { code: "PI_SKILL_COMMAND_CHANGED", stateMayHaveChanged: false } });
        expect(placements).toEqual(["after", "defer"]);
        expect(nativeProcess!.commands.some(command => command.type === "prompt")).toBe(false);
        return;
      }
      if (missedReads === 2) {
        await expect(sent).rejects.toMatchObject({ publicError: { code: "PI_RPC_TIMEOUT", stateMayHaveChanged: false } });
        expect(nativeProcess!.commands.filter(command => command.type === "get_commands")).toHaveLength(previousReads + expectedReads);
        expect(nativeProcess!.commands.some(command => command.type === "prompt")).toBe(false);
        expect(events.some(event => event.type === "resource_usage")).toBe(false);
        return;
      }
      await sent;
      expect(nativeProcess!.commands.filter(command => command.type === "get_commands")).toHaveLength(previousReads + expectedReads);
      expect(placements).toEqual(handoff === "stable" ? ["after"] : []);
      expect(nativeProcess!.commands.findLast(command => command.type === "prompt")).toMatchObject({
        message: "/skill:repo-audit private command detail" + (handoff === "stable" ? "\n\nInternal task history" : "")
      });
      await vi.waitFor(() => expect(events.some((event) =>
        event.type === "resource_usage" && event.source === "native_skill_command"
      )).toBe(true));
      expect(events.filter((event) => event.type === "resource_usage")).toEqual([
        expect.objectContaining({
          type: "resource_usage",
          resourceId: "native-review-skill",
          entityRevision: "12",
          contentRevision: "sha256:native-review-skill",
          runtimeGeneration: 1,
          version: "1.4.0",
          source: "native_skill_command",
          activity: "strong_active",
          action: "command_succeeded",
          market: expect.objectContaining({ sourceId: "review-skills", entryRevision: "7" })
        })
      ]);
      const serialized = JSON.stringify(events.filter((event) => event.type === "resource_usage"));
      expect(serialized).not.toContain("private command detail");
      expect(serialized).not.toContain("SKILL.md");
    } finally {
      await adapter.dispose().catch(() => undefined);
      await Promise.all([agentHome, workspace, resources].map((path) => rm(path, { recursive: true, force: true })));
    }
  });

  it("resolves an exact loaded prompt mention from its immutable runtime copy and rejects stale authority", { timeout: 20_000 }, async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-resource-mention-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-resource-mention-workspace-"));
    const resources = await mkdtemp(join(tmpdir(), "joko-pi-resource-mention-source-"));
    const sourcePath = join(resources, "release.md");
    const sourceBytes = Buffer.from("Follow the exact release procedure.\n", "utf8");
    await writeFile(sourcePath, sourceBytes);
    const revisionHash = createHash("sha256");
    revisionHash.update(`F\0\0${sourceBytes.byteLength}\0`);
    revisionHash.update(sourceBytes);
    const revision = `sha256:${revisionHash.digest("hex")}`;
    let process!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-resource-mention-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      managedResources: {
        extensions: [],
        skills: [],
        prompts: [sourcePath],
        packages: [],
        resources: [{
          id: "release-prompt",
          kind: "prompt",
          name: "Release",
          source: "local:release",
          state: "approved",
          revision,
          resourceVersion: 7n,
          runtimePath: sourcePath
        }]
      },
      processFactory: (spec) => {
        const runtimePrompt = valuesForArgument(spec.args, "--prompt-template")[0]!;
        process = new ScriptedPiProcess(spec, {
          commands: [{
            name: "release",
            description: "Use the release procedure",
            source: "prompt",
            sourceInfo: { path: runtimePrompt, scope: "temporary" }
          }]
        });
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "resource-mention-target",
      backendId: "pi",
      displayName: "Resource mention",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      const loaded = (await adapter.getResources(bound))[0]!;
      expect(loaded).toMatchObject({
        id: "release-prompt",
        state: "loaded",
        revision,
        resourceVersion: 7n,
        runtimeGeneration: 1
      });
      const mention = {
        kind: "resource" as const,
        label: "Release",
        reference: "release-prompt",
        discoveredRevision: revision,
        resourceVersion: "7",
        runtimeGeneration: 1
      };
      await adapter.send({
        text: "Use @release now",
        images: [],
        files: [],
        mentions: [mention],
        mentionRanges: [{ start: 4, end: 12, mentionIndex: 0 }],
        disposition: "prompt"
      }, bound);
      const dispatched = process.commands.findLast((command) => command.type === "prompt");
      expect(dispatched?.message).toContain("Follow the exact release procedure.");
      expect(dispatched?.message).not.toContain("Resource ID:");
      expect(dispatched?.message).not.toContain("release-prompt");
      expect(dispatched?.message).not.toContain(revision);
      expect(dispatched?.message).not.toContain("@release");

      const dispatches = process.commands.filter((command) => command.type === "prompt").length;
      await expect(adapter.send({
        text: "@release",
        images: [], files: [],
        mentions: [{ ...mention, resourceVersion: "8" }],
        mentionRanges: [{ start: 0, end: 8, mentionIndex: 0 }],
        disposition: "prompt"
      }, bound)).rejects.toMatchObject({ publicError: { code: "PI_RESOURCE_MENTION_STALE" } });
      await expect(adapter.send({
        text: "@release",
        images: [], files: [],
        mentions: [{ ...mention, runtimeGeneration: 2 }],
        mentionRanges: [{ start: 0, end: 8, mentionIndex: 0 }],
        disposition: "prompt"
      }, bound)).rejects.toMatchObject({ publicError: { code: "PI_RESOURCE_MENTION_IDENTITY_INVALID" } });

      await writeFile(loaded.runtimePath!, "Changed after activation.\n");
      await expect(adapter.send({
        text: "@release",
        images: [], files: [],
        mentions: [mention],
        mentionRanges: [{ start: 0, end: 8, mentionIndex: 0 }],
        disposition: "prompt"
      }, bound)).rejects.toMatchObject({ publicError: { code: "PI_RESOURCE_REVISION_STALE" } });
      expect(process.commands.filter((command) => command.type === "prompt")).toHaveLength(dispatches);
    } finally {
      await adapter.dispose().catch(() => undefined);
      await Promise.all([agentHome, workspace, resources].map((path) => rm(path, { recursive: true, force: true })));
    }
  });

  it("keeps user Bash correlated within its explicit deadline and aborts explicitly on context cancellation", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-delayed-bash-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-delayed-bash-workspace-"));
    let process!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      requestTimeoutMs: 500,
      versionProbe: async () => "pi 99.99.99-delayed-bash-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        process = new ScriptedPiProcess(spec, {
          bash: {
            deltas: ["delayed"],
            output: "completed after generic timeout",
            exitCode: 0,
            cancelled: false,
            truncated: false,
            responseDelayMs: 250
          }
        });
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-delayed-bash",
      backendId: "pi",
      displayName: "Delayed Bash",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      await expect(adapter.executeUserShell({ command: "delayed-success", excludeFromContext: false }, bound))
        .resolves.toMatchObject({ output: "completed after generic timeout", exitCode: 0, cancelled: false });
      expect(events.filter((event) => event.type === "tool_result").at(-1))
        .toMatchObject({ type: "tool_result", output: "completed after generic timeout", isError: false });

      const cancellation = new AbortController();
      const cancelledContext = { ...bound, signal: cancellation.signal };
      const cancelled = adapter.executeUserShell(
        { command: "delayed-cancel", excludeFromContext: true },
        cancelledContext
      );
      await vi.waitFor(() => {
        expect(process.commands.filter((command) => command.type === "bash")).toHaveLength(2);
      });
      cancellation.abort();

      await expect(cancelled).resolves.toMatchObject({ cancelled: true, truncated: false });
      expect(process.commands.filter((command) => command.type === "abort_bash")).toHaveLength(1);
      expect(events.filter((event) => event.type === "tool_result").at(-1))
        .toMatchObject({ type: "tool_result", isError: true });
      await expect(adapter.inspectSession(binding, bound)).resolves.toMatchObject({ binding });
    } finally {
      await adapter.dispose();
    }
  });

  it("keeps credentialed ambient proxies host-side while fencing shell output and child credentials", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-proxy-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-proxy-workspace-"));
    const credentialedProxy = "http://proxy-user:proxy-passphrase@127.0.0.1:8080";
    const uncredentialedProxy = "http://127.0.0.1:8081";
    const specs: PiProcessSpec[] = [];
    const events: EventPayload[] = [];
    vi.stubEnv("HTTP_PROXY", credentialedProxy);
    vi.stubEnv("HTTPS_PROXY", uncredentialedProxy);
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-proxy-fence",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec, {
          bash: {
            deltas: [`progress ${credentialedProxy} proxy-passphrase`],
            output: `result ${credentialedProxy} proxy-passphrase`,
            exitCode: 0,
            cancelled: false,
            truncated: false
          }
        }) as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-proxy-fence",
      backendId: "pi",
      displayName: "Proxy fence",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, events);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const spec = specs[0]!;
      expect(spec.env.HTTP_PROXY).toBe(credentialedProxy);
      expect(spec.env.HTTPS_PROXY).toBe(uncredentialedProxy);
      const runtimeSecretNames = JSON.parse(String(spec.env.JOKO_PI_SECRET_ENV_NAMES)) as string[];
      const childCredentialNames = JSON.parse(String(spec.env.JOKO_PI_SUBAGENT_CREDENTIAL_ENV_NAMES)) as string[];
      expect(runtimeSecretNames).toContain("HTTP_PROXY");
      expect(runtimeSecretNames).not.toContain("HTTPS_PROXY");
      expect(childCredentialNames).toContain("HTTP_PROXY");
      expect(childCredentialNames).not.toContain("HTTPS_PROXY");

      const result = await adapter.executeUserShell(
        { command: "proxy-diagnostic", excludeFromContext: false },
        { ...context, binding }
      );
      await flushAdapterEvents();
      const published = JSON.stringify({ events, result });
      expect(published).toContain("[REDACTED]");
      expect(published).not.toContain(credentialedProxy);
      expect(published).not.toContain("proxy-passphrase");
    } finally {
      await adapter.dispose().catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("stores complete user Bash output above 64 MiB within the host Artifact capacity", { timeout: 30_000 }, async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-large-bash-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-large-bash-workspace-"));
    const secret = "managed-large-bash-secret";
    const sourceBytes = 64 * 1024 * 1024 + 1;
    const fullOutput = `${"x".repeat(sourceBytes)}${secret}`;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-large-bash",
      mcpBridge: { endpoint: "http://127.0.0.1:4040", token: secret, tools: [] },
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        bash: { output: `preview ${secret}`, fullOutput, exitCode: 0, cancelled: false, truncated: true }
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-large-user-bash",
      backendId: "pi",
      displayName: "Large Bash",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const events: EventPayload[] = [];
    let stagedSize = 0;
    let stagedTail = "";
    const context: AdapterContext = {
      ...makeContext(target, events),
      artifactCapacityBytes: 256 * 1024 * 1024,
      storeArtifact: async (sourcePath, options) => {
        const info = await stat(sourcePath);
        stagedSize = info.size;
        const handle = await open(sourcePath, "r");
        try {
          const tail = Buffer.alloc(64);
          const { bytesRead } = await handle.read(tail, 0, tail.length, Math.max(0, info.size - tail.length));
          stagedTail = tail.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
        return {
          id: "large-user-bash-artifact",
          sha256: "a".repeat(64),
          byteLength: info.size,
          mimeType: options?.mimeType ?? "text/plain",
          fileName: options?.fileName
        };
      }
    };

    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const result = await adapter.executeUserShell(
        { command: "large-output", excludeFromContext: false },
        { ...context, binding }
      );
      expect(result).toMatchObject({
        output: "preview [REDACTED]",
        truncated: true,
        artifact: { id: "large-user-bash-artifact", byteLength: sourceBytes + "[REDACTED]".length }
      });
      expect(stagedSize).toBe(sourceBytes + "[REDACTED]".length);
      expect(stagedTail).toContain("[REDACTED]");
      expect(stagedTail).not.toContain(secret);
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it.each(["different receipt", "cancelled", "native failure",
    ...(process.platform === "win32" ? [] : ["replaced directory"] as const)] as const)("does not adopt a Pi HTML export after %s", async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-export-home-"));
    const agentHome = failure === "different receipt" ? join(root, "generations", "a".repeat(80), "b".repeat(80)) : root;
    await mkdir(agentHome, { recursive: true });
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-export-workspace-"));
    const abort = new AbortController();
    let destination: string | undefined;
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0-export",
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        failResponsesFor: failure === "native failure" ? ["export_html"] : [],
        htmlExportReceipt: (path) => {
          destination = path;
          if (failure === "different receipt") return join(workspace, "another.html");
          if (failure === "cancelled") abort.abort();
          if (failure === "replaced directory") {
            renameSync(dirname(path), `${dirname(path)}-original`);
            mkdirSync(dirname(path));
            writeFileSync(path, "unowned replacement");
          }
          return path;
        }
      }) as unknown as PiProcessHandle });
    const target: TargetDescriptor = { id: "export-target", backendId: "pi", displayName: "Export", workspaceRoot: workspace,
      managed: true, trusted: false };
    const storeArtifact = vi.fn();
    const context = { ...makeContext(target, []), storeArtifact };
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const workspaceBefore = await readdir(workspace);
      await expect(adapter.exportSession({ ...context, signal: abort.signal, binding })).rejects.toThrow();
      expect(storeArtifact).not.toHaveBeenCalled();
      expect(destination).toBeDefined();
      expect(await readdir(workspace)).toEqual(workspaceBefore);
      if (failure === "replaced directory") await expect(readFile(destination!, "utf8")).resolves.toBe("unowned replacement");
      else await expect(access(dirname(destination!))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await adapter.dispose(); }
  });

  it("reports a typed incomplete user Bash result one byte above host Artifact capacity", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-bash-capacity-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-bash-capacity-workspace-"));
    const secret = "managed-capacity-secret";
    const capacity = 1_024;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-bash-capacity",
      mcpBridge: { endpoint: "http://127.0.0.1:4040", token: secret, tools: [] },
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        bash: { output: "preview", fullOutput: `${"x".repeat(capacity + 1)}${secret}`, exitCode: 0, cancelled: false, truncated: true }
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-bash-capacity",
      backendId: "pi",
      displayName: "Bash capacity",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const events: EventPayload[] = [];
    const storeArtifact = vi.fn();
    const context: AdapterContext = { ...makeContext(target, events), artifactCapacityBytes: capacity, storeArtifact };

    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const result = await adapter.executeUserShell(
        { command: "over-capacity", excludeFromContext: false },
        { ...context, binding }
      );
      expect(result).toMatchObject({ truncated: true });
      expect(result.artifact).toBeUndefined();
      expect(events).toContainEqual(expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "PI_ARTIFACT_CAPACITY_EXCEEDED" }),
        terminal: false
      }));
      expect(events.filter((event) => event.type === "tool_result").at(-1))
        .toMatchObject({ output: expect.stringContaining("[full output artifact unavailable]") });
      expect(storeArtifact).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("keeps prompt, compaction, abort, and native-session mutations correlated within explicit deadlines", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-delayed-stateful-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-delayed-stateful-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      requestTimeoutMs: 100,
      versionProbe: async () => "pi 99.99.99-delayed-stateful-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          compactEmitsEvents: true,
          responseDelayMsByCommand: { prompt: 40, compact: 40, clear_queue: 40, abort: 40, clone: 40 }
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-delayed-stateful",
      backendId: "pi",
      displayName: "Delayed stateful RPC",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      await expect(adapter.send({ text: "slow prompt", images: [], files: [], mentions: [], disposition: "prompt" }, bound)).resolves.toBeUndefined();
      await expect(adapter.compact(undefined, bound)).resolves.toBe("compacted");
      await expect(adapter.abort(bound)).resolves.toBeUndefined();
      const clearIndex = scripted.commands.findIndex((command) => command.type === "clear_queue");
      const abortIndex = scripted.commands.findIndex((command) => command.type === "abort");
      expect(clearIndex).toBeGreaterThanOrEqual(0);
      expect(abortIndex).toBe(clearIndex + 1);
      await expect(adapter.clone(bound, { sessionId: "derived-session", target: bound.target, recordBinding: vi.fn() })).resolves.toMatchObject({ opaqueRef: expect.stringContaining("clone-native") });
    } finally {
      await adapter.dispose();
    }
  });

  it("fails closed when native queue clearing returns a malformed acknowledgement", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-clear-queue-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-clear-queue-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-clear-queue-test",
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          clearQueueResponseData: { steering: [], followUp: [42] }
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-clear-queue",
      backendId: "pi",
      displayName: "Clear queue validation",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      await expect(adapter.abort({ ...context, binding })).rejects.toMatchObject({
        publicError: { code: "PI_CLEAR_QUEUE_RESPONSE_INVALID", stateMayHaveChanged: true }
      });
      expect(scripted.commands.map((command) => command.type)).toContain("clear_queue");
      expect(scripted.commands.map((command) => command.type)).not.toContain("abort");
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("requests a graceful task stop from Pi without clearing queued prompts or replacing its process", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-soft-stop-"));
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-soft-stop-home-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0-run-control",
      processFactory: (spec) => { const child = new ScriptedPiProcess(spec); processes.push(child); return child as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "stop-target", backendId: "pi", displayName: "Stop", workspaceRoot: workspace,
      managed: true, trusted: true };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const check = vi.fn();
      const request = { ...context, binding, gracefulStop: true as const, assertRunControlCurrent: check };
      await adapter.abort(request);
      expect(check).toHaveBeenCalled();
      expect(processes).toHaveLength(1);
      const interrupts = () => processes[0]!.commands.filter(command => ["clear_queue", "abort"].includes(String(command.type)));
      expect(interrupts()).toMatchObject([{ type: "abort" }]);
      check.mockImplementationOnce(() => { throw new Error("Run retired"); });
      await expect(adapter.abort(request)).rejects.toThrow("Run retired");
      expect(interrupts()).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  it("does not send a Pi interrupt once the original Run retires during queue clearing", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-run-control-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-run-control-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0-run-control",
      processFactory: (spec) => { scripted = new ScriptedPiProcess(spec); return scripted as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "run-control-target", backendId: "pi", displayName: "Run control", workspaceRoot: workspace,
      managed: true, trusted: true };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const requested = { ...context, binding, assertRunControlCurrent: () => {
        if (scripted.commands.some((command) => command.type === "clear_queue")) throw new Error("Run retired.");
      } };
      await expect(adapter.abort(requested)).rejects.toMatchObject({ publicError: {
        code: "PI_ABORT_TARGET_CHANGED_AFTER_QUEUE_CLEAR", stateMayHaveChanged: true } });
      await expect(adapter.abortRetry(requested)).rejects.toThrow("Run retired.");
      const commands = scripted.commands.map((command) => command.type);
      expect(commands).toContain("clear_queue");
      expect(commands).not.toContain("abort");
      expect(commands).not.toContain("abort_retry");
    } finally { await adapter.dispose(); }
  });

  it("classifies a silent prompt acceptance timeout without relying on error copy", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-prompt-deadline-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-prompt-deadline-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      requestTimeoutMs: 15,
      versionProbe: async () => "pi 99.99.99-prompt-deadline-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        holdAgentLifecycle: true,
        omitResponsesFor: ["prompt"]
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-prompt-deadline",
      backendId: "pi",
      displayName: "Prompt deadline",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      await expect(adapter.send(
        { text: "silent acceptance", images: [], files: [], mentions: [], disposition: "prompt" },
        { ...context, binding }
      )).rejects.toMatchObject({
        publicError: {
          code: "PI_PROMPT_ACCEPTANCE_TIMEOUT",
          stateMayHaveChanged: true
        }
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("orders native Session mutations and preserves every concurrent control update", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-session-order-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-session-order-workspace-"));
    let sourceProcess!: ScriptedPiProcess;
    let spec!: PiProcessSpec;
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-session-order-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [
          { id: "test-model", contextWindow: 32_768, maxTokens: 4_096 },
          { id: "next-model", contextWindow: 32_768, maxTokens: 4_096 }
        ]
      }],
      processFactory: (processSpec) => {
        const process = new ScriptedPiProcess(processSpec, {
          responseDelayMsByCommand: processes.length === 0 ? { set_model: 80 } : { fork: 50 }
        });
        processes.push(process);
        if (processes.length === 1) {
          sourceProcess = process;
          spec = processSpec;
        }
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-session-order",
      backendId: "pi",
      displayName: "Session order",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      const switching = adapter.setModel("local", "next-model", bound);
      await vi.waitFor(() => {
        expect(sourceProcess.commands.some((command) => command.type === "set_model")).toBe(true);
      });
      const prompting = adapter.send({
        text: "accepted only after the model switch",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, bound);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(sourceProcess.commands.some((command) => command.type === "prompt")).toBe(false);
      await switching;
      await prompting;

      await Promise.all([
        adapter.setPermissionMode("auto", bound),
        adapter.setPlanMode(true, bound),
        adapter.setExtraDirectories([], bound)
      ]);
      await expect(readFile(String(spec.env.JOKO_PI_CONTROL_FILE), "utf8").then(JSON.parse)).resolves.toMatchObject({
        policyGeneration: 4,
        permissionMode: "auto",
        planMode: true,
        approvedRoots: []
      });

      const rejected = adapter.setEffort("unsupported", bound);
      const recovered = adapter.setPermissionMode("ask", bound);
      await expect(rejected).rejects.toMatchObject({ publicError: { code: "PI_THINKING_LEVEL_UNAVAILABLE" } });
      await expect(recovered).resolves.toBeUndefined();
      await expect(readFile(String(spec.env.JOKO_PI_CONTROL_FILE), "utf8").then(JSON.parse)).resolves.toMatchObject({
        policyGeneration: 5,
        permissionMode: "ask",
        planMode: true
      });

      const deriving = adapter.fork("entry-1", bound, { sessionId: "derived-session", target: bound.target, recordBinding: vi.fn() });
      await vi.waitFor(() => {
        expect(processes[1]?.commands.some((command) => command.type === "fork")).toBe(true);
      });
      const staleControl = adapter.setPermissionMode("auto", bound);
      const sourceControlApplied = expect(staleControl).resolves.toBeUndefined();
      const forked = await deriving;
      await sourceControlApplied;
      expect(sourceProcess.commands.some((command) => command.type === "fork" || command.type === "abort")).toBe(false);
      expect(sourceProcess.signalCode).toBeNull();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      expect(new Set(processes.map((process) => process.spec.env.JOKO_PI_CONTROL_FILE)).size).toBe(2);
      expect(forked.binding.opaqueRef).not.toBe(binding.opaqueRef);
      await expect(adapter.setPermissionMode("auto", { ...bound, binding: forked.binding })).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_BINDING_MISMATCH" }
      });
      await expect(adapter.getState(bound)).resolves.toMatchObject({ sessionFile: binding.opaqueRef });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("retires a runtime when model-switch acknowledgement is lost", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-model-unknown-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-model-unknown-workspace-"));
    let process!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      requestTimeoutMs: 15,
      versionProbe: async () => "pi 99.99.99-model-unknown-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [
          { id: "test-model", contextWindow: 32_768, maxTokens: 4_096 },
          { id: "next-model", contextWindow: 32_768, maxTokens: 4_096 }
        ]
      }],
      processFactory: (spec) => {
        process = new ScriptedPiProcess(spec, { omitResponsesFor: ["set_model"] });
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-model-unknown",
      backendId: "pi",
      displayName: "Model acknowledgement",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      await expect(adapter.setModel("local", "next-model", bound)).rejects.toMatchObject({
        publicError: {
          code: "PI_MODEL_SWITCH_UNCONFIRMED",
          retryable: true,
          stateMayHaveChanged: true
        }
      });
      expect(process.commands.some((command) => command.type === "set_model")).toBe(true);
      expect(process.signalCode).toBe("SIGTERM");
      await expect(adapter.setPermissionMode("auto", bound)).rejects.toMatchObject({
        publicError: { code: "PI_RUNTIME_NOT_ACTIVE" }
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("drops malformed native tree nodes without discarding valid siblings", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-tree-normalization-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-tree-normalization-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-tree-normalization-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        tree: [
          { entry: { type: "message" }, children: [] },
          {
            entry: {
              id: "valid-root",
              parentId: null,
              type: "message",
              timestamp: new Date(0).toISOString(),
              message: { role: "user", content: [{ type: "text", text: "valid" }] }
            },
            children: [
              { entry: null, children: [] },
              { entry: { id: "valid-child", parentId: "valid-root" }, children: "invalid" }
            ]
          }
        ]
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-tree-normalization",
      backendId: "pi",
      displayName: "Tree normalization",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      await expect(adapter.getTree({ ...context, binding })).resolves.toEqual({
        leafId: "entry-1",
        roots: [{
          entryId: "valid-root",
          parentId: undefined,
          kind: "message",
          role: "user",
          label: "valid",
          timestamp: 0,
          children: [{
            entryId: "valid-child",
            parentId: "valid-root",
            kind: "other",
            label: undefined,
            timestamp: 0,
            children: []
          }]
        }]
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("projects a deeply nested native tree without exhausting the JavaScript call stack", async () => {
    const depth = 12_000;
    let nested: Record<string, unknown> | undefined;
    for (let index = depth - 1; index >= 0; index -= 1) {
      nested = {
        entry: {
          id: `entry-${index}`,
          parentId: index === 0 ? null : `entry-${index - 1}`,
          type: "message",
          timestamp: new Date(index).toISOString(),
          message: { role: "user", content: [{ type: "text", text: `message-${index}` }] }
        },
        children: nested === undefined ? [] : [nested]
      };
    }
    const roots = projectPiTreeNodes([nested!], []);
    let node = roots[0];
    let projected = 0;
    while (node !== undefined) {
      projected += 1;
      node = node.children[0];
    }
    expect(projected).toBe(depth);
    expect(roots[0]?.entryId).toBe("entry-0");
  });

  it("withholds managed-resource expansion text from native tree previews", () => {
    const privateBody = "private-tree-resource-body-7f6c";
    const roots = projectPiTreeNodes([{
      entry: {
        id: "resource-user",
        type: "message",
        message: {
          role: "user",
          content: [{
            type: "text",
            text: `[Joko loaded resource]\nName: \"Release\"\nKind: prompt\nContent:\n${privateBody}\n[End content]\n[/Joko loaded resource]`
          }]
        }
      },
      children: []
    }], []);

    expect(roots).toMatchObject([{ entryId: "resource-user", role: "user", label: undefined }]);
    expect(JSON.stringify(roots)).not.toContain(privateBody);
  });

  it("captures private tool requests synchronously from the original Pi occurrence before follow-up routing", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-tool-turn-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-tool-turn-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.99.99-tool-turn-test",
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }] }],
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "fixture-private-token",
        tools: [{ serverId: "memory", name: "save", description: "Save", inputSchema: { type: "object" }, requiresPermission: true }] },
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, { holdAgentLifecycle: true, echoQueuedUserMessages: true });
        return scripted as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "tool-turn-target", backendId: "pi", displayName: "Tool turn", workspaceRoot: workspace, managed: true, trusted: true };
    const originalEvents: EventPayload[] = [], followUpEvents: EventPayload[] = [];
    const original = makeContext(target, originalEvents);
    const captures: string[] = [], replies: string[] = [];
    const withLearning = (context: AdapterContext, marker: string): AdapterContext => ({ ...context,
      capturePartnerLearningTurn: () => {
        const source: PartnerLearningTurnSource = { occurrenceId: marker, sessionId: context.sessionId, targetId: target.id, backendId: target.backendId,
          backendInstanceGeneration: 0, bindingGeneration: 1, bindingFingerprint: "original-binding", sourceRunId: marker,
          sourceAttemptId: `${marker}-attempt`, sourceQueueItemId: `${marker}-queue`, nativeOccurrence: marker };
        return { source, emit: context.emit, observeNativeReply: (id) => { replies.push(`${marker}:${id}`); },
          captureToolRequest: (request) => { captures.push(`${marker}:${request.requestId}`);
            return { source, ...request, proof: (marker === "root" ? "a" : "b").repeat(43), assertCurrent: () => undefined }; } };
      } });
    const request = (id: string) => ({ type: "extension_ui_request", id: `ack-${id}`, method: "input",
      title: PARTNER_LEARNING_REQUEST_PREFIX + Buffer.from(JSON.stringify({ requestId: id, serverId: "memory", toolName: "save" })).toString("base64url") });
    const emit = (event: unknown) => scripted.stdout.write(`${JSON.stringify(event)}\n`);
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, original);
      await adapter.send({ text: "root", images: [], files: [], mentions: [], disposition: "prompt" }, withLearning({ ...original, binding }, "root"));
      await adapter.send({ text: "steer", images: [], files: [], mentions: [], disposition: "steer" }, {
        ...original, binding, capturePartnerLearningTurn: () => { throw new Error("Steer cannot replace root occurrence."); } });
      emit(request("first-save"));
      await adapter.send({ text: "follow-up", images: [], files: [], mentions: [], disposition: "follow_up" },
        withLearning({ ...makeContext(target, followUpEvents), binding }, "follow-up"));
      emit(request("second-save"));
      emit({ type: "extension_ui_request", id: "reply-status", method: "setStatus", statusKey: PARTNER_LEARNING_REPLY_STATUS_KEY, statusText: JSON.stringify({ entryId: "exact-follow-up-reply" }) });
      scripted.emitAssistant("follow-up reply"); scripted.settle();
      await vi.waitFor(() => expect(scripted.commands.filter((command) => command.type === "extension_ui_response")).toHaveLength(2));
      expect(captures).toEqual(["root:first-save", "follow-up:second-save"]);
      expect(replies).toEqual(["follow-up:exact-follow-up-reply"]);
      expect(scripted.commands.filter((command) => command.type === "extension_ui_response")).toMatchObject([
        { id: "ack-first-save", value: "a".repeat(43) }, { id: "ack-second-save", value: "b".repeat(43) }
      ]);
      await vi.waitFor(() => expect(followUpEvents.some((event) => event.type === "done")).toBe(true));
      expect(originalEvents.some((event) => event.type === "message_complete" && event.role === "assistant")).toBe(false);
      expect(JSON.stringify([...originalEvents, ...followUpEvents])).not.toContain("exact-follow-up-reply");
      expect(JSON.stringify([...originalEvents, ...followUpEvents])).not.toContain("ack-first-save");
    } finally { await adapter.dispose(); await rm(agentHome, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true }); }
  });

  it("routes expanded and duplicate queued inputs by accepted queue order instead of message text", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-ordered-continuation-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-ordered-continuation-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-ordered-continuation-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          holdAgentLifecycle: true,
          echoQueuedUserMessages: true,
          queuedUserMessageTransform: (command) => command.type === "prompt"
            ? String(command.message)
            : `<expanded-resource>\n${String(command.message)}`
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-ordered-continuation",
      backendId: "pi",
      displayName: "Ordered continuation",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const ownerEvents: EventPayload[] = [];
    const steerEvents: EventPayload[] = [];
    const followUpEvents: EventPayload[] = [];
    const owner = makeContext(target, ownerEvents);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, owner);
      const shared = { sessionId: owner.sessionId, binding };
      await adapter.send({ text: "initial", images: [], files: [], mentions: [], disposition: "prompt" }, { ...owner, ...shared });
      await adapter.send({ text: "/skill:inspect repeated", images: [], files: [], mentions: [], disposition: "steer" }, { ...makeContext(target, steerEvents), ...shared });
      await adapter.send({ text: "/skill:inspect repeated", images: [], files: [], mentions: [], disposition: "follow_up" }, { ...makeContext(target, followUpEvents), ...shared });

      scripted.emitAssistant("follow-up-owned-output");
      scripted.settle();
      await vi.waitFor(() => expect(followUpEvents.some((event) => event.type === "text_delta")).toBe(true));
      expect(followUpEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "text_delta", delta: "follow-up-owned-output" }),
        expect.objectContaining({ type: "done", outcome: "completed" })
      ]));
      expect(steerEvents.some((event) => event.type === "text_delta")).toBe(false);
      expect(ownerEvents.some((event) => event.type === "text_delta")).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });

  it.each([false, true])("preserves exact local user occurrences across priority queues and output ownership (delayed persistence: %s)", async (delayed) => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-input-occurrences-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-input-occurrences-workspace-"));
    const message = { role: "user", content: [{ type: "text", text: "repeated input" }], timestamp: 0 };
    const assistant = { role: "assistant", content: [], stopReason: "stop", timestamp: 0, api: "openai-completions", provider: "local", model: "test-model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const options = { holdAgentLifecycle: true, historyEntries: [
      { type: "message", id: "old-user", parentId: null, timestamp: new Date(0).toISOString(), message },
      { type: "message", id: "old-assistant", parentId: "old-user", timestamp: new Date(1).toISOString(), message: assistant }
    ] as Record<string, unknown>[], historyLeafId: "old-assistant" };
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.1.0",
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }] }],
      processFactory: spec => { scripted = new ScriptedPiProcess(spec, options); return scripted as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "occurrence-target", backendId: "pi", displayName: "Occurrences", workspaceRoot: workspace, managed: true, trusted: true };
    const ownerEvents: EventPayload[] = [], steerEvents: EventPayload[] = [], followEvents: EventPayload[] = [];
    const owner = makeContext(target, ownerEvents);
    const emit = (value: unknown) => scripted.stdout.write(`${JSON.stringify(value)}\n`);
    const append = (id: string, value: Record<string, unknown>) => {
      options.historyEntries.push({ type: "message", id, parentId: options.historyLeafId, timestamp: new Date(options.historyEntries.length).toISOString(),
        message: value.role === "assistant" ? { ...assistant, ...value } : value });
      options.historyLeafId = id;
    };
    const user = (id: string, persist = true) => {
      emit({ type: "message_start", message }); emit({ type: "message_end", message });
      if (persist) append(id, message);
    };
    const users = (events: EventPayload[]) => events.filter((event): event is Extract<EventPayload, { type: "message_complete" }> => event.type === "message_complete" && event.role === "user");
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, owner);
      const fences: string[] = [];
      const send = async (disposition: "prompt" | "steer" | "follow_up", events: EventPayload[]) => {
        await adapter.sendWithDurableNativeDispatchFence({ text: "repeated input", images: [], files: [], mentions: [], disposition },
          { ...makeContext(target, events), sessionId: owner.sessionId, binding }, async preparation => {
            fences.push(disposition); expect(preparation.nativeHistory.activeLineage?.length).toBeGreaterThanOrEqual(2);
            expect(preparation.inputFingerprint).toMatch(/^[a-f0-9]{64}$/u);
          });
      };
      await send("prompt", ownerEvents); user("prompt-user");
      await vi.waitFor(() => expect(users(ownerEvents).at(-1)?.nativeHistory?.identity?.entryId).toBe("prompt-user"));
      const rejectedEvents: EventPayload[] = [];
      await expect(adapter.sendWithDurableNativeDispatchFence({ text: "repeated input", images: [], files: [], mentions: [], disposition: "steer" },
        { ...makeContext(target, rejectedEvents), sessionId: owner.sessionId, binding }, async () => { throw new Error("Fence did not commit"); }))
        .rejects.toThrow("Fence did not commit");
      // Admission order differs from the Backend's consumption priority. Both
      // queued inputs have the same text and overlapping pre-effect histories.
      await send("follow_up", followEvents); await send("steer", steerEvents);
      user("steer-user", !delayed);
      await vi.waitFor(() => expect(users(steerEvents)).toHaveLength(1));
      if (delayed) { expect(users(steerEvents)[0]?.nativeHistory).toBeUndefined(); append("steer-user", message); }
      scripted.emitAssistant("owner-output");
      append("owner-reply", { role: "assistant", content: [{ type: "text", text: "owner-output" }], stopReason: "stop" });
      user("follow-user"); scripted.emitAssistant("follow-output");
      append("follow-reply", { role: "assistant", content: [{ type: "text", text: "follow-output" }], stopReason: "stop" });
      const interleavedEvents: EventPayload[] = [], lateSteerEvents: EventPayload[] = [];
      await send("follow_up", interleavedEvents);
      await adapter.sendWithDurableNativeDispatchFence({ text: "repeated input", images: [], files: [], mentions: [], disposition: "steer" },
        { ...makeContext(target, lateSteerEvents), sessionId: owner.sessionId, binding }, async () => {
          fences.push("steer");
          // The already-sent follow-up may be consumed while the new steering
          // input is still awaiting durable permission to reach the Backend.
          user("interleaved-follow-user");
          await vi.waitFor(() => expect(users(interleavedEvents).at(-1)?.nativeHistory?.identity?.entryId).toBe("interleaved-follow-user"));
        });
      user("later-steer-user");
      scripted.emitAssistant("interleaved-output");
      append("interleaved-reply", { role: "assistant", content: [{ type: "text", text: "interleaved-output" }], stopReason: "stop" });
      scripted.settle();
      await vi.waitFor(() => expect([ownerEvents, steerEvents, followEvents, interleavedEvents, lateSteerEvents].every(events => events.some(event => event.type === "done"))).toBe(true));
      expect(fences).toEqual(["prompt", "follow_up", "steer", "follow_up", "steer"]);
      expect(users(ownerEvents).map(event => event.nativeHistory?.identity?.entryId)).toEqual(["prompt-user"]);
      expect(users(steerEvents).at(-1)?.nativeHistory?.identity?.entryId).toBe("steer-user");
      expect(users(followEvents).map(event => event.nativeHistory?.identity?.entryId)).toEqual(["follow-user"]);
      expect(ownerEvents.filter(event => event.type === "text_delta").map(event => event.delta)).toEqual(["owner-output"]);
      expect(steerEvents.some(event => event.type === "text_delta" || event.type === "message_complete" && event.role === "assistant")).toBe(false);
      expect(rejectedEvents).toEqual([]);
      expect(followEvents.filter(event => event.type === "text_delta").map(event => event.delta)).toEqual(["follow-output"]);
      expect(users(interleavedEvents).map(event => event.nativeHistory?.identity?.entryId)).toEqual(["interleaved-follow-user"]);
      expect(users(lateSteerEvents).map(event => event.nativeHistory?.identity?.entryId)).toEqual(["later-steer-user"]);
      expect(lateSteerEvents.some(event => event.type === "text_delta")).toBe(false);
      expect(interleavedEvents.filter(event => event.type === "text_delta").map(event => event.delta)).toEqual(["interleaved-output"]);
    } finally { await adapter.dispose(); }
  });

  it("starts a fresh reviewer with only the policy bridge and rejects every mutable or history-bearing operation", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-review-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-review-workspace-"));
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-review",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "must-not-enter-review", tools: [] },
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-review",
      backendId: "pi",
      displayName: "Review",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context: AdapterContext = {
      ...makeContext(target, []),
      sessionId: "reviewer-session",
      runtimePolicy: "review_read_only",
      extraDirectories: []
    };
    const binding = await adapter.createSession({
      target,
      providerId: "local",
      modelId: "test-model",
      effort: "medium",
      fastMode: false,
      permissionMode: "ask",
      nativeStart: { kind: "new" },
      runtimePolicy: "review_read_only"
    }, context);
    const bound = { ...context, binding };
    const spec = specs[0]!;
    expect(spec.args).toEqual(expect.arrayContaining(["--no-extensions", "--no-skills", "--no-prompt-templates", "--offline"]));
    expect(valuesForArgument(spec.args, "--extension").map((path) => path.split(/[\\/]/u).at(-1)))
      .toEqual(["joko-managed-silent-encrypted-retry.ts", "joko-managed-bridge.ts"]);
    expect(valuesForArgument(spec.args, "--skill")).toEqual([]);
    expect(valuesForArgument(spec.args, "--prompt-template")).toEqual([]);
    expect(spec.env.JOKO_PI_MCP_DESCRIPTOR_FILE).toBeUndefined();
    expect(spec.env.JOKO_PI_MCP_TOKEN).toBeUndefined();
    expect(spec.env.JOKO_PI_RUNTIME_POLICY).toBe("review_read_only");
    expect(JSON.parse(await readFile(String(spec.env.JOKO_PI_CONTROL_FILE), "utf8")))
      .toMatchObject({ runtimePolicy: "review_read_only", permissionMode: "ask", planMode: false, fastMode: false });

    await expect(adapter.createSession({
      target,
      name: "mutable reviewer",
      fastMode: false,
      permissionMode: "ask",
      nativeStart: { kind: "new" },
      runtimePolicy: "review_read_only"
    }, { ...context, sessionId: "invalid-reviewer" }))
      .rejects.toMatchObject({ publicError: { code: "PI_REVIEW_PROFILE_INVALID" } });
    expect(specs).toHaveLength(1);

    await expect(adapter.inspectSession(binding, bound)).resolves.toMatchObject({ modelId: "test-model" });
    expect(processes[0]!.commands.some((command) => command.type === "get_tree")).toBe(false);
    await expect(adapter.getCommands(bound)).resolves.toEqual([]);
    await expect(adapter.getResources(bound)).resolves.toEqual([]);
    await expect(adapter.setPermissionMode("auto", bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_POLICY_IMMUTABLE" } });
    await expect(adapter.setPlanMode(true, bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_POLICY_IMMUTABLE" } });
    await expect(adapter.setModel("local", "test-model", bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_OPERATION_DENIED" } });
    await expect(adapter.setAutoCompaction(true, bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_OPERATION_DENIED" } });
    await expect(adapter.executeUserShell({ command: "pwd", excludeFromContext: true }, bound))
      .rejects.toMatchObject({ publicError: { code: "PI_REVIEW_OPERATION_DENIED" } });
    await expect(adapter.getTree(bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_OPERATION_DENIED" } });
    await expect(adapter.getNativeHistoryProjection(bound)).rejects.toMatchObject({ publicError: { code: "PI_REVIEW_OPERATION_DENIED" } });
    await adapter.dispose();
  });

  it("rebuilds deletion context through a fresh supported Pi session without editing the old JSONL", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-context-rebuild-home-"));
    const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-pi-context-rebuild-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-context-rebuild-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-rebuild-context" });
        return scripted as unknown as PiProcessHandle;
      }
    });
    expect((await adapter.describe()).capabilities.get("session.message_delete")).toMatchObject({ supported: true });
    const target: TargetDescriptor = {
      id: "target-context-rebuild",
      backendId: "pi",
      displayName: "Context rebuild",
      workspaceRoot,
      managed: true,
      trusted: true
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    const binding = await adapter.createSession(
      { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
      context
    );
    await writeDurableSubagentControlFixture(agentHome, context.sessionId, context.generation, "rebuild-owned:1", "completed");
    const durableSessionDirectory = join(agentHome, "subagent-runs", managedSubagentSessionKey(context.sessionId));
    await expect(access(durableSessionDirectory)).resolves.toBeUndefined();
    const oldBytes = await readFile(binding.opaqueRef);
    expect(scripted.contextRebuildRecords).toBeUndefined();
    const beforeEvents = events.length;
    const rebuilt = await adapter.rebuildContext({
      reason: "message_deletion",
      handoff: [
        "[JOKO SAFE CONTEXT HANDOFF]",
        "Continue from the surviving visible conversation below. A user explicitly deleted content; do not infer or restore omitted messages.",
        "<user>",
        "surviving request with sk-abcdefghijklmnop",
        "<assistant>",
        "surviving answer"
      ].join("\n"),
      messages: [
        {
          role: "user",
          blocks: [
            { kind: "text", text: "surviving request with sk-abcdefghijklmnop" },
            { kind: "tool_call", callId: "private-call", name: "bash", input: "complete private execution plan" }
          ]
        },
        {
          role: "assistant",
          blocks: [
            { kind: "text", text: "surviving answer" },
            { kind: "thinking", text: "private chain of thought", redacted: false }
          ]
        }
      ]
    }, { ...context, binding });

    expect(rebuilt).toMatchObject({
      nativeSessionId: "context-rebuild-native",
      generation: binding.generation + 1
    });
    expect(rebuilt.opaqueRef).not.toBe(binding.opaqueRef);
    await expect(access(binding.opaqueRef)).resolves.toBeUndefined();
    await expect(access(rebuilt.opaqueRef)).resolves.toBeUndefined();
    expect(await readFile(binding.opaqueRef)).toEqual(oldBytes);
    expect(scripted.contextRebuildFileAtExit).toBe(false);
    expect(rebuilt.opaqueRef).toBe(scripted.sessionFile);
    const reopened = SessionManager.open(rebuilt.opaqueRef);
    expect([reopened.getHeader(), ...reopened.getEntries()]).toEqual(scripted.contextRebuildRecords);
    expect(reopened.getEntries().map(entry => entry.type)).toEqual(["model_change", "thinking_level_change", "custom_message"]);
    expect(reopened.getLeafEntry()).toMatchObject({
      customType: "joko-context-rebuild-handoff", display: false, content: scripted.contextRebuildHandoff
    });
    // Reattachment sees an existing JSONL, so a later append neither needs
    // nor attempts another exclusive first write. No user prompt is injected.
    const appended = reopened.appendSessionInfo("reopened");
    expect(SessionManager.open(rebuilt.opaqueRef).getLeafId()).toBe(appended);
    const command = scripted.commands.find((candidate) =>
      candidate.type === "prompt" && String(candidate.message).startsWith("/joko-rebuild-context "));
    expect(command).toBeDefined();
    const encoded = String(command!.message).slice("/joko-rebuild-context ".length);
    const descriptor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      format: number;
      fileName: string;
      byteLength: number;
      sha256: string;
    };
    expect(descriptor).toMatchObject({ format: 1, byteLength: Buffer.byteLength(scripted.contextRebuildHandoff!, "utf8") });
    await expect(access(join(String(scripted.spec.env.TEMP), descriptor.fileName + ".setup"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(scripted.contextRebuildHandoff).toContain("surviving request");
    expect(scripted.contextRebuildHandoff).toContain("surviving answer");
    expect(scripted.contextRebuildHandoff).not.toContain("sk-abcdefghijklmnop");
    expect(scripted.contextRebuildHandoff).not.toContain("complete private execution plan");
    expect(scripted.contextRebuildHandoff).not.toContain("private chain of thought");
    expect(events.slice(beforeEvents).some((event) => event.type === "native_session_changed")).toBe(false);
    await expect(access(durableSessionDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    const transcriptCountAfterRebuild = events.filter((event) => event.type === "subagent_transcript").length;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 650));
    expect(events.filter((event) => event.type === "subagent_transcript")).toHaveLength(transcriptCountAfterRebuild);
    expect(scripted.exitCode).toBe(0);
    await adapter.dispose();
  });

  it.each(["missing", "wrong_id", "wrong_file", "wrong_handoff", "collision", "retired before link", "retired after link"] as const)(
    "rejects a handled Pi rebuild without its exact exclusive setup (%s)", async rebuildFault => {
      const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-rebuild-fence-"));
      const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-pi-rebuild-workspace-"));
      const processes: ScriptedPiProcess[] = [];
      const adapter = createPiAdapter({
        agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.99.99-rebuild-fence",
        providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions",
          keyless: true, models: [{ id: "test-model" }] }],
        processFactory: spec => {
          const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-rebuild-context",
            rebuildFault: rebuildFault === "retired before link" || rebuildFault === "retired after link" ? undefined : rebuildFault });
          processes.push(process);
          return process as unknown as PiProcessHandle;
        }
      });
      const target: TargetDescriptor = { id: "rebuild-fence", backendId: "pi", displayName: "Rebuild fence",
        workspaceRoot, managed: true, trusted: true };
      const context = makeContext(target, []);
      try {
        const binding = await adapter.createSession({
          target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask"
        }, context);
        const oldBytes = await readFile(binding.opaqueRef);
        let heldAt: "before" | "after" | undefined;
        await expect(adapter.rebuildContext({
          reason: "message_rewind", handoff: "[JOKO SAFE CONTEXT HANDOFF]\nRetained text.", messages: []
        }, { ...context, binding, assertContextRebuildCurrent: () => {
          const replacement = processes[1];
          if (!replacement || replacement.exitCode !== 0) return;
          if (rebuildFault === "retired before link") {
            expect(existsSync(replacement.sessionFile)).toBe(false);
            heldAt = "before";
          }
          if (rebuildFault === "retired after link" && existsSync(replacement.sessionFile)) heldAt = "after";
          if (heldAt) throw new Error("The originating queue item retired.");
        } })).rejects.toMatchObject({ publicError: {
          code: rebuildFault === "collision" || rebuildFault.startsWith("retired") ? "PI_CONTEXT_REBUILD_PUBLICATION_FAILED" : "PI_CONTEXT_REBUILD_RECEIPT_INVALID"
        } });
        if (rebuildFault.startsWith("retired")) expect(heldAt).toBe(rebuildFault.split(" ")[1]);
        expect(processes).toHaveLength(2);
        const replacement = processes[1]!;
        expect(replacement.exitCode).toBe(0);
        expect(replacement.commands.filter(command => command.type === "prompt")).toHaveLength(1);
        expect(await readFile(binding.opaqueRef)).toEqual(oldBytes);
        if (rebuildFault === "collision") expect(await readFile(replacement.sessionFile, "utf8")).toBe("existing private history\n");
        else await expect(access(replacement.sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(access(String(replacement.spec.env.TEMP))).rejects.toMatchObject({ code: "ENOENT" });
      } finally { await adapter.dispose(); }
    }
  );

  it("preserves the exact Home model selection through the real remote context rebuild prepare hook", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-home-rebuild-")), workspace = await mkdtemp(join(tmpdir(), "joko-home-rebuild-workspace-"));
    const prepared: AdapterContext[] = [], processes: ScriptedPiProcess[] = [];
    const selection = { providerId: "local", modelId: "test-model" };
    const durable: PiManagedDurableStore = {
      scan: async () => ({ revision: "empty", unchanged: false, retryAfterMs: 500, runs: [] }),
      readTail: async () => { throw new Error("No delegated run exists."); }, writeControl: async () => { throw new Error("No delegated run exists."); },
      writeRuntimeControl: async () => { throw new Error("No delegated run exists."); },
      stopAndRemoveSession: async () => ({ terminalRunIds: [], removed: true, deletionReceipt: createHash("sha256").update("home rebuild lineage").digest("hex") }),
      finalizeDeletion: async () => undefined, dispose: async () => undefined
    };
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.99.99-home-rebuild-test",
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true, models: [{ id: "test-model" }] }],
      validateRemoteWorkspace: async () => undefined, includeManagedSubagentTools: () => false,
      managedDurableStoreRegistry: { storeFor: async () => durable },
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "private-home-runtime-capability", tools: [] },
      prepareRemoteHomeRuntime: async input => {
        // Match the production Home inference precondition at the real Adapter boundary.
        expect(input.context.modelSelection).toEqual(selection);
        expect(input.context.target.remoteWorkspace?.kind).toBe("device_peer");
        expect(input.environment.JOKO_PI_MCP_TOKEN).toBe("private-home-runtime-capability");
        prepared.push(input.context);
        return { environment: Object.fromEntries(Object.entries(input.environment).filter((entry): entry is [string, string] => typeof entry[1] === "string")), discardNativeAuth: true };
      }, processFactory: spec => { const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-rebuild-context" }); processes.push(process); return process as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "home-rebuild-target", backendId: "pi", displayName: "Partner home", workspaceRoot: workspace, managed: true, trusted: true,
      remoteWorkspace: { kind: "device_peer", controllerDeviceId: "phone", targetDeviceId: "computer", workspaceRoot: "/home/person/.joko/partner-homes/authority/partner" } };
    const context: AdapterContext = { ...makeContext(target, []), modelSelection: selection };
    try {
      const binding = await adapter.createSession({ target, providerId: selection.providerId, modelId: selection.modelId, fastMode: false, permissionMode: "ask" }, context);
      const rebuilt = await adapter.rebuildContext({ reason: "manual_restart", handoff: "[JOKO SAFE CONTEXT HANDOFF]\nKeep the visible conversation.", messages: [] }, { ...context, binding });
      expect(prepared.map(input => input.generation)).toEqual([1, 2]); expect(prepared[1]!.modelSelection).toEqual(selection);
      expect(rebuilt.generation).toBe(2); expect(processes).toHaveLength(2);
      expect(processes[1]!.contextRebuildHandoff).toContain("Keep the visible conversation.");
      expect(processes[1]!.contextRebuildRecords).toBeUndefined();
      expect(processes[1]!.commands.some(command => command.type === "prompt" && String(command.message).startsWith("/joko-rebuild-context "))).toBe(true);
    } finally { await adapter.dispose(); }
  });

  it("rebuilds a context handoff larger than 512 KiB and rejects capacity plus one before materialization", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-large-context-rebuild-home-"));
    const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-pi-large-context-rebuild-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-large-context-rebuild-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-rebuild-context" });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-large-context-rebuild",
      backendId: "pi",
      displayName: "Large context rebuild",
      workspaceRoot,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    const binding = await adapter.createSession(
      { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
      context
    );
    const handoff = `  [JOKO SAFE CONTEXT HANDOFF]\n${"x".repeat(512 * 1024 + 1)}  `;
    const rebuilt = await adapter.rebuildContext({
      reason: "message_deletion",
      handoff,
      messages: []
    }, { ...context, binding });

    expect(processes).toHaveLength(2);
    expect(processes[1]?.contextRebuildHandoff).toBe(handoff);
    const command = processes[1]?.commands.find((candidate) =>
      candidate.type === "prompt" && String(candidate.message).startsWith("/joko-rebuild-context "));
    const encoded = String(command?.message).slice("/joko-rebuild-context ".length);
    expect(encoded.length).toBeLessThan(4_096);
    const descriptor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { fileName: string };
    await expect(access(join(String(processes[1]?.spec.env.TEMP), descriptor.fileName))).rejects.toMatchObject({ code: "ENOENT" });

    const processCount = processes.length;
    await expect(adapter.rebuildContext({
      reason: "context_overflow",
      handoff: "y".repeat(1_025),
      messages: []
    }, {
      ...context,
      generation: rebuilt.generation,
      binding: rebuilt,
      artifactCapacityBytes: 1_024
    })).rejects.toMatchObject({
      publicError: {
        code: "PI_CONTEXT_REBUILD_HANDOFF_CAPACITY_EXCEEDED",
        phase: "resource"
      }
    });
    expect(processes).toHaveLength(processCount);
    await adapter.dispose();
  });

  it("retires an unhealthy runtime without inspecting or resuming its native context", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-unhealthy-context-home-"));
    const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-unhealthy-context-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-unhealthy-context-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-rebuild-context" });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-unhealthy-context",
      backendId: "pi",
      displayName: "Unhealthy context",
      workspaceRoot,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    const binding = await adapter.createSession(
      { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
      context
    );
    const previousGenerationRuntime = processes[0]!;
    const previousGenerationStateRequests = previousGenerationRuntime.commands.filter((command) => command.type === "get_state").length;
    const rebuilt = await adapter.rebuildContext({
      reason: "context_overflow",
      handoff: "[JOKO SAFE CONTEXT HANDOFF]\nOnly surviving context.",
      messages: []
    }, { ...context, binding });

    expect(processes).toHaveLength(2);
    expect(previousGenerationRuntime.exitCode).toBe(0);
    expect(previousGenerationRuntime.commands.filter((command) => command.type === "get_state")).toHaveLength(previousGenerationStateRequests);
    expect(previousGenerationRuntime.commands.some((command) => command.type === "prompt" &&
      String(command.message).startsWith("/joko-rebuild-context "))).toBe(false);
    expect(processes[1]!.commands.some((command) => command.type === "prompt" &&
      String(command.message).startsWith("/joko-rebuild-context "))).toBe(true);
    expect(argument(processes[1]!.spec.args, "--session-id"))
      .not.toBe(argument(previousGenerationRuntime.spec.args, "--session-id"));
    expect(rebuilt).toMatchObject({
      nativeSessionId: "context-rebuild-native",
      generation: binding.generation + 1
    });
    await adapter.dispose();
  });

  it("resets context through a fresh empty Pi session without a handoff payload", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-context-reset-home-"));
    const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-pi-context-reset-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-context-reset-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, { synchronousExtensionCommand: "joko-reset-context" });
        return scripted as unknown as PiProcessHandle;
      }
    });
    expect((await adapter.describe()).capabilities.get("session.reset")).toMatchObject({ supported: true });
    const target: TargetDescriptor = {
      id: "target-context-reset",
      backendId: "pi",
      displayName: "Context reset",
      workspaceRoot,
      managed: true,
      trusted: true
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);
    const binding = await adapter.createSession(
      { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" },
      context
    );
    await writeDurableSubagentControlFixture(agentHome, context.sessionId, context.generation, "reset-owned:1", "completed");
    const durableSessionDirectory = join(agentHome, "subagent-runs", managedSubagentSessionKey(context.sessionId));
    const reset = await adapter.resetContext({ ...context, binding });

    expect(reset).toMatchObject({
      nativeSessionId: "context-reset-native",
      generation: binding.generation + 1
    });
    expect(reset.opaqueRef).not.toBe(binding.opaqueRef);
    const command = scripted.commands.find((candidate) =>
      candidate.type === "prompt" && candidate.message === "/joko-reset-context");
    expect(command).toBeDefined();
    expect(String(command!.message)).not.toContain(" ");
    await expect(access(durableSessionDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    const transcriptCountAfterReset = events.filter((event) => event.type === "subagent_transcript").length;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 650));
    expect(events.filter((event) => event.type === "subagent_transcript")).toHaveLength(transcriptCountAfterReset);
    expect(scripted.exitCode).toBe(0);
    await adapter.dispose();
  });

  it("recovers and retires durable native reset receipts without starting a runtime", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-context-reset-receipt-home-"));
    const workspaceRoot = await mkdtemp(join(tmpdir(), "joko-pi-context-reset-receipt-workspace-"));
    const sessionsRoot = join(agentHome, "sessions");
    const receiptRoot = join(agentHome, "maintenance", "reset-context");
    await mkdir(sessionsRoot, { recursive: true });
    await mkdir(receiptRoot, { recursive: true });
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-context-reset-receipt-test"
    });
    const target: TargetDescriptor = {
      id: "target-context-reset-receipt",
      backendId: "pi",
      displayName: "Context reset receipt",
      workspaceRoot,
      managed: true,
      trusted: true
    };
    const source: NativeSessionBinding = {
      opaqueRef: join(sessionsRoot, "source.jsonl"),
      nativeSessionId: "source-native",
      generation: 4
    };
    const operationId = "history-reset-receipt-operation";
    const context: AdapterContext = { ...makeContext(target, []), generation: 4, binding: source, operationId };
    const writeReceipt = async (name: string, nativeSessionId: string): Promise<NativeSessionBinding> => {
      const replacement: NativeSessionBinding = {
        opaqueRef: join(sessionsRoot, `${name}.jsonl`),
        nativeSessionId,
        generation: 5
      };
      await writeFile(replacement.opaqueRef, `${JSON.stringify({
        type: "session",
        version: 3,
        id: nativeSessionId,
        timestamp: new Date().toISOString(),
        cwd: workspaceRoot
      })}\n`, { mode: 0o600 });
      await writeFile(join(
        receiptRoot,
        `${createHash("sha256").update(operationId).digest("hex")}.json`
      ), `${JSON.stringify({
        version: 1,
        operationId,
        sessionId: context.sessionId,
        targetId: target.id,
        source,
        replacement
      })}\n`, { mode: 0o600 });
      return replacement;
    };

    const adopted = await writeReceipt("adopted", "adopted-native");
    await expect(adapter.recoverResetContext!(context)).resolves.toEqual(adopted);
    await adapter.finalizeResetContext!(adopted, context);
    await expect(access(adopted.opaqueRef)).resolves.toBeUndefined();
    await expect(access(join(
      receiptRoot,
      `${createHash("sha256").update(operationId).digest("hex")}.json`
    ))).rejects.toMatchObject({ code: "ENOENT" });

    const discarded = await writeReceipt("discarded", "discarded-native");
    await adapter.discardResetContext!(discarded, context);
    await expect(access(discarded.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(adapter.recoverResetContext!(context)).resolves.toBeUndefined();
    await adapter.dispose();
  });

  it("projects each model's Pi thinking metadata without leaking the current model's RPC levels", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-thinking-levels-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-thinking-levels-workspace-"));
    const commonModel = {
      name: "Thinking model",
      api: "openai-responses",
      input: ["text"],
      contextWindow: 32_768,
      maxTokens: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-thinking-level-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", reasoning: true, contextWindow: 32_768, contextWindowMax: 262_144, maxTokens: 4_096 }]
      }, {
        id: "route-account", baseUrl: "https://tokenrhythm.studio/v1", api: "openai-completions", apiKeyEnv: "ROUTE_ACCOUNT_KEY",
        models: [{ id: "glm-5.1" }, { id: "unpriced" }]
      }, {
        id: "openai", catalogPresetId: "openai-api", baseUrl: "https://api.openai.com/v1", api: "openai-responses",
        requestPath: "/alternate/responses", apiKeyEnv: "CUSTOM_OPENAI_TEST_KEY", models: [{ id: "gpt-6.2-sol" }]
      }],
      environment: { ROUTE_ACCOUNT_KEY: "catalog-test-key", CUSTOM_OPENAI_TEST_KEY: "alternate-test-key" },
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          availableThinkingLevels: ["max", "future", "off", "high", "off"],
          availableModels: [
            ...["glm-5.1", "unpriced"].map(id => ({ ...commonModel, provider: "route-account", id,
              api: "openai-completions", baseUrl: "https://tokenrhythm.studio/v1" })),
            { ...commonModel, provider: "openai", id: "gpt-6.2-sol", baseUrl: "https://api.openai.com/v1" },
            {
              ...commonModel,
              provider: "local",
              id: "test-model",
              reasoning: true,
              thinkingLevelMap: { off: null, low: "low" }
            },
            { ...commonModel, provider: "remote", id: "test-model", reasoning: true },
            {
              ...commonModel,
              provider: "remote",
              id: "mapped",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: "minimal",
                low: null,
                medium: null,
                high: "high",
                xhigh: "xhigh",
                max: null,
                future: "future"
              }
            },
            {
              ...commonModel,
              provider: "remote",
              id: "plain",
              reasoning: false,
              thinkingLevelMap: { xhigh: "xhigh", max: "max", future: "future" }
            }
          ]
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-thinking-levels",
      backendId: "pi",
      displayName: "Thinking levels",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const stateRequestsBefore = scripted.commands.filter((command) => command.type === "get_state").length;
      const models = await adapter.getAvailableModels({ ...context, binding });
      const byIdentity = Object.fromEntries(models.map((model) => [`${model.providerId}/${model.modelId}`, model.thinkingLevels]));
      expect(models.find(model => model.providerId === "local" && model.modelId === "test-model")).toMatchObject({ contextWindow: 32_768, contextWindowMax: 262_144 });
      for (const model of models.filter(model => model.providerId !== "local")) expect(model.contextWindowMax).toBeUndefined();

      expect(byIdentity).toEqual({
        "openai/gpt-6.2-sol": [],
        "route-account/glm-5.1": [],
        "route-account/unpriced": [],
        "local/test-model": ["off", "high", "max"],
        "remote/test-model": ["off", "minimal", "low", "medium", "high"],
        "remote/mapped": ["minimal", "high", "xhigh"],
        "remote/plain": []
      });
      expect(scripted.commands.filter((command) => command.type === "get_state")).toHaveLength(stateRequestsBefore + 2);
      expect(models.find(model => model.providerId === "route-account" && model.modelId === "glm-5.1")?.pricing).toMatchObject({
        source: "providerReference", currencyCode: "CNY", tariffs: [{ effectiveFrom: "2026-11-24", cost: { input: 8, output: 28, cacheRead: 2 } }]
      });
      expect(models.find(model => model.providerId === "route-account" && model.modelId === "unpriced")?.pricing).toBeUndefined();
      const alternate = models.find(model => model.providerId === "openai" && model.modelId === "gpt-6.2-sol")!;
      expect(alternate.cost).toEqual({});
      expect(alternate.pricing).toBeUndefined();
    } finally {
      await adapter.dispose();
    }
  });

  it("projects real ID-less Pi AgentMessages with stable bounded non-native identities", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-message-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-message-workspace-"));
    const secret = "adapter-owned-secret-value";
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      mcpBridge: { endpoint: "http://127.0.0.1:4040", token: secret, tools: [] },
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        messages: [
          { role: "user", content: `keep ${secret} hidden`, timestamp: 1 },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: `reason ${secret}` },
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md", apiKey: secret } },
              { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
              { type: "text", text: "x".repeat(70_000) }
            ],
            usage: {
              input: 3,
              output: 4,
              cacheRead: 1,
              cacheWrite: 2,
              totalTokens: 10,
              cost: { total: 0.000123 }
            },
            timestamp: 2
          },
          { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "result" }], isError: false, timestamp: 3 },
          { role: "custom", customType: "notice", content: "extension note", display: true, timestamp: 4 },
          { role: "bashExecution", command: `echo ${secret}`, output: "shell output", exitCode: 0, cancelled: false, timestamp: 5 },
          { role: "branchSummary", summary: "branch summary", fromId: "entry-1", timestamp: 6 },
          { role: "compactionSummary", summary: "compaction summary", tokensBefore: 100, timestamp: 7 }
        ]
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-message-projection",
      backendId: "pi",
      displayName: "Message projection",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const boundContext = { ...context, binding };
      const first = await adapter.getMessages(boundContext);
      const second = await adapter.getMessages(boundContext);

      expect(first.map((message) => message.role)).toEqual([
        "user", "assistant", "toolResult", "custom", "custom", "custom", "custom"
      ]);
      expect(first.map((message) => message.id)).toEqual(second.map((message) => message.id));
      expect(new Set(first.map((message) => message.id)).size).toBe(first.length);
      expect(first.every((message) => message.id.startsWith("joko:pi-message:"))).toBe(true);
      expect(first[1]?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "toolCall", arguments: { path: "\"README.md\"", apiKey: "[REDACTED]" } }),
        expect.objectContaining({ type: "text", text: "x".repeat(70_000) })
      ]));
      expect(first[1]?.usage).toMatchObject({ totalTokens: 10, costMicros: 123 });
      expect(JSON.stringify(first)).not.toContain(secret);
      expect(first[1]?.content).toContainEqual({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
      expect(first[2]).toMatchObject({ toolCallId: "call-1", toolName: "read", isError: false });
    } finally {
      await adapter.dispose();
    }
  });

  it("projects every message, part, and tool argument across the former native panel boundaries", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-complete-message-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-complete-message-workspace-"));
    const secret = "managed-panel-secret-value";
    const longText = "t".repeat(65_537);
    const longArgument = "a".repeat(4_097);
    const arguments_ = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [
      index === 0 ? "apiKey" : index === 1 ? `key-${secret}` : index === 2 ? "key-[REDACTED]" : `argument-${index}`,
      index === 0 ? secret : index === 64 ? longArgument : `value-${index}`
    ]));
    const finalParts = [
      { type: "text", text: longText },
      ...Array.from({ length: 127 }, (_, index) => ({ type: "text", text: `part-${index + 1}` })),
      { type: "toolCall", id: "complete-call", name: "complete_tool", arguments: arguments_ }
    ];
    const messages = [
      ...Array.from({ length: 9_999 }, (_, index) => ({ role: "user", content: `message-${index}`, timestamp: index })),
      { role: "bashExecution", command: "  printf value  ", output: "  first\nlast  \n", exitCode: 0, cancelled: false, timestamp: 9_999 },
      { role: "assistant", content: finalParts, timestamp: 10_000 }
    ];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-complete-panel",
      mcpBridge: { endpoint: "http://127.0.0.1:4040", token: secret, tools: [] },
      processFactory: (spec) => new ScriptedPiProcess(spec, { messages }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-complete-message-projection",
      backendId: "pi",
      displayName: "Complete messages",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const projected = await adapter.getMessages({ ...context, binding });
      const repeated = await adapter.getMessages({ ...context, binding });
      expect(projected).toHaveLength(10_001);
      expect(repeated.map((message) => message.id)).toEqual(projected.map((message) => message.id));
      expect(projected[9_999]?.content).toEqual([{ type: "text", text: "$   printf value  \n  first\nlast  \n" }]);
      expect(projected[10_000]?.content).toHaveLength(129);
      expect(projected[10_000]?.content[0]).toEqual({ type: "text", text: longText });
      const toolCall = projected[10_000]?.content[128];
      expect(toolCall).toMatchObject({ type: "toolCall", id: "complete-call", name: "complete_tool" });
      if (toolCall?.type !== "toolCall") throw new Error("Expected the final projected tool call.");
      expect(Object.keys(toolCall.arguments)).toHaveLength(65);
      expect(toolCall.arguments["apiKey"]).toBe("[REDACTED]");
      expect(toolCall.arguments["argument-64"]).toBe(JSON.stringify(longArgument));
      expect(Object.keys(toolCall.arguments).filter((key) => key.startsWith("key-[REDACTED]"))).toHaveLength(2);
      expect(JSON.stringify(projected)).not.toContain(secret);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("exact-redacts managed credentials before entries and fork candidates cross the Adapter boundary", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-entry-redaction-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-entry-redaction-workspace-"));
    const secret = "non-pattern-entry-managed-secret";
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-entry-redaction",
      mcpBridge: { endpoint: "http://127.0.0.1:4040", token: secret, tools: [] },
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        historyEntries: [{
          id: "custom-entry",
          parentId: null,
          type: "custom",
          timestamp: new Date(0).toISOString(),
          customType: "redaction-fixture",
          payload: {
            text: `custom ${secret}`,
            toolArguments: { query: `lookup ${secret}` },
            nested: [{ summary: `summary ${secret}` }]
          }
        }],
        historyLeafId: "custom-entry",
        forkMessages: [{ entryId: "custom-entry", text: `fork ${secret}` }]
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-entry-redaction",
      backendId: "pi",
      displayName: "Entry redaction",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      const entries = await adapter.getEntries(undefined, bound);
      const forks = await adapter.getForkMessages(bound);
      expect(JSON.stringify({ entries, forks })).not.toContain(secret);
      expect(entries.entries[0]).toMatchObject({
        payload: {
          text: "custom [REDACTED]",
          toolArguments: { query: "lookup [REDACTED]" },
          nested: [{ summary: "summary [REDACTED]" }]
        }
      });
      expect(forks).toEqual([{ entryId: "custom-entry", text: "fork [REDACTED]" }]);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("strictly validates and preserves the complete successful get_entries history surface", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-invalid-entries-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-invalid-entries-workspace-"));
    const currentUsage = {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      totalTokens: 10,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 }
    };
    const validEntry = {
      id: "stable-entry",
      parentId: null,
      type: "message",
      timestamp: new Date(0).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "stable" }], timestamp: 0 }
    };
    let historyResponseData: unknown = { entries: [validEntry], leafId: "stable-entry" };
    const scriptedOptions: ScriptedPiProcessOptions = {
      get historyResponseData() {
        return historyResponseData;
      }
    };
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-invalid-entries",
      processFactory: (spec) => new ScriptedPiProcess(spec, scriptedOptions) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-invalid-entries",
      backendId: "pi",
      displayName: "Invalid entries",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      const knownPayloadInvalidEntries = [
        { type: "message" },
        { type: "message", message: { role: "user", content: "missing message timestamp" } },
        { type: "message", message: { role: "user", content: null, timestamp: 1 } },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [],
            api: "test-api",
            provider: "test-provider",
            model: "test-model",
            usage: { input: 1, cacheRead: 0, cacheWrite: 0 },
            stopReason: "stop",
            timestamp: 1
          }
        },
        { type: "thinking_level_change" },
        { type: "model_change", provider: "provider-only" },
        { type: "compaction", summary: "summary", firstKeptEntryId: "kept" },
        {
          type: "compaction",
          summary: "summary",
          firstKeptEntryId: "kept",
          tokensBefore: 10,
          usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }
        },
        { type: "branch_summary", summary: "summary" },
        { type: "custom" },
        { type: "custom_message", customType: "notice", content: "text" },
        { type: "label", label: "bookmark" },
        { type: "session_info", name: 42 }
      ].map((payload, index) => ({
        id: `known-invalid-${index}`,
        parentId: null,
        timestamp: new Date(index + 1).toISOString(),
        ...payload
      }));
      const invalidResponses: readonly unknown[] = [
        undefined,
        { entries: "not-an-array", leafId: null },
        { entries: [], leafId: 42 },
        { entries: [{ id: "partial", parentId: null, type: "message" }], leafId: "partial" },
        { entries: [{ ...validEntry, parentId: 42 }], leafId: "stable-entry" },
        { entries: [{ ...validEntry, timestamp: "not-a-timestamp" }], leafId: "stable-entry" },
        { entries: [validEntry, { ...validEntry }], leafId: "stable-entry" },
        ...knownPayloadInvalidEntries.map((entry) => ({ entries: [entry], leafId: entry.id }))
      ];
      for (const invalid of invalidResponses) {
        historyResponseData = invalid;
        await expect(adapter.getEntries(undefined, bound)).rejects.toMatchObject({
          publicError: {
            code: "PI_ENTRIES_INVALID_RESPONSE",
            phase: "session",
            retryable: false,
            stateMayHaveChanged: false
          }
        });
        await expect(adapter.getNativeHistoryProjection(bound)).rejects.toMatchObject({
          publicError: {
            code: "PI_ENTRIES_INVALID_RESPONSE",
            phase: "session",
            retryable: false,
            stateMayHaveChanged: false
          }
        });
      }

      const knownValidEntries = [
        validEntry,
        {
          id: "known-message-assistant",
          parentId: null,
          type: "message",
          timestamp: new Date(2).toISOString(),
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "answer" },
              { type: "thinking", thinking: "reason" },
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } }
            ],
            api: "test-api",
            provider: "test-provider",
            model: "test-model",
            usage: currentUsage,
            stopReason: "toolUse",
            timestamp: 2
          }
        },
        {
          id: "known-message-tool-result",
          parentId: null,
          type: "message",
          timestamp: new Date(3).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "read",
            content: [{ type: "text", text: "result" }],
            usage: currentUsage,
            isError: false,
            timestamp: 3
          }
        },
        {
          id: "known-message-bash",
          parentId: null,
          type: "message",
          timestamp: new Date(4).toISOString(),
          message: {
            role: "bashExecution",
            command: "pwd",
            output: "workspace",
            exitCode: 0,
            cancelled: false,
            truncated: false,
            timestamp: 4
          }
        },
        {
          id: "known-message-custom",
          parentId: null,
          type: "message",
          timestamp: new Date(5).toISOString(),
          message: {
            role: "custom",
            customType: "notice",
            content: "extension notice",
            display: true,
            timestamp: 5
          }
        },
        {
          id: "known-message-branch-summary",
          parentId: null,
          type: "message",
          timestamp: new Date(6).toISOString(),
          message: { role: "branchSummary", summary: "branch", fromId: "stable-entry", timestamp: 6 }
        },
        {
          id: "known-message-compaction-summary",
          parentId: null,
          type: "message",
          timestamp: new Date(7).toISOString(),
          message: { role: "compactionSummary", summary: "compact", tokensBefore: 100, timestamp: 7 }
        },
        {
          id: "opaque-message-role",
          parentId: null,
          type: "message",
          timestamp: new Date(8).toISOString(),
          message: { role: "extensionOwnedRole", timestamp: 8, payload: { preserved: true } }
        },
        {
          id: "known-thinking-level",
          parentId: null,
          type: "thinking_level_change",
          timestamp: new Date(9).toISOString(),
          thinkingLevel: "high"
        },
        {
          id: "known-model-change",
          parentId: null,
          type: "model_change",
          timestamp: new Date(10).toISOString(),
          provider: "test-provider",
          modelId: "test-model"
        },
        {
          id: "known-compaction",
          parentId: null,
          type: "compaction",
          timestamp: new Date(11).toISOString(),
          summary: "summary",
          firstKeptEntryId: "stable-entry",
          tokensBefore: 100,
          usage: currentUsage,
          fromHook: false
        },
        {
          id: "known-branch-summary",
          parentId: null,
          type: "branch_summary",
          timestamp: new Date(12).toISOString(),
          fromId: "stable-entry",
          summary: "summary",
          usage: currentUsage,
          fromHook: true
        },
        {
          id: "known-custom",
          parentId: null,
          type: "custom",
          timestamp: new Date(13).toISOString(),
          customType: "extension-state",
          data: { preserved: true }
        },
        {
          id: "known-custom-message",
          parentId: null,
          type: "custom_message",
          timestamp: new Date(14).toISOString(),
          customType: "notice",
          content: [{ type: "text", text: "notice" }],
          display: true
        },
        {
          id: "known-label",
          parentId: null,
          type: "label",
          timestamp: new Date(15).toISOString(),
          targetId: "stable-entry",
          label: "checkpoint"
        },
        {
          id: "known-session-info",
          parentId: null,
          type: "session_info",
          timestamp: new Date(16).toISOString(),
          name: "History matrix"
        }
      ];
      historyResponseData = {
        entries: knownValidEntries,
        leafId: "known-session-info"
      };
      const known = await adapter.getEntries(undefined, bound);
      expect(known.entries.map((entry) => entry.id)).toEqual(knownValidEntries.map((entry) => entry.id));
      expect(known.entries
        .filter((entry) => entry.type === "message")
        .map((entry) => (entry["message"] as { readonly role: string }).role)).toEqual([
          "user",
          "assistant",
          "toolResult",
          "bashExecution",
          "custom",
          "branchSummary",
          "compactionSummary",
          "extensionOwnedRole"
        ]);

      historyResponseData = {
        entries: [{
          id: "opaque-extension-entry",
          parentId: null,
          type: "extension_owned_entry",
          timestamp: new Date(1).toISOString(),
          payload: { preserved: true }
        }],
        leafId: "opaque-extension-entry"
      };
      await expect(adapter.getEntries(undefined, bound)).resolves.toMatchObject({
        entries: [expect.objectContaining({ id: "opaque-extension-entry", type: "extension_owned_entry" })]
      });

      historyResponseData = { entries: [validEntry], leafId: "stable-entry" };
      await expect(adapter.getNativeHistoryProjection(bound)).resolves.toMatchObject({
        activeEntryId: "stable-entry"
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("projects a resumed Pi message image larger than 25 MiB without tripping the runtime record budget", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-large-message-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-large-message-workspace-"));
    const imageData = Buffer.alloc(25 * 1024 * 1024 + 1).toString("base64");
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.1.0-large-message",
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          messages: [{
            role: "user",
            content: [
              { type: "text", text: "inspect resumed image" },
              { type: "image", data: imageData, mimeType: "image/png" }
            ],
            timestamp: 1
          }]
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-large-message-projection",
      backendId: "pi",
      displayName: "Large message projection",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({
        target,
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const messages = await adapter.getMessages({ ...context, binding });
      expect(messages).toHaveLength(1);
      expect(messages[0]?.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
        data: imageData
      });
      expect(scripted.signalCode).toBeNull();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("returns Pi's complete redacted selected user text with the fork binding", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-fork-text-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-fork-text-workspace-"));
    const selectedText = `restore me sk-abcdefghijklmnop ${"x".repeat(70_000)}`;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-fork-text-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, { forkText: selectedText }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-fork-text",
      backendId: "pi",
      displayName: "Fork text",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const result = await adapter.fork("entry-1", { ...context, binding }, { sessionId: "derived-session", target: context.target, recordBinding: vi.fn() });
      expect(result.binding.nativeSessionId).toBe("fork-native");
      expect(result.editorText).toBe(`restore me [REDACTED] ${"x".repeat(70_000)}`);
      expect(result.editorText).toContain("restore me [REDACTED]");
      expect(result.editorText).not.toContain("sk-abcdefghijklmnop");
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("copies only the completed native assistant ancestor chain without stopping or reassigning the streaming parent", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-completed-snapshot-")), workspace = await mkdtemp(join(tmpdir(), "joko-pi-completed-workspace-"));
    const events: EventPayload[] = [], snapshotEvents: EventPayload[] = [], processes: ScriptedPiProcess[] = [];
    const history = [
      { type: "message", id: "completed-user", parentId: null, timestamp: new Date(0).toISOString(), message: { role: "user", content: [{ type: "text", text: "Previous question" }], timestamp: 0 } },
      { type: "message", id: "completed-assistant", parentId: "completed-user", timestamp: new Date(1).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Completed answer" }], stopReason: "stop", timestamp: 1,
        api: "openai-completions", provider: "local", model: "test-model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { type: "message", id: "active-user", parentId: "completed-assistant", timestamp: new Date(2).toISOString(), message: { role: "user", content: [{ type: "text", text: "Active question must stay in parent" }], timestamp: 2 } }
    ];
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome, versionProbe: async () => "pi 99.99.99-completed-snapshot-test",
      providers: [{ id: "local", api: "openai-completions", keyless: true, models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }] }],
      processFactory: spec => { const process = new ScriptedPiProcess(spec, { holdAgentLifecycle: true, historyEntries: history, historyLeafId: "active-user" }); processes.push(process); return process as unknown as PiProcessHandle; } });
    const target: TargetDescriptor = { id: "completed-target", backendId: "pi", displayName: "Completed source", workspaceRoot: workspace, managed: true, trusted: true };
    const initial = makeContext(target, events);
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, initial);
      const active = { ...initial, binding, operationId: "active-original" };
      await adapter.send({ text: "Continue active parent", images: [], files: [], mentions: [], disposition: "prompt" }, active);
      const recordBinding = vi.fn(), snapshot = { ...active, emit: async (payload: EventPayload) => { snapshotEvents.push(payload); }, operationId: "copy-completed" };
      const child = await adapter.fork("completed-assistant", snapshot, { sessionId: "completed-child", target,
        completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: "completed-assistant" }, recordBinding });
      expect(recordBinding).toHaveBeenCalledExactlyOnceWith(child.binding); expect(processes).toHaveLength(1);
      const bytes = await readFile(child.binding.opaqueRef, "utf8"); expect(bytes).toContain("Completed answer"); expect(bytes).not.toContain("Active question must stay in parent");
      expect(processes[0]!.isStreaming).toBe(true); expect(processes[0]!.commands.some(command => command.type === "abort" || command.type === "fork" || command.type === "clone")).toBe(false);
      processes[0]!.emitAssistant("Parent output keeps original owner"); await flushAdapterEvents();
      expect(events).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant" })); expect(snapshotEvents).toEqual([]);
      await expect(adapter.fork("active-user", snapshot, { sessionId: "invalid-child", target,
        completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: "active-user" }, recordBinding: vi.fn() })).rejects.toMatchObject({ publicError: { code: "PI_COMPLETED_SNAPSHOT_BOUNDARY_INVALID" } });
    } finally { await adapter.dispose(); await rm(agentHome, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true }); }
  });

  it("forks durable history in an isolated runtime while the source keeps streaming", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-isolated-fork-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-isolated-fork-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-isolated-fork-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, processes.length === 0
          ? {
              holdAgentLifecycle: true,
              historyEntries: [{
                type: "message",
                id: "stable-user",
                parentId: null,
                timestamp: new Date(0).toISOString(),
                message: { role: "user", content: [{ type: "text", text: "stable prompt" }], timestamp: 0 }
              }]
            }
          : { forkText: "stable prompt", responseDelayMsByCommand: { fork: 50 } });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-isolated-fork",
      backendId: "pi",
      displayName: "Isolated fork",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      await adapter.send({
        text: "source run",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, bound);
      expect(processes[0]?.isStreaming).toBe(true);

      const recordBinding = vi.fn((derived: NativeSessionBinding) => {
        expect(derived.opaqueRef).not.toBe(binding.opaqueRef);
        expect(readFileSync(derived.opaqueRef, "utf8")).toContain("fork-native");
        expect(processes[1]?.signalCode).toBeNull();
      });
      const pendingFork = adapter.fork("stable-user", bound, { sessionId: "derived-session", target: bound.target, recordBinding });
      await vi.waitFor(() => {
        expect(processes[1]?.commands.some((command) => command.type === "fork")).toBe(true);
      });
      processes[0]!.emitAssistant("source output during fork");
      await flushAdapterEvents();
      expect(events).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant" }));

      const derived = await pendingFork;
      expect(recordBinding).toHaveBeenCalledExactlyOnceWith(derived.binding);
      expect(derived.editorText).toBe("stable prompt");
      expect(derived.binding.opaqueRef).not.toBe(binding.opaqueRef);
      expect(processes).toHaveLength(2);
      expect(processes[0]?.commands.some((command) => command.type === "fork" || command.type === "abort")).toBe(false);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      expect(processes[0]?.spec.env.JOKO_PI_CONTROL_FILE).not.toBe(processes[1]?.spec.env.JOKO_PI_CONTROL_FILE);
      await expect(adapter.getState(bound)).resolves.toMatchObject({
        isStreaming: true,
        sessionFile: binding.opaqueRef
      });

      await adapter.detachSession(derived.binding, { ...bound, binding: derived.binding });
      expect(processes[0]?.signalCode).toBeNull();
      processes[0]!.settle();
      await flushAdapterEvents();
      await expect(adapter.setPermissionMode("auto", bound)).resolves.toBeUndefined();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("clones a stable durable leaf in an isolated runtime while the source keeps streaming", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-isolated-clone-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-isolated-clone-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-isolated-clone-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, processes.length === 0
          ? { holdAgentLifecycle: true }
          : { responseDelayMsByCommand: { clone: 50 } });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-isolated-clone",
      backendId: "pi",
      displayName: "Isolated clone",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      const sourceControlPath = String(processes[0]?.spec.env.JOKO_PI_CONTROL_FILE);
      await adapter.send({
        text: "source run",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, bound);
      expect(processes[0]?.isStreaming).toBe(true);

      const recordBinding = vi.fn((derived: NativeSessionBinding) => {
        expect(derived.opaqueRef).not.toBe(binding.opaqueRef);
        expect(readFileSync(derived.opaqueRef, "utf8")).toContain("clone-native");
        expect(processes[1]?.signalCode).toBeNull();
      });
      const pendingClone = adapter.clone(bound, { sessionId: "derived-session", target: bound.target, recordBinding });
      await vi.waitFor(() => {
        expect(processes[1]?.commands.some((command) => command.type === "clone")).toBe(true);
      });
      const shadowCommandTypes = processes[1]!.commands.map((command) => command.type);
      expect(shadowCommandTypes.indexOf("get_entries")).toBeLessThan(shadowCommandTypes.indexOf("clone"));
      processes[0]!.emitAssistant("source output during clone");
      await flushAdapterEvents();
      expect(events).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant" }));

      const derived = await pendingClone;
      expect(recordBinding).toHaveBeenCalledExactlyOnceWith(derived);
      expect(derived.opaqueRef).not.toBe(binding.opaqueRef);
      expect(derived.nativeSessionId).toBe("clone-native");
      expect(processes).toHaveLength(2);
      expect(processes[0]?.commands.some((command) => command.type === "clone" || command.type === "abort")).toBe(false);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      expect(processes[0]?.spec.env.JOKO_PI_CONTROL_FILE).toBe(sourceControlPath);
      expect(processes[1]?.spec.env.JOKO_PI_CONTROL_FILE).not.toBe(sourceControlPath);
      await expect(adapter.getState(bound)).resolves.toMatchObject({
        isStreaming: true,
        sessionFile: binding.opaqueRef,
        sessionId: binding.nativeSessionId
      });

      await adapter.setPermissionMode("auto", bound);
      await expect(readFile(sourceControlPath, "utf8").then(JSON.parse)).resolves.toMatchObject({
        generation: binding.generation,
        permissionMode: "auto"
      });
      await adapter.detachSession(derived, { ...bound, binding: derived });
      expect(processes[0]?.signalCode).toBeNull();
      processes[0]!.settle();
      await flushAdapterEvents();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it.each(["fork", "clone"] as const)("keeps a %s receipt available when registration fails and retires only its shadow", async (operation) => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-derivation-receipt-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-derivation-receipt-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-receipt-test",
      providers: [{
        id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = { id: "receipt-target", backendId: "pi", displayName: "Receipt target", workspaceRoot: workspace, managed: true, trusted: true };
    const context = makeContext(target, events);
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      const recordBinding = vi.fn((derived: NativeSessionBinding) => {
        expect(derived.opaqueRef).not.toBe(binding.opaqueRef);
        expect(readFileSync(derived.opaqueRef, "utf8")).toContain(`${operation}-native`);
        expect(processes[1]?.signalCode).toBeNull();
        throw new Error("Receipt registration unavailable");
      });
      const derivation = { sessionId: "derived-session", target: bound.target, recordBinding };
      await expect(operation === "fork" ? adapter.fork("entry-1", bound, derivation) : adapter.clone(bound, derivation))
        .rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      expect(recordBinding).toHaveBeenCalledTimes(1);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      await expect(adapter.setPermissionMode("auto", bound)).resolves.toBeUndefined();
      await expect(adapter.getState(bound)).resolves.toMatchObject({ sessionFile: binding.opaqueRef });
      const derived = recordBinding.mock.calls[0]![0];
      await adapter.deleteSession(derived, { ...bound, sessionId: derivation.sessionId, binding: derived, operationId: "cleanup-derived-receipt" });
      await expect(access(derived.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(binding.opaqueRef)).resolves.toBeUndefined();
      expect(processes[0]?.signalCode).toBeNull();
    } finally {
      await adapter.dispose();
    }
  });

  it("rejects clone before dispatch when the shadow runtime cannot prove the captured leaf", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-clone-fence-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-clone-fence-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-clone-fence-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, processes.length === 0
          ? {}
          : {
              historyLeafId: "changed-leaf",
              historyEntries: [{
                type: "message",
                id: "changed-leaf",
                parentId: null,
                timestamp: new Date(1).toISOString(),
                message: { role: "user", content: [{ type: "text", text: "changed" }], timestamp: 1 }
              }]
            });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-clone-fence",
      backendId: "pi",
      displayName: "Clone fence",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      const recordBinding = vi.fn();
      await expect(adapter.clone(bound, { sessionId: "derived-session", target: bound.target, recordBinding })).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_CLONE_ENTRY_FENCE_CHANGED", stateMayHaveChanged: false }
      });
      expect(recordBinding).not.toHaveBeenCalled();
      expect(processes).toHaveLength(2);
      expect(processes[0]?.commands.some((command) => command.type === "clone" || command.type === "abort")).toBe(false);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[1]?.commands.some((command) => command.type === "clone")).toBe(false);
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      await expect(adapter.getState(bound)).resolves.toMatchObject({
        sessionFile: binding.opaqueRef,
        sessionId: binding.nativeSessionId
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("retires an acknowledgement-ambiguous clone shadow while preserving both source control and derived JSONL", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-ambiguous-clone-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-ambiguous-clone-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-ambiguous-clone-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, processes.length === 0
          ? {}
          : { omitResponsesFor: ["clone"] });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-ambiguous-clone",
      backendId: "pi",
      displayName: "Ambiguous clone",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      const cancellation = new AbortController();
      const recordBinding = vi.fn();
      const pendingClone = adapter.clone({ ...bound, signal: cancellation.signal }, { sessionId: "derived-session", target: bound.target, recordBinding });
      await vi.waitFor(() => {
        expect(processes[1]?.commands.some((command) => command.type === "clone")).toBe(true);
      });
      cancellation.abort();

      await expect(pendingClone).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_CLONE_UNCONFIRMED", stateMayHaveChanged: true }
      });
      expect(recordBinding).not.toHaveBeenCalled();
      expect(processes[0]?.commands.some((command) => command.type === "clone" || command.type === "abort")).toBe(false);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      expect(processes[1]?.spec.env.JOKO_PI_CONTROL_FILE).not.toBe(processes[0]?.spec.env.JOKO_PI_CONTROL_FILE);
      await expect(adapter.getState(bound)).resolves.toMatchObject({
        sessionFile: binding.opaqueRef,
        sessionId: binding.nativeSessionId
      });
      await expect(adapter.listNativeSessions(workspace)).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ nativeSessionId: "clone-native" })
      ]));
      await expect(adapter.setPermissionMode("auto", bound)).resolves.toBeUndefined();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("retires a rejected fork shadow without disturbing the source runtime", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-rejected-fork-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-rejected-fork-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-rejected-fork-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec, processes.length === 0
          ? {}
          : { failResponsesFor: ["fork"] });
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-rejected-fork",
      backendId: "pi",
      displayName: "Rejected fork",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      await expect(adapter.fork("entry-1", bound, { sessionId: "derived-session", target: bound.target, recordBinding: vi.fn() })).rejects.toMatchObject({
        publicError: { code: "PI_RPC_REJECTED", stateMayHaveChanged: true }
      });
      expect(processes).toHaveLength(2);
      expect(processes[0]?.signalCode).toBeNull();
      expect(processes[0]?.commands.some((command) => command.type === "fork" || command.type === "abort")).toBe(false);
      expect(processes[1]?.signalCode).toBe("SIGTERM");
      await expect(adapter.getState(bound)).resolves.toMatchObject({ sessionFile: binding.opaqueRef });
      await expect(adapter.setPermissionMode("auto", bound)).resolves.toBeUndefined();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("cleans Pi JSONL tool images into the same online BlobRef before native history crosses the Adapter boundary", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-image-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-image-workspace-"));
    const imageBytes = Buffer.from("pi-native-image-fixture\0", "utf8");
    const inlineBase64 = imageBytes.toString("base64");
    const artifactWrites: string[] = [];
    const durableByDigest = new Map<string, BlobRef>();
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-native-image-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        toolImage: { data: inlineBase64, mimeType: "image/png" },
        historyEntries: [{
          type: "message",
          id: "native-tool-image",
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "read-image",
            toolName: "read",
            content: [
              { type: "text", text: "Image Size: 16x16." },
              { type: "image", data: inlineBase64, mimeType: "image/png" }
            ],
            isError: false,
            timestamp: 0
          }
        }],
        historyLeafId: "native-tool-image"
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-native-image",
      backendId: "pi",
      displayName: "Native image",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const events: EventPayload[] = [];
    const base = makeContext(target, events);
    const context: AdapterContext = {
      ...base,
      storeArtifact: async (sourcePath, options) => {
        const bytes = await readFile(sourcePath);
        artifactWrites.push(bytes.toString("base64"));
        const digest = createHash("sha256").update(bytes).digest("hex");
        const existing = durableByDigest.get(digest);
        if (existing !== undefined) return existing;
        const blob: BlobRef = {
          id: `durable-${digest}`,
          sha256: digest,
          byteLength: bytes.byteLength,
          mimeType: options?.mimeType ?? "application/octet-stream",
          ...(options?.fileName === undefined ? {} : { fileName: options.fileName })
        };
        durableByDigest.set(digest, blob);
        return blob;
      }
    };

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const boundContext = { ...context, binding };
      await adapter.send({ text: "read image", images: [], files: [], mentions: [], disposition: "prompt" }, boundContext);
      await vi.waitFor(() => expect(events.some((event) => event.type === "done")).toBe(true));
      const online = events.find((event) => event.type === "tool_result");
      const firstHistory = await adapter.getNativeHistoryProjection(boundContext);
      const reconnectHistory = await adapter.getNativeHistoryProjection(boundContext);

      expect(events).toEqual(expect.arrayContaining([expect.objectContaining({
        type: "tool_result",
        output: "Image Size: 16x16.",
        parts: [
          expect.objectContaining({ kind: "text" }),
          expect.objectContaining({ kind: "image", blob: expect.objectContaining({ id: expect.stringMatching(/^durable-/u) }) })
        ]
      })]));
      expect(online).toBeDefined();
      expect(firstHistory).toEqual(reconnectHistory);
      expect(firstHistory.events[0]?.payload).toMatchObject({
        type: "tool_result",
        output: "Image Size: 16x16.",
        parts: [
          { kind: "text", text: "Image Size: 16x16." },
          { kind: "image", blob: { id: expect.stringMatching(/^durable-/u) } }
        ]
      });
      expect(artifactWrites).toEqual([inlineBase64]);
      expect(JSON.stringify({ online, firstHistory, reconnectHistory })).not.toContain(inlineBase64);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("enforces explicit model eligibility while dynamically applying and restoring Fast Mode", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-fast-mode-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-fast-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const specs: PiProcessSpec[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-latest-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [
          { id: "test-model", supportsFastMode: true },
          { id: "another-fast-model", supportsFastMode: true },
          { id: "standard-model", supportsFastMode: false }
        ]
      }],
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-fast",
      backendId: "pi",
      displayName: "Fast",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    try {
      await expect(adapter.describe()).resolves.toMatchObject({
        capabilities: expect.any(Map),
        models: expect.arrayContaining([
          expect.objectContaining({ modelId: "test-model", supportsFastMode: true }),
          expect.objectContaining({ modelId: "standard-model", supportsFastMode: false })
        ])
      });
      expect((await adapter.describe()).capabilities.get("model.fast_mode")).toMatchObject({ supported: true });
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const boundContext = { ...context, binding };
      await adapter.setFastMode(true, boundContext);
      expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({
        fastMode: true,
        fastModeRoute: { providerId: "local", modelId: "test-model" },
        policyGeneration: 1
      });
      await expect(adapter.inspectSession(binding, boundContext)).resolves.toMatchObject({ fastMode: true });
      await expect(adapter.setModel("local", "standard-model", boundContext)).rejects.toMatchObject({
        publicError: { code: "PI_FAST_MODE_MODEL_SWITCH_UNSUPPORTED", stateMayHaveChanged: false }
      });
      expect(processes[0]?.commands.some((command) => command.type === "set_model" && command.modelId === "standard-model")).toBe(false);
      await adapter.setFastMode(false, boundContext);
      await adapter.setModel("local", "standard-model", boundContext);
      expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({
        fastMode: false,
        policyGeneration: 3
      });
      await adapter.setModel("local", "test-model", boundContext);
      await adapter.setFastMode(true, boundContext);
      await expect(adapter.inspectSession(binding, boundContext)).resolves.toMatchObject({ fastMode: true });
      await adapter.setModel("local", "another-fast-model", boundContext);
      expect(JSON.parse(await readFile(String(specs[0]?.env.JOKO_PI_CONTROL_FILE), "utf8"))).toMatchObject({
        fastMode: true, fastModeRoute: { providerId: "local", modelId: "another-fast-model" }
      });
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("allows only live catalogued commands through prompt Composer input", () => {
    const commands = [
      { name: "skill:review", description: "", source: "skill" as const, inputMode: "text" as const, resourceId: "review-skill", loaded: true },
      { name: "release-notes", description: "", source: "prompt" as const, inputMode: "text" as const, loaded: true },
      { name: "plan", description: "", source: "extension" as const, inputMode: "text" as const, loaded: true },
      { name: "unsafe-extension", description: "", source: "extension" as const, inputMode: "text" as const, loaded: true }
    ];
    const managedInternalNames = new Set(["plan", "joko-navigate-tree"]);
    expect(escapePiComposerSlashCommand("/skill:review now", commands)).toBe("/skill:review now");
    expect(resolvePiComposerSlashCommand("/skill:review now", "prompt", commands)).toEqual({
      message: "/skill:review now",
      skillResourceId: "review-skill"
    });
    expect(escapePiComposerSlashCommand("/release-notes v1", commands)).toBe("/release-notes v1");
    expect(escapePiComposerSlashCommand("/plan", commands)).toBe("/plan");
    expect(escapePiComposerSlashCommand("/plan", commands, managedInternalNames)).toBe(" /plan");
    expect(escapePiComposerSlashCommand("/joko-navigate-tree payload", commands, managedInternalNames)).toBe(" /joko-navigate-tree payload");
    expect(escapePiComposerSlashCommand("/unsafe-extension", commands)).toBe("/unsafe-extension");
    expect(resolvePiComposerSlashCommand("/unsafe-extension", "steer", commands)).toEqual({
      message: "/unsafe-extension",
      extensionCommand: "unsafe-extension"
    });
    expect(resolvePiComposerSlashCommand("/unsafe-extension", "follow_up", commands)).toEqual({
      message: "/unsafe-extension",
      extensionCommand: "unsafe-extension"
    });
    expect(escapePiComposerSlashCommand("ordinary text", commands)).toBe("ordinary text");
  });

  it("appends a bounded handoff only with live Skill evidence and leaves control commands alone", () => {
    const skill = { name: "skill:repo-audit", description: "", source: "skill" as const,
      inputMode: "text" as const, resourceId: "approved-skill", loaded: true };
    const compose = (text: string) => composePiCommandHandoff(text, resolvePiComposerSlashCommand(text, "prompt", [skill]),
      placement => placement === "defer" ? "" : "History");
    expect(compose("[Wrapper]\n/skill:repo-audit")).toBe("History\n\n[Wrapper]\n/skill:repo-audit");
    expect(compose(" /skill:repo-audit")).toBe(" /skill:repo-audit");
    expect(compose("/tmp/report.md")).toBe("History\n\n/tmp/report.md");
    expect(compose("/skill:repo-audit")).toBe("/skill:repo-audit \nHistory");
    expect(compose("/skill:repo-audit\targument")).toBe("/skill:repo-audit\targument");
    expect(compose("/repo-audit now")).toBe("/skill:repo-audit now\n\nHistory");
    expect(compose("/repo-audit")).toBe("/skill:repo-audit \nHistory");
    expect(compose("/repo-audit\targument")).toBe("/skill:repo-audit\targument");
    expect(compose("/clear")).toBe(" /clear");
    expect(compose("/compact summary")).toBe(" /compact summary");
    const learnSkill = { name: "skill:learn", description: "", source: "skill" as const,
      inputMode: "text" as const, resourceId: "learn-skill", loaded: true };
    const composeWithLearn = (text: string) => composePiCommandHandoff(text,
      resolvePiComposerSlashCommand(text, "prompt", [skill, learnSkill]),
      placement => placement === "defer" ? "" : "History");
    expect(composeWithLearn("/learn now")).toBe(" /learn now");
    expect(composeWithLearn("/skill:learn now")).toBe("/skill:learn now");
    expect(composeWithLearn("/JoKo:Learn now")).toBe(" /JoKo:Learn now");
    expect(composeWithLearn("/editor:learn now")).toBe("History\n\n/editor:learn now");
    expect(composeWithLearn("/joko:learning now")).toBe("History\n\n/joko:learning now");
  });

  it("expands only an unambiguous short name of a loaded managed Skill", () => {
    const skill = { name: "skill:repo-audit", description: "", source: "skill" as const,
      inputMode: "text" as const, resourceId: "approved-skill", loaded: true };
    const extension = { name: "repo-audit", description: "", source: "extension" as const, inputMode: "text" as const, loaded: true };
    expect(resolvePiComposerSlashCommand("/repo-audit\t review src\nmore", "prompt", [skill])).toEqual({
      message: "/skill:repo-audit\t review src\nmore",
      skillResourceId: "approved-skill"
    });
    expect(resolvePiComposerSlashCommand("/repo-audit now", "prompt", [skill, extension])).toEqual({
      message: "/repo-audit now", extensionCommand: "repo-audit"
    });
    expect(escapePiComposerSlashCommand("/repo-audit", [skill, { ...extension, name: skill.name }])).toBe(" /repo-audit");
    expect(escapePiComposerSlashCommand("/repo-audit", [{ ...skill, loaded: false }])).toBe(" /repo-audit");
    expect(escapePiComposerSlashCommand("/repo-audit", [{ ...skill, resourceId: "" }])).toBe(" /repo-audit");
    expect(escapePiComposerSlashCommand(" /repo-audit", [skill])).toBe("  /repo-audit");
    expect(escapePiComposerSlashCommand("/review", [{ ...skill, name: "skill:review" }])).toBe(" /review");
  });

  it("publishes a synchronous extension terminal only after send crosses the acceptance boundary", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-sync-command-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-sync-command-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-sync-command-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec, {
        commands: [{
          name: "synchronous-extension",
          description: "Completes without an agent lifecycle",
          source: "extension",
          sourceInfo: { path: "managed" }
        }],
        synchronousExtensionCommand: "synchronous-extension"
      }) as unknown as PiProcessHandle
    });
    const target: TargetDescriptor = {
      id: "target-synchronous-command",
      backendId: "pi",
      displayName: "Synchronous command",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const events: EventPayload[] = [];
    let sendAccepted = false;
    let terminalObservedAfterAcceptance: boolean | undefined;
    const baseContext = makeContext(target, events);
    const context: AdapterContext = {
      ...baseContext,
      emit: async (payload) => {
        events.push(payload);
        if (payload.type === "done") terminalObservedAfterAcceptance = sendAccepted;
      }
    };

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      await adapter.send({
        text: "/synchronous-extension",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, { ...context, binding });
      sendAccepted = true;
      await new Promise((resolve) => setImmediate(resolve));

      expect(terminalObservedAfterAcceptance).toBe(true);
      expect(events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("executes a catalogued extension command through prompt while Pi is streaming and terminates only its Run", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-running-command-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-running-command-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-running-command-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          commands: [{
            name: "running-extension",
            description: "Executes immediately during streaming",
            source: "extension",
            sourceInfo: { path: "managed" }
          }],
          synchronousExtensionCommand: "running-extension",
          holdAgentLifecycle: true
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-running-command",
      backendId: "pi",
      displayName: "Running command",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const ownerEvents: EventPayload[] = [];
    const commandEvents: EventPayload[] = [];
    const ownerContext = makeContext(target, ownerEvents);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, ownerContext);
      const boundOwner = { ...ownerContext, binding };
      await adapter.send({
        text: "long-running task",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, boundOwner);
      expect(scripted.isStreaming).toBe(true);

      let commandAccepted = false;
      let terminalObservedAfterAcceptance: boolean | undefined;
      const commandContext: AdapterContext = {
        ...boundOwner,
        emit: async (payload) => {
          commandEvents.push(payload);
          if (payload.type === "done") terminalObservedAfterAcceptance = commandAccepted;
        }
      };
      await adapter.send({
        text: "/running-extension now",
        images: [],
        files: [],
        mentions: [],
        disposition: "steer"
      }, commandContext);
      commandAccepted = true;
      await new Promise((resolve) => setImmediate(resolve));

      expect(scripted.commands.at(-1)).toMatchObject({ type: "prompt", message: "/running-extension now" });
      expect(scripted.commands.some((command) => command.type === "steer")).toBe(false);
      expect(terminalObservedAfterAcceptance).toBe(true);
      expect(commandEvents.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
      expect(ownerEvents.some((event) => event.type === "done")).toBe(false);

      scripted.settle();
      await vi.waitFor(() => expect(ownerEvents.some((event) => event.type === "done")).toBe(true));
      expect(commandEvents.filter((event) => event.type === "done")).toHaveLength(1);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("classifies only catalogued extensions for compaction bypass and executes the normalized prompt during a running lifecycle", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-compaction-command-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-compaction-command-workspace-"));
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-compaction-command-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          commands: [
            {
              name: "compaction-extension",
              description: "Executes immediately during compaction",
              source: "extension",
              sourceInfo: { path: "managed" }
            },
            {
              name: "review-template",
              description: "Must remain queued",
              source: "prompt",
              sourceInfo: { path: "managed" }
            }
          ],
          synchronousExtensionCommand: "compaction-extension",
          holdAgentLifecycle: true
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-compaction-command",
      backendId: "pi",
      displayName: "Compaction command",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const ownerEvents: EventPayload[] = [];
    const commandEvents: EventPayload[] = [];
    const ownerContext = makeContext(target, ownerEvents);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, ownerContext);
      const boundOwner = { ...ownerContext, binding };
      await adapter.send({
        text: "long-running task",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, boundOwner);
      scripted.isCompacting = true;

      await expect(adapter.dispatchDuringCompaction?.({
        text: "ordinary input",
        images: [],
        files: [],
        mentions: [],
        disposition: "steer"
      }, boundOwner)).resolves.toBeUndefined();
      await expect(adapter.dispatchDuringCompaction?.({
        text: "/review-template",
        images: [],
        files: [],
        mentions: [],
        disposition: "follow_up"
      }, boundOwner)).resolves.toBeUndefined();
      await expect(adapter.dispatchDuringCompaction?.({
        text: "/unknown-command",
        images: [],
        files: [],
        mentions: [],
        disposition: "follow_up"
      }, boundOwner)).resolves.toBeUndefined();
      await expect(adapter.dispatchDuringCompaction?.({
        text: "/compaction-extension now",
        images: [],
        files: [],
        mentions: [],
        disposition: "follow_up"
      }, boundOwner)).resolves.toBe("prompt");

      // The queue classifier and final send are separated by durable Store
      // work. Compaction may finish in that gap while the owner lifecycle is
      // still streaming; a normalized extension prompt remains immediate.
      scripted.isCompacting = false;
      expect(scripted.isStreaming).toBe(true);

      const commandContext: AdapterContext = {
        ...boundOwner,
        emit: async (payload) => { commandEvents.push(payload); }
      };
      await adapter.send({
        text: "/compaction-extension now",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, commandContext);
      await new Promise((resolve) => setImmediate(resolve));

      expect(scripted.commands.at(-1)).toMatchObject({
        type: "prompt",
        message: "/compaction-extension now"
      });
      expect(commandEvents.filter((event) => event.type === "done"))
        .toEqual([{ type: "done", outcome: "completed" }]);
      expect(ownerEvents.some((event) => event.type === "done")).toBe(false);

      scripted.settle();
      await vi.waitFor(() => expect(ownerEvents.some((event) => event.type === "done")).toBe(true));
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("fails image input closed against live model state across prompt, steer, follow-up, and model switches", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-image-model-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-image-model-workspace-"));
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const imageBlob: BlobRef = {
      id: "image-model-gate",
      sha256: createHash("sha256").update(imageBytes).digest("hex"),
      byteLength: imageBytes.byteLength,
      mimeType: "image/png"
    };
    let scripted!: ScriptedPiProcess;
    const blobReadCommandCounts: number[] = [];
    const readBlob = vi.fn(async () => {
      blobReadCommandCounts.push(scripted.commands.length);
      return { data: imageBytes, mimeType: "image/png" };
    });
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      readBlob,
      versionProbe: async () => "pi 99.99.99-image-model-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [
          { id: "text-model", contextWindow: 32768, maxTokens: 4096 },
          { id: "vision-model", contextWindow: 32768, maxTokens: 4096 }
        ]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, {
          holdAgentLifecycle: true,
          modelInputs: {
            "text-model": ["text"],
            "vision-model": ["text", "image"]
          }
        });
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-image-model",
      backendId: "pi",
      displayName: "Image model gate",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);
    const dispatchCount = (type: "prompt" | "steer" | "follow_up"): number =>
      scripted.commands.filter((command) => command.type === type).length;
    const expectImageRejected = async (disposition: "prompt" | "steer" | "follow_up", text: string): Promise<void> => {
      const readsBefore = readBlob.mock.calls.length;
      const dispatchesBefore = dispatchCount(disposition);
      await expect(adapter.send({
        text,
        images: [{ blob: imageBlob }],
        files: [],
        mentions: [],
        disposition
      }, boundContext)).rejects.toMatchObject({
        publicError: {
          code: "PI_IMAGE_INPUT_UNSUPPORTED",
          phase: "dispatch",
          retryable: false,
          stateMayHaveChanged: false,
          recovery: expect.stringContaining("Select a model")
        }
      });
      expect(readBlob).toHaveBeenCalledTimes(readsBefore);
      expect(dispatchCount(disposition)).toBe(dispatchesBefore);
    };
    let boundContext!: AdapterContext;

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "local",
        modelId: "text-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      boundContext = { ...context, binding };

      scripted.omitModelFromState = true;
      await expectImageRejected("prompt", "unknown model");
      scripted.omitModelFromState = false;
      await expectImageRejected("prompt", "text model before switch");

      await adapter.setModel("local", "vision-model", boundContext);
      for (const disposition of ["prompt", "steer", "follow_up"] as const) {
        await adapter.send({
          text: `vision ${disposition}`,
          images: [{ blob: imageBlob }],
          files: [],
          mentions: [],
          disposition
        }, boundContext);
      }
      expect(readBlob).toHaveBeenCalledTimes(3);
      expect([dispatchCount("prompt"), dispatchCount("steer"), dispatchCount("follow_up")]).toEqual([1, 1, 1]);
      let previousImageDispatchIndex = -1;
      for (const command of scripted.commands.filter((candidate) =>
        candidate.type === "prompt" || candidate.type === "steer" || candidate.type === "follow_up"
      )) {
        expect(command.images).toEqual([{ type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" }]);
        const dispatchIndex = scripted.commands.indexOf(command);
        expect(scripted.commands.slice(previousImageDispatchIndex + 1, dispatchIndex).some((candidate) =>
          candidate.type === "get_state"
        )).toBe(true);
        previousImageDispatchIndex = dispatchIndex;
      }
      for (const commandCount of blobReadCommandCounts) {
        expect(scripted.commands[commandCount - 1]?.type).toBe("get_state");
      }

      scripted.settle();
      await new Promise((resolve) => setImmediate(resolve));
      await adapter.setModel("local", "text-model", boundContext);
      await expectImageRejected("prompt", "text model after switch back");

      await adapter.send({
        text: "start text-only lifecycle",
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, boundContext);
      await expectImageRejected("steer", "text-only steer");
      await expectImageRejected("follow_up", "text-only follow-up");
      expect(readBlob).toHaveBeenCalledTimes(3);
      expect([dispatchCount("steer"), dispatchCount("follow_up")]).toEqual([1, 1]);
      scripted.settle();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("dispatches integrity-checked image descriptors and bytes larger than 25 MiB", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-large-image-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-large-image-workspace-"));
    const byteLength = 25 * 1024 * 1024 + 1;
    const imageBytes = Buffer.alloc(byteLength);
    imageBytes.set([0x89, 0x50, 0x4e, 0x47]);
    const imageBlob: BlobRef = {
      id: "large-image",
      sha256: createHash("sha256").update(imageBytes).digest("hex"),
      byteLength,
      mimeType: "image/png"
    };
    let scripted!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      readBlob: async () => ({ data: imageBytes, mimeType: "image/png" }),
      versionProbe: async () => "pi 99.99.99-large-image-test",
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec);
        scripted.model = { ...scripted.model, input: ["text", "image"] };
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-large-image",
      backendId: "pi",
      displayName: "Large image",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);

    try {
      const binding = await adapter.createSession({
        target,
        fastMode: false,
        permissionMode: "ask"
      }, context);
      await adapter.send({
        text: "inspect large image",
        images: [{ blob: imageBlob }],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, { ...context, binding });

      const prompt = scripted.commands.findLast((command) => command.type === "prompt");
      const nativeImage = (prompt?.images as Array<{ data: string; mimeType: string }> | undefined)?.[0];
      expect(nativeImage?.mimeType).toBe("image/png");
      expect(nativeImage?.data.length).toBe(Math.ceil(byteLength / 3) * 4);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("preserves every Vision Bridge description and its complete text", () => {
    const longDescription = `description-start-${"x".repeat(32_768)}-description-end`;
    const descriptions = [
      ...Array.from({ length: 16 }, (_, index) => `description-${index + 1}`),
      longDescription
    ];
    const composed = appendVisionBridgeDescriptions("Inspect the images", descriptions);

    expect(composed).toContain("[Vision Bridge image 17]");
    expect(composed).toContain("description-end");
    expect(composed.match(/\[End Vision Bridge image description\]/gu)).toHaveLength(17);
  });

  it("bridges exact live Backend+Provider+Model images, preserves native images on undefined, and never partially dispatches failures", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-vision-bridge-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-vision-bridge-workspace-"));
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const imageBlob: BlobRef = {
      id: "vision-bridge-image",
      sha256: createHash("sha256").update(imageBytes).digest("hex"),
      byteLength: imageBytes.byteLength,
      mimeType: "image/png"
    };
    let scripted!: ScriptedPiProcess;
    const readBlob = vi.fn(async () => ({ data: imageBytes, mimeType: "image/png" }));
    const visionBridge = vi.fn(async (input: {
      readonly text: string;
      readonly onStart?: (imageCount: number) => void | Promise<void>;
    }) => {
      if (input.text === "native image") return undefined;
      await input.onStart?.(1);
      if (input.text === "bridge failure") throw new Error("bridge failed before dispatch");
      if (input.text === "bridge abort") throw new DOMException("aborted", "AbortError");
      if (input.text === "bridge fallback") {
        return { descriptions: ["Fallback description."], usedFallback: true, unavailableCount: 0 };
      }
      if (input.text === "bridge unavailable") {
        return { descriptions: ["Image unavailable; do not infer its content."], usedFallback: false, unavailableCount: 1 };
      }
      if (input.text === "bridge partial") {
        return { descriptions: ["Visible image.", "Image unavailable."], usedFallback: false, unavailableCount: 1 };
      }
      if (input.text === "bridge fallback partial") {
        return { descriptions: ["Fallback image.", "Image unavailable."], usedFallback: true, unavailableCount: 1 };
      }
      return { descriptions: ["Visible UI with a red error banner."], usedFallback: false, unavailableCount: 0 };
    });
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      readBlob,
      visionBridge,
      versionProbe: async () => "pi 99.99.99-vision-bridge-test",
      providers: [{
        id: "provider-a",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "same-model", contextWindow: 32768, maxTokens: 4096, input: ["text", "image"] }]
      }],
      processFactory: (spec) => {
        scripted = new ScriptedPiProcess(spec, { holdAgentLifecycle: true });
        scripted.model = {
          ...scripted.model,
          provider: "provider-a",
          id: "same-model",
          input: ["text", "image"]
        };
        return scripted as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-vision-bridge",
      backendId: "pi",
      displayName: "Vision Bridge",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const events: EventPayload[] = [];
    const context = makeContext(target, events);

    try {
      const binding = await adapter.createSession({
        target,
        providerId: "provider-a",
        modelId: "same-model",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };
      const imageInput = [{ blob: imageBlob }];

      await adapter.send({ text: "bridge this", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound);
      const bridgedCommand = scripted.commands.findLast((command) => command.type === "prompt");
      expect(visionBridge).toHaveBeenLastCalledWith({
        backendId: "pi",
        providerId: "provider-a",
        modelId: "same-model",
        text: "bridge this",
        images: imageInput,
        signal: context.signal,
        onStart: expect.any(Function)
      });
      expect(bridgedCommand).toMatchObject({ type: "prompt", images: [] });
      expect(String(bridgedCommand?.message)).toContain("[Vision Bridge image 1]");
      expect(String(bridgedCommand?.message)).toContain("Visible UI with a red error banner.");
      expect(readBlob).not.toHaveBeenCalled();

      scripted.settle();
      await flushAdapterEvents();
      await adapter.send({ text: "native image", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound);
      expect(scripted.commands.findLast((command) => command.type === "prompt")).toMatchObject({
        message: "native image",
        images: [{ type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" }]
      });
      expect(readBlob).toHaveBeenCalledOnce();

      scripted.settle();
      await flushAdapterEvents();
      await adapter.send({ text: "bridge fallback", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound);
      scripted.settle();
      await flushAdapterEvents();
      await adapter.send({ text: "bridge unavailable", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound);
      expect(events.filter((event) => event.type === "status").map((event) => event.key)).toEqual([
        "vision-bridge-recognizing",
        "vision-bridge-recognizing",
        "vision-bridge-fallback",
        "vision-bridge-recognizing",
        "vision-bridge-unavailable"
      ]);

      scripted.settle();
      await flushAdapterEvents();
      const statusCountBeforePartial = events.filter((event) => event.type === "status").length;
      const twoImages = [...imageInput, ...imageInput];
      await adapter.send({ text: "bridge partial", images: twoImages, files: [], mentions: [], disposition: "prompt" }, bound);
      expect(events.filter((event) => event.type === "status").slice(statusCountBeforePartial).map((event) => event.key))
        .toEqual(["vision-bridge-recognizing"]);
      scripted.settle();
      await flushAdapterEvents();
      await adapter.send({ text: "bridge fallback partial", images: twoImages, files: [], mentions: [], disposition: "prompt" }, bound);
      expect(events.filter((event) => event.type === "status").slice(-2).map((event) => event.key))
        .toEqual(["vision-bridge-recognizing", "vision-bridge-fallback"]);

      scripted.settle();
      await flushAdapterEvents();
      const dispatchesBeforeStatusFailure = scripted.commands.filter((command) => command.type === "prompt").length;
      const rejectingStatusContext: AdapterContext = {
        ...bound,
        emit: async (payload) => {
          if (payload.type === "status") throw new Error("status persistence unavailable");
          events.push(payload);
        }
      };
      await expect(adapter.send({
        text: "bridge fallback",
        images: imageInput,
        files: [],
        mentions: [],
        disposition: "prompt"
      }, rejectingStatusContext)).resolves.toBeUndefined();
      expect(scripted.commands.filter((command) => command.type === "prompt"))
        .toHaveLength(dispatchesBeforeStatusFailure + 1);

      scripted.settle();
      await flushAdapterEvents();
      const dispatchesBeforeFailure = scripted.commands.filter((command) => command.type === "prompt").length;
      await expect(adapter.send({ text: "bridge failure", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound))
        .rejects.toThrow("bridge failed before dispatch");
      await expect(adapter.send({ text: "bridge abort", images: imageInput, files: [], mentions: [], disposition: "prompt" }, bound))
        .rejects.toMatchObject({ name: "AbortError" });
      expect(events.filter((event) => event.type === "status").map((event) => event.key).slice(-4)).toEqual([
        "vision-bridge-recognizing",
        "vision-bridge-clear",
        "vision-bridge-recognizing",
        "vision-bridge-clear"
      ]);
      expect(scripted.commands.filter((command) => command.type === "prompt")).toHaveLength(dispatchesBeforeFailure);
      expect(readBlob).toHaveBeenCalledOnce();
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
  });

  it("never promotes a package from only one loaded leaf command", () => {
    const packageRoot = join(process.cwd(), "runtime-package");
    const promptPath = join(packageRoot, "prompts", "working.md");
    expect(isRuntimeResourceProvenLoaded({
      id: "partial-package",
      kind: "package",
      name: "Partial package",
      source: "managed",
      state: "approved",
      runtimePath: packageRoot
    }, [{
      name: "working",
      description: "Only one valid leaf",
      source: "prompt",
      inputMode: "text",
      path: promptPath,
      loaded: true
    }])).toBe(false);
  });

  it("rotates managed Agent Home without moving the stable native session store", async () => {
    const firstAgentHome = await mkdtemp(join(tmpdir(), "joko-pi-generation-one-"));
    const secondAgentHome = await mkdtemp(join(tmpdir(), "joko-pi-generation-two-"));
    const failedAgentHome = await mkdtemp(join(tmpdir(), "joko-pi-generation-failed-"));
    const sessionRoot = await mkdtemp(join(tmpdir(), "joko-pi-stable-sessions-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-generation-workspace-"));
    const resources = await mkdtemp(join(tmpdir(), "joko-pi-generation-resources-"));
    const extension = join(resources, "managed.ts");
    const skill = join(resources, "skill");
    const prompt = join(resources, "prompt.md");
    await mkdir(skill, { recursive: true });
    await Promise.all([
      // The scripted process models Pi remaining ready after a resource load
      // failure; no get_commands evidence may turn this invalid source loaded.
      writeFile(extension, "this is not valid extension syntax\n"),
      writeFile(join(skill, "SKILL.md"), "managed skill\n"),
      writeFile(prompt, "managed prompt\n")
    ]);
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const releasedGenerations: string[] = [];
    const processFactory = (spec: PiProcessSpec): PiProcessHandle => {
      specs.push(spec);
      const child = new ScriptedPiProcess(spec);
      processes.push(child);
      return child as unknown as PiProcessHandle;
    };
    const provider = {
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "test-model", contextWindow: 32768, maxTokens: 4096 }]
    };
    const adapter = createPiAdapter({
      agentHome: firstAgentHome,
      sessionRoot,
      providers: [provider],
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "bridge-one", tools: [] },
      releaseManagedGeneration: () => { releasedGenerations.push("one"); },
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory
    });
    const target: TargetDescriptor = {
      id: "target-1",
      backendId: "pi",
      displayName: "Local",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    const binding = await adapter.createSession(
      { target, providerId: "local", modelId: "test-model", effort: "medium", fastMode: false, permissionMode: "ask" },
      context
    );
    expect(binding.opaqueRef.startsWith(join(sessionRoot, "sessions"))).toBe(true);
    expect(specs[0]?.env.PI_CODING_AGENT_SESSION_DIR).toBe(join(sessionRoot, "sessions"));

    const patternedPackage = join(resources, "patterned-package");
    await mkdir(join(patternedPackage, "extensions"), { recursive: true });
    await Promise.all([
      writeFile(join(patternedPackage, "extensions", "one.ts"), "export default () => undefined;\n"),
      writeFile(join(patternedPackage, "package.json"), JSON.stringify({ pi: { extensions: ["extensions/*.ts"] } }))
    ]);
    await adapter.updateManagedGeneration({
      agentHome: failedAgentHome,
      providers: [provider],
      managedResources: { extensions: [], skills: [], prompts: [], packages: [patternedPackage], resources: [] },
      mcpBridge: { endpoint: "http://127.0.0.1:4318/internal/mcp", token: "bridge-two", tools: [] },
      releaseManagedGeneration: () => { releasedGenerations.push("two"); }
    });
    expect(processes[0]?.exitCode).toBeNull();
    expect(releasedGenerations).toEqual([]);
    expect(specs[0]?.env.JOKO_PI_MCP_TOKEN).toBe("bridge-one");
    await expect(adapter.inspectSession(binding, { ...context, binding })).resolves.toMatchObject({ streaming: false });
    await adapter.closeSession(binding, { ...context, binding });
    expect(releasedGenerations).toEqual(["one"]);
    const generationTwoContext = { ...context, generation: 2, binding };
    await adapter.resumeSession(binding, generationTwoContext);
    expect(processes[1]?.commands).toContainEqual(expect.objectContaining({
      type: "switch_session",
      sessionPath: binding.opaqueRef
    }));
    expect(valuesForArgument(specs[1]!.args, "--extension")).toHaveLength(5);
    expect(specs[1]?.env.JOKO_PI_MCP_TOKEN).toBe("bridge-two");

    await adapter.updateManagedGeneration({
      agentHome: secondAgentHome,
      providers: [provider],
      environment: { JOKO_GENERATION_MARKER: "two" },
      managedResources: {
        extensions: [extension],
        skills: [skill],
        prompts: [prompt],
        packages: [],
        resources: [{
          id: "managed-extension",
          kind: "extension",
          name: "managed",
          source: "approved",
          state: "approved",
          revision: "sha256:managed-extension",
          runtimePath: extension
        }]
      },
      releaseManagedGeneration: () => { releasedGenerations.push("three"); }
    });
    expect(processes[1]?.exitCode).toBeNull();
    expect(releasedGenerations).toEqual(["one"]);
    await expect(readFile(binding.opaqueRef, "utf8")).resolves.toContain(binding.nativeSessionId!);
    await expect(adapter.inspectSession(binding, generationTwoContext)).resolves.toMatchObject({ streaming: false });
    await adapter.closeSession(binding, generationTwoContext);
    expect(releasedGenerations).toEqual(["one", "two"]);

    const nextContext = { ...context, generation: 3, binding };
    await adapter.resumeSession(binding, nextContext);
    expect(processes[2]?.commands).toContainEqual(expect.objectContaining({
      type: "switch_session",
      sessionPath: binding.opaqueRef
    }));
    expect(String(specs[2]?.env.PI_CODING_AGENT_DIR)).toContain(join(secondAgentHome, "runtime"));
    expect(specs[2]?.env.PI_CODING_AGENT_SESSION_DIR).toBe(join(sessionRoot, "sessions"));
    expect(specs[2]?.env.JOKO_GENERATION_MARKER).toBe("two");
    expect(specs[2]?.args).toEqual(expect.arrayContaining(["--no-prompt-templates", "--offline", "--skill", "--prompt-template"]));
    expect(valuesForArgument(specs[2]!.args, "--extension")).toHaveLength(5);
    expect(valuesForArgument(specs[2]!.args, "--extension").at(-1)?.split(/[\\/]/u).at(-1)).toBe("joko-managed-bridge.ts");
    await expect(adapter.getRuntimeTools(nextContext)).rejects.toMatchObject({
      publicError: { code: "PI_RUNTIME_TOOL_CATALOG_UNAVAILABLE" }
    });
    await expect(adapter.getResources(nextContext)).resolves.toMatchObject([{
      id: "managed-extension",
      state: "approved",
      revision: "sha256:managed-extension",
      runtimeGeneration: 3
    }]);
    await adapter.dispose();
    expect(releasedGenerations).toEqual(["one", "two", "three"]);
  });

  it("keeps native OAuth only in a generation-fenced runtime Agent Home and persists refreshes after cleanup", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-auth-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-auth-workspace-"));

    const initial = { type: "oauth" as const, access: "access-old-secret", refresh: "refresh-old-secret", expires: 10_000 };
    const refreshed = { ...initial, access: "access-new-secret", refresh: "refresh-new-secret", expires: 20_000 };
    const persisted: Array<{ providerId: string; credential: unknown; expectedCatalogGeneration: number }> = [];
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      catalogGeneration: 7,
      providers: [{
        id: "local-byom",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "local-model" }]
      }],
      nativeAuthProviderIds: ["openai-codex"],
      nativeModels: [{
        providerId: "openai-codex",
        modelId: "gpt-native",
        logicalId: "gpt-shared",
        displayName: "Native GPT",
        api: "openai-responses",
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        supportsImages: true,
        defaultVisible: false,
        defaultEffort: "medium",
        declaredInputModalities: ["text", "image"],
        pricing: { source: "providerReference", currencyCode: "USD", tariffs: [{ variant: "standard", currencyCode: "USD",
          cost: { input: 1, output: 2, cacheWrite1h: 3 }, effectiveFrom: "2026-01-01", verifiedAt: "2026-01-01",
          sourceUrl: "https://example.test/pricing" }] },
        thinkingLevels: ["low", "medium", "high"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }
      }],
      loadNativeAuth: ({ providerIds, expectedCatalogGeneration }) => {
        expect(providerIds).toEqual(["openai-codex"]);
        expect(expectedCatalogGeneration).toBe(7);
        return { catalogGeneration: 7, credentials: { "openai-codex": initial } };
      },
      persistNativeAuth: async (input) => {
        persisted.push(input);
        return { catalogGeneration: 8, credentialReferenceId: "credential-native", expiresAt: refreshed.expires };
      },
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-native-auth",
      backendId: "pi",
      displayName: "OAuth",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, events);
    await expect(adapter.describe()).resolves.toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ providerId: "local-byom", modelId: "local-model" }),
        expect.objectContaining({
          providerId: "openai-codex",
          modelId: "gpt-native",
          logicalId: "gpt-shared",
          defaultVisible: false,
          defaultEffort: "medium",
          declaredInputModalities: ["text", "image"],
          pricing: { source: "providerReference", currencyCode: "USD",
            tariffs: [expect.objectContaining({ cost: { input: 1, output: 2, cacheWrite1h: 3 } })] }
        })
      ])
    });
    const binding = await adapter.createSession(
      { target, providerId: "openai-codex", modelId: "gpt-native", fastMode: false, permissionMode: "ask" },
      context
    );
    const runtimeAgentHome = String(specs[0]?.env.PI_CODING_AGENT_DIR);
    const authPath = join(runtimeAgentHome, "auth.json");
    expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({ "openai-codex": initial });
    const runtimeModels = await readFile(join(runtimeAgentHome, "models.json"), "utf8");
    expect(runtimeModels).toContain("local-byom");
    expect(runtimeModels).not.toContain("openai-codex");
    await expect(readFile(join(runtimeAgentHome, "settings.json"), "utf8")).resolves.toContain("defaultProjectTrust");
    await expect(access(join(agentHome, "auth.json"))).rejects.toBeDefined();
    if (process.platform !== "win32") {
      expect((await stat(runtimeAgentHome)).mode & 0o777).toBe(0o700);
      expect((await stat(authPath)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.stringify(specs[0])).not.toContain(initial.access);
    expect(JSON.stringify(specs[0])).not.toContain(initial.refresh);
    expect(await readFile(binding.opaqueRef, "utf8")).not.toContain(initial.access);

    await writeFile(authPath, `${JSON.stringify({ "openai-codex": refreshed })}\n`, { mode: 0o600 });
    await adapter.closeSession(binding, { ...context, binding });
    expect(persisted).toEqual([{
      providerId: "openai-codex",
      credential: refreshed,
      expectedCatalogGeneration: 7
    }]);
    await expect(access(dirname(runtimeAgentHome))).rejects.toBeDefined();
    expect(JSON.stringify(events)).not.toContain(initial.access);
    expect(JSON.stringify(events)).not.toContain(initial.refresh);
    expect(JSON.stringify(events)).not.toContain(refreshed.access);
    expect(JSON.stringify(events)).not.toContain(refreshed.refresh);
    await adapter.dispose();
  });

  it("revokes only credential-bearing Provider runtimes and resumes from a fresh authenticated generation", async () => {
    const firstHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-revoke-one-"));
    const secondHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-revoke-two-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-auth-revoke-workspace-"));
    const localProvider = {
      id: "local-byom",
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "local-model" }]
    };
    const nativeModel: ProviderModel = {
      providerId: "native-oauth", modelId: "native-model", displayName: "Native",
      api: "openai-responses", contextWindow: 100_000, maxOutputTokens: 16_000,
      supportsImages: true, supportsFastMode: false, thinkingLevels: ["medium"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
    };
    const oldCredential = { type: "oauth" as const, access: "old-access-secret", refresh: "old-refresh-secret", expires: 10_000 };
    const newCredential = { type: "oauth" as const, access: "new-access-secret", refresh: "new-refresh-secret", expires: 20_000 };
    const refreshedDuringLogout = {
      type: "oauth" as const,
      access: "must-not-persist-access",
      refresh: "must-not-persist-refresh",
      expires: 15_000
    };
    const persistNativeAuth = vi.fn(async () => ({
      catalogGeneration: 2,
      credentialReferenceId: "must-not-be-created",
      expiresAt: refreshedDuringLogout.expires
    }));
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const processFactory = (spec: PiProcessSpec): PiProcessHandle => {
      specs.push(spec);
      const process = new ScriptedPiProcess(spec);
      processes.push(process);
      return process as unknown as PiProcessHandle;
    };
    const load = (catalogGeneration: number, credential: typeof oldCredential) =>
      ({ providerIds, expectedCatalogGeneration }: { readonly providerIds: readonly string[]; readonly expectedCatalogGeneration: number }) => {
        expect(expectedCatalogGeneration).toBe(catalogGeneration);
        const credentials: Record<string, typeof oldCredential> = {};
        if (providerIds.includes("native-oauth")) credentials["native-oauth"] = credential;
        return {
          catalogGeneration,
          credentials
        };
      };
    const adapter = createPiAdapter({
      agentHome: firstHome,
      sessionRoot: firstHome,
      catalogGeneration: 1,
      providers: [localProvider],
      nativeAuthProviderIds: ["native-oauth"],
      nativeAuthenticatedProviderIds: ["native-oauth"],
      nativeModels: [nativeModel],
      loadNativeAuth: load(1, oldCredential),
      persistNativeAuth,
      versionProbe: async () => "pi 99.99.99-auth-revoke-test",
      processFactory
    });
    const target: TargetDescriptor = {
      id: "target-auth-revoke", backendId: "pi", displayName: "Auth revoke",
      workspaceRoot: workspace, managed: true, trusted: false
    };
    const nativeContext = { ...makeContext(target, []), sessionId: "native-auth-runtime" };
    const managedContext = { ...makeContext(target, []), sessionId: "managed-route-runtime" };
    const nativeDefaultContext = { ...makeContext(target, []), sessionId: "native-default-runtime" };
    const nativeBinding = await adapter.createSession({
      target, providerId: "native-oauth", modelId: "native-model", fastMode: false, permissionMode: "ask"
    }, nativeContext);
    const managedBinding = await adapter.createSession({
      target, providerId: "local-byom", modelId: "local-model", fastMode: false, permissionMode: "ask"
    }, managedContext);
    const nativeDefaultBinding = await adapter.createSession({
      target, fastMode: false, permissionMode: "ask"
    }, nativeDefaultContext);
    const nativeHome = String(specs[0]!.env.PI_CODING_AGENT_DIR);
    const managedHome = String(specs[1]!.env.PI_CODING_AGENT_DIR);
    const nativeDefaultHome = String(specs[2]!.env.PI_CODING_AGENT_DIR);
    expect(JSON.parse(await readFile(join(nativeHome, "auth.json"), "utf8"))).toEqual({ "native-oauth": oldCredential });
    expect(JSON.parse(await readFile(join(managedHome, "auth.json"), "utf8"))).toEqual({});
    expect(JSON.parse(await readFile(join(nativeDefaultHome, "auth.json"), "utf8"))).toEqual({ "native-oauth": oldCredential });
    await writeFile(join(nativeHome, "auth.json"), `${JSON.stringify({ "native-oauth": refreshedDuringLogout })}\n`, { mode: 0o600 });

    const staleAuthenticationEvidence = adapter.beginProviderAuthenticationReconciliation("native-oauth");
    await adapter.revokeProviderAuthentication("native-oauth");

    expect(processes[0]!.exitCode).not.toBeNull();
    expect(persistNativeAuth).not.toHaveBeenCalled();
    expect(processes[1]!.exitCode).toBeNull();
    expect(processes[2]!.exitCode).not.toBeNull();
    await expect(access(dirname(nativeHome))).rejects.toBeDefined();
    await expect(access(dirname(nativeDefaultHome))).rejects.toBeDefined();
    await expect(adapter.getState({ ...managedContext, binding: managedBinding })).resolves.toBeDefined();
    await expect(adapter.resumeSession(nativeBinding, { ...nativeContext, binding: nativeBinding }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    await expect(adapter.resumeSession(nativeDefaultBinding, {
      ...nativeDefaultContext,
      binding: nativeDefaultBinding
    })).rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    await expect(adapter.createSession({
      target, fastMode: false, permissionMode: "ask"
    }, { ...makeContext(target, []), sessionId: "native-default-after-revoke" }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    expect(processes).toHaveLength(3);

    const freshAuthenticationEvidence = adapter.beginProviderAuthenticationReconciliation("native-oauth");
    await adapter.updateManagedGeneration({
      agentHome: secondHome,
      providers: [localProvider],
      catalogGeneration: 2,
      nativeAuthProviderIds: ["native-oauth"],
      nativeAuthenticatedProviderIds: ["native-oauth"],
      nativeModels: [nativeModel],
      loadNativeAuth: load(2, newCredential)
    });
    expect(adapter.reconcileProviderAuthentication("native-oauth", staleAuthenticationEvidence)).toBe(false);
    await expect(adapter.resumeSession(nativeBinding, { ...nativeContext, binding: nativeBinding }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    expect(adapter.reconcileProviderAuthentication("native-oauth", freshAuthenticationEvidence)).toBe(true);
    await adapter.resumeSession(nativeBinding, { ...nativeContext, binding: nativeBinding });
    const replacementHome = String(specs[3]!.env.PI_CODING_AGENT_DIR);
    expect(replacementHome).toContain(secondHome);
    expect(JSON.parse(await readFile(join(replacementHome, "auth.json"), "utf8"))).toEqual({ "native-oauth": newCredential });
    expect(await readFile(join(replacementHome, "auth.json"), "utf8")).not.toContain(oldCredential.access);
    expect(processes[1]!.exitCode).toBeNull();
    await adapter.dispose();
  });

  it("retires managed credential routes, keeps keyless siblings secret-free, and requires a credentialed new generation", async () => {
    const firstHome = await mkdtemp(join(tmpdir(), "joko-pi-managed-auth-revoke-one-"));
    const missingHome = await mkdtemp(join(tmpdir(), "joko-pi-managed-auth-revoke-missing-"));
    const restoredHome = await mkdtemp(join(tmpdir(), "joko-pi-managed-auth-revoke-restored-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-managed-auth-revoke-workspace-"));
    const managedProvider = {
      id: "managed-secret",
      baseUrl: "https://managed.example.invalid/v1",
      api: "openai-completions" as const,
      apiKeyEnv: "MANAGED_SECRET_KEY",
      headers: { "x-managed-auth": { env: "MANAGED_HEADER_SECRET" } },
      modelOverrides: {
        "managed-model": { headers: { "x-model-auth": "$MANAGED_MODEL_SECRET" } }
      },
      models: [{ id: "managed-model" }]
    };
    const keylessProvider = {
      id: "local-keyless",
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "local-model" }]
    };
    const providers = [managedProvider, keylessProvider];
    const credentials = {
      MANAGED_SECRET_KEY: "managed-api-secret",
      MANAGED_HEADER_SECRET: "managed-header-secret",
      MANAGED_MODEL_SECRET: "managed-model-secret"
    };
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const processFactory = (spec: PiProcessSpec): PiProcessHandle => {
      specs.push(spec);
      const process = new ScriptedPiProcess(spec);
      processes.push(process);
      return process as unknown as PiProcessHandle;
    };
    const adapter = createPiAdapter({
      agentHome: firstHome,
      sessionRoot: firstHome,
      providers,
      environment: credentials,
      versionProbe: async () => "pi 99.99.99-managed-auth-revoke-test",
      processFactory
    });
    const target: TargetDescriptor = {
      id: "target-managed-auth-revoke", backendId: "pi", displayName: "Managed auth revoke",
      workspaceRoot: workspace, managed: true, trusted: false
    };
    const managedContext = { ...makeContext(target, []), sessionId: "managed-secret-runtime" };
    const keylessContext = { ...makeContext(target, []), sessionId: "managed-keyless-runtime" };
    const unresolvedContext = { ...makeContext(target, []), sessionId: "managed-unresolved-runtime" };
    const managedBinding = await adapter.createSession({
      target, providerId: "managed-secret", modelId: "managed-model", fastMode: false, permissionMode: "ask"
    }, managedContext);
    const keylessBinding = await adapter.createSession({
      target, providerId: "local-keyless", modelId: "local-model", fastMode: false, permissionMode: "ask"
    }, keylessContext);
    await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, unresolvedContext);

    expect(specs[0]!.env.MANAGED_SECRET_KEY).toBe(credentials.MANAGED_SECRET_KEY);
    expect(specs[0]!.env.MANAGED_HEADER_SECRET).toBe(credentials.MANAGED_HEADER_SECRET);
    expect(specs[0]!.env.MANAGED_MODEL_SECRET).toBe(credentials.MANAGED_MODEL_SECRET);
    expect(specs[1]!.env.MANAGED_SECRET_KEY).toBeUndefined();
    expect(specs[1]!.env.MANAGED_HEADER_SECRET).toBeUndefined();
    expect(specs[1]!.env.MANAGED_MODEL_SECRET).toBeUndefined();
    expect(specs[2]!.env.MANAGED_SECRET_KEY).toBe(credentials.MANAGED_SECRET_KEY);
    expect(specs[2]!.env.MANAGED_HEADER_SECRET).toBe(credentials.MANAGED_HEADER_SECRET);
    expect(specs[2]!.env.MANAGED_MODEL_SECRET).toBe(credentials.MANAGED_MODEL_SECRET);
    await adapter.revokeProviderAuthentication("local-keyless");
    expect(processes[1]!.exitCode).toBeNull();

    await adapter.revokeProviderAuthentication("managed-secret");

    expect(processes[0]!.exitCode).not.toBeNull();
    expect(processes[1]!.exitCode).toBeNull();
    expect(processes[2]!.exitCode).not.toBeNull();
    await expect(adapter.getState({ ...keylessContext, binding: keylessBinding })).resolves.toBeDefined();
    await expect(adapter.resumeSession(managedBinding, { ...managedContext, binding: managedBinding }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });

    const detachedTaskId = "revoked-provider-child:1";
    await writeDurableSubagentControlFixture(
      firstHome,
      keylessContext.sessionId,
      keylessContext.generation,
      detachedTaskId,
      "running",
      { provider: "managed-secret", model: "managed-model", effort: "medium" }
    );
    await expect(adapter.controlSubagent({
      runId: detachedTaskId,
      action: "steer",
      message: "must remain fenced"
    }, { ...keylessContext, binding: keylessBinding })).rejects.toMatchObject({
      publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" }
    });
    await expect(adapter.controlSubagent({
      runId: detachedTaskId,
      action: "follow_up",
      message: "must remain fenced"
    }, { ...keylessContext, binding: keylessBinding })).rejects.toMatchObject({
      publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" }
    });
    await expect(adapter.controlSubagent({
      runId: detachedTaskId,
      action: "stop"
    }, { ...keylessContext, binding: keylessBinding })).resolves.toBeUndefined();

    await adapter.updateManagedGeneration({
      agentHome: missingHome,
      providers,
      environment: {
        MANAGED_SECRET_KEY: credentials.MANAGED_SECRET_KEY,
        MANAGED_HEADER_SECRET: credentials.MANAGED_HEADER_SECRET
      }
    });
    await expect(adapter.resumeSession(managedBinding, { ...managedContext, binding: managedBinding }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });

    const authenticationEvidence = adapter.beginProviderAuthenticationReconciliation("managed-secret");
    await adapter.updateManagedGeneration({
      agentHome: restoredHome,
      providers,
      environment: credentials
    });
    await expect(adapter.resumeSession(managedBinding, { ...managedContext, binding: managedBinding }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    expect(adapter.reconcileProviderAuthentication("managed-secret", authenticationEvidence)).toBe(true);
    await adapter.resumeSession(managedBinding, { ...managedContext, binding: managedBinding });
    expect(specs[3]!.env.MANAGED_SECRET_KEY).toBe(credentials.MANAGED_SECRET_KEY);
    expect(specs[3]!.env.MANAGED_HEADER_SECRET).toBe(credentials.MANAGED_HEADER_SECRET);
    expect(specs[3]!.env.MANAGED_MODEL_SECRET).toBe(credentials.MANAGED_MODEL_SECRET);
    expect(String(specs[3]!.env.PI_CODING_AGENT_DIR)).toContain(restoredHome);
    expect(processes[1]!.exitCode).toBeNull();
    await adapter.dispose();
  });

  it("keeps a revoked route fenced across an in-flight or unrelated managed-generation publication", async () => {
    const firstHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-epoch-one-"));
    const staleHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-epoch-stale-"));
    const unrelatedHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-epoch-unrelated-"));
    const freshHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-epoch-fresh-"));
    const provider = {
      id: "managed-auth",
      baseUrl: "https://managed.example.invalid/v1",
      api: "openai-completions" as const,
      apiKeyEnv: "MANAGED_AUTH_KEY",
      models: [{ id: "managed-model" }]
    };
    const generation = (agentHome: string) => ({
      agentHome,
      providers: [provider],
      environment: { MANAGED_AUTH_KEY: "credential-is-not-auth-evidence" }
    });
    let routerFenceToken: symbol | undefined;
    let issuedRouterFenceToken: symbol | undefined;
    let releaseRouterSettlement!: () => void;
    const routerSettlement = new Promise<void>((resolve) => { releaseRouterSettlement = resolve; });
    const fenceManagedSubagentProviderAuthentication = vi.fn(() => {
      routerFenceToken = Symbol("managed-subagent-provider-route");
      issuedRouterFenceToken = routerFenceToken;
      return { routeToken: routerFenceToken, settlement: routerSettlement };
    });
    const reconcileManagedSubagentProviderAuthentication = vi.fn((
      providerId: string,
      routeToken: unknown
    ) => {
      if (providerId !== "managed-auth" || routeToken !== routerFenceToken) return false;
      routerFenceToken = undefined;
      return true;
    });
    const adapter = createPiAdapter({
      agentHome: firstHome,
      sessionRoot: firstHome,
      providers: [provider],
      environment: { MANAGED_AUTH_KEY: "credential-is-not-auth-evidence" },
      fenceManagedSubagentProviderAuthentication,
      reconcileManagedSubagentProviderAuthentication,
      versionProbe: async () => "pi 99.99.99-auth-epoch-test"
    });

    const stalePublication = adapter.updateManagedGeneration(generation(staleHome));
    const retirement = adapter.revokeProviderAuthentication("managed-auth");
    // The update has synchronously reserved its start sequence, but its first
    // filesystem await has not published. Evidence captured after revocation
    // must reject that late stale publication.
    const staleEvidence = adapter.beginProviderAuthenticationReconciliation("managed-auth");
    await stalePublication;
    releaseRouterSettlement();
    await retirement;

    expect(adapter.reconcileProviderAuthentication("managed-auth", staleEvidence)).toBe(false);
    expect(reconcileManagedSubagentProviderAuthentication).not.toHaveBeenCalled();
    const noPublicationEvidence = adapter.beginProviderAuthenticationReconciliation("managed-auth");
    expect(adapter.reconcileProviderAuthentication("managed-auth", noPublicationEvidence)).toBe(false);

    await adapter.updateManagedGeneration(generation(unrelatedHome));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-auth-epoch-workspace-"));
    const target: TargetDescriptor = {
      id: "target-auth-epoch", backendId: "pi", displayName: "Auth epoch",
      workspaceRoot: workspace, managed: true, trusted: false
    };
    await expect(adapter.createSession({
      target, providerId: "managed-auth", modelId: "managed-model", fastMode: false, permissionMode: "ask"
    }, makeContext(target, []))).rejects.toMatchObject({
      publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" }
    });

    const freshEvidence = adapter.beginProviderAuthenticationReconciliation("managed-auth");
    await adapter.updateManagedGeneration(generation(freshHome));
    expect(adapter.reconcileProviderAuthentication("managed-auth", freshEvidence)).toBe(true);
    expect(fenceManagedSubagentProviderAuthentication).toHaveBeenCalledExactlyOnceWith("managed-auth");
    expect(reconcileManagedSubagentProviderAuthentication).toHaveBeenCalledExactlyOnceWith(
      "managed-auth",
      issuedRouterFenceToken
    );
    await adapter.dispose();
  });

  it("retires an old credentialed generation and its dead child after the current generation removes the Provider", async () => {
    const firstHome = await mkdtemp(join(tmpdir(), "joko-pi-old-auth-owner-one-"));
    const secondHome = await mkdtemp(join(tmpdir(), "joko-pi-old-auth-owner-two-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-old-auth-owner-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome: firstHome,
      sessionRoot: firstHome,
      providers: [{
        id: "retired-auth",
        baseUrl: "https://retired.example.invalid/v1",
        api: "openai-completions",
        apiKeyEnv: "RETIRED_AUTH_KEY",
        models: [{ id: "retired-model" }]
      }],
      environment: { RETIRED_AUTH_KEY: "retired-secret" },
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-old-auth-owner",
      backendId: "pi",
      displayName: "Old auth owner",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const oldContext = { ...makeContext(target, []), sessionId: "old-auth-owner" };
    await adapter.createSession({
      target,
      providerId: "retired-auth",
      modelId: "retired-model",
      fastMode: false,
      permissionMode: "ask"
    }, oldContext);
    const runDirectory = await writeDurableSubagentControlFixture(
      firstHome,
      oldContext.sessionId,
      oldContext.generation,
      "old-auth-child:1",
      "running",
      { provider: "retired-auth", model: "retired-model", effort: "off" }
    );
    const deadPid = 999_999_999;
    for (const name of ["owner.json", "status.json", "runner.claim.json"] as const) {
      const path = join(runDirectory, name);
      const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      value["runnerPid"] = deadPid;
      if (name === "status.json") value["heartbeatAt"] = Date.now() - 60_000;
      await writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    }
    const config = JSON.parse(await readFile(join(runDirectory, "config.json"), "utf8")) as Record<string, unknown>;
    const nativeSessionPath = join(String(config["childSessionDir"]), `${String(config["nativeSessionId"])}.jsonl`);
    await writeFile(nativeSessionPath, `${JSON.stringify({ token: "retired-child-secret" })}\n`, { mode: 0o600 });

    await adapter.updateManagedGeneration({
      agentHome: secondHome,
      providers: [{
        id: "current-keyless",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "current-model" }]
      }],
      environment: {}
    });
    const siblingContext = { ...makeContext(target, []), sessionId: "current-keyless-owner" };
    await adapter.createSession({
      target,
      providerId: "current-keyless",
      modelId: "current-model",
      fastMode: false,
      permissionMode: "ask"
    }, siblingContext);

    await adapter.revokeProviderAuthentication("retired-auth");

    expect(processes[0]!.exitCode).not.toBeNull();
    expect(processes[1]!.exitCode).toBeNull();
    await expect(readFile(nativeSessionPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(runDirectory, "status.json"), "utf8")).resolves.toContain('"state":"failed"');
    await adapter.dispose();
  });

  it("fails Provider revocation closed when remote durable child retirement cannot be proven", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-remote-auth-revoke-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-remote-auth-revoke-workspace-"));
    const revision = createHash("sha256").update("remote auth revoke empty revision").digest("hex");
    let rejectScans = false;
    const scan = vi.fn(async () => {
      if (rejectScans) throw new Error("remote durable retirement unavailable");
      return { revision, unchanged: false, retryAfterMs: 500, runs: [] };
    });
    const store: PiManagedDurableStore = {
      scan,
      readTail: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      writeControl: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      writeRuntimeControl: vi.fn(async () => { throw new Error("No remote run exists in this fixture."); }),
      stopAndRemoveSession: vi.fn(async () => ({
        terminalRunIds: [],
        removed: true as const,
        deletionReceipt: createHash("sha256").update("remote auth revoke deletion").digest("hex")
      })),
      finalizeDeletion: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined)
    };
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "remote-secret",
        baseUrl: "https://remote.example.invalid/v1",
        api: "openai-completions",
        apiKeyEnv: "REMOTE_SECRET_KEY",
        models: [{ id: "remote-model" }]
      }, {
        id: "remote-keyless",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "local-model" }]
      }],
      environment: { REMOTE_SECRET_KEY: "remote-secret-value" },
      validateRemoteWorkspace: async () => undefined,
      managedDurableStoreRegistry: { storeFor: async () => store },
      versionProbe: async () => "pi 99.99.99-remote-auth-revoke-test",
      processFactory: (spec) => {
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-remote-auth-revoke",
      backendId: "pi",
      displayName: "Remote auth revoke",
      workspaceRoot: workspace,
      managed: true,
      trusted: false,
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "target-remote-auth-revoke",
        hostId: "fixture-host",
        workspaceRoot: "/workspace"
      }
    };
    const credentialedContext = { ...makeContext(target, []), sessionId: "remote-credentialed-runtime" };
    await adapter.createSession({
      target,
      providerId: "remote-secret",
      modelId: "remote-model",
      fastMode: false,
      permissionMode: "ask"
    }, credentialedContext);
    rejectScans = true;
    scan.mockClear();

    await expect(adapter.revokeProviderAuthentication("remote-secret"))
      .rejects.toMatchObject({ publicError: { code: "PI_AUTH_CHILD_RETIREMENT_UNKNOWN" } });

    expect(scan).toHaveBeenCalled();
    expect(processes[0]!.exitCode).toBeNull();
    await expect(adapter.createSession({
      target,
      providerId: "remote-secret",
      modelId: "remote-model",
      fastMode: false,
      permissionMode: "ask"
    }, { ...makeContext(target, []), sessionId: "remote-revoked-new-runtime" }))
      .rejects.toMatchObject({ publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" } });
    await expect(adapter.createSession({
      target,
      providerId: "remote-keyless",
      modelId: "local-model",
      fastMode: false,
      permissionMode: "ask"
    }, { ...makeContext(target, []), sessionId: "remote-keyless-new-runtime" }))
      .resolves.toBeDefined();
    expect(processes).toHaveLength(2);
    await adapter.dispose();
  });

  it("retains an unresolved remote durable owner when startup cannot recover its store", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-remote-auth-owner-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-remote-auth-owner-workspace-"));
    const storeFor = vi.fn(async () => undefined);
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "remote-secret",
        baseUrl: "https://remote.example.invalid/v1",
        api: "openai-completions",
        apiKeyEnv: "REMOTE_SECRET_KEY",
        models: [{ id: "remote-model" }]
      }],
      environment: { REMOTE_SECRET_KEY: "remote-secret-value" },
      validateRemoteWorkspace: async () => undefined,
      managedDurableStoreRegistry: { storeFor }
    });
    const target: TargetDescriptor = {
      id: "target-remote-auth-owner",
      backendId: "pi",
      displayName: "Remote auth owner",
      workspaceRoot: workspace,
      managed: true,
      trusted: false,
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "target-remote-auth-owner",
        hostId: "fixture-host",
        workspaceRoot: "/workspace"
      }
    };
    const context = {
      ...makeContext(target, []),
      binding: { opaqueRef: join(agentHome, "remote-native-session.jsonl"), generation: 1 }
    };

    await expect(adapter.observeDetachedSubagents(context)).rejects.toMatchObject({
      publicError: { code: "PI_REMOTE_SUBAGENT_STORE_UNAVAILABLE" }
    });
    await expect(adapter.revokeProviderAuthentication("remote-secret")).rejects.toMatchObject({
      publicError: { code: "PI_AUTH_CHILD_RETIREMENT_UNKNOWN" }
    });
    await expect(adapter.createSession({
      target,
      providerId: "remote-secret",
      modelId: "remote-model",
      fastMode: false,
      permissionMode: "ask"
    }, { ...makeContext(target, []), sessionId: "fenced-after-unresolved-owner" })).rejects.toMatchObject({
      publicError: { code: "PI_PROVIDER_AUTHENTICATION_REVOKED" }
    });
    expect(storeFor).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it("rescans an in-flight credential-bearing startup before Provider revocation completes", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-auth-revoke-race-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-auth-revoke-race-workspace-"));
    let releaseSpawn!: (process: PiProcessHandle) => void;
    let markSpawnEntered!: () => void;
    const spawnEntered = new Promise<void>((resolvePromise) => { markSpawnEntered = resolvePromise; });
    const spawned = new Promise<PiProcessHandle>((resolvePromise) => { releaseSpawn = resolvePromise; });
    let process: ScriptedPiProcess | undefined;
    let capturedSpec: PiProcessSpec | undefined;
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      catalogGeneration: 1,
      nativeAuthProviderIds: ["native-oauth"],
      nativeAuthenticatedProviderIds: ["native-oauth"],
      nativeModels: [{
        providerId: "native-oauth", modelId: "native-model", displayName: "Native",
        api: "openai-responses", contextWindow: 100_000, maxOutputTokens: 16_000,
        supportsImages: true, thinkingLevels: [], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
      }],
      loadNativeAuth: () => ({
        catalogGeneration: 1,
        credentials: { "native-oauth": { type: "oauth", access: "race-access-secret", refresh: "race-refresh-secret", expires: 10_000 } }
      }),
      versionProbe: async () => "pi 99.99.99-auth-revoke-race-test",
      processFactory: async (spec) => {
        capturedSpec = spec;
        markSpawnEntered();
        return spawned;
      }
    });
    const target: TargetDescriptor = {
      id: "target-auth-revoke-race", backendId: "pi", displayName: "Auth revoke race",
      workspaceRoot: workspace, managed: true, trusted: false
    };
    const context = makeContext(target, []);
    const creating = adapter.createSession({
      target, providerId: "native-oauth", modelId: "native-model", fastMode: false, permissionMode: "ask"
    }, context);
    await spawnEntered;
    const revoking = adapter.revokeProviderAuthentication("native-oauth");
    let revokeSettled = false;
    void revoking.finally(() => { revokeSettled = true; });
    await Promise.resolve();
    expect(revokeSettled).toBe(false);

    process = new ScriptedPiProcess(capturedSpec!);
    releaseSpawn(process as unknown as PiProcessHandle);
    await Promise.allSettled([creating]);
    await revoking;

    expect(process.exitCode).not.toBeNull();
    await expect(adapter.getState(context)).rejects.toMatchObject({ publicError: { code: "PI_RUNTIME_NOT_ACTIVE" } });
    await adapter.dispose();
  });

  it("probes a hot replacement generation without recovering sibling runtimes owned by the current Adapter", async () => {
    const sessionRoot = await mkdtemp(join(tmpdir(), "joko-pi-hot-replacement-root-"));
    const generationsRoot = join(sessionRoot, "generations");
    const currentRuntime = join(generationsRoot, "current", "runtime", "owned-live-runtime");
    const candidateHome = join(generationsRoot, "candidate");
    await mkdir(currentRuntime, { recursive: true });
    await writeFile(join(currentRuntime, "current-owner-marker"), "owned by current Adapter");

    const candidate = createPiAdapter({
      agentHome: candidateHome,
      sessionRoot,
      managedGenerationsRoot: generationsRoot,
      recoverManagedGenerationsOnInitialize: false,
      externalSessionRoots: [],
      versionProbe: async () => "pi 99.99.99-hot-replacement-test"
    });

    await expect(candidate.describe()).resolves.toMatchObject({
      id: "pi",
      health: expect.not.stringMatching(/^unavailable$/u)
    });
    await expect(readFile(join(currentRuntime, "current-owner-marker"), "utf8"))
      .resolves.toBe("owned by current Adapter");
    await candidate.dispose();
    await rm(sessionRoot, { recursive: true, force: true });
  });

  it("identity-checks a recorded managed process before startup cleanup and fails closed when exit is unconfirmed", async () => {
    const createStaleGeneration = async (outcome: "terminated" | "unconfirmed") => {
      const agentHome = await mkdtemp(join(tmpdir(), `joko-pi-stale-process-${outcome}-`));
      const staleDirectory = join(agentHome, "runtime", "stale-runtime");
      await mkdir(staleDirectory, { recursive: true });
      await writeFile(join(staleDirectory, "runtime-owner.json"), JSON.stringify({
        format: 1,
        spawnIdentity: "a".repeat(64),
        sessionKey: "b".repeat(24),
        productGeneration: 4,
        state: "running",
        pid: 4242,
        processIdentity: "c".repeat(64)
      }));
      const terminations: unknown[][] = [];
      const adapter = createPiAdapter({
        agentHome,
        sessionRoot: agentHome,
        providers: [],
        versionProbe: async () => "pi 99.99.99-latest-test",
        processFactory: () => { throw new Error("not started"); },
        processSupervisor: {
          capture: async () => "c".repeat(64),
          captureSync: () => "c".repeat(64),
          terminate: async (...args) => {
            terminations.push(args);
            return outcome;
          }
        }
      });
      return { adapter, agentHome, staleDirectory, terminations };
    };

    const missingOwnerHome = await mkdtemp(join(tmpdir(), "joko-pi-stale-process-missing-owner-"));
    const missingOwnerDirectory = join(missingOwnerHome, "runtime", "unowned-runtime");
    await mkdir(missingOwnerDirectory, { recursive: true });
    const missingOwner = createPiAdapter({
      agentHome: missingOwnerHome,
      sessionRoot: missingOwnerHome,
      providers: [],
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory: () => { throw new Error("not started"); }
    });
    await expect(missingOwner.describe()).rejects.toMatchObject({
      publicError: { code: "PI_STALE_RUNTIME_IDENTITY_MISSING", stateMayHaveChanged: true }
    });
    await expect(access(missingOwnerDirectory)).resolves.toBeUndefined();
    await missingOwner.dispose();

    const recovered = await createStaleGeneration("terminated");
    await expect(recovered.adapter.describe()).resolves.toMatchObject({ id: "pi" });
    expect(recovered.terminations).toEqual([[4242, "c".repeat(64), 5_000]]);
    expect(await readdir(join(recovered.agentHome, "runtime"))).toEqual([]);
    await recovered.adapter.dispose();

    const fenced = await createStaleGeneration("unconfirmed");
    await expect(fenced.adapter.describe()).rejects.toMatchObject({
      publicError: { code: "PI_STALE_PROCESS_EXIT_UNCONFIRMED", stateMayHaveChanged: true }
    });
    await expect(access(fenced.staleDirectory)).resolves.toBeUndefined();
    await fenced.adapter.dispose();
  });

  it("projects only registered local runtime trees and requires the complete public spawn fence to terminate", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-runtime-process-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-runtime-process-workspace-"));
    const privateIdentity = "d".repeat(64);
    const inspect = vi.fn(async (roots: readonly { readonly pid: number; readonly expectedIdentity: string }[]) => {
      if (roots.length === 0) return [];
      expect(roots).toEqual([{ pid: 100, expectedIdentity: privateIdentity }]);
      return [{ pid: 100, cpuPercent: 8.5, memoryKb: 4096, processCount: 3 }];
    });
    const terminate = vi.fn(async () => "terminated" as const);
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-latest-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => new ScriptedPiProcess(spec) as unknown as PiProcessHandle,
      processSupervisor: {
        capture: async () => privateIdentity,
        captureSync: () => privateIdentity,
        inspect,
        terminate
      }
    });
    const target: TargetDescriptor = {
      id: "target-runtime-process",
      backendId: "pi",
      displayName: "Runtime process",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    const binding = await adapter.createSession(
      { target, fastMode: false, permissionMode: "ask" },
      context
    );

    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("runtime.process_usage")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("runtime.process_terminate")).toMatchObject({ supported: true });
    const sampled = await adapter.getRuntimeProcessUsage();
    expect(sampled.processes).toEqual([expect.objectContaining({
      sessionId: "session-1",
      generation: 1,
      pid: 100,
      cpuPercent: 8.5,
      memoryKb: 4096,
      processCount: 3,
      terminable: true
    })]);
    const processInstanceId = sampled.processes[0]?.processInstanceId;
    expect(processInstanceId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(JSON.stringify(sampled)).not.toContain(privateIdentity);

    await expect(adapter.terminateRuntimeProcess({
      sessionId: "session-1",
      generation: 1,
      pid: 100,
      processInstanceId: randomUUID()
    })).rejects.toMatchObject({ publicError: { code: "PI_RUNTIME_PROCESS_FENCE_MISMATCH" } });
    expect(terminate).not.toHaveBeenCalled();

    await adapter.terminateRuntimeProcess({
      sessionId: "session-1",
      generation: 1,
      pid: 100,
      processInstanceId: processInstanceId!
    });
    expect(terminate).toHaveBeenCalledWith(100, privateIdentity, 5_000);
    await expect(adapter.getState({ ...context, binding })).rejects.toMatchObject({
      publicError: { code: "PI_RUNTIME_NOT_ACTIVE" }
    });
    await expect(adapter.getRuntimeProcessUsage()).resolves.toMatchObject({ processes: [] });
    await adapter.dispose();
  });

  it("injects native ambient API-key auth into the selected native Provider generation without leaking it", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-ambient-auth-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-ambient-workspace-"));
    const credential = {
      type: "api_key" as const,
      env: {
        AWS_PROFILE: "private-engineering-profile",
        AWS_REGION: "us-west-2"
      }
    };
    const specs: PiProcessSpec[] = [];
    const events: EventPayload[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      catalogGeneration: 11,
      nativeAuthProviderIds: ["amazon-bedrock"],
      nativeAuthenticatedProviderIds: ["amazon-bedrock"],
      nativeModels: [{
        providerId: "amazon-bedrock",
        modelId: "native-bedrock-model",
        displayName: "Native Bedrock Model",
        api: "bedrock-converse-stream",
        contextWindow: 128_000,
        maxOutputTokens: 16_000,
        supportsImages: true,
        thinkingLevels: ["low", "medium", "high"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }
      }],
      loadNativeAuth: ({ providerIds, expectedCatalogGeneration }) => {
        expect(providerIds).toEqual(["amazon-bedrock"]);
        expect(expectedCatalogGeneration).toBe(11);
        return { catalogGeneration: 11, credentials: { "amazon-bedrock": credential } };
      },
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-native-ambient-auth",
      backendId: "pi",
      displayName: "Ambient auth",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, events);

    await expect(adapter.describe()).resolves.toMatchObject({
      authenticationState: "authenticated",
      models: expect.arrayContaining([
        expect.objectContaining({ providerId: "amazon-bedrock", modelId: "native-bedrock-model" })
      ])
    });
    const binding = await adapter.createSession({
      target,
      providerId: "amazon-bedrock",
      modelId: "native-bedrock-model",
      fastMode: false,
      permissionMode: "ask"
    }, context);
    const runtimeAgentHome = String(specs[0]?.env.PI_CODING_AGENT_DIR);
    expect(argument(specs[0]!.args, "--provider")).toBe("amazon-bedrock");
    expect(argument(specs[0]!.args, "--model")).toBe("native-bedrock-model");
    expect(JSON.parse(await readFile(join(runtimeAgentHome, "auth.json"), "utf8"))).toEqual({
      "amazon-bedrock": credential
    });
    expect(await readFile(join(runtimeAgentHome, "models.json"), "utf8")).not.toContain("amazon-bedrock");
    expect(JSON.stringify(specs[0])).not.toContain("private-engineering-profile");
    expect(await readFile(binding.opaqueRef, "utf8")).not.toContain("private-engineering-profile");

    await adapter.closeSession(binding, { ...context, binding });
    expect(JSON.stringify(events)).not.toContain("private-engineering-profile");
    await expect(access(dirname(runtimeAgentHome))).rejects.toBeDefined();
    await adapter.dispose();
  });

  it("rejects stale native auth loads and CAS persistence without leaving runtime credentials", async () => {
    const create = async (persistThrows: boolean) => {
      const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-auth-fence-"));
      const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-auth-fence-workspace-"));
      const specs: PiProcessSpec[] = [];
      const initial = { type: "oauth" as const, access: "vault-token-old", refresh: "vault-refresh-old", expires: 10_000 };
      const adapter = createPiAdapter({
        agentHome,
        sessionRoot: agentHome,
        catalogGeneration: 3,
        providers: [{ id: "oauth-provider", api: "openai-responses", models: [{ id: "test-model" }] }],
        nativeAuthProviderIds: ["oauth-provider"],
        loadNativeAuth: () => ({
          catalogGeneration: persistThrows ? 3 : 4,
          credentials: { "oauth-provider": initial }
        }),
        persistNativeAuth: async () => {
          throw new Error("catalog generation changed");
        },
        versionProbe: async () => "pi 99.99.99-latest-test",
        processFactory: (spec) => {
          specs.push(spec);
          return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
        }
      });
      const target: TargetDescriptor = {
        id: "target-native-auth-fence",
        backendId: "pi",
        displayName: "OAuth fence",
        workspaceRoot: workspace,
        managed: true,
        trusted: false
      };
      return { adapter, agentHome, specs, target, initial };
    };

    const staleLoad = await create(false);
    await expect(staleLoad.adapter.createSession(
      { target: staleLoad.target, fastMode: false, permissionMode: "ask" },
      makeContext(staleLoad.target, [])
    )).rejects.toMatchObject({ publicError: { code: "PI_NATIVE_AUTH_GENERATION_MISMATCH" } });
    expect(staleLoad.specs).toHaveLength(0);
    expect(await readdir(join(staleLoad.agentHome, "runtime"))).toEqual([]);
    await staleLoad.adapter.dispose();

    const stalePersist = await create(true);
    const context = makeContext(stalePersist.target, []);
    const binding = await stalePersist.adapter.createSession(
      { target: stalePersist.target, fastMode: false, permissionMode: "ask" },
      context
    );
    const runtimeAgentHome = String(stalePersist.specs[0]?.env.PI_CODING_AGENT_DIR);
    await writeFile(join(runtimeAgentHome, "auth.json"), JSON.stringify({
      "oauth-provider": { ...stalePersist.initial, access: "runtime-token-new" }
    }), { mode: 0o600 });
    await expect(stalePersist.adapter.closeSession(binding, { ...context, binding })).rejects.toMatchObject({
      publicError: { code: "PI_NATIVE_AUTH_REFRESH_OUTCOME_UNKNOWN", stateMayHaveChanged: true }
    });
    await expect(access(dirname(runtimeAgentHome))).rejects.toBeDefined();
    await stalePersist.adapter.dispose();
  });

  it("creates parented sessions without a throwaway JSONL and attaches only inspected managed sessions", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-native-start-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-native-workspace-"));
    const specs: PiProcessSpec[] = [];
    const processes: ScriptedPiProcess[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      versionProbe: async () => "pi 99.99.99-latest-test",
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model" }]
      }],
      processFactory: (spec) => {
        specs.push(spec);
        const process = new ScriptedPiProcess(spec);
        processes.push(process);
        return process as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-native",
      backendId: "pi",
      displayName: "Native",
      workspaceRoot: workspace,
      managed: true,
      trusted: true
    };
    const parentContext = { ...makeContext(target, []), sessionId: "native-parent" };
    const parent = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, parentContext);
    await adapter.closeSession(parent, { ...parentContext, binding: parent });

    const childContext = { ...makeContext(target, []), sessionId: "native-child" };
    const before = (await adapter.listNativeSessions(workspace)).length;
    const child = await adapter.createSession({
      target,
      fastMode: false,
      permissionMode: "ask",
      nativeStart: { kind: "new", parentNativeReference: parent.opaqueRef }
    }, childContext);
    expect(processes[1]?.commands).toContainEqual(expect.objectContaining({
      type: "new_session",
      parentSession: parent.opaqueRef
    }));
    expect(specs[1]?.args).toEqual(expect.arrayContaining(["--session", parent.opaqueRef]));
    expect((await adapter.listNativeSessions(workspace)).length).toBe(before + 1);
    await adapter.closeSession(child, { ...childContext, binding: child });

    const attachedContext = { ...makeContext(target, []), sessionId: "native-attached" };
    const attached = await adapter.createSession({
      target,
      fastMode: false,
      permissionMode: "ask",
      nativeStart: { kind: "attach", nativeReference: parent.opaqueRef }
    }, attachedContext);
    expect(attached.opaqueRef).toBe(parent.opaqueRef);
    expect(specs[2]?.args).toEqual(expect.arrayContaining(["--session", parent.opaqueRef]));
    expect(processes[2]?.commands).toContainEqual(expect.objectContaining({
      type: "switch_session",
      sessionPath: parent.opaqueRef
    }));
    await adapter.dispose();
  });
});

describe("managed resource precedence", () => {
  it("deduplicates by stable source identity with project-over-global precedence and immutable output", () => {
    const globalPath = join(tmpdir(), "joko-global-same-package");
    const targetPath = join(tmpdir(), "joko-project-same-package");
    const sameNameOtherIdentityPath = join(tmpdir(), "joko-global-same-name-other-identity");
    const unrelatedPath = join(tmpdir(), "joko-global-unrelated-extension");
    const global = {
      extensions: [unrelatedPath],
      skills: [],
      prompts: [],
      packages: [globalPath, sameNameOtherIdentityPath],
      resources: [{
        id: "global-package-v1",
        kind: "package" as const,
        name: "same-package",
        source: "npm:same-package",
        state: "approved" as const,
        runtimePath: globalPath,
        detail: "version 1.0.0"
      }, {
        id: "global-other-package",
        kind: "package" as const,
        name: "same-package",
        source: "npm:other-package",
        state: "approved" as const,
        runtimePath: sameNameOtherIdentityPath
      }]
    };
    const target = {
      extensions: [],
      skills: [],
      prompts: [],
      packages: [targetPath],
      resources: [{
        id: "project-package-v2",
        kind: "package" as const,
        name: "same-package",
        source: "npm:same-package",
        state: "approved" as const,
        runtimePath: targetPath,
        detail: "version 2.0.0"
      }]
    };

    const merged = mergeManagedResourceSnapshots(global, target);
    expect(merged.packages).toEqual([targetPath, sameNameOtherIdentityPath]);
    expect(merged.extensions).toEqual([unrelatedPath]);
    expect(merged.resources).toMatchObject([
      { id: "project-package-v2", source: "npm:same-package" },
      { id: "global-other-package", source: "npm:other-package" }
    ]);

    (target.resources[0] as { detail: string }).detail = "mutated after snapshot";
    (target.packages as string[]).push(join(tmpdir(), "late-package"));
    expect(merged.resources?.[0]?.detail).toBe("version 2.0.0");
    expect(merged.packages).toEqual([targetPath, sameNameOtherIdentityPath]);
  });

  it("passes only the project package to Pi argv and runtime resources for the same identity", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-resource-precedence-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-resource-precedence-workspace-"));
    const sourceRoot = await mkdtemp(join(tmpdir(), "joko-pi-resource-precedence-source-"));
    const globalPackage = join(sourceRoot, "global-package");
    const projectPackage = join(sourceRoot, "project-package");
    await Promise.all([
      mkdir(join(globalPackage, "extensions"), { recursive: true }),
      mkdir(join(projectPackage, "extensions"), { recursive: true })
    ]);
    await Promise.all([
      writeFile(join(globalPackage, "package.json"), JSON.stringify({ pi: { extensions: ["extensions/global.ts"] } })),
      writeFile(join(globalPackage, "extensions", "global.ts"), "export default () => 'global';\n"),
      writeFile(join(projectPackage, "package.json"), JSON.stringify({ pi: { extensions: ["extensions/project.ts"] } })),
      writeFile(join(projectPackage, "extensions", "project.ts"), "export default () => 'project';\n")
    ]);
    const specs: PiProcessSpec[] = [];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }],
      managedResources: {
        extensions: [], skills: [], prompts: [], packages: [globalPackage],
        resources: [{
          id: "global-v1", kind: "package", name: "same", source: "npm:same", state: "approved", runtimePath: globalPackage
        }]
      },
      resolveTargetResources: () => ({
        extensions: [], skills: [], prompts: [], packages: [projectPackage],
        resources: [{
          id: "project-v2", kind: "package", name: "same", source: "npm:same", state: "approved", runtimePath: projectPackage
        }]
      }),
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory: (spec) => {
        specs.push(spec);
        return new ScriptedPiProcess(spec) as unknown as PiProcessHandle;
      }
    });
    const target: TargetDescriptor = {
      id: "target-precedence",
      backendId: "pi",
      displayName: "Precedence",
      workspaceRoot: workspace,
      managed: false,
      trusted: true
    };
    const context = makeContext(target, []);
    const binding = await adapter.createSession({
      target,
      providerId: "local",
      modelId: "test-model",
      fastMode: false,
      permissionMode: "ask"
    }, context);
    const extensions = valuesForArgument(specs[0]!.args, "--extension");
    expect(extensions.some((path) => path.endsWith("project.ts"))).toBe(true);
    expect(extensions.some((path) => path.endsWith("global.ts"))).toBe(false);
    const resources = await adapter.getResources({ ...context, binding });
    expect(resources.some((resource) => resource.id === "project-v2")).toBe(true);
    expect(resources.some((resource) => resource.id === "global-v1")).toBe(false);
    await adapter.dispose();
  });

  it("applies project exclusions to native argv only when a new runtime starts", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-project-policy-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-project-policy-workspace-"));
    const source = await mkdtemp(join(tmpdir(), "joko-pi-project-policy-source-"));
    await mkdir(join(source, "extensions"));
    await writeFile(join(source, "package.json"), JSON.stringify({ pi: { extensions: ["extensions/a.ts", "extensions/b.ts"] } }));
    for (const name of ["a", "b"]) await writeFile(join(source, "extensions", `${name}.ts`), `export default () => '${name}';`);
    const specs: PiProcessSpec[] = []; let disabled = false;
    const adapter = createPiAdapter({ agentHome, sessionRoot: agentHome,
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }] }],
      managedResources: { extensions: [], skills: [], prompts: [], packages: [source],
        resources: [{ id: "bundle", kind: "package", name: "Bundle", source: "local:bundle", state: "approved", runtimePath: source,
          revision: "sha256:" + "7".repeat(64), resourceVersion: 8n }] },
      resolveProjectExtensionExclusions: () => disabled ? [{ resourceId: "bundle", entryPath: "extensions/a.ts" }] : [],
      versionProbe: async () => "pi 99.99.99-latest-test",
      processFactory: spec => {
        specs.push(spec);
        const commands = valuesForArgument(spec.args, "--extension").filter(path => path.endsWith("b.ts"))
          .map(path => ({ name: "bundle-action", source: "extension" as const, description: "B", sourceInfo: { path, scope: "temporary" as const } }));
        return new ScriptedPiProcess(spec, { commands }) as unknown as PiProcessHandle;
      } });
    const target: TargetDescriptor = { id: "target-policy", backendId: "pi", displayName: "Policy", workspaceRoot: workspace, managed: false, trusted: true };
    try {
      const options = { target, providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask" as const };
      const context = makeContext(target, []);
      const binding = await adapter.createSession(options, context);
      const bound = { ...context, binding };
      const first = valuesForArgument(specs[0]!.args, "--extension");
      expect(first.some(entry => entry.endsWith("a.ts"))).toBe(true);
      disabled = true;
      await adapter.createSession(options, { ...makeContext(target, []), sessionId: "session-2" });
      const second = valuesForArgument(specs[1]!.args, "--extension");
      expect(specs).toHaveLength(2);
      expect(second.some(entry => entry.endsWith("a.ts"))).toBe(false);
      expect(second.some(entry => entry.endsWith("b.ts"))).toBe(true);
      expect(valuesForArgument(specs[0]!.args, "--extension")).toEqual(first);
      expect(await adapter.getCommands(bound)).toEqual([expect.objectContaining({ name: "bundle-action", resourceId: "bundle",
        extensionResource: { discoveredRevision: "sha256:" + "7".repeat(64), resourceVersion: "8", sessionGeneration: context.generation } })]);
      expect((await adapter.getResources(bound)).some(resource => resource.id === "bundle" && resource.state === "loaded")).toBe(false);
      const untrusted = { ...target, trusted: false };
      await adapter.createSession({ ...options, target: untrusted }, { ...makeContext(untrusted, []), sessionId: "session-untrusted" });
      expect(valuesForArgument(specs[2]!.args, "--extension").some(entry => entry.endsWith("a.ts"))).toBe(false);
      disabled = false;
      await adapter.createSession(options, { ...makeContext(target, []), sessionId: "session-3" });
      expect(valuesForArgument(specs[3]!.args, "--extension").some(entry => entry.endsWith("a.ts"))).toBe(true);
    } finally { await adapter.dispose(); }
  });

  it.runIf(process.platform === "linux")("keeps the configured npm symlink for the local probe and stages its published bundle for SSH", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-published-bin-"));
    const publishedCli = join(PUBLISHED_PI_PACKAGE_ROOT, "dist", "bundle", "cli.js");
    const configured = join(home, "pi");
    await symlink(publishedCli, configured);
    const processFactory = vi.fn((spec: PiProcessSpec) => spec.remoteWorkspace === undefined
      ? spawnPiProcess(spec) : new ScriptedPiProcess(spec) as unknown as PiProcessHandle);
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, command: configured, processFactory,
      validateRemoteWorkspace: async () => undefined, includeManagedSubagentTools: () => false });
    const target: TargetDescriptor = { id: "published-bin-ssh", backendId: "pi", displayName: "Published Pi SSH", workspaceRoot: home,
      managed: true, trusted: true, remoteWorkspace: { kind: "ssh", hostTargetId: "test-host", hostId: "host", workspaceRoot: "/workspace" } };
    try {
      const binding = await adapter.createSession({ target, fastMode: false, permissionMode: "ask" }, makeContext(target, []));
      expect(binding.nativeSessionId).toBeDefined();
      const specs = processFactory.mock.calls.map(([value]) => value);
      expect(specs.find(value => value.remoteWorkspace === undefined)?.command).toBe(configured);
      const remote = specs.find(value => value.remoteWorkspace !== undefined)!;
      expect(remote).toMatchObject({ command: process.execPath, cwd: "/workspace" });
      expect(remote.args[0]).toBe(publishedCli);
      const remoteBridge = managedBridgePath(remote);
      expect(dirname(dirname(remoteBridge))).toBe(dirname(remote.env.JOKO_PI_CONTROL_FILE!));
      await expect(access(join(dirname(remoteBridge), "joko-managed-model-catalog.mjs"))).resolves.toBeUndefined();
    } finally { await adapter.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
  }, 30_000);

  it("does not trust a custom executable with a semantic version and an invalid RPC state", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-custom-compatibility-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-custom-compatibility-workspace-"));
    const script = join(agentHome, "invalid-state-pi.mjs");
    const marker = join(agentHome, "probe-spawns.log");
    await writeFile(script, [
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'if (process.argv.includes("--version")) {',
      '  process.stdout.write("pi 99.99.99\\n");',
      '} else {',
      '  appendFileSync(process.argv[2], "spawn\\n");',
      '  for await (const line of createInterface({ input: process.stdin })) {',
      '    const { id, type: command } = JSON.parse(line);',
      '    process.stdout.write(JSON.stringify({ type: "response", id, command, success: true, data: { version: "99.99.99" } }) + "\\n");',
      '  }',
      '}'
    ].join("\n"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      command: process.execPath,
      commandArgs: [script, marker],
      startupTimeoutMs: 2_000,
      shutdownTimeoutMs: 1_000,
      providers: [{
        id: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }]
      }]
    });
    const target: TargetDescriptor = {
      id: "custom-compatibility-target",
      backendId: "pi",
      displayName: "Custom executable",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    try {
      const descriptor = await adapter.describe();
      expect(descriptor).toMatchObject({ installationState: "installed", health: "unavailable" });
      expect(descriptor.capabilities.get("input.text")).toMatchObject({
        supported: false,
        reason: "upstream_missing"
      });
      expect(descriptor.diagnostics).toEqual(expect.arrayContaining([
        expect.stringContaining("PI_EXECUTABLE_INCOMPATIBLE")
      ]));

      await expect(adapter.createSession({
        target,
        providerId: "local",
        modelId: "test-model",
        fastMode: false,
        permissionMode: "ask"
      }, context)).rejects.toMatchObject({ publicError: { code: "PI_EXECUTABLE_INCOMPATIBLE" } });
      expect((await readFile(marker, "utf8")).trim()).toBe("spawn");
    } finally {
      await adapter.dispose();
    }
  });

  it("caches a custom executable probe by identity and downgrades rejected get_tree capabilities", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-custom-tree-home-"));
    const script = join(agentHome, "compatible-rpc.mjs");
    const marker = join(agentHome, "probe-spawns.log");
    await writeFile(script, compatibilityExecutableSource());
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      command: process.execPath,
      commandArgs: [script, marker],
      versionProbe: async () => "pi 99.99.99",
      startupTimeoutMs: 2_000,
      shutdownTimeoutMs: 1_000,
      providers: []
    });
    try {
      const first = await adapter.describe();
      const second = await adapter.describe();
      expect(first.health).toBe("degraded");
      expect(first.capabilities.get("session.tree")).toMatchObject({
        supported: false,
        reason: "upstream_missing"
      });
      expect(first.capabilities.get("input.text")).toMatchObject({ supported: true });
      expect(second.capabilities.get("session.tree")).toEqual(first.capabilities.get("session.tree"));
      expect((await readFile(marker, "utf8")).trim().split(/\r?\n/u)).toHaveLength(1);
    } finally {
      await adapter.dispose();
    }
  });

  it("reconciles required-thinking model switches to a supported default when current effort is off, unset or unavailable", async () => {
    const agentHome = await mkdtemp(join(tmpdir(), "joko-pi-required-thinking-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-pi-required-thinking-workspace-"));
    const processes: ScriptedPiProcess[] = [];
    const m4Model = {
      provider: "minimax",
      id: "MiniMax-M4",
      name: "MiniMax M4",
      api: "anthropic-messages",
      baseUrl: "https://api.minimax.io/anthropic",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 524_288,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    const m3Model = {
      provider: "minimax",
      id: "MiniMax-M3",
      name: "MiniMax-M3",
      api: "anthropic-messages",
      baseUrl: "https://api.minimax.io/anthropic",
      reasoning: true,
      thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high" },
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 524_288,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    let activeLevels: readonly string[] = ["off", "minimal", "low", "medium", "high"];
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      nativeAuthProviderIds: ["minimax"],
      nativeAuthenticatedProviderIds: ["minimax"],
      loadNativeAuth: () => ({ catalogGeneration: 1, credentials: { minimax: { type: "api_key", key: "fixture" } } }),
      catalogGeneration: 1,
      versionProbe: async () => "pi 99.99.99-required-thinking-test",
      processFactory: (spec) => {
        const proc = new ScriptedPiProcess(spec, {
          availableModels: [m3Model, m4Model],
          get availableThinkingLevels() {
            return activeLevels;
          }
        });
        proc.thinkingLevel = "low";
        processes.push(proc);
        return proc;
      }
    });
    const target: TargetDescriptor = {
      id: "required-thinking-target",
      backendId: "pi",
      displayName: "Required thinking fixture",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "minimax",
        modelId: "MiniMax-M3",
        fastMode: false,
        permissionMode: "ask"
      }, context);
      const bound = { ...context, binding };

      // Unset initial effort -> switches to MiniMax-M4 and reconciles to defaultEffort ("max").
      const sessionProcess = processes.at(-1)!;
      activeLevels = ["low", "medium", "high", "xhigh", "max"];
      const switchedFromUnset = await adapter.setModel("minimax", "MiniMax-M4", bound);
      expect(switchedFromUnset).toMatchObject({ defaultEffort: "max", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] });
      expect(sessionProcess.thinkingLevel).toBe("max");
      expect(sessionProcess.commands.filter((c) => c.type === "set_thinking_level").at(-1)).toMatchObject({ level: "max" });

      // Switch back to M3, explicitly set effort to "off", then switch to M4 -> reconciles to "max".
      activeLevels = ["off", "minimal", "low", "medium", "high"];
      await adapter.setModel("minimax", "MiniMax-M3", bound);
      await adapter.setEffort("off", bound);
      expect(sessionProcess.thinkingLevel).toBe("off");
      activeLevels = ["low", "medium", "high", "xhigh", "max"];
      sessionProcess.thinkingLevel = "low"; // Simulate Pi clamping "off" -> "low" during set_model.
      await adapter.setModel("minimax", "MiniMax-M4", bound);
      expect(sessionProcess.thinkingLevel).toBe("max");

      // Explicit supported effort ("xhigh") is preserved across M4 selection.
      await adapter.setEffort("xhigh", bound);
      const countBeforeSupported = sessionProcess.commands.filter((c) => c.type === "set_thinking_level").length;
      await adapter.setModel("minimax", "MiniMax-M4", bound);
      expect(sessionProcess.thinkingLevel).toBe("xhigh");
      expect(sessionProcess.commands.filter((c) => c.type === "set_thinking_level")).toHaveLength(countBeforeSupported);

      // The M3 choice is not valid on M4. A native clamp to low is not the M4 default.
      activeLevels = ["off", "minimal", "low", "medium", "high"];
      await adapter.setModel("minimax", "MiniMax-M3", bound);
      await adapter.setEffort("minimal", bound);
      const countBeforeUnsupported = sessionProcess.commands.filter((c) => c.type === "set_thinking_level").length;
      activeLevels = ["low", "medium", "high", "xhigh", "max"];
      sessionProcess.thinkingLevel = "low";
      await adapter.setModel("minimax", "MiniMax-M4", bound);
      expect(sessionProcess.thinkingLevel).toBe("max");
      const writes = sessionProcess.commands.filter(c => c.type === "set_thinking_level");
      expect(writes).toHaveLength(countBeforeUnsupported + 1);
      expect(writes.at(-1)).toMatchObject({ level: "max" });

      // No declared M3 default: preserve Pi's own clamp, not the generic medium display fallback.
      activeLevels = ["off", "minimal", "low", "medium", "high"];
      sessionProcess.thinkingLevel = "low";
      await adapter.setModel("minimax", "MiniMax-M3", bound);
      expect(sessionProcess.thinkingLevel).toBe("low");
      expect(sessionProcess.commands.filter(c => c.type === "set_thinking_level")).toHaveLength(writes.length);
      await adapter.setEffort("minimal", bound);
      // The native runtime no longer advertises max; never force an unavailable catalog value.
      activeLevels = ["low", "high"];
      sessionProcess.thinkingLevel = "low";
      await adapter.setModel("minimax", "MiniMax-M4", bound);
      expect(sessionProcess.thinkingLevel).toBe("low");
      expect(sessionProcess.commands.filter(c => c.type === "set_thinking_level")).toHaveLength(writes.length + 1);
    } finally {
      await adapter.dispose();
    }
  });

  it("reconciles optional-thinking model switches, retains explicit off and fences an unapplied native write", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-optional-thinking-"));
    const baseUrl = "http://127.0.0.1:11434/v1", api = "openai-completions" as const;
    const models = [
      { id: "test-model", reasoning: true },
      { id: "optional", reasoning: true, defaultEffort: "high", thinkingLevelMap: { minimal: null, medium: null } },
      { id: "fixed", reasoning: false }
    ];
    let child!: ScriptedPiProcess;
    const adapter = createPiAdapter({
      agentHome: root, sessionRoot: root, versionProbe: async () => "pi 99.99.99-optional-thinking-test",
      providers: [{ id: "local", baseUrl, api, keyless: true, models }],
      processFactory: spec => {
        child = new ScriptedPiProcess(spec, {
          availableModels: models.map(model => ({ ...model, provider: "local", baseUrl, api })),
          get availableThinkingLevels() {
            return child.model.id === "optional" ? ["off", "low", "high"] : ["off", "minimal", "low", "medium", "high"];
          }
        });
        return child;
      }
    });
    const target: TargetDescriptor = { id: "optional", backendId: adapter.id, displayName: "Optional", workspaceRoot: root, managed: true, trusted: false };
    const context = makeContext(target, []);
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "test-model", effort: "minimal",
        fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      const writes = () => child.commands.filter(command => command.type === "set_thinking_level").map(command => command.level);
      child.thinkingLevel = "low";
      await adapter.setModel("local", "optional", bound);
      expect(child.thinkingLevel).toBe("high");
      expect(writes()).toEqual(["high"]);
      await adapter.setEffort("off", bound);
      child.thinkingLevel = "medium";
      await adapter.setModel("local", "test-model", bound);
      expect(child.thinkingLevel).toBe("off");
      expect(writes()).toEqual(["high", "off", "off"]);
      await adapter.setModel("local", "fixed", bound);
      expect(writes()).toEqual(["high", "off", "off"]);
      await adapter.setModel("local", "test-model", bound);
      await adapter.setEffort("minimal", bound);
      child.thinkingLevel = "low";
      child.ignoreThinkingLevelChange = true;
      await expect(adapter.setModel("local", "optional", bound)).rejects.toMatchObject({
        publicError: { code: "PI_MODEL_SWITCH_UNCONFIRMED", stateMayHaveChanged: true }
      });
      expect(writes()).toEqual(["high", "off", "off", "minimal", "high"]);
      expect(child.exitCode).not.toBeNull();
    } finally { await adapter.dispose(); await rm(root, { recursive: true, force: true }); }
  });
});

function makeContext(target: TargetDescriptor, events: EventPayload[]): AdapterContext {
  return {
    sessionId: "session-1",
    generation: 1,
    target,
    signal: new AbortController().signal,
    emit: async (payload) => {
      events.push(payload);
    },
    requestInteraction: async () => ({ kind: "confirmed", confirmed: true }),
    artifactCapacityBytes: 256 * 1024 * 1024,
    storeArtifact: async (sourcePath, options) => {
      const data = Buffer.from(sourcePath);
      return {
        id: `artifact-${events.length}`,
        sha256: createHash("sha256").update(data).digest("hex"),
        byteLength: data.length,
        mimeType: options?.mimeType ?? "application/octet-stream",
        fileName: options?.fileName
      };
    }
  };
}

async function flushAdapterEvents(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitForAdapterCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Adapter condition did not become true in time.");
}

function argument(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  const value = args[index + 1];
  if (index < 0 || !value) throw new Error(`Missing ${name}`);
  return value;
}

function valuesForArgument(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === name) values.push(args[index + 1]!);
  }
  return values;
}

function managedBridgePath(spec: PiProcessSpec): string {
  const path = valuesForArgument(spec.args, "--extension")
    .findLast((candidate) => candidate.replace(/\\/gu, "/").endsWith("/joko-managed-bridge.ts"));
  if (path === undefined) throw new Error("Managed bridge extension path is missing from the Pi process spec.");
  return path;
}

function managedSubagentPath(spec: PiProcessSpec): string {
  const path = optionalManagedSubagentPath(spec);
  if (path === undefined) throw new Error("Managed subagent extension path is missing from the Pi process spec.");
  return path;
}

function optionalManagedSubagentPath(spec: PiProcessSpec): string | undefined {
  const path = valuesForArgument(spec.args, "--extension")
    .find((candidate) => candidate.replace(/\\/gu, "/").endsWith("/joko-managed-subagent.ts"));
  return path;
}

function optionalArgument(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function blob(id: string): BlobRef {
  return { id, sha256: "0".repeat(64), byteLength: 5, mimeType: "text/plain", fileName: "input.txt" };
}

async function writeDurableSubagentControlFixture(
  agentHome: string,
  productSessionId: string,
  productGeneration: number,
  taskId: string,
  state: "running" | "completed" = "running",
  route: Readonly<{ readonly provider: string; readonly model: string; readonly effort: string }> =
    { provider: "local", model: "test-model", effort: "medium" }
): Promise<string> {
  const runId = randomUUID();
  const launchToken = randomUUID();
  const runnerInstanceId = randomUUID();
  const runnerPid = state === "completed" ? 999_999_999 : process.pid;
  const runDirectory = join(agentHome, "subagent-runs", managedSubagentSessionKey(productSessionId), runId);
  const runnerScript = join(runDirectory, "joko-managed-subagent-runner.cjs");
  const runnerScriptSource = "fixture runner\n";
  const runnerScriptSha256 = createHash("sha256").update(runnerScriptSource).digest("hex");
  const transcriptPath = join(runDirectory, "transcript.jsonl");
  const nativeSessionId = randomUUID();
  const nativeSessionPath = join(runDirectory, "sessions", `${nativeSessionId}.jsonl`);
  await mkdir(join(runDirectory, "sessions"), { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(runnerScript, runnerScriptSource, { mode: 0o600 }),
    writeFile(join(runDirectory, "config.json"), `${JSON.stringify({
      format: 1,
      runId,
      launchToken,
      runDir: runDirectory,
      runnerScript,
      runnerScriptSha256,
      productSessionId,
      productGeneration,
      parentTaskId: "parent-call",
      taskId,
      route,
      turnCount: 1,
      childSessionDir: join(runDirectory, "sessions"),
      nativeSessionId,
      transcriptPath
    })}\n`, { mode: 0o600 }),
    writeFile(join(runDirectory, "owner.json"), `${JSON.stringify({
      format: 1,
      runId,
      launchToken,
      productSessionId,
      taskId,
      runnerScript,
      runnerScriptSha256,
      state: "running",
      runnerPid,
      runnerInstanceId
    })}\n`, { mode: 0o600 }),
    writeFile(join(runDirectory, "status.json"), `${JSON.stringify({
      format: 1,
      runId,
      launchToken,
      productSessionId,
      parentTaskId: "parent-call",
      taskId,
      agentName: "scout",
      task: "Inspect the fixture",
      runnerScript,
      runnerScriptSha256,
      runnerPid,
      runnerInstanceId,
      state,
      summary: state,
      createdAt: 1,
      startedAt: 2,
      heartbeatAt: Date.now(),
      nativeSessionId,
      ...(state === "completed" ? { endedAt: 3, nativeSessionPath } : {}),
      transcriptPath,
      turnCount: 1,
      usage: {},
      toolUses: 0,
      durationMs: 1
    })}\n`, { mode: 0o600 }),
    writeFile(join(runDirectory, "runner.claim.json"), `${JSON.stringify({
      format: 1,
      runId,
      launchToken,
      runnerPid,
      runnerInstanceId,
      runnerScriptSha256
    })}\n`, { mode: 0o600 }),
    writeFile(transcriptPath, `${JSON.stringify({ type: "joko.subagent.parent", message: "Inspect the fixture", at: 1 })}\n`, { mode: 0o600 }),
    ...(state === "completed" ? [
      writeFile(nativeSessionPath, "{}\n", { mode: 0o600 }),
      writeFile(join(runDirectory, "result.json"), `${JSON.stringify({
        format: 1,
        runId,
        launchToken,
        taskId,
        state,
        result: "completed"
      })}\n`, { mode: 0o600 })
    ] : [])
  ]);
  return runDirectory;
}

function compatibilityExecutableSource(): string {
  return [
    'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";',
    'import { basename, join } from "node:path";',
    'const marker = process.argv[2];',
    'const args = process.argv.slice(3);',
    'const value = (name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };',
    'const extensions = args.flatMap((item, index) => item === "--extension" ? [args[index + 1]] : []).filter(Boolean);',
    'const extension = extensions.at(-1);',
    'const compatibility = extension && basename(extension) === "compatibility-extension.mjs";',
    'const sessionDirectory = value("--session-dir");',
    'const sessionId = value("--session-id") || "native";',
    'mkdirSync(sessionDirectory, { recursive: true });',
    'const sessionFile = join(sessionDirectory, sessionId + ".jsonl");',
    'writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\\n");',
    'appendFileSync(marker, "spawn\\n");',
    'const send = (record) => process.stdout.write(JSON.stringify(record) + "\\n");',
    'if (compatibility) send({ type: "extension_ui_request", id: "status", method: "setStatus", statusKey: "joko-compatibility/v1", statusText: JSON.stringify({ format: 1, terminalEvent: "agent_settled" }) });',
    'let pending = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { pending += chunk; let index; while ((index = pending.indexOf("\\n")) >= 0) { const command = JSON.parse(pending.slice(0, index)); pending = pending.slice(index + 1); handle(command); } });',
    'process.stdin.on("end", () => process.exit(0));',
    'process.on("SIGTERM", () => process.exit(0));',
    'function success(command, data) { send({ type: "response", id: command.id, command: command.type, success: true, ...(data === undefined ? {} : { data }) }); }',
    'function handle(command) {',
    '  if (command.type === "get_state") return success(command, { model: { provider: "local", id: "model" }, thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", sessionFile, sessionId, autoCompactionEnabled: false, messageCount: 0, pendingMessageCount: 0 });',
    '  if (command.type === "get_commands") return success(command, { commands: compatibility ? [{ name: "joko-compatibility", source: "extension", sourceInfo: { path: extension } }] : [] });',
    '  if (command.type === "get_tree") return send({ type: "response", id: command.id, command: command.type, success: false, error: "unsupported" });',
    '  if (command.type === "get_entries") return success(command, { entries: [], leafId: null });',
    '  if (command.type === "get_messages") return success(command, { messages: [] });',
    '  if (command.type === "get_available_models") return success(command, { models: [] });',
    '  if (command.type === "get_available_thinking_levels") return success(command, { levels: ["off"] });',
    '  if (command.type === "get_session_stats") return success(command, { tokens: {}, cost: 0 });',
    '  if (command.type === "get_fork_messages") return success(command, { messages: [] });',
    '  if (command.type === "get_last_assistant_text") return success(command, { text: null });',
    '  if (command.type === "prompt") { success(command); send({ type: "agent_start" }); send({ type: "agent_end", messages: [], willRetry: false }); send({ type: "agent_settled" }); return; }',
    '  success(command);',
    '}',
    ''
  ].join("\n");
}

const navigationAuthority = { recordBinding: (): never => { throw new Error("Unexpected native context replacement."); } };

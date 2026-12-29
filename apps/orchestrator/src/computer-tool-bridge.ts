import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";

import type { BlobRef } from "@joko/core";
import { isWithin } from "@joko/core/policy";
import sharp from "sharp";
import { renderWindowZoom } from "./computer-window-zoom.js";
import { withAgentDesktopInput } from "./input-handoff/input-ownership.js";
import {
  COMPUTER_POSTCHECK_ACTIONS,
  ComputerToolArgumentError,
  ComputerToolProvider,
  ComputerToolProviderError,
  isComputerPublicToolName,
  normalizeComputerToolArguments,
  type ComputerSessionFence,
  type ComputerToolCallContext,
  type ComputerToolCallResult,
  type ComputerToolDescriptor
} from "@joko/tool-computer";
import type { OperationalStore } from "@joko/store";
import { isDisplayableLocalPath } from "@joko/tool-document";

import { workerWorkspaceTarget } from "./collaboration-worker-workspace.js";
import type {
  BridgeToolCallContext,
  BridgeToolCallResult,
  BridgeToolProvider,
  McpCallResult,
  McpResultArtifactStore,
  McpToolDescriptor
} from "./mcp-router.js";

export const COMPUTER_BRIDGE_PROVIDER_ID = "joko_computer";

const LIST_TOOLS_DESCRIPTION =
  "Discover local desktop computer-use tools. These tools operate on the user desktop through the installed driver. "
  + "Use read-only status/get_accessibility_tree/list_apps/list_windows/get_window_state before click/type_text/press_key/hotkey.";
const CALL_TOOL_DESCRIPTION =
  "Invoke a local desktop computer-use tool. Arguments are validated before dispatching to the host driver.";
const COMPUTER_TOOL_WORKFLOW =
  "Start with status and check_permissions. Use get_accessibility_tree/list_windows, optionally narrow list_windows with query/workspace_root/process_name (for example, {\"process_name\":\"Simulator\"}), and inspect the exact target with get_window_state. If get_window_state reports window_not_on_screen, call bring_to_front first. Targeted actions such as click/type_text/set_value require pid; include window_id whenever the target window is known, and always for coordinates. Prefer set_value for closed dropdowns and editable fields, and run_steps to batch up to 16 steps in one window. Give run_steps pid and window_id or the exact app name and an optional window title substring. Use role or name with optional zero-based nth to find an element afresh before its step. Use get_window_state with {\"include_screenshot\":true} for screenshots and leave screenshot_out_file unset for a managed temporary image. Use get_desktop_state and foreground target:{\"kind\":\"desktop\"} only when window-scoped tools cannot reach OS chrome. Element references only identify the latest observation of the same pid/window_id: use its element_token, or snapshot_id together with element_index. Re-observe after a stale reference or failed observation. Pass observe:{} on an action for a fresh snapshot of the same window, or observe:{include_screenshot:true} for visual evidence. For an image only, use include_accessibility_tree:false in the window read or observe object. This retires earlier element references. Use the attached frame for the next decision. Keep query, max_elements and max_depth stable across reads. Use postcondition separately for bounded assertions; only satisfied and stable confirms success. Verification invalidates previous element references, so get_window_state again before another element action. Use start_recording/stop_recording/replay_trajectory only when the user explicitly asks for recording or replay.";
const EMPTY_OBJECT_SCHEMA = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: Object.freeze({}),
  additionalProperties: false
});

const MAXIMUM_INLINE_OBSERVATION_IMAGE_BYTES = 80 * 1024;

interface ComputerObservationImage {
  readonly original: BlobRef;
  readonly content: { readonly type: "image"; readonly data: string; readonly mimeType: "image/png" | "image/jpeg" };
  readonly width: number;
  readonly height: number;
  readonly preview?: { readonly width: number; readonly height: number };
}

/**
 * Projects the installed computer MCP catalog through Orchestrator's authenticated
 * per-Session bridge. New snapshots honor owner opt-in while grants already
 * held by active Sessions remain callable until their normal expiry.
 */
export class ComputerToolBridgeProvider implements BridgeToolProvider {
  readonly id = COMPUTER_BRIDGE_PROVIDER_ID;
  readonly generation = 1;
  readonly #provider: ComputerToolProvider;
  readonly #store: OperationalStore;
  readonly #artifacts: Pick<McpResultArtifactStore, "ingestBytes">;
  readonly #enabledForNewSessions: () => boolean;
  readonly #sessions = new Map<string, { readonly lifetime: AbortController; fence?: ComputerSessionFence }>();
  #catalog: readonly ComputerToolDescriptor[] = [];
  #catalogByName: ReadonlyMap<string, ComputerToolDescriptor> = new Map();
  #bridgeTools: readonly McpToolDescriptor[] = [];
  #prepareTail: Promise<void> = Promise.resolve();

  constructor(input: {
    readonly provider: ComputerToolProvider;
    readonly store: OperationalStore;
    readonly artifacts: Pick<McpResultArtifactStore, "ingestBytes">;
    readonly enabledForNewSessions: () => boolean;
  }) {
    this.#provider = input.provider;
    this.#store = input.store;
    this.#artifacts = input.artifacts;
    this.#enabledForNewSessions = input.enabledForNewSessions;
  }

  get tools(): readonly McpToolDescriptor[] {
    return this.#bridgeTools;
  }

  get available(): boolean {
    return this.#catalog.length > 0;
  }

  get includeInSnapshot(): boolean {
    return this.available && this.#enabledForNewSessions();
  }

  nestedRuntimeTools() {
    return this.#catalog.map(tool => ({ name: tool.name, category: "computer", entryTool: "call_tool",
      description: tool.description?.trim() || tool.title?.trim() || `Computer automation: ${tool.name}`,
      readOnly: tool.annotations?.["readOnlyHint"] === true, inputSchema: tool.inputSchema }));
  }

  prepare(signal?: AbortSignal): Promise<void> {
    const task = this.#prepareTail.then(async () => {
      if (this.#catalog.length > 0) return;
      const fence = await this.#provider.openSession("catalog", signal);
      try {
        const tools = await this.#provider.listTools(fence, signal);
        const catalog = Object.freeze(tools.map(freezeToolDescriptor));
        if (catalog.length === 0) throw new Error("Computer automation reported no tools.");
        const catalogByName = new Map<string, ComputerToolDescriptor>();
        for (const tool of catalog) {
          if (catalogByName.has(tool.name)) throw new Error("Computer automation reported a duplicate tool name.");
          catalogByName.set(tool.name, tool);
        }
        this.#catalog = catalog;
        this.#catalogByName = catalogByName;
        this.#bridgeTools = createBridgeToolDescriptors(catalog);
      } finally {
        await this.#provider.closeSession(fence).catch(() => undefined);
      }
    });
    this.#prepareTail = task.then(() => undefined, () => undefined);
    return task;
  }

  async callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext
  ): Promise<BridgeToolCallResult> {
    if (name === "list_tools") {
      const keys = Object.keys(arguments_);
      if (keys.some((key) => key !== "names")) return invalidWrapperArguments("list_tools");
      let selectedTools = this.#catalog;
      if (arguments_["names"] !== undefined) {
        const rawNames = arguments_["names"];
        if (
          !Array.isArray(rawNames)
          || rawNames.length > 30
          || rawNames.some((entry) => typeof entry !== "string" || !this.#catalogByName.has(entry))
        ) {
          return invalidWrapperArguments("list_tools");
        }
        const filterSet = new Set<string>(rawNames as readonly string[]);
        selectedTools = this.#catalog.filter((tool) => filterSet.has(tool.name));
      }
      return textResult({
        ok: true,
        tools: selectedTools.map((tool) => ({
          name: tool.name,
          description: tool.description?.trim() || tool.title?.trim() || `Computer automation: ${tool.name}`,
          readOnly: tool.annotations?.["readOnlyHint"] === true,
          inputSchema: tool.inputSchema
        })),
        workflow: COMPUTER_TOOL_WORKFLOW
      });
    }
    if (name !== "call_tool") {
      return textResult({ ok: false, errorCode: "UNKNOWN_TOOL", data: { requested: name } }, true);
    }
    const call = parseCallToolArguments(arguments_, this.#catalog);
    if ("error" in call) return call.error;
    const definition = this.#catalogByName.get(call.name);
    if (definition === undefined) {
      return textResult({ ok: false, errorCode: "UNKNOWN_TOOL", data: { requested: call.name } }, true);
    }
    let normalizedArguments = call.arguments;
    if (isComputerPublicToolName(call.name)) {
      try {
        normalizedArguments = normalizeComputerToolArguments(call.name, normalizedArguments);
      } catch (error) {
        if (error instanceof ComputerToolArgumentError) {
          return invalidSelectedToolArguments(call.name, definition, error.field);
        }
        throw error;
      }
    }
    if (signal?.aborted === true) return requestCancelledResult();
    let resolvedRoot: string | undefined;
    let prepared: PreparedComputerPaths;
    try {
      resolvedRoot = this.#workspaceRoot(context);
      prepared = await constrainWorkspacePaths(call.name, normalizedArguments, resolvedRoot, context.authorizeTaskPath, signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return requestCancelledResult();
      return textResult({
        ok: false,
        errorCode: "PATH_NOT_ALLOWED",
        data: {
          tool: call.name,
          ...(error instanceof ComputerWorkspacePathError ? { arg: error.argument } : {}),
          message: safeErrorMessage(error)
        }
      }, true, resolvedRoot);
    }
    const workspaceRoot = resolvedRoot;
    let image: ComputerObservationImage | undefined;
    const assertWorkspaceCurrent = () => {
      signal?.throwIfAborted();
      context.assertCurrent?.();
      if (this.#workspaceRoot(context) !== workspaceRoot) throw new Error("The Computer tool's workspace changed.");
    };
    try {
      const invoke = (assertInputCurrent?: () => void) => this.#callWithSession(context.sessionId, call.name, prepared.arguments, signal, {
        workspaceRoot,
        ...(prepared.approvedReplayDirectory === undefined ? {} : { approvedReplayDirectory: prepared.approvedReplayDirectory }),
        ...(call.name === "replay_trajectory" && context.authorizeTaskPath !== undefined ? {
          prepareReplayActionPaths: (tool, args, actionSignal) => {
            assertWorkspaceCurrent();
            return constrainWorkspacePaths(tool, args, workspaceRoot, context.authorizeTaskPath, actionSignal);
          }
        } : {}),
        assertInputCurrent: () => { assertWorkspaceCurrent(); assertInputCurrent?.(); prepared.assertPathsCurrent(); },
        prepareObservationImage: async (png, assertCurrent) => {
          image = await this.#prepareObservationImage(png, assertCurrent);
        },
        prepareWindowZoom: async (bytes, crop, assertCurrent) => {
          const jpeg = await renderWindowZoom(bytes, crop, MAXIMUM_INLINE_OBSERVATION_IMAGE_BYTES, assertCurrent);
          image = await this.#prepareObservationImage(jpeg, assertCurrent, "jpeg");
          return { width: image.width, height: image.height, mimeType: "image/jpeg" };
        }
      });
      assertWorkspaceCurrent();
      const result = definition.annotations?.["readOnlyHint"] === true ? await invoke()
        : await withAgentDesktopInput(async assertInputCurrent => {
          assertWorkspaceCurrent(); assertInputCurrent();
          const value = await invoke(assertInputCurrent);
          assertWorkspaceCurrent(); assertInputCurrent(); return value;
        }, { ...(signal ? { signal } : {}), assertCurrent: assertWorkspaceCurrent });
      assertWorkspaceCurrent();
      const state = result.structuredContent;
      const observation = state?.["observation"];
      const actionObservation = isRecord(observation) && observation["ok"] === true ? observation : undefined;
      const directWindowScreenshot = call.name === "get_window_state" && result.isError !== true
        && (typeof state?.["snapshot_id"] === "string" || prepared.arguments["include_accessibility_tree"] === false);
      const directDesktopScreenshot = call.name === "get_desktop_state" && result.isError !== true && typeof state?.["capture_id"] === "string";
      const directZoom = call.name === "zoom" && result.isError !== true;
      const directScreenshot = directWindowScreenshot || directDesktopScreenshot || directZoom;
      if (image !== undefined && (directScreenshot || actionObservation !== undefined)) {
        const { original, content, width, height, preview } = image;
        const screenshot = { artifact_id: original.id, mime_type: original.mimeType,
          width, height, ...(preview === undefined ? {} : { preview }) };
        const withScreenshot = { ...result, structuredContent: { ...state,
          ...(directScreenshot ? { screenshot } : { observation: { ...actionObservation, screenshot } }) } };
        const mapped = mapSelectedToolResult(call.name, withScreenshot, workspaceRoot, prepared.arguments);
        image = undefined;
        return { ...mapped, content: [content, ...mapped.content],
          hostArtifacts: [{ blob: original, label: directDesktopScreenshot ? "Desktop screenshot" : directZoom ? "Window zoom" : "Window screenshot" }] };
      }
      return mapSelectedToolResult(call.name, result, workspaceRoot, prepared.arguments);
    } catch (error) {
      if (isAbortError(error)) return requestCancelledResult();
      if (error instanceof ComputerWorkspacePathError) {
        return textResult({ ok: false, errorCode: "PATH_NOT_ALLOWED", data: {
          tool: call.name, arg: error.argument, message: safeErrorMessage(error)
        } }, true, workspaceRoot);
      }
      if (error instanceof ComputerToolProviderError) {
        if (error.code === "unknown_tool") {
          return textResult({ ok: false, errorCode: "UNKNOWN_TOOL", data: { requested: call.name } }, true);
        }
        if (error.code === "invalid_arguments") {
          return invalidSelectedToolArguments(call.name, definition);
        }
        if (error.code === "stale_snapshot") {
          return textResult({
            ok: false,
            errorCode: "STALE_SNAPSHOT",
            data: {
              tool: call.name,
              hint: "The element_index comes from a window snapshot that is no longer the latest observation of this window, so the target element may have moved or changed. Call get_window_state again for this pid/window_id, then retry with the fresh snapshot_id and element_index."
            }
          }, true);
        }
        if (error.code === "driver_incompatible") {
          return textResult({
            ok: false,
            errorCode: "COMPUTER_DRIVER_INCOMPATIBLE",
            data: { tool: call.name, message: safeErrorMessage(error) }
          }, true, workspaceRoot);
        }
      }
      return textResult({
        ok: false,
        errorCode: "COMPUTER_DRIVER_ERROR",
        data: { message: safeErrorMessage(error) }
      }, true, workspaceRoot);
    } finally {
      if (image !== undefined) this.#store.releaseArtifactStaging([image.original.id]);
    }
  }

  #workspaceRoot(context: BridgeToolCallContext): string {
    const session = this.#store.getSession(context.sessionId).descriptor;
    const target = this.#store.getTarget(context.targetId).descriptor;
    if (session.targetId !== context.targetId || session.worktree !== undefined && session.worktree.state !== "active") {
      throw new ComputerWorkspacePathError("workspace_root", "The Computer tool's workspace is unavailable.");
    }
    if (session.remoteWorkspace !== undefined || target.remoteWorkspace !== undefined) return target.workspaceRoot;
    return workerWorkspaceTarget(this.#store, session, { ...target, workspaceRoot: session.worktree?.path ?? target.workspaceRoot }).workspaceRoot;
  }

  async #prepareObservationImage(
    input: Uint8Array, assertCurrent: () => void, expected: "png" | "jpeg" = "png"
  ): Promise<ComputerObservationImage> {
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const decoder = sharp(bytes, { failOn: "warning", limitInputPixels: 64 * 1024 * 1024 }).timeout({ seconds: 5 });
    const { width, height, format } = await decoder.metadata();
    assertCurrent();
    if (format !== expected || !width || !height || width > 16_384 || height > 16_384) throw new Error("The window image is invalid.");
    let preview;
    if (bytes.byteLength > MAXIMUM_INLINE_OBSERVATION_IMAGE_BYTES) {
      preview = await decoder.clone().resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 55 }).toBuffer({ resolveWithObject: true });
      if (preview.data.byteLength > MAXIMUM_INLINE_OBSERVATION_IMAGE_BYTES) {
        assertCurrent();
        preview = await decoder.resize({ width: 384, height: 384, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 45 }).toBuffer({ resolveWithObject: true });
      }
    }
    assertCurrent();
    const display = preview?.data ?? bytes;
    if (display.byteLength === 0 || display.byteLength > MAXIMUM_INLINE_OBSERVATION_IMAGE_BYTES) throw new Error("The window screenshot preview is unavailable.");
    const mimeType = expected === "jpeg" ? "image/jpeg" : "image/png";
    const original = await this.#artifacts.ingestBytes(bytes, {
      fileName: expected === "jpeg" ? "window-zoom.jpg" : "window-screenshot.png", mimeType, expiresAt: Date.now() + 10 * 60_000
    });
    try {
      assertCurrent();
      return { original, width, height,
        content: { type: "image", data: display.toString("base64"), mimeType: preview === undefined ? mimeType : "image/jpeg" },
        ...(preview === undefined ? {} : { preview: { width: preview.info.width, height: preview.info.height } }) };
    } catch (error) {
      this.#store.releaseArtifactStaging([original.id]);
      throw error;
    }
  }

  close(): Promise<void> {
    for (const session of this.#sessions.values()) session.lifetime.abort();
    this.#sessions.clear();
    return this.#provider.closeAll();
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    session.lifetime.abort();
    this.#sessions.delete(sessionId);
    try {
      await this.#provider.closeProductSession(sessionId);
    } catch (error) {
      if (!(error instanceof ComputerToolProviderError) || error.code !== "stale_session") throw error;
    }
  }

  async #callWithSession(
    sessionId: string,
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      session = { lifetime: new AbortController() };
      this.#sessions.set(sessionId, session);
    }
    const operationSignal = signal === undefined ? session.lifetime.signal : AbortSignal.any([session.lifetime.signal, signal]);
    const invoke = async (retryStale: boolean): Promise<ComputerToolCallResult> => {
      let fence: ComputerSessionFence;
      try {
        fence = session.fence ??= await this.#provider.openSession(sessionId, operationSignal);
      } catch (error) {
        operationSignal.throwIfAborted();
        if (name !== "list_windows" || !(error instanceof ComputerToolProviderError) || error.code !== "connect_failed") throw error;
        return this.#provider.listWindowsAfterStartupTimeout(error, arguments_, operationSignal, () => {
          if (session.fence || this.#sessions.get(sessionId) !== session) throw new ComputerToolProviderError("stale_session");
          context.assertInputCurrent?.();
        });
      }
      operationSignal.throwIfAborted();
      context.assertInputCurrent?.();
      try {
        const result = await this.#provider.callTool(fence, name, arguments_, operationSignal, context);
        operationSignal.throwIfAborted();
        return result;
      } catch (error) {
        operationSignal.throwIfAborted();
        if (!retryStale || !(error instanceof ComputerToolProviderError) || error.code !== "stale_session") throw error;
        if (session.fence === fence) delete session.fence;
        return invoke(false);
      }
    };
    return invoke(true);
  }
}

function createBridgeToolDescriptors(catalog: readonly ComputerToolDescriptor[]): readonly McpToolDescriptor[] {
  return Object.freeze([
    Object.freeze({
      serverId: COMPUTER_BRIDGE_PROVIDER_ID,
      name: "list_tools",
      description: LIST_TOOLS_DESCRIPTION,
      inputSchema: Object.freeze({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: Object.freeze({
          names: Object.freeze({
            type: "array",
            maxItems: 30,
            items: Object.freeze({
              type: "string",
              enum: Object.freeze(catalog.map((tool) => tool.name))
            }),
            description: "Optional subset of computer tool names to inspect"
          })
        }),
        additionalProperties: false
      }),
      requiresPermission: true
    }),
    Object.freeze({
      serverId: COMPUTER_BRIDGE_PROVIDER_ID,
      name: "call_tool",
      description: CALL_TOOL_DESCRIPTION,
      inputSchema: Object.freeze({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: Object.freeze({
          name: Object.freeze({
            type: "string",
            enum: Object.freeze(catalog.map((tool) => tool.name)),
            description: "Tool name from list_tools"
          }),
          args: Object.freeze({
            type: "object",
            description: "Arguments object for the selected tool (pass the JSON object itself, not a serialized string)",
            additionalProperties: Object.freeze({})
          })
        }),
        required: Object.freeze(["name", "args"]),
        additionalProperties: false
      }),
      requiresPermission: true
    })
  ]);
}

function freezeToolDescriptor(tool: ComputerToolDescriptor): ComputerToolDescriptor {
  return Object.freeze({
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: freezeJsonRecord(tool.inputSchema),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: freezeJsonRecord(tool.outputSchema) }),
    ...(tool.annotations === undefined ? {} : { annotations: freezeJsonRecord(tool.annotations) })
  });
}

function freezeJsonRecord(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freezeJsonValue(item)])));
}

function freezeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeJsonValue));
  if (isRecord(value)) return freezeJsonRecord(value);
  return value;
}

function parseCallToolArguments(
  value: Readonly<Record<string, unknown>>,
  catalog: readonly ComputerToolDescriptor[]
): { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> } | { readonly error: McpCallResult } {
  const keys = Object.keys(value);
  const name = value["name"];
  const parsedArguments = parseJsonObject(value["args"]);
  if (
    keys.length !== 2
    || !keys.includes("name")
    || !keys.includes("args")
    || typeof name !== "string"
    || parsedArguments === undefined
  ) return { error: invalidWrapperArguments("call_tool", catalog) };
  return { name, arguments: parsedArguments };
}

function parseJsonObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  let candidate = value;
  if (typeof candidate === "string") {
    try { candidate = JSON.parse(candidate) as unknown; } catch { return undefined; }
  }
  return isRecord(candidate) ? candidate : undefined;
}

function invalidWrapperArguments(
  tool: "list_tools" | "call_tool",
  catalog: readonly ComputerToolDescriptor[] = []
): McpCallResult {
  const schema = tool === "list_tools"
    ? EMPTY_OBJECT_SCHEMA
    : createBridgeToolDescriptors(catalog)[1]!.inputSchema;
  return textResult({
    ok: false,
    errorCode: "INVALID_ARGS",
    data: {
      tool,
      validation_errors: [{ path: [], message: `Arguments for ${tool} do not match its strict schema.` }],
      schema
    }
  }, true);
}

function invalidSelectedToolArguments(
  name: string,
  definition: ComputerToolDescriptor,
  field?: string
): McpCallResult {
  return textResult({
    ok: false,
    errorCode: "INVALID_ARGS",
    data: {
      tool: name,
      validation_errors: [{
        path: field === undefined ? [] : [field],
        message: field === undefined
          ? "Arguments do not match the selected tool schema."
          : `Argument ${field} does not match the selected tool schema.`
      }],
      schema: definition.inputSchema
    }
  }, true);
}

function mapSelectedToolResult(
  name: string,
  result: ComputerToolCallResult,
  workspaceRoot: string,
  request: Readonly<Record<string, unknown>>
): McpCallResult {
  const data = sanitizeResultValue(computerResultData(result), workspaceRoot);
  if (result.isError === true) {
    if (isRecord(data) && data["ok"] === false && typeof data["errorCode"] === "string") {
      if (data["errorCode"] === "POSTCONDITION_NOT_SATISFIED" || data["errorCode"] === "POSTCONDITION_UNVERIFIABLE") {
        const { outcome, postcheck, ...detail } = data;
        return textResult({ ok: false, tool: name, errorCode: data["errorCode"], outcome, postcheck, data: detail }, true);
      }
      return textResult(data, true);
    }
    const raw = isRecord(data) ? data : {};
    const errorCode = [raw["code"], raw["reason"], raw["error"]].find(
      (value): value is string => typeof value === "string" && /^[a-z][a-z0-9_]{0,80}$/iu.test(value)
    ) ?? "COMPUTER_DRIVER_ERROR";
    const hint = typeof raw["hint"] === "string" ? raw["hint"].trim() : "";
    // Only suggest raising the caller's own window. Never relay an arbitrary
    // action or a replacement target from a failed driver response.
    const pid = request["pid"];
    const windowId = request["window_id"];
    return textResult({
      ok: false, errorCode,
      data: {
        message: computerResultErrorMessage(data, name),
        ...(hint ? { hint: boundedMessage(hint) } : {}),
        ...(raw["reason"] === "window_not_on_screen" && typeof pid === "number"
          ? { next_call: { tool: "bring_to_front", args: { pid, ...(typeof windowId === "number" ? { window_id: windowId } : {}) } } }
          : {})
      }
    }, true);
  }
  // Replay is a host operation and already returns the public receipt.
  if (name === "replay_trajectory" && isRecord(data) && data["ok"] === true && data["tool"] === name && isRecord(data["data"])) {
    return textResult(data);
  }
  const snapshotId = name === "get_window_state" && isRecord(data) && typeof data["snapshot_id"] === "string"
    ? data["snapshot_id"]
    : undefined;
  if (isComputerPublicToolName(name) && (COMPUTER_POSTCHECK_ACTIONS.has(name) || name === "verify_state" || name === "run_steps")
    && isRecord(data)) {
    const { observation, ...action } = data;
    const outcome = isRecord(action["outcome"]) ? action["outcome"]
      : action["effect"] === "confirmed" ? { status: "confirmed", next_step: "done" } : undefined;
    return textResult({
      ok: true, tool: name, data: action,
      ...(outcome === undefined ? {} : { outcome }),
      ...(isRecord(action["postcheck"]) ? { postcheck: action["postcheck"] } : {}),
      ...(isRecord(observation) ? { observation } : {})
    });
  }
  return textResult({
    ok: true,
    tool: name,
    ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
    data
  }, false, workspaceRoot);
}

function computerResultData(result: ComputerToolCallResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (Array.isArray(result.content)) {
    const hasNonText = result.content.some((item) => isRecord(item) && item["type"] !== "text");
    if (hasNonText) return result;
    for (const item of result.content) {
      if (!isRecord(item) || item["type"] !== "text" || typeof item["text"] !== "string") continue;
      try { return JSON.parse(item["text"]) as unknown; } catch { return item["text"]; }
    }
  }
  if (result.toolResult !== undefined) return result.toolResult;
  return result;
}

function computerResultErrorMessage(value: unknown, name: string): string {
  if (typeof value === "string" && value.trim() !== "") return boundedMessage(value);
  if (isRecord(value)) {
    for (const candidate of [value["message"], value["error"], value["stderr"]]) {
      if (typeof candidate === "string" && candidate.trim() !== "") return boundedMessage(candidate);
    }
  }
  return `Computer automation tool ${name} returned an error.`;
}

function requestCancelledResult(): McpCallResult {
  return textResult({
    ok: false,
    errorCode: "REQUEST_CANCELLED",
    data: { message: "Trajectory replay stopped because the request was cancelled." }
  }, true);
}

function textResult(value: unknown, isError = false, workspaceRoot?: string): McpCallResult {
  const safe = workspaceRoot === undefined ? value : sanitizeResultValue(value, workspaceRoot);
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    isError
  };
}

function safeErrorMessage(error: unknown): string {
  return boundedMessage(error instanceof Error ? error.message : String(error));
}

function boundedMessage(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (normalized === "") return "Computer automation request failed.";
  return normalized.length <= 8 * 1024 ? normalized : `${normalized.slice(0, 8 * 1024 - 1)}…`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function constrainWorkspacePaths(
  tool: string,
  value: Readonly<Record<string, unknown>>,
  workspaceRoot: string,
  authorize: BridgeToolCallContext["authorizeTaskPath"],
  signal: AbortSignal | undefined
): Promise<PreparedComputerPaths> {
  const canonicalRoot = await realpath(workspaceRoot).catch(() => undefined);
  const guards: Array<() => void> = [];
  let approvedReplayDirectory: string | undefined;

  async function constrainPath(key: string, value: string, use: ComputerExternalPathUse | undefined): Promise<string> {
    if (value.includes("\0") || value.trim() === "") {
      throw new ComputerWorkspacePathError(key, "Computer automation file path is invalid.");
    }
    const candidate = resolve(workspaceRoot, value);
    let boundaryError = "Computer automation file path escapes the active workspace.";
    if (isWithin(candidate, workspaceRoot)) {
      try {
        if (canonicalRoot !== undefined) await assertCanonicalPathBoundary(candidate, canonicalRoot);
        return candidate;
      } catch (error) {
        boundaryError = safeErrorMessage(error);
      }
    }
    if (canonicalRoot === undefined || authorize === undefined || use === undefined) {
      throw new ComputerWorkspacePathError(key, boundaryError);
    }
    try {
      const bound = await bindExternalComputerPath(candidate, use);
      const assertAuthorized = await authorize(use === "read_directory"
        ? { path: bound.path, operation: "read", ...(signal === undefined ? {} : { signal }) }
        : { path: bound.path, operation: "write", overwrite: bound.exists, ...(signal === undefined ? {} : { signal }) });
      const assertCurrent = () => {
        try { assertAuthorized(); bound.assertCurrent(); }
        catch (error) { throw new ComputerWorkspacePathError(key, safeErrorMessage(error)); }
      };
      assertCurrent();
      guards.push(assertCurrent);
      if (use === "read_directory") approvedReplayDirectory = bound.path;
      return bound.path;
    } catch (error) {
      throw new ComputerWorkspacePathError(key, safeErrorMessage(error));
    }
  }

  async function rewriteRecord(record: Readonly<Record<string, unknown>>, depth: number,
    currentTool?: string, step = false): Promise<Readonly<Record<string, unknown>>> {
    if (depth > 16) throw new Error("Computer automation arguments are too deeply nested.");
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === "string" && isPathArgument(key)) {
        result[key] = await constrainPath(key, item, externalComputerPathUse(currentTool, key));
      } else if (Array.isArray(item)) {
        result[key] = await rewriteArray(item, depth + 1, currentTool === "run_steps" && key === "steps");
      } else if (isRecord(item)) {
        const stepTool = step && key === "args" && record["tool"] === "click" ? "click" : undefined;
        result[key] = await rewriteRecord(item, depth + 1, stepTool);
      } else {
        result[key] = item;
      }
    }
    return result;
  }

  async function rewriteArray(items: readonly unknown[], depth: number, steps: boolean): Promise<readonly unknown[]> {
    if (depth > 16) throw new Error("Computer automation arguments are too deeply nested.");
    const result: unknown[] = [];
    // Keep approval requests in execution order when multiple steps have output paths.
    for (const item of items) {
      if (Array.isArray(item)) result.push(await rewriteArray(item, depth + 1, false));
      else if (isRecord(item)) result.push(await rewriteRecord(item, depth + 1, undefined, steps));
      else result.push(item);
    }
    return result;
  }

  const arguments_ = await rewriteRecord(value, 0, tool);
  return {
    arguments: arguments_, approvedReplayDirectory,
    assertPathsCurrent: () => { for (const guard of guards) guard(); }
  };
}

interface PreparedComputerPaths {
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly approvedReplayDirectory: string | undefined;
  assertPathsCurrent(): void;
}

type ComputerExternalPathUse = "read_directory" | "write_directory" | "write_file";

function externalComputerPathUse(tool: string | undefined, key: string): ComputerExternalPathUse | undefined {
  if ((tool === "get_window_state" || tool === "get_desktop_state") && key === "screenshot_out_file") return "write_file";
  if (tool === "click" && key === "debug_image_out") return "write_file";
  if (tool === "start_recording" && key === "output_dir") return "write_directory";
  if (tool === "replay_trajectory" && key === "dir") return "read_directory";
  return undefined;
}

async function bindExternalComputerPath(candidate: string, use: ComputerExternalPathUse): Promise<{
  readonly path: string;
  readonly exists: boolean;
  assertCurrent(): void;
}> {
  if (!isDisplayableLocalPath(candidate)) throw new Error("The external computer path is invalid.");
  let ancestor = candidate;
  const missing: string[] = [];
  for (;;) {
    try { await lstat(ancestor); break; }
    catch (error) {
      const parent = dirname(ancestor);
      if (use === "read_directory" || (error as NodeJS.ErrnoException).code !== "ENOENT" || ancestor === parent) {
        throw new Error("The external computer path is unavailable.");
      }
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
  const root = await realpath(ancestor);
  const identity = await lstat(root, { bigint: true });
  const path = resolve(root, ...missing);
  const directory = use !== "write_file";
  const valid = (info: BigIntStats, expectDirectory: boolean) => expectDirectory ? info.isDirectory() : info.isFile() && info.nlink === 1n;
  if (!isDisplayableLocalPath(path) || identity.dev === 0n || identity.ino === 0n || !valid(identity, missing.length > 0 || directory)) {
    throw new Error("The external computer path is not a regular file or directory of the requested kind.");
  }
  const assertCurrent = () => {
    const changed = () => new Error("The approved computer path changed before use.");
    try {
      const current = lstatSync(root, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino || relative(root, realpathSync.native(root)) !== ""
        || !valid(current, missing.length > 0 || directory)) throw changed();
      let cursor = root;
      for (let index = 0; index < missing.length; index += 1) {
        cursor = resolve(cursor, missing[index]!);
        let info: BigIntStats;
        try { info = lstatSync(cursor, { bigint: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
        if (!valid(info, index < missing.length - 1 || directory)) throw changed();
      }
    } catch { throw changed(); }
  };
  return { path, exists: missing.length === 0, assertCurrent };
}

class ComputerWorkspacePathError extends Error {
  constructor(readonly argument: string, message: string) {
    super(message);
    this.name = "ComputerWorkspacePathError";
  }
}

async function assertCanonicalPathBoundary(candidate: string, canonicalRoot: string): Promise<void> {
  let current = candidate;
  for (;;) {
    try {
      const canonical = await realpath(current);
      if (!isWithin(canonical, canonicalRoot)) {
        throw new Error("Computer automation file path resolves outside the active workspace.");
      }
      return;
    } catch (error) {
      if (error instanceof Error && /resolves outside/u.test(error.message)) throw error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error("Computer automation file path could not be resolved safely.");
      }
      const parent = dirname(current);
      if (parent === current) throw new Error("Computer automation file path could not be resolved safely.");
      current = parent;
    }
  }
}

function isPathArgument(key: string): boolean {
  const normalized = key.replace(/([a-z\d])([A-Z])/gu, "$1_$2").toLowerCase();
  if (normalized === "workspace_root" || normalized === "debug_image_out") return true;
  return /(?:^|_)(?:path|file|dir|directory|output|recording|trajectory)(?:$|_)/u.test(normalized);
}

function sanitizeResultValue(value: unknown, workspaceRoot: string, depth = 0): unknown {
  if (depth > 24) return "[truncated]";
  if (typeof value === "string") return redactWorkspaceRoot(value, workspaceRoot);
  if (Array.isArray(value)) return value.map((item) => sanitizeResultValue(item, workspaceRoot, depth + 1));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    redactWorkspaceRoot(key, workspaceRoot),
    sanitizeResultValue(item, workspaceRoot, depth + 1)
  ]));
}

function redactWorkspaceRoot(value: string, workspaceRoot: string): string {
  const normalizedRoot = workspaceRoot.replaceAll("\\", "/").replace(/\/$/u, "");
  const normalizedValue = value.replaceAll("\\", "/");
  if (normalizedRoot === "") return redactExternalLocalPaths(normalizedValue);
  if (process.platform !== "win32") {
    return redactExternalLocalPaths(normalizedValue.replaceAll(normalizedRoot, "."));
  }
  const comparableValue = normalizedValue.toLowerCase();
  const comparableRoot = normalizedRoot.toLowerCase();
  let redacted = "";
  let offset = 0;
  for (let match = comparableValue.indexOf(comparableRoot, offset); match >= 0; match = comparableValue.indexOf(comparableRoot, offset)) {
    redacted += `${normalizedValue.slice(offset, match)}.`;
    offset = match + normalizedRoot.length;
  }
  return redactExternalLocalPaths(`${redacted}${normalizedValue.slice(offset)}`);
}

function redactExternalLocalPaths(value: string): string {
  return value
    .replace(/\b[A-Za-z]:\/(?!\/)[^\s"'<>\])}]+/gu, "[local-path]")
    .replace(/\/(?:Users|home|tmp|var|private)\/[^\s"'<>\])}]+/gu, "[local-path]");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

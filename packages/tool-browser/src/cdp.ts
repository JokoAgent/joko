export const BROWSER_CDP_RAW_METHODS = new Set<string>([
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.describeNode",
  "DOM.resolveNode",
  "DOM.getContentQuads",
  "DOM.getBoxModel",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.focus",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Page.getLayoutMetrics",
  "Page.getFrameTree",
  "Page.handleJavaScriptDialog",
  "Runtime.callFunctionOn",
  "Runtime.releaseObject",
]);

export const BROWSER_CDP_HELPERS = new Set<string>(["nodes", "click", "type", "call"]);

export interface BrowserCdpCommand {
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface BrowserCdpStepResult {
  readonly method: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export function cdpCommandIssue(commands: readonly BrowserCdpCommand[]): string | undefined {
  if (commands.length === 0) return "cdp requires a non-empty commands array.";
  if (commands.length > 20) return "cdp accepts at most 20 commands per call.";
  const bad = commands.find(command => !BROWSER_CDP_HELPERS.has(command.method) && !BROWSER_CDP_RAW_METHODS.has(command.method));
  if (!bad) return undefined;
  return `cdp does not support "${bad.method}". Allowed helpers: nodes, click, type, call; allowed raw CDP methods: ${[...BROWSER_CDP_RAW_METHODS].join(", ")}. Use standard browser actions for navigation, tabs, screenshots, uploads, downloads, or cookies.`;
}

interface AxNode {
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly properties?: readonly { readonly name?: string; readonly value?: { readonly value?: unknown } }[];
  readonly backendDOMNodeId?: number;
  readonly parentId?: string;
  readonly nodeId?: string;
}

const AX_SKIPPED_ROLES = new Set(["none", "generic", "InlineTextBox", "LineBreak", "presentation"]);
const AX_STATES = ["disabled", "checked", "expanded", "selected", "focused", "required", "invalid"] as const;

export function compactAxTree(
  nodes: unknown,
  options: { readonly filter?: string; readonly maxChars?: number } = {},
): { readonly nodes: string; readonly count: number; readonly truncated?: true; readonly hint?: string } {
  const list = Array.isArray(nodes) ? (nodes as readonly AxNode[]) : [];
  const names = new Map<string, string>();
  for (const node of list) {
    if (typeof node.nodeId === "string" && typeof node.name?.value === "string") names.set(node.nodeId, node.name.value);
  }
  const filter = options.filter?.trim().toLowerCase();
  const maxChars = Math.max(500, Math.min(options.maxChars ?? 6_000, 20_000));
  const lines: string[] = [];
  let chars = 0;
  let matched = 0;
  for (const node of list) {
    const role = typeof node.role?.value === "string" ? node.role.value : "";
    if (node.ignored || !role || AX_SKIPPED_ROLES.has(role) || typeof node.backendDOMNodeId !== "number") continue;
    const name = typeof node.name?.value === "string" ? node.name.value.trim() : "";
    const value = node.value?.value;
    if (!name && (value === undefined || value === "")) continue;
    if (role === "StaticText" && node.parentId && (names.get(node.parentId) ?? "").includes(name)) continue;
    let line = `[${node.backendDOMNodeId}] ${role} ${JSON.stringify(name.slice(0, 160))}`;
    if (value !== undefined && value !== "") line += ` value=${JSON.stringify(String(value).slice(0, 80))}`;
    for (const property of node.properties ?? []) {
      const state = property.value?.value;
      if (!property.name || !(AX_STATES as readonly string[]).includes(property.name) || state === undefined || state === false || state === "false") continue;
      line += state === true || state === "true" ? ` ${property.name}` : ` ${property.name}=${String(state)}`;
    }
    if (filter && !line.toLowerCase().includes(filter)) continue;
    matched += 1;
    if (chars + line.length + 1 > maxChars) continue;
    chars += line.length + 1;
    lines.push(line);
  }
  return {
    nodes: lines.join("\n"),
    count: matched,
    ...(lines.length < matched
      ? { truncated: true as const, hint: `Listed the first ${lines.length} of ${matched} matching nodes; narrow with params.filter or increase maxChars.` }
      : {}),
  };
}

function boundedCdpValue(value: unknown, maxChars = 8_000): unknown {
  const limit = Math.max(500, Math.min(maxChars, 20_000));
  const json = JSON.stringify(value);
  if (json === undefined || json.length <= limit) return value;
  return {
    truncated: true,
    chars: json.length,
    preview: json.slice(0, limit),
    hint: "CDP result truncated; use a narrower command or pass params.filter to nodes.",
  };
}

function requireBackendNodeId(params: Readonly<Record<string, unknown>> | undefined): number {
  const id = params?.["node"] ?? params?.["backendNodeId"];
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
    throw new Error("CDP node helper requires a positive integer params.node (or backendNodeId) from nodes.");
  }
  return id;
}

const READ_FIELD_FN = 'function(){ return "value" in this ? this.value : this.textContent; }';
const SET_FIELD_FN = `function(text){
  if ("value" in this) {
    const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : this instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value");
    if (setter && setter.set) setter.set.call(this, text); else this.value = text;
  } else if (this.isContentEditable) {
    this.textContent = text;
  } else {
    return undefined;
  }
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return "value" in this ? this.value : this.textContent;
}`;

export type BrowserCdpSender = (method: string, params?: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>;

export async function executeBrowserCdpCommands(
  rawSend: BrowserCdpSender,
  commands: readonly BrowserCdpCommand[],
  options: { readonly maxChars?: number } = {},
): Promise<{ readonly ok: boolean; readonly results: readonly BrowserCdpStepResult[] }> {
  const issue = cdpCommandIssue(commands);
  if (issue !== undefined) throw new Error(issue);
  const send = async (method: string, params?: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    const data = await rawSend(method, params) ?? {};
    const failure = data["exceptionDetails"] as { exception?: { description?: unknown }; text?: unknown } | undefined;
    if (failure) {
      throw new Error(String(failure.exception?.description ?? failure.text ?? "Page function raised an exception.").slice(0, 500));
    }
    return data;
  };
  const callOn = async (backendNodeId: number, fn: string, args: readonly unknown[] = []): Promise<unknown> => {
    const resolved = await send("DOM.resolveNode", { backendNodeId });
    const objectId = (resolved["object"] as { objectId?: unknown } | undefined)?.objectId;
    if (typeof objectId !== "string" || objectId.length === 0) {
      throw new Error("Node is no longer attached; call nodes again for a fresh backendDOMNodeId.");
    }
    try {
      const called = await send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: fn,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        ...(args.length > 0 ? { arguments: args.map(value => ({ value })) } : {}),
      });
      return (called["result"] as { value?: unknown } | undefined)?.value;
    } finally {
      await rawSend("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  };

  const results: BrowserCdpStepResult[] = [];
  for (const { method, params } of commands) {
    try {
      let result: unknown;
      if (method === "nodes") {
        const tree = await send("Accessibility.getFullAXTree", {});
        result = compactAxTree(tree["nodes"], {
          ...(typeof params?.["filter"] === "string" ? { filter: params["filter"] } : {}),
          ...(typeof params?.["maxChars"] === "number"
            ? { maxChars: params["maxChars"] }
            : options.maxChars !== undefined
              ? { maxChars: options.maxChars }
              : {}),
        });
      } else if (method === "click") {
        const backendNodeId = requireBackendNodeId(params);
        await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
        const quads = (await send("DOM.getContentQuads", { backendNodeId }))["quads"] as number[][] | undefined;
        const quad = quads?.[0];
        if (!quad || quad.length < 8) throw new Error("Target node has no visible box and cannot be clicked.");
        const x = Math.round((quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4);
        const y = Math.round((quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        result = { clicked: backendNodeId, x, y };
      } else if (method === "type") {
        const backendNodeId = requireBackendNodeId(params);
        const text = params?.["text"];
        if (typeof text !== "string") throw new Error("CDP type helper requires string params.text.");
        await send("DOM.focus", { backendNodeId }).catch(error => {
          throw new Error(`Node cannot be focused for text input (${error instanceof Error ? error.message : String(error)}).`);
        });
        await callOn(backendNodeId, 'function(){ if (typeof this.select === "function") this.select(); }');
        await send("Input.insertText", { text });
        let via: "insertText" | "value" = "insertText";
        if (await callOn(backendNodeId, READ_FIELD_FN) !== text) {
          via = "value";
          if (await callOn(backendNodeId, SET_FIELD_FN, [text]) !== text) {
            throw new Error("Input did not take effect on the target node.");
          }
        }
        result = { typed: backendNodeId, via };
      } else if (method === "call") {
        const fn = params?.["fn"];
        if (typeof fn !== "string" || fn.trim().length === 0) {
          throw new Error('CDP call helper requires params.fn, e.g. "function(){ return this.textContent }".');
        }
        result = boundedCdpValue(await callOn(requireBackendNodeId(params), fn), options.maxChars);
      } else {
        result = boundedCdpValue(await send(method, params), options.maxChars);
      }
      results.push({ method, ok: true, ...(result === undefined ? {} : { result }) });
    } catch (error) {
      results.push({ method, ok: false, error: error instanceof Error ? error.message : String(error) });
      break;
    }
  }
  return {
    ok: results.length === commands.length && results.every(step => step.ok),
    results,
  };
}

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { COMPUTER_TOOL_PROVIDER_ID, type AdapterContext, type PromptInput } from "@joko/core";
import { PermissionDecisionKind, ToolFileAction, readDocumentOutput } from "@joko/contracts";
import {
  BrowserToolBridgeProvider, BROWSER_BRIDGE_PROVIDER_ID, CredentialManager, CredentialVault, DocumentToolBridgeProvider,
  McpRouter, OperationalBrowserState, createInternalServer, createOrchestratorApplication, localDocumentTaskRoot, type OrchestratorConfig
} from "@joko/orchestrator";
import { BoundedCommandRunner, ComputerRuntime, ComputerToolBridgeProvider, ComputerToolProvider } from "@joko/orchestrator/testing";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, waitFor } from "./fixture.js";
import { createSessionMutation, queueItemIdFrom, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

function visiblePdf(): Buffer {
  const stream = "BT /F1 24 Tf 72 760 Td (Visible report) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>"
  ];
  let output = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => { offsets.push(output.length); output += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}

it("delivers exact Word replacements through the authenticated task Tool bridge and Artifact history", async () => {
  let fixture: OrchestratorE2eFixture | undefined;
  let internal: Awaited<ReturnType<typeof createInternalServer>> | undefined;
  const dispatch: { turn?: AdapterContext } = {};
  let releaseDelivery!: () => void;
  const deliveryGate = new Promise<void>(resolve => { releaseDelivery = resolve; });
  let holdDelivery = false;
  let deliveryWaiting = false;
  try {
    fixture = await OrchestratorE2eFixture.start({
      createAdapter: profile => new class extends InstrumentedFakeAdapter {
        override async send(_input: PromptInput, context: AdapterContext): Promise<void> { dispatch.turn = context; }
      }(profile),
      createAuxiliaryServices: async (store, directory, artifacts) => {
        const vault = await CredentialVault.open(join(directory, "document-vault.key"));
        const credentials = new CredentialManager({ vault, storagePath: join(directory, "document-credentials.json") });
        await credentials.initialize();
        const mcpRouter = new McpRouter({ store, credentials, resultArtifacts: artifacts });
        await mcpRouter.initialize();
        mcpRouter.setNativeToolAdmission((...args) => fixture!.application.sessionHost.authorizeNativeBridgeTool(...args));
        mcpRouter.registerBridgeToolProvider(new DocumentToolBridgeProvider({
          store, redactText: value => credentials.redactText(value),
          artifacts: {
            ingestBytes: async (bytes, options) => {
              if (holdDelivery) {
                deliveryWaiting = true;
                await deliveryGate;
              }
              return artifacts.ingestBytes(bytes, options);
            }
          }
        }));
        return { mcpRouter };
      }
    });
    internal = await createInternalServer(fixture.application);
    const internalUrl = await internal.listen({ host: "127.0.0.1", port: 0 });
    const paired = await fixture.pair();
    const [backendId, targetId] = [...fixture.targets][0]!;
    const sessionId = sessionIdFrom(await submit(paired.clients.operation, paired.connectionId, createSessionMutation({ backendId, targetId })));
    const generation = fixture.application.store.getSession(sessionId).descriptor.binding.generation;
    const bridge = fixture.application.mcpRouter!.createPiBridgeSnapshot({ endpoint: `${internalUrl}/internal/mcp`, sessionId, targetId, expectedPiGeneration: generation });
    expect(bridge.mcpBridge.tools.filter(tool => tool.serverId === "joko-document-tools").map(tool => tool.name)).toEqual(["inspect_pdf", "make_docx", "make_pptx", "make_xlsx", "read_sheet"]);
    const call = async (markdown: string, overwrite = false, requestId = randomUUID(), outPath = "documents/report.docx") => {
      const response = await fetch(`${internalUrl}/internal/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.mcpBridge.token}`,
          "content-type": "application/json",
          "x-joko-pi-generation": String(generation)
        },
        body: JSON.stringify({
          requestId,
          sessionId,
          targetId,
          generation,
          serverId: "joko-document-tools",
          toolName: "make_docx",
          arguments: { markdown, outPath, title: "Task report", overwrite }
        })
      });
      expect(response.ok).toBe(true);
      return await response.json() as { isError: boolean; details: { mcpStructuredContent: Record<string, unknown> } };
    };
    const created = await call("# First\n\nA **real** document.");
    expect(created).toMatchObject({ isError: false, details: { mcpStructuredContent: { format: "docx", relativePath: join("documents", "report.docx") } } });
    const path = join(fixture.workspaceDirectory, "documents", "report.docx");
    const first = await readFile(path);
    expect(first.subarray(0, 2).toString("ascii")).toBe("PK");
    expect(first.length).toBe(created.details.mcpStructuredContent["bytes"]);

    const accepted = await submit(paired.clients.operation, paired.connectionId, sendInputMutation(sessionId, BigInt(generation), "Update the existing report."));
    const queueItemId = queueItemIdFrom(accepted);
    const runId = queueRunIdFrom(accepted);
    await waitFor(async () => fixture!.application.store.getQueueItem(queueItemId).state, state => state === "backend_accepted", "document Run input accepted");
    const attemptId = fixture.application.store.getQueueItem(queueItemId).attemptId;
    if (attemptId === undefined) throw new Error("The document Run has no accepted Attempt.");
    const rejectedId = randomUUID();
    const rejected = await call("# Rejected", false, rejectedId);
    expect(rejected).toMatchObject({ isError: true, details: { mcpStructuredContent: { errorCode: "FILE_EXISTS" } } });
    expect(await readFile(path)).toEqual(first);
    const replacementId = randomUUID();
    const replacement = await call("# Replacement", true, replacementId);
    expect(replacement).toMatchObject({ isError: false, details: { mcpStructuredContent: { format: "docx" } } });
    const replacementBytes = await readFile(path);
    expect(replacementBytes).not.toEqual(first);
    expect(await call("# Final version", true)).toMatchObject({ isError: false });
    const finalBytes = await readFile(path);
    expect(finalBytes).not.toEqual(replacementBytes);

    expect(await call("# Rejected", false, rejectedId)).toEqual(rejected);
    expect(await call("# Replacement", true, replacementId)).toEqual(replacement);
    expect(await call("# Conflicting request", false, replacementId, "documents/conflict.docx")).toMatchObject({
      isError: true, details: { mcpStructuredContent: { errorCode: "OUTPUT_REQUEST_CONFLICT" } }
    });
    await expect(readFile(join(fixture.workspaceDirectory, "documents", "conflict.docx"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path)).toEqual(finalBytes);
    expect(await call("# New file", true, randomUUID(), "documents/new.docx")).toMatchObject({ isError: false });
    const newBytes = await readFile(join(fixture.workspaceDirectory, "documents", "new.docx"));

    holdDelivery = true;
    const late = call("# Written before the Run ended", true).catch((error: unknown) => error);
    await waitFor(async () => deliveryWaiting, waiting => waiting, "document write verified before Artifact storage");
    expect(await readFile(path)).not.toEqual(finalBytes);
    const turn = dispatch.turn;
    if (turn === undefined) throw new Error("The document Run was not dispatched.");
    await turn.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "The report is ready." }] });
    await turn.emit({ type: "done", outcome: "completed" });
    await waitFor(async () => fixture!.application.store.getQueueItem(queueItemId).state, state => state === "completed", "document Run retired");
    releaseDelivery();
    expect(await late).toMatchObject({ isError: true });
    const reconnected = fixture.clients(paired.authKey);
    const history = await reconnected.session.listSessionTimeline({ sessionId, limit: 100 });
    const deliveries = history.events.flatMap(event => event.payload?.kind.case === "artifactProduced"
      ? [{ identity: event.identity, artifact: event.payload.kind.value.artifact }]
      : []);
    expect(deliveries).toHaveLength(3);
    const results = history.events.flatMap(event => {
      const result = readDocumentOutput(event);
      return result === undefined ? [] : [{ result, identity: event.identity }];
    });
    expect(results.map(({ result, identity }) => ({ action: result.file.action, path: result.file.relativePath,
      revision: result.file.revisionAfter, title: result.artifact.title, identity }))).toEqual([
      { action: ToolFileAction.UPDATED, path: "documents/report.docx", revision: `sha256:${createHash("sha256").update(replacementBytes).digest("hex")}`,
        title: "Task report", identity: expect.objectContaining({ runId, attemptId }) },
      { action: ToolFileAction.UPDATED, path: "documents/report.docx", revision: `sha256:${createHash("sha256").update(finalBytes).digest("hex")}`,
        title: "Task report", identity: expect.objectContaining({ runId, attemptId }) },
      { action: ToolFileAction.CREATED, path: "documents/new.docx", revision: `sha256:${createHash("sha256").update(newBytes).digest("hex")}`,
        title: "Task report", identity: expect.objectContaining({ runId, attemptId }) }
    ]);
    for (const [fileName, bytes] of [["report.docx", replacementBytes], ["report.docx", finalBytes], ["new.docx", newBytes]] as const) {
      const hash = createHash("sha256").update(bytes).digest("hex");
      const delivery = deliveries.find(({ artifact }) => artifact?.blob?.sha256Hex === hash);
      expect(delivery).toMatchObject({
        identity: { sessionId, runId, attemptId },
        artifact: { sessionId, runId, blob: { fileName, sha256Hex: hash } }
      });
      const blobId = delivery?.artifact?.blob?.blobId;
      if (blobId === undefined) throw new Error("The delivered document has no Blob identity.");
      const { ticket } = await reconnected.artifact.getBlobDownloadTicket({ blobId });
      if (ticket === undefined) throw new Error("The document download ticket is unavailable.");
      const download = await fetch(`${fixture.baseUrl}${ticket.relativeEndpoint}`, { headers: { authorization: `Bearer ${paired.authKey}` } });
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
    }
    bridge.revoke();
  } finally {
    releaseDelivery();
    await internal?.close();
    await fixture?.close();
  }
});

it("binds external document and Computer paths to the authenticated owner input and current directory approvals", () => verifyExternalPaths());

interface WindowProbe {
  readonly executablePath: string;
  readonly pid: number;
  readonly windowId: number;
  readonly retiredWindowId: number;
  verify(file: string): Promise<void>;
  verifyZoom(file: string, width: number, height: number): Promise<void>;
  verifyClick(x: number, y: number): Promise<void>;
}

const executablePath = process.env.JOKO_CI_WINDOW_DRIVER;
const packagedComputer = process.env.JOKO_CI_PACKAGED_COMPUTER === "1";
if (packagedComputer && !executablePath) throw new Error("Missing the released Windows Computer driver.");

async function computerRuntime() {
  if (!packagedComputer) return { ComputerToolBridgeProvider, ComputerToolProvider };
  // Use native Node resolution from the actual packaged service, outside Vitest's workspace resolver.
  const root = await realpath(fileURLToPath(new URL("../../desktop/release/win-unpacked/resources/orchestrator-runtime/", import.meta.url)));
  const load = createRequire(join(root, "dist/computer-tool-bridge.js"));
  for (const id of ["./computer-tool-bridge.js", "@joko/tool-computer", "sharp"]) {
    const path = relative(root, await realpath(load.resolve(id)));
    if (isAbsolute(path) || path.startsWith("..")) throw new Error(`Packaged ${id} resolved outside the Desktop runtime.`);
    console.info("Packaged Computer dependency", path);
  }
  return {
    ComputerToolBridgeProvider: load("./computer-tool-bridge.js").ComputerToolBridgeProvider as typeof ComputerToolBridgeProvider,
    ComputerToolProvider: load("@joko/tool-computer").ComputerToolProvider as typeof ComputerToolProvider
  };
}

if (packagedComputer) it("writes only the fresh browser field identified by the packaged Windows Computer runtime", async () => {
  expect([process.platform, process.env.GITHUB_ACTIONS, process.env.JOKO_CI_RUNNER_ENVIRONMENT]).toEqual(["win32", "true", "github-hosted"]);
  const chrome = process.env.JOKO_BROWSER_EXECUTABLE;
  if (!chrome || !executablePath) throw new Error("Missing the installed browser or verified driver.");
  const runtime = await computerRuntime();
  const root = await mkdtemp(join(tmpdir(), "joko-browser-"));
  const workspace = join(root, "Original project");
  let server: Awaited<ReturnType<typeof chromium.launchServer>> | undefined;
  let provider: ComputerToolProvider | undefined;
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
    server = await chromium.launchServer({ executablePath: chrome, host: "127.0.0.1", headless: false,
      args: ["--enable-automation", "--force-renderer-accessibility=complete", "--disk-cache-dir=" + join(workspace, "cache")] });
    const browser = await chromium.connect(server.wsEndpoint());
    // Bind to the browser on this launch pipe, never a renderer or a
    // different Chrome window selected by a global title search.
    const host = await browser.newBrowserCDPSession();
    const processes = (await host.send("SystemInfo.getProcessInfo")).processInfo.filter(row => row.type === "browser");
    expect(processes).toHaveLength(1);
    const pid = processes[0]!.id;
    expect(pid).toBeGreaterThan(0);
    const args = (await host.send("Browser.getBrowserCommandLine")).arguments;
    expect(args.includes("--disk-cache-dir=" + join(workspace, "cache"))).toBe(true);
    console.info("Isolated browser", { version: browser.version(), sameLauncher: server.process().pid === pid });
    await host.detach();
    const page = await browser.newPage();
    const title = "Joko field " + randomUUID();
    await page.setContent(`<title>${title}</title><input aria-label="Untouched" value="keep">
      <input aria-label="First field"><output>0</output>
      <script>document.onkeydown = () => document.querySelector("output").textContent = "keydown";</script>`);
    const untouched = page.getByLabel("Untouched", { exact: true });
    await untouched.focus();
    provider = new runtime.ComputerToolProvider({ executablePath, allowedPids: [pid], decorateCursor: false });
    const tools = provider;
    const session = await tools.openSession("browser-field-" + pid);
    const signal = AbortSignal.timeout(90_000);
    let reportedUnavailable = false;
    const windows = async (workspace_root?: string) => {
      const result = await tools.callTool(session, "list_windows", {
        pid, on_screen_only: true, ...(workspace_root && { process_name: "chrome", query: title, workspace_root })
      }, signal);
      expect(result.isError).not.toBe(true);
      if (!reportedUnavailable && result.structuredContent?.["enrichment"] === "unavailable") {
        console.info("The packaged system process query was unavailable.");
        reportedUnavailable = true;
      }
      const rows = result.structuredContent?.["windows"];
      if (!Array.isArray(rows)) throw new Error("No window list for the isolated process.");
      return rows;
    };
    const original = await waitFor(async () => (await windows()).filter(row => row.pid === pid).map(row => ({
      id: row.window_id, titled: row.title?.includes(title) === true, hasName: !!row.process?.name, hasCommand: !!row.process?.command,
      named: row.process?.name?.toLowerCase() === "chrome.exe",
      inWorkspace: row.process?.command?.includes(workspace) === true, identified: row.identity?.workspace_root === workspace
    })), rows => rows.some(row => row.titled), "the Chromium window title in its original process", 15_000);
    const matching = original.filter(row => row.titled);
    expect(matching).toHaveLength(1);
    console.info("Isolated window", matching[0]);
    const found = await waitFor(() => windows(workspace), rows => rows.length > 0, "the original browser and workspace", 15_000);
    expect(found).toHaveLength(1);
    const [window] = found;
    expect(window.pid).toBe(pid);
    expect(window.window_id).toBe(matching[0]!.id);
    expect(window.title).toContain(title);
    expect(window.process.name.toLowerCase()).toBe("chrome.exe");
    expect(window.window_id).toBeGreaterThan(0);
    expect(window.identity?.kind).toBe("browser");
    expect(window.identity?.workspace_root).toBe(workspace);
    expect(window.identity?.hints).toEqual([expect.stringMatching(/set_value.*element_token.*type_text/u)]);
    expect(await windows(join(root, "Original"))).toHaveLength(0);
    const target = { pid, window_id: window.window_id };
    const field = async (label: string) => {
      const state = await tools.callTool(session, "get_window_state", { ...target, include_screenshot: false, query: label }, signal);
      expect(state.isError).not.toBe(true);
      const payload = state.structuredContent;
      const snapshot_id = payload?.["snapshot_id"];
      expect(snapshot_id).toEqual(expect.any(String));
      // The public tree omits duplicate element metadata when it has indexed
      // Markdown. Use only a reference actually returned by this observation.
      const tree = payload?.["tree_markdown"], elements = payload?.["elements"];
      if (typeof tree === "string" && tree.trim()) {
        const matches = tree.split("\n").filter(line => line.includes(label)).flatMap(line => [...line.matchAll(/\[(\d+)\]/gu)]);
        expect(matches).toHaveLength(1);
        return { snapshot_id, element_index: Number(matches[0]![1]) };
      }
      if (!Array.isArray(elements)) throw new Error("Missing the original window's accessibility elements.");
      const matches = elements.filter(item => [item.label, item.name, item.title].includes(label));
      expect(matches).toHaveLength(1);
      const element_token: unknown = matches[0].element_token;
      expect(element_token).toEqual(expect.any(String));
      return { snapshot_id, element_token };
    };
    const retired = await field("First field");
    await page.getByLabel("First field").evaluate(input => input.replaceWith(Object.assign(document.createElement("input"), {
      ariaLabel: "Current field"
    })));
    const current = await field("Current field");
    expect(current.snapshot_id).not.toBe(retired.snapshot_id);
    const fill = (reference: typeof current, value: string) => tools.callTool(session, "set_value", { ...target, ...reference, value }, signal);
    await expect(fill(retired, "obsolete")).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    const editor = page.getByLabel("Current field", { exact: true });
    expect(await editor.inputValue()).toBe("");
    const applied = await fill(current, "approved");
    expect(applied.isError, String(applied.structuredContent?.["errorCode"])).not.toBe(true);
    await waitFor(() => editor.inputValue(), value => value === "approved", "the approved field in Chromium", 5_000);
    expect(await untouched.inputValue()).toBe("keep");
    expect(await page.locator("output").textContent()).toBe("0");
  } finally {
    try { await provider?.closeAll(); } finally {
      try { await server?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
    }
  }
}, 120_000);

if (executablePath) it.each(["plain", "password", "mask", "virtual", "virtual-password", "virtual-readonly"] as const)("checks the focused Windows editor (%s) before input", async mode => {
  expect([process.platform, process.env.GITHUB_ACTIONS, process.env.JOKO_CI_RUNNER_ENVIRONMENT]).toEqual(["win32", "true", "github-hosted"]);
  const script = fileURLToPath(new URL("./computer-path-window.ps1", import.meta.url));
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script, "-Editor", mode],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const commands = new BoundedCommandRunner();
  const probes: Array<{
    timeoutMs: number; mta: boolean; spawnMs?: number; elapsedMs?: number; failure?: string;
    exit?: number | null; signal?: string | null; truncated?: boolean;
    output?: string; stdoutBytes?: number; stderrBytes?: number; unsupportedProperty?: string;
  }> = [];
  const runtime = new ComputerRuntime({ executablePath, runner: {
    async run(request) {
      // Only record bounded probe metadata, never driver output or a UIA sample.
      if (!request.systemPowerShellOnly) return commands.run(request);
      const probe: typeof probes[number] = { timeoutMs: request.timeoutMs, mta: request.arguments?.includes("-Mta") === true };
      probes.push(probe);
      const start = performance.now();
      try {
        const result = await commands.run({ ...request, onSpawn: pid => {
          probe.spawnMs = Math.round(performance.now() - start);
          request.onSpawn?.(pid);
        } });
        probe.exit = result.exitCode;
        probe.signal = result.signal;
        probe.truncated = result.stdoutTruncated || result.stderrTruncated;
        probe.stdoutBytes = Buffer.byteLength(result.stdout);
        probe.stderrBytes = Buffer.byteLength(result.stderr);
        const output = result.stdout.trim(), error = result.stderr.trim();
        probe.output = output === "ordinary" || output === "password" ? output
          : output.startsWith("[") ? "samples" : output ? "unexpected" : "empty";
        if (/^AutomationElementIdentifiers\.[A-Za-z]+Property$/u.test(error)) probe.unsupportedProperty = error;
        return result;
      } catch (error) {
        const kind = error instanceof Error && "kind" in error ? error.kind : undefined;
        probe.failure = kind === "timeout" || kind === "spawn" ? kind : request.signal?.aborted ? "cancelled" : "error";
        throw error;
      } finally {
        probe.elapsedMs = Math.round(performance.now() - start);
      }
    }
  } });
  const checkProbe = (action: string, before: number, data?: unknown) => {
    const reason = data && typeof data === "object" && "reason" in data ? data.reason : undefined;
    const message = JSON.stringify({ mode, action, before, probes,
      reason: typeof reason === "string" && ["focus-unconfirmed", "password-property-unsupported",
        "control-type-unsupported", "unavailable"].includes(reason) ? reason : undefined });
    expect(probes.length, message).toBe(before + 1);
    expect(probes[before], message).toMatchObject({ timeoutMs: 3000, mta: true });
    return message;
  };
  const provider = new ComputerToolProvider({ runtime, allowedPids: [child.pid!], decorateCursor: false });
  try {
    const [handle] = await once(child.stdout, "data", { signal: AbortSignal.timeout(20_000) });
    const [window_id = 0, retired = 0, owner] = String(handle).trim().split(/\s+/u).map(Number);
    const pid = child.pid!;
    expect(owner).toBe(pid);
    expect(pid > 0 && window_id > 0 && retired > 0 && window_id !== retired).toBe(true);
    const signal = AbortSignal.timeout(30_000);
    const expected = mode === "virtual-readonly" ? "unavailable"
      : mode === "plain" || mode === "virtual" ? "ordinary" : "password";
    const focus = async (label: string, owner: number, hwnd: number, verdict: string) => {
      const before = probes.length;
      const result = await runtime.windowsFocus(owner, hwnd, signal);
      const message = checkProbe(label, before);
      expect(result, message).toBe(verdict);
      if (verdict === "unavailable") {
        expect(probes[before], message).toMatchObject({ exit: 0, signal: null, truncated: false, output: "samples", stderrBytes: 0 });
        expect(probes[before]!.stdoutBytes, message).toBeGreaterThan(0);
      }
    };
    await focus("initial", pid, window_id, expected);
    expect(child.exitCode).toBeNull();
    await focus("wrong-owner", process.pid, window_id, "focus-unconfirmed");
    await focus("retired", pid, retired, "focus-unconfirmed");
    await focus("recheck", pid, window_id, expected);
    if (expected === "password") {
      const session = await provider.openSession("secure-editor-" + mode);
      const beforeTyping = probes.length;
      const typed = await provider.callTool(session, "type_text", { pid, window_id, text: "blocked" }, signal);
      expect(typed, checkProbe("type_text", beforeTyping, typed.structuredContent?.["data"]))
        .toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      const beforePaste = probes.length;
      const paste = await provider.callTool(session, "run_steps", { pid, window_id, steps: [
        { tool: "hotkey", args: { keys: ["ctrl", "v"] } },
        { tool: "press_key", args: { key: "return" } }
      ] }, signal);
      expect(paste, checkProbe("run_steps", beforePaste, paste.structuredContent?.["data"])).toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD", failed_step: 0, completed_steps: 0 }
      });
      expect(child.exitCode).toBeNull();
    }
  } finally {
    try { await provider.closeAll(); } finally {
      if (child.exitCode === null && child.pid) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
  }
}, 60_000);

if (executablePath) it("captures the original Windows fixture through the released Computer driver and reauthorizes replay output", async () => {
  expect([process.platform, process.env.GITHUB_ACTIONS, process.env.JOKO_CI_RUNNER_ENVIRONMENT]).toEqual(["win32", "true", "github-hosted"]);
  const script = fileURLToPath(new URL("./computer-path-window.ps1", import.meta.url));
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script];
  const target = spawn("powershell.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const [handle] = await once(target.stdout, "data", { signal: AbortSignal.timeout(20_000) });
    const [windowId = 0, retiredWindowId = 0] = String(handle).trim().split(/\s+/u).map(Number);
    expect(Number.isSafeInteger(windowId) && windowId > 0).toBe(true);
    expect(Number.isSafeInteger(retiredWindowId) && retiredWindowId > 0 && retiredWindowId !== windowId).toBe(true);
    let delivery = "";
    target.stdout.on("data", bytes => { delivery += bytes.toString(); });
    const inspect = async (file: string, ...options: string[]) => {
      expect(target.exitCode).toBeNull();
      const { stdout } = await promisify(execFile)("powershell.exe", [...args, "-VerifyImage", file, ...options],
        { windowsHide: true, timeout: 15_000 });
      return stdout.trim();
    };
    await verifyExternalPaths({ executablePath, pid: target.pid!, windowId, retiredWindowId,
      async verify(file) { expect(await inspect(file)).toBe("verified"); },
      async verifyZoom(file, width, height) { expect(await inspect(file, "-Zoom")).toBe(`${width} ${height}`); },
      async verifyClick(x, y) {
        await waitFor(async () => delivery, text => text.includes("\n"), "original window click", 5_000);
        const click = /^Left (\d+) (\d+)$/u.exec(delivery.trim());
        expect(click, delivery).not.toBeNull();
        // DWM may omit the invisible resize margins from the captured frame.
        expect(Math.abs(Number(click![1]) - x), delivery).toBeLessThanOrEqual(10);
        expect(Math.abs(Number(click![2]) - y), delivery).toBeLessThanOrEqual(10);
      }
    });
  } finally {
    if (target.exitCode === null && target.pid) {
      const exited = once(target, "exit");
      target.kill();
      await exited;
    }
  }
}, 150_000);

async function verifyExternalPaths(probe?: WindowProbe): Promise<void> {
  const snapshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4P4Ph/wwGAA0mAy+pQWBxAAAAAElFTkSuQmCC", "base64");
  const rendered: string[] = [];
  let fixture: OrchestratorE2eFixture | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({
      profiles: [{ ...PI_LIKE_PROFILE, capabilities: [
        ...PI_LIKE_PROFILE.capabilities, { key: "workspace.extra_dirs", supported: true }
      ] }],
      createAdapter: profile => new class extends InstrumentedFakeAdapter {
        override async send(): Promise<void> {}
        async setExtraDirectories(): Promise<void> {}
      }(profile),
      createAuxiliaryServices: async (store, directory, artifacts) => {
        const vault = await CredentialVault.open(join(directory, "external-document-vault.key"));
        const credentials = new CredentialManager({ vault, storagePath: join(directory, "external-document-credentials.json") });
        await credentials.initialize();
        const mcpRouter = new McpRouter({ store, credentials, resultArtifacts: artifacts });
        await mcpRouter.initialize();
        mcpRouter.setNativeToolAdmission((...args) => fixture!.application.sessionHost.authorizeNativeBridgeTool(...args));
        mcpRouter.registerBridgeToolProvider(new DocumentToolBridgeProvider({ store, artifacts, redactText: value => credentials.redactText(value) }));
        mcpRouter.registerBridgeToolProvider(new BrowserToolBridgeProvider({
          browser: { id: "browser", generation: 1, targetMode: "sidebar" } as never,
          state: new OperationalBrowserState(store), artifacts, transfers: {} as never,
          renderer: {
            taskRoot: context => localDocumentTaskRoot(store, context),
            capture: async source => {
              if (!("html" in source)) throw new Error("Expected an HTML snapshot.");
              rendered.push(source.html);
              return { blockedRequests: 0, fontsReady: true, images: [{ buffer: snapshot, width: 2, height: 1 }] };
            }
          }
        }));
        type Provider = ConstructorParameters<typeof ComputerToolBridgeProvider>[0]["provider"];
        const simulatedDriver = {
          openSession: async (sessionId: string) => ({ sessionId, generation: 1, token: sessionId }),
          listTools: async () => [
            { name: "get_window_state", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
            { name: "replay_trajectory", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
          ],
          callTool: async (...[, name, args, signal, context]: Parameters<Provider["callTool"]>) => {
            context?.assertInputCurrent?.();
            if (name === "replay_trajectory") {
              if (!context?.prepareReplayActionPaths || !context.approvedReplayDirectory || context.approvedReplayDirectory !== args["dir"]) throw new Error("Missing replay approval.");
              const step = JSON.parse(await readFile(join(context.approvedReplayDirectory, "turn-001", "action.json"), "utf8"));
              const prepared = await context.prepareReplayActionPaths(step.tool, step.arguments, signal);
              context.assertInputCurrent?.();
              prepared.assertPathsCurrent();
              args = prepared.arguments;
            }
            await writeFile(String(args["screenshot_out_file"]), "window fixture bytes");
            return { structuredContent: { snapshot_id: "original-window-capture" } };
          },
          closeSession: async () => undefined,
          closeProductSession: async () => undefined,
          closeAll: async () => undefined
        };
        const runtime = await computerRuntime();
        const provider = probe ? new runtime.ComputerToolProvider({ executablePath: probe.executablePath, allowedPids: [probe.pid], decorateCursor: false })
          : simulatedDriver as unknown as Provider;
        const computer = new runtime.ComputerToolBridgeProvider({ provider, store, artifacts,
          enabledForNewSessions: () => true });
        await computer.prepare();
        mcpRouter.registerBridgeToolProvider(computer);
        return { mcpRouter };
      }
    });
    const { store, mcpRouter, sessionHost } = fixture.application;
    const router = mcpRouter!;
    const paired = await fixture.pair("Document path owner");
    const [backendId, targetId] = [...fixture.targets][0]!;
    const sessionId = sessionIdFrom(await submit(paired.clients.operation, paired.connectionId, createSessionMutation({ backendId, targetId })));
    const generation = store.getSession(sessionId).descriptor.binding.generation;
    const directory = await realpath(fixture.rootDirectory);
    const selected = join(directory, "approved");
    await mkdir(selected);
    const approval = await sessionHost.extraDirectories.add({ workspaceId: "workspace-main", serverPath: selected, access: "read_only" });
    const oneShotInput = join(directory, "manual.csv");
    const selectedInput = join(selected, "approved.csv");
    await Promise.all([writeFile(oneShotInput, "label,value\nmanual,42\n"), writeFile(selectedInput, "label,value\napproved,17\n")]);
    const bridge = router.createPiBridgeSnapshot({ endpoint: `${fixture.baseUrl}/internal/mcp`, sessionId, targetId, expectedPiGeneration: generation });
    const call = (toolName: string, arguments_: Record<string, unknown>, requestId = randomUUID()) => router.executeBridgeCall({
      authorization: `Bearer ${bridge.mcpBridge.token}`, requestId, sessionId, targetId, generation,
      serverId: "joko-document-tools", toolName, arguments: arguments_
    });
    const computerCall = (name: string, args: Record<string, unknown>) => router.executeBridgeCall({
      authorization: `Bearer ${bridge.mcpBridge.token}`, requestId: randomUUID(), sessionId, targetId, generation,
      serverId: COMPUTER_TOOL_PROVIDER_ID, toolName: "call_tool",
      arguments: { name, args }
    });
    const render = (args: Record<string, unknown>) => router.executeBridgeCall({
      authorization: `Bearer ${bridge.mcpBridge.token}`, requestId: randomUUID(), sessionId, targetId, generation,
      serverId: BROWSER_BRIDGE_PROVIDER_ID, toolName: "call_tool",
      arguments: { name: "browser", args: { action: "render", ...args } }
    });
    const windowState = (path: string) => ({ pid: probe?.pid ?? 7, window_id: probe?.windowId ?? 2,
      capture_mode: "vision", include_screenshot: true, screenshot_out_file: path });
    const screenshot = (path: string) => computerCall("get_window_state", windowState(path));
    const failure = { isError: true, details: { mcpStructuredContent: { errorCode: "PATH_NOT_ALLOWED" } } };
    const screenshotPath = join(directory, "window.png");
    await expect(call("read_sheet", { path: oneShotInput })).resolves.toMatchObject(failure);
    await expect(screenshot(screenshotPath)).resolves.toMatchObject({ isError: true });
    const htmlPath = join(directory, "preview.html");
    const resource = join(directory, "tile.png");
    const renderedPath = join(directory, "preview.png");
    await writeFile(htmlPath, '<img src="tile.png">');
    await writeFile(resource, snapshot);
    await expect(render({ htmlPath })).resolves.toMatchObject({ isError: true });
    const accepted = await submit(paired.clients.operation, paired.connectionId, sendInputMutation(sessionId, BigInt(generation), "Work with the specified document paths."));
    const queueItemId = queueItemIdFrom(accepted), runId = queueRunIdFrom(accepted);
    const queue = await waitFor(async () => store.getQueueItem(queueItemId), item => item.state === "backend_accepted", "document path owner accepted");
    const open = () => store.listInteractions({ sessionId, runId, status: "open" });
    const answer = async (summary: string, decision: PermissionDecisionKind, replay = false) => {
      const [interaction] = await waitFor(async () => open(), items => items.length === 1, "document path interaction");
      expect(interaction).toMatchObject({ sessionId, runId, attemptId: queue.attemptId, operationId: queue.operationId,
        payload: { kind: "permission", summary, choices: ["allow_once", "deny_once"] } });
      if (replay) expect(interaction!.payload).toMatchObject({ risk: "high", toolName: COMPUTER_TOOL_PROVIDER_ID + "/call_tool" });
      const visible = (await paired.clients.interaction.getInteraction({ interactionId: interaction!.id })).interaction;
      expect(visible).toMatchObject({ sessionId, runId, attemptId: queue.attemptId, request: { case: "permission",
        value: { explanation: summary, allowedDecisions: [PermissionDecisionKind.ALLOW_ONCE, PermissionDecisionKind.DENY_ONCE] } } });
      await submit(paired.clients.operation, paired.connectionId, resolvePermissionMutation({
        connectionId: paired.connectionId, interactionId: interaction!.id, generation: BigInt(interaction!.generation), decision
      }));
    };
    const blocked = render({ htmlPath });
    await answer(`Read\n${htmlPath}`, PermissionDecisionKind.ALLOW_ONCE);
    await answer(`Read\n${resource}`, PermissionDecisionKind.DENY_ONCE);
    await expect(blocked).resolves.toMatchObject({ isError: true });
    await expect(render({ htmlPath, outPath: join(selected, "draft.png") })).resolves.toMatchObject({ isError: true });
    expect(rendered).toEqual([]);
    expect(open()).toHaveLength(0);
    const originalRender = render({ htmlPath, shots: [{ outPath: renderedPath }] });
    await answer(`Write\n${renderedPath}`, PermissionDecisionKind.ALLOW_ONCE);
    await answer(`Read\n${htmlPath}`, PermissionDecisionKind.ALLOW_ONCE);
    await answer(`Read\n${resource}`, PermissionDecisionKind.ALLOW_ONCE);
    await expect(originalRender).resolves.toMatchObject({ isError: false });
    expect(rendered).toEqual([expect.stringContaining("data:image/png;base64,")]);
    expect(await readFile(renderedPath)).toEqual(snapshot);
    const refusedOverwrite = render({ html: "second", outPath: renderedPath, overwrite: true });
    await answer(`Write (may replace)\n${renderedPath}`, PermissionDecisionKind.DENY_ONCE);
    await expect(refusedOverwrite).resolves.toMatchObject({ isError: true });
    expect(rendered).toHaveLength(1);
    expect(open()).toHaveLength(0);
    const deniedRead = call("read_sheet", { path: oneShotInput });
    await answer(`Read\n${oneShotInput}`, PermissionDecisionKind.DENY_ONCE);
    await expect(deniedRead).resolves.toMatchObject(failure);
    const approvedRead = call("read_sheet", { path: oneShotInput });
    await answer(`Read\n${oneShotInput}`, PermissionDecisionKind.ALLOW_ONCE);
    expect((await approvedRead).details?.["mcpStructuredContent"]).toMatchObject({ rows: [["label", "value"], ["manual", "42"]] });
    expect((await call("read_sheet", { path: selectedInput })).details?.["mcpStructuredContent"])
      .toMatchObject({ rows: [["label", "value"], ["approved", "17"]] });
    const imagePath = join(selected, "figure.gif");
    await writeFile(imagePath, Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
    await expect(call("make_pptx", { outPath: "presentation.pptx", slides: [{ layout: "image", title: "Figure", imagePath }] }))
      .resolves.toMatchObject({ isError: false, details: { mcpStructuredContent: { format: "pptx", slides: 1 } } });
    expect((await readFile(join(fixture.workspaceDirectory, "presentation.pptx"))).includes("ppt/media/")).toBe(true);
    const pdfPath = join(selected, "summary.pdf");
    await writeFile(pdfPath, visiblePdf());
    await expect(call("inspect_pdf", { path: pdfPath })).resolves.toMatchObject({
      isError: false, details: { mcpStructuredContent: { numPages: 1, pagesInspected: 1 } }
    });

    const readOnlyOutput = join(selected, "blocked.docx");
    await expect(call("make_docx", { outPath: readOnlyOutput, markdown: "# Blocked" })).resolves.toMatchObject(failure);
    const readOnlyScreenshot = join(selected, "blocked.png");
    await expect(screenshot(readOnlyScreenshot)).resolves.toMatchObject({ isError: true });
    expect(open()).toHaveLength(0);
    await expect(readFile(readOnlyOutput)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(readOnlyScreenshot)).rejects.toMatchObject({ code: "ENOENT" });
    const deniedScreenshot = screenshot(screenshotPath);
    await answer(`Write\n${screenshotPath}`, PermissionDecisionKind.DENY_ONCE);
    await expect(deniedScreenshot).resolves.toMatchObject({ isError: true });
    await expect(readFile(screenshotPath)).rejects.toMatchObject({ code: "ENOENT" });
    if (probe) {
      const observed = await computerCall("list_windows", { pid: probe.pid, on_screen_only: true });
      expect(observed.isError).toBe(false);
      const block = observed.content[0];
      if (!block || typeof block !== "object" || !("text" in block) || typeof block.text !== "string") {
        throw new Error("Missing driver window enumeration.");
      }
      const result: unknown = JSON.parse(block.text);
      expect(result).toMatchObject({ ok: true, data: { windows: expect.arrayContaining([expect.objectContaining({
        pid: probe.pid, window_id: probe.windowId, title: "Joko Computer path test", is_on_screen: true
      })]) } });
    }
    const approvedScreenshot = screenshot(screenshotPath);
    await answer(`Write\n${screenshotPath}`, PermissionDecisionKind.ALLOW_ONCE);
    const captured = await approvedScreenshot;
    expect(captured, JSON.stringify(captured)).toMatchObject({ isError: false });
    if (!probe) expect(await readFile(screenshotPath, "utf8")).toBe("window fixture bytes");
    else {
      await probe.verify(screenshotPath);
      const visual = await computerCall("get_window_state", {
        pid: probe.pid, window_id: probe.windowId, include_accessibility_tree: false
      });
      expect(visual.isError).toBe(false);
      const [image, state] = visual.content;
      if (!image || typeof image !== "object" || !("data" in image) || typeof image.data !== "string"
        || !state || typeof state !== "object" || !("text" in state) || typeof state.text !== "string") {
        throw new Error("Missing the owned image or window result.");
      }
      const pixels = Buffer.from(image.data, "base64");
      expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
      const receipt = JSON.parse(state.text);
      expect(receipt).toMatchObject({ ok: true, data: { screenshot: { artifact_id: expect.any(String), mime_type: "image/png" } } });
      for (const key of ["snapshot_id", "elements", "tree_markdown", "screenshot_file_path"]) {
        expect(receipt).not.toHaveProperty(key);
        expect(receipt.data).not.toHaveProperty(key);
      }
      expect(visual.details?.["jokoMcpBridge"]).toMatchObject({ artifactOutputs: [{ blob: {
        id: receipt.data.screenshot.artifact_id, sha256: createHash("sha256").update(pixels).digest("hex"), byteLength: pixels.byteLength
      } }] });
      const owned = join(directory, "owned-window-image.png");
      await writeFile(owned, pixels);
      await probe.verify(owned);
      const target = { pid: probe.pid, window_id: probe.windowId };
      const width = pixels.readUInt32BE(16), height = pixels.readUInt32BE(20);
      const x = Math.floor(width * 0.75), y = Math.floor(height * 0.6);
      const zoom = await computerCall("zoom", { ...target, x1: x - 40, x2: x + 40, y1: y - 30, y2: y + 30 });
      expect(zoom.isError, zoom.isError ? JSON.stringify(zoom.content) : undefined).toBe(false);
      const [crop, zoomState] = zoom.content;
      if (!crop || typeof crop !== "object" || !("data" in crop) || typeof crop.data !== "string"
        || !zoomState || typeof zoomState !== "object" || !("text" in zoomState) || typeof zoomState.text !== "string") {
        throw new Error("Missing the original window zoom or its receipt.");
      }
      const jpeg = Buffer.from(crop.data, "base64");
      expect(crop).toMatchObject({ type: "image", mimeType: "image/jpeg" });
      const zoomReceipt = JSON.parse(zoomState.text);
      expect(zoomReceipt).toMatchObject({ ok: true, data: { screenshot: {
        artifact_id: expect.any(String), mime_type: "image/jpeg", width: expect.any(Number), height: expect.any(Number)
      } } });
      const region = zoomReceipt.data.screenshot;
      expect(region.artifact_id).not.toBe(receipt.data.screenshot.artifact_id);
      expect(region.width).toBeLessThan(width);
      expect(region.height).toBeLessThan(height);
      expect(zoom.details?.["jokoMcpBridge"]).toMatchObject({ artifactOutputs: [{ blob: {
        id: region.artifact_id, sha256: createHash("sha256").update(jpeg).digest("hex"), byteLength: jpeg.byteLength
      } }] });
      const cropped = join(directory, "owned-window-zoom.jpg");
      await writeFile(cropped, jpeg);
      await probe.verifyZoom(cropped, region.width, region.height);
      const clicked = await computerCall("click", { ...target, delivery_mode: "background", from_zoom: true,
        x: Math.floor(region.width / 2), y: Math.floor(region.height / 2) });
      expect(clicked, JSON.stringify(clicked.content)).toMatchObject({ isError: false });
      await probe.verifyClick(x, y);
      expect(open()).toHaveLength(0);
    }
    {
      const recording = join(directory, "external-recording");
      const turn = join(recording, "turn-001");
      const replayed = join(directory, "second-capture.png");
      await mkdir(turn, { recursive: true });
      await writeFile(join(turn, "action.json"), JSON.stringify({ tool: "get_window_state", arguments: windowState(replayed) }));
      const args = { dir: recording, delay_ms: 0 };
      const replay = () => computerCall("replay_trajectory", args);
      // A replay needs independent high-risk consent on every call, before either path grant.
      const summary = JSON.stringify({ name: "replay_trajectory", args });
      const rejected = expect(replay()).rejects.toThrow("MCP App tool was not approved.");
      await answer(summary, PermissionDecisionKind.DENY_ONCE, true);
      await rejected;
      expect(open()).toHaveLength(0);
      await expect(readFile(replayed)).rejects.toMatchObject({ code: "ENOENT" });
      const refused = replay();
      await answer(summary, PermissionDecisionKind.ALLOW_ONCE, true);
      await answer(`Read\n${recording}`, PermissionDecisionKind.ALLOW_ONCE);
      await answer(`Write\n${replayed}`, PermissionDecisionKind.DENY_ONCE);
      await expect(refused).resolves.toMatchObject({ isError: true });
      await expect(readFile(replayed)).rejects.toMatchObject({ code: "ENOENT" });
      const allowed = replay();
      await answer(summary, PermissionDecisionKind.ALLOW_ONCE, true);
      await answer(`Read\n${recording}`, PermissionDecisionKind.ALLOW_ONCE);
      await answer(`Write\n${replayed}`, PermissionDecisionKind.ALLOW_ONCE);
      const replayedResult = await allowed;
      expect(replayedResult, JSON.stringify(replayedResult)).toMatchObject({ isError: false });
      if (probe) {
        const receipt = replayedResult.content[0];
        if (!receipt || typeof receipt !== "object" || !("text" in receipt) || typeof receipt.text !== "string") {
          throw new Error("Missing the approved window replay receipt.");
        }
        expect(JSON.parse(receipt.text)).toMatchObject({ ok: true, tool: "replay_trajectory", data: {
          attempted: 1, succeeded: 1, failed: 0, turns: [{ tool: "get_window_state", ok: true }]
        } });
        await probe.verify(replayed);
        const stale = await computerCall("get_window_state", {
          pid: probe.pid, window_id: probe.retiredWindowId, include_screenshot: false
        });
        expect(stale, JSON.stringify(stale)).toMatchObject({ isError: true });
        const block = stale.content[0];
        if (!block || typeof block !== "object" || !("text" in block) || typeof block.text !== "string") {
          throw new Error("Missing the retired window recovery receipt.");
        }
        expect(JSON.parse(block.text)).toMatchObject({ ok: false, errorCode: "OBSERVATION_UNAVAILABLE", data: {
          reason: "window_gone", recovery: {
            requested_target: { pid: probe.pid, window_id: probe.retiredWindowId }, target_selected: false,
            candidates: expect.arrayContaining([expect.objectContaining({
              pid: probe.pid, window_id: probe.windowId, title: "Joko Computer path test"
            })])
          }
        } });
      } else expect(await readFile(replayed, "utf8")).toBe("window fixture bytes");
      expect(open()).toHaveLength(0);
    }
    const output = join(directory, "manual.docx");
    const writeArgs = { outPath: output, markdown: "# Approved document" };
    const writeId = randomUUID();
    const write = call("make_docx", writeArgs, writeId);
    await answer(`Write\n${output}`, PermissionDecisionKind.ALLOW_ONCE);
    const receipt = await write;
    expect(receipt).toMatchObject({ isError: false, details: { mcpStructuredContent: { path: output, format: "docx" } } });
    expect((await readFile(output)).subarray(0, 2).toString("ascii")).toBe("PK");
    expect(await call("make_docx", writeArgs, writeId)).toEqual(receipt);
    expect(open()).toHaveLength(0);

    sessionHost.extraDirectories.remove(approval.id);
    await expect(call("read_sheet", { path: selectedInput })).resolves.toMatchObject(failure);
    expect(open()).toHaveLength(0);
    bridge.revoke();
  } finally {
    await fixture?.close();
  }
}

it("advertises the document tool from the production application composition", async (context) => {
  const startedAt = performance.now();
  const phases: Array<{ readonly name: string; readonly elapsedMs: number }> = [];
  const observe = (name: string): void => { phases.push({ name, elapsedMs: Math.round(performance.now() - startedAt) }); };
  context.onTestFailed(() => console.error("[document-production-boundary]", JSON.stringify({
    elapsedMs: Math.round(performance.now() - startedAt), phases
  })));
  observe("prepare-workspace");
  const root = await mkdtemp(join(tmpdir(), "joko-document-app-"));
  const workspace = join(root, "workspace");
  const dataDirectory = join(root, "data");
  const browserExecutable = process.env.JOKO_BROWSER_EXECUTABLE;
  const electronExecutable = process.env.JOKO_PDF_ELECTRON_TEST_EXECUTABLE;
  const hasRenderer = Boolean(browserExecutable || electronExecutable);
  await mkdir(workspace);
  const config: OrchestratorConfig = {
    host: "127.0.0.1", port: 0, internalPort: 4317, publicOrigin: "http://127.0.0.1", internalOrigin: "http://127.0.0.1:4317",
    dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"), allowInsecureLoopback: true, allowInsecureLan: false,
    lanDiscoveryEnabled: false, codexExecutable: join(root, "missing-codex"), piAgentHome: join(dataDirectory, "pi"),
    workspace: { id: "workspace", root: workspace, displayName: "Document fixture", trusted: true },
    ...(browserExecutable ? { browser: { executablePath: browserExecutable, headless: true } } : {}),
    ...(electronExecutable ? { pdfRendererHost: { executablePath: electronExecutable,
      ...(process.env.JOKO_PDF_ELECTRON_TEST_APP ? { appPath: process.env.JOKO_PDF_ELECTRON_TEST_APP } : {}) } } : {}),
    artifactDirectory: join(dataDirectory, "artifacts"), webDirectory: join(root, "no-web"), corsOrigins: []
  };
  observe("create-application");
  const application = await createOrchestratorApplication(config);
  let internal: Awaited<ReturnType<typeof createInternalServer>> | undefined;
  try {
    observe("application-ready");
    const target = application.store.getTarget("workspace").descriptor;
    application.store.createSession({
      id: "document-task", backendId: target.backendId, targetId: target.id, title: "Document task",
      binding: { opaqueRef: "document-task-native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
      createdAt: Date.now(), updatedAt: Date.now()
    });
    internal = await createInternalServer(application);
    const url = await internal.listen({ host: "127.0.0.1", port: 0 });
    const bridge = application.mcpRouter!.createPiBridgeSnapshot({
      endpoint: `${url}/internal/mcp`,
      sessionId: "document-task",
      targetId: target.id,
      expectedPiGeneration: 1
    });
    expect(bridge.mcpBridge.tools.filter(tool => tool.serverId === "joko-document-tools").map(tool => tool.name)).toEqual(hasRenderer
      ? ["inspect_pdf", "make_docx", "make_pptx", "make_xlsx", "read_sheet", "render_pdf"]
      : ["inspect_pdf", "make_docx", "make_pptx", "make_xlsx", "read_sheet"]);
    observe("make-docx");
    const response = await fetch(`${url}/internal/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        "content-type": "application/json",
        "x-joko-pi-generation": "1"
      },
      body: JSON.stringify({
        requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
        serverId: "joko-document-tools", toolName: "make_docx",
        arguments: { markdown: "# Production composition", outPath: "documents/actual.docx" }
      })
    });
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({ isError: false, details: { mcpStructuredContent: { format: "docx" } } });
    expect((await readFile(join(workspace, "documents", "actual.docx"))).subarray(0, 2).toString("ascii")).toBe("PK");
    observe("make-pptx");
    const presentationResponse = await fetch(`${url}/internal/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        "content-type": "application/json",
        "x-joko-pi-generation": "1"
      },
      body: JSON.stringify({
        requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
        serverId: "joko-document-tools", toolName: "make_pptx",
        arguments: { slides: [
          { layout: "cover", title: "Production composition" },
          { layout: "metrics", title: "Outcomes", metrics: [{ value: "98%", label: "Uptime" }, { value: 12, label: "Regions" }] }
        ], outPath: "documents/actual.pptx", title: "Production composition", theme: "navy" }
      })
    });
    expect(presentationResponse.ok).toBe(true);
    expect(await presentationResponse.json()).toMatchObject({ isError: false, details: { mcpStructuredContent: {
      format: "pptx", slides: 2, layouts: ["cover", "metrics"], relativePath: join("documents", "actual.pptx")
    } } });
    expect((await readFile(join(workspace, "documents", "actual.pptx"))).subarray(0, 2).toString("ascii")).toBe("PK");
    observe("make-xlsx");
    const workbookResponse = await fetch(`${url}/internal/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        "content-type": "application/json",
        "x-joko-pi-generation": "1"
      },
      body: JSON.stringify({
        requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
        serverId: "joko-document-tools", toolName: "make_xlsx",
        arguments: { sheets: [{ name: "Results", header: ["Metric", "Value"], rows: [
          ["Uptime", 0.98], ["Total", { formula: "SUM(B2:B2)", result: 0.98 }]
        ] }], outPath: "documents/actual.xlsx", theme: "navy" }
      })
    });
    expect(workbookResponse.ok).toBe(true);
    expect(await workbookResponse.json()).toMatchObject({ isError: false, details: { mcpStructuredContent: {
      format: "xlsx", sheets: [{ name: "Results", rows: 2 }], relativePath: join("documents", "actual.xlsx")
    } } });
    expect((await readFile(join(workspace, "documents", "actual.xlsx"))).subarray(0, 2).toString("ascii")).toBe("PK");
    observe("read-sheet");
    const readResponse = await fetch(`${url}/internal/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        "content-type": "application/json",
        "x-joko-pi-generation": "1"
      },
      body: JSON.stringify({
        requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
        serverId: "joko-document-tools", toolName: "read_sheet",
        arguments: { path: "documents/actual.xlsx", sheet: "Results", startRow: 3, maxRows: 1 }
      })
    });
    expect(readResponse.ok).toBe(true);
    expect(await readResponse.json()).toMatchObject({ isError: false, details: { mcpStructuredContent: {
      format: "xlsx", sheet: "Results", rows: [["Total", 0.98]], totalRows: 3, truncated: false
    } } });
    await writeFile(join(workspace, "documents", "actual.pdf"), visiblePdf());
    observe("inspect-source-pdf");
    const inspectResponse = await fetch(`${url}/internal/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        "content-type": "application/json",
        "x-joko-pi-generation": "1"
      },
      body: JSON.stringify({
        requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
        serverId: "joko-document-tools", toolName: "inspect_pdf",
        arguments: { path: "documents/actual.pdf" }
      })
    });
    expect(inspectResponse.ok).toBe(true);
    expect(await inspectResponse.json()).toMatchObject({ isError: false, details: { mcpStructuredContent: {
      numPages: 1, pagesInspected: 1, inspectedThrough: 1, verdict: "ok", blankPages: [],
      pages: [{ page: 1, paper: "A4", textPreview: "Visible report", blank: false }]
    } } });
    if (hasRenderer) {
      observe("render-pdf");
      const renderCall = async (html: string, overwrite = false) => {
        const response = await fetch(`${url}/internal/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${bridge.mcpBridge.token}`, "content-type": "application/json", "x-joko-pi-generation": "1" },
          body: JSON.stringify({ requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
            serverId: "joko-document-tools", toolName: "render_pdf",
            arguments: { html, outPath: "documents/rendered.pdf", theme: "navy", overwrite } })
        });
        expect(response.ok).toBe(true);
        return await response.json() as { isError: boolean; details: { mcpStructuredContent: Record<string, unknown> } };
      };
      expect(await renderCall("<h1>PDF production chain</h1><p>Rendered text.</p>")).toMatchObject({ isError: false, details: { mcpStructuredContent: {
        format: "pdf", relativePath: join("documents", "rendered.pdf"), templateApplied: true, pageSize: "A4"
      } } });
      const renderedPath = join(workspace, "documents", "rendered.pdf");
      const renderedBytes = await readFile(renderedPath);
      expect(renderedBytes.subarray(0, 5).toString()).toBe("%PDF-");
      observe("reject-existing-pdf");
      expect(await renderCall("<h1>Rejected replacement</h1>")).toMatchObject({ isError: true,
        details: { mcpStructuredContent: { errorCode: "FILE_EXISTS" } } });
      expect(await readFile(renderedPath)).toEqual(renderedBytes);
      observe("replace-pdf");
      expect(await renderCall("<h1>Replacement PDF</h1>", true)).toMatchObject({ isError: false,
        details: { mcpStructuredContent: { format: "pdf" } } });
      expect(await readFile(renderedPath)).not.toEqual(renderedBytes);
      observe("inspect-rendered-pdf");
      const inspectRendered = await fetch(`${url}/internal/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.mcpBridge.token}`, "content-type": "application/json", "x-joko-pi-generation": "1" },
        body: JSON.stringify({ requestId: randomUUID(), sessionId: "document-task", targetId: target.id, generation: 1,
          serverId: "joko-document-tools", toolName: "inspect_pdf", arguments: { path: "documents/rendered.pdf" } })
      });
      expect(inspectRendered.ok).toBe(true);
      const inspection = await inspectRendered.json();
      if (process.env.RUNNER_TEMP !== undefined) {
        const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "document-tools");
        const pdf = await readFile(renderedPath);
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "rendered-replacement.pdf"), pdf);
        await writeFile(join(directory, "rendered-replacement.json"), JSON.stringify({
          sourceCommit: process.env.GITHUB_SHA,
          sha256: createHash("sha256").update(pdf).digest("hex"),
          inspection
        }, null, 2) + "\n");
      }
      expect(inspection).toMatchObject({ isError: false, details: { mcpStructuredContent: {
        numPages: 1, verdict: "ok", blankPages: [], pages: [{ page: 1, paper: "A4", textPreview: "Replacement PDF", blank: false }]
      } } });
    }
    bridge.revoke();
  } finally {
    observe("close-internal");
    await internal?.close();
    observe("close-application");
    await application.close().catch(() => undefined);
    observe("remove-workspace");
    await rm(root, { recursive: true, force: true });
    observe("cleanup-complete");
  }
});

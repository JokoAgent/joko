import { mkdirSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OperationalStore } from "@joko/store";
import { TerminalProvider, terminalEnvironment, type TerminalPty, type TerminalPtyFactory, type TerminalShell } from "@joko/tool-terminal";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeToolCallContext, McpCallResult } from "./mcp-router.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { mkdtempSync } from "./test-paths.js";

class FakePty implements TerminalPty {
  readonly pid = 4321;
  readonly dataListeners = new Set<(data: string) => void>();
  readonly exitListeners = new Set<Parameters<TerminalPty["onExit"]>[0]>();
  readonly writes: string[] = [];
  readonly sizes: Array<[number, number]> = [];
  killCalls = 0;

  onData = (listener: (data: string) => void) => {
    this.dataListeners.add(listener);
    return { dispose: () => { this.dataListeners.delete(listener); } };
  };
  onExit = (listener: Parameters<TerminalPty["onExit"]>[0]) => {
    this.exitListeners.add(listener);
    return { dispose: () => { this.exitListeners.delete(listener); } };
  };
  output(data: string) {
    for (const listener of this.dataListeners) listener(data);
  }
  exit(exitCode = 0) {
    for (const listener of this.exitListeners) listener({ exitCode, processExitConfirmed: true });
  }
  write(data: string) {
    this.writes.push(data);
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killCalls += 1;
    this.exit(0);
  }
  pause() {}
  resume() {}
}

const openStores: OperationalStore[] = [];
const openProviders: TerminalProvider[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const provider of openProviders.splice(0)) {
    await provider.dispose();
  }
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function parseStructured(result: McpCallResult): Readonly<Record<string, unknown>> {
  return result.structuredContent as Readonly<Record<string, unknown>>;
}

async function createFixture(options: {
  readonly native?: boolean;
  readonly permissionMode?: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode?: boolean;
  readonly approve?: (tool: "terminal_start" | "terminal_write", summary: string) => Promise<boolean>;
} = {}) {
  const root = await realpath(mkdtempSync(join(tmpdir(), "joko-helper-terminal-")));
  tempDirs.push(root);
  const workspace = join(root, "workspace");
  const subdir = join(workspace, "sub");
  const outside = join(root, "outside");
  mkdirSync(subdir, { recursive: true });
  mkdirSync(outside, { recursive: true });

  const store = new OperationalStore(join(root, "state.sqlite"));
  openStores.push(store);
  store.upsertBackend({
    id: "pi-1",
    displayName: "Pi",
    version: "1.0.0",
    adapterKind: "pi-stdio",
    instanceGeneration: 1,
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-local",
    backendId: "pi-1",
    displayName: "Local Workspace",
    workspaceRoot: workspace,
    trusted: true,
    managed: false
  });
  store.upsertTarget({
    id: "target-ssh",
    backendId: "pi-1",
    displayName: "SSH Workspace",
    workspaceRoot: "/srv/remote-repo",
    remoteWorkspace: {
      kind: "ssh",
      hostId: "ssh-host-1",
      hostTargetId: "target-local",
      workspaceRoot: "/srv/remote-repo"
    },
    trusted: true,
    managed: false
  });

  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  store.createSession({
    id: "session-a",
    backendId: "pi-1",
    targetId: "target-local",
    title: "Local Task A",
    binding: { opaqueRef: "native-a", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: options.permissionMode ?? "auto",
    planMode: options.planMode ?? false,
    fastMode: false,
    createdAt: now,
    updatedAt: now
  });
  store.createSession({
    id: "session-b",
    backendId: "pi-1",
    targetId: "target-local",
    title: "Local Task B",
    binding: { opaqueRef: "native-b", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "auto",
    planMode: false,
    fastMode: false,
    createdAt: now,
    updatedAt: now
  });
  store.createSession({
    id: "session-ssh",
    backendId: "pi-1",
    targetId: "target-ssh",
    title: "Remote SSH Task",
    remoteWorkspace: {
      kind: "ssh",
      hostId: "ssh-host-1",
      hostTargetId: "target-local",
      workspaceRoot: "/srv/remote-repo"
    },
    binding: { opaqueRef: "native-ssh", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "auto",
    planMode: false,
    fastMode: false,
    createdAt: now,
    updatedAt: now
  });

  const ptys: FakePty[] = [];
  const spawn = vi.fn<TerminalPtyFactory>(() => {
    const pty = new FakePty();
    ptys.push(pty);
    return pty;
  });
  const testShell: TerminalShell = {
    id: "bash",
    label: "bash",
    executable: "/bin/bash",
    args: [],
    isDefault: true
  };
  const terminals = new TerminalProvider({
    ...(!options.native && { spawn }),
    environment: { ...terminalEnvironment(), PATH: dirname(process.execPath) },
    shells: async () => [testShell]
  });
  openProviders.push(terminals);

  const approvals: Array<{ readonly tool: "terminal_start" | "terminal_write"; readonly summary: string }> = [];
  const helper = new SessionHelperToolBridgeProvider({
    store,
    host: () => undefined,
    terminals: () => terminals,
    ...(options.approve === undefined ? {} : {
      approveTerminalAction: async (request) => {
        approvals.push({ tool: request.tool, summary: request.summary });
        return options.approve!(request.tool, request.summary);
      }
    })
  });

  const ctx = (sessionId = "session-a", targetId = "target-local"): BridgeToolCallContext => ({
    sessionId,
    targetId,
    generation: 1,
    localProductScope: true,
    assertCurrent: () => undefined
  });

  const call = (name: string, args: Record<string, unknown>, context = ctx()) =>
    helper.callTool("call_tool", { name, args }, undefined, context);

  return { store, terminals, helper, ptys, spawn, workspace, subdir, outside, approvals, ctx, call };
}

describe("SessionHelperToolBridgeProvider terminal_* tools", () => {
  it("runs a PATH program through the real host with literal arguments and the original task directory", async () => {
    const f = await createFixture({ native: true, permissionMode: "ask", approve: async () => true });
    const script = [
      "const args = process.argv.slice(1)",
      "const ok = args.length === 70 && args[0] === 'a b & $HOME' && args[69].length === 8300",
      "console.log('RESULT:' + process.pid + ':' + require('node:path').basename(process.cwd()) + ':' + ok)"
    ].join(";");
    const result = parseStructured(await f.call("terminal_start", {
      cwd: "sub", program: { command: "node", args: ["-e", script, "a b & $HOME", ...Array(68).fill("a"), "z".repeat(8300)] }
    }));
    expect(result).toMatchObject({ ok: true, data: { scope: "local", job: { cwd: f.subdir, shellId: "program" } } });
    const { id, pid } = (result["data"] as { job: { id: string; pid: number } }).job;
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(async () => {
      const read = parseStructured(await f.call("terminal_read", { id }));
      expect(read).toMatchObject({ ok: true, data: {
        job: { exitConfirmed: true, exitCode: 0 }, data: expect.stringContaining(`RESULT:${pid}:sub:true`)
      } });
    }, { timeout: 12_000 });
    expect(f.approvals.map(item => item.tool)).toEqual(["terminal_start"]);
    expect(parseStructured(await f.call("terminal_forget", { id }))).toMatchObject({ ok: true });
  }, 20_000);

  it("rechecks command permissions after resolving the workspace and after owner approval", async () => {
    const f = await createFixture({ permissionMode: "auto" });
    const opening = f.call("terminal_start", {});
    f.store.updateSession("session-a", { permissionMode: "ask" });
    expect(parseStructured(await opening)).toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
    expect(f.spawn).not.toHaveBeenCalled();

    const g = await createFixture({
      permissionMode: "acceptEdits",
      approve: async tool => {
        if (tool === "terminal_write") g.store.updateSession("session-a", { permissionMode: "ask" });
        return true;
      }
    });
    const started = parseStructured(await g.call("terminal_start", {}));
    const id = (started["data"] as { job: { id: string } }).job.id;
    expect(parseStructured(await g.call("terminal_write", { id, data: "echo stale\n" })))
      .toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
    expect(g.ptys[0]!.writes).toEqual([]);
    expect(parseStructured(await g.call("terminal_write", { id, data: "echo fresh\n" }))).toMatchObject({ ok: true });
    expect(g.ptys[0]!.writes).toEqual(["echo fresh\n"]);
    expect(g.approvals.map(item => item.tool)).toEqual(["terminal_start", "terminal_write", "terminal_write"]);
  });

  it("supports the full start/list/write/read/resize/stop/forget PTY lifecycle with session isolation", async () => {
    const f = await createFixture({ permissionMode: "auto" });
    const list = f.helper.tools.find(item => item.name === "list_tools");
    expect(list?.inputSchema).toMatchObject({ properties: {
      category: { enum: expect.arrayContaining(["terminal"]) }, name: { type: "string" }
    } });
    const inspect = async (args: Record<string, unknown>) => parseStructured(await f.helper.callTool("list_tools", args, undefined, f.ctx()));
    const catalog = (await inspect({ category: "terminal" }))["data"] as { tools: { name: string; input_schema: unknown }[] };
    expect(catalog.tools.map(tool => tool.name)).toEqual([
      "terminal_start", "terminal_list", "terminal_read", "terminal_write", "terminal_resize", "terminal_stop", "terminal_forget"
    ]);
    for (const tool of catalog.tools) expect(await inspect({ name: tool.name })).toMatchObject({
      ok: true, data: { tool: { name: tool.name, inputSchema: tool.input_schema } }
    });
    expect(await inspect({ name: "terminal_start", category: "terminal" })).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(await inspect({ name: "missing" })).toMatchObject({ errorCode: "CAPABILITY_NOT_AVAILABLE" });
    expect(f.spawn).not.toHaveBeenCalled();

    // Start a direct program inside workspace subdir without shell interpolation
    const started = parseStructured(await f.call("terminal_start", {
      cwd: "sub",
      cols: 100,
      rows: 30,
      program: { command: "node", args: ["-e", "console.log('ok')"] }
    }));
    expect(started["ok"]).toBe(true);
    const startData = started["data"] as { scope: string; job: { id: string; generation: string; status: string; cwd: string; cols: number; rows: number } };
    expect(startData.scope).toBe("local");
    expect(startData.job.status).toBe("running");
    expect(startData.job.cwd).toBe(f.subdir);
    expect(startData.job.cols).toBe(100);
    expect(startData.job.rows).toBe(30);
    expect(f.spawn).toHaveBeenCalledWith(
      await realpath(process.execPath),
      ["-e", "console.log('ok')"],
      expect.objectContaining({ cwd: f.subdir, cols: 100, rows: 30 }),
      expect.any(AbortSignal)
    );

    const jobId = startData.job.id;
    const jobGen = startData.job.generation;

    // List owned jobs vs another session's empty list
    const listA = parseStructured(await f.call("terminal_list", {}));
    expect((listA["data"] as { jobs: Array<{ id: string }> }).jobs.map(item => item.id)).toEqual([jobId]);

    const listB = parseStructured(await f.call("terminal_list", {}, f.ctx("session-b")));
    expect((listB["data"] as { jobs: unknown[] }).jobs).toEqual([]);

    // Another session cannot read/write/stop session-a's terminal
    const crossRead = parseStructured(await f.call("terminal_read", { id: jobId }, f.ctx("session-b")));
    expect(crossRead["ok"]).toBe(false);
    expect(crossRead["errorCode"]).toBe("TERMINAL_NOT_FOUND");

    // Write and resize
    const wrote = parseStructured(await f.call("terminal_write", { id: jobId, data: "echo hi\n" }));
    expect(wrote["ok"]).toBe(true);
    expect(f.ptys[0]!.writes).toEqual(["echo hi\n"]);

    const resized = parseStructured(await f.call("terminal_resize", { id: jobId, cols: 120, rows: 40 }));
    expect(resized["ok"]).toBe(true);
    expect(f.ptys[0]!.sizes).toEqual([[120, 40]]);

    // Non-destructive cursor read
    f.ptys[0]!.output("hello-1\r\n");
    const read1 = parseStructured(await f.call("terminal_read", { id: jobId }));
    expect(read1["ok"]).toBe(true);
    const r1 = read1["data"] as { data: string; nextCursor: number; generation: string; resetRequired: boolean };
    expect(r1.data).toContain("hello-1");
    expect(r1.generation).toBe(jobGen);
    expect(r1.resetRequired).toBe(false);

    f.ptys[0]!.output("hello-2\r\n");
    const read2 = parseStructured(await f.call("terminal_read", { id: jobId, cursor: r1.nextCursor, generation: jobGen }));
    const r2 = read2["data"] as { data: string; nextCursor: number; resetRequired: boolean };
    expect(r2.data).toContain("hello-2");
    expect(r2.data).not.toContain("hello-1");
    expect(r2.resetRequired).toBe(false);

    // Forget while running is rejected
    const forgetRunning = parseStructured(await f.call("terminal_forget", { id: jobId }));
    expect(forgetRunning["ok"]).toBe(false);
    expect(forgetRunning["errorCode"]).toBe("TERMINAL_STILL_RUNNING");

    // Stop retains buffered output for subsequent terminal_read, then forget removes it
    const stopped = parseStructured(await f.call("terminal_stop", { id: jobId }));
    expect(stopped["ok"]).toBe(true);
    expect((stopped["data"] as { job: { status: string } }).job.status).toBe("closed");

    const afterStopRead = parseStructured(await f.call("terminal_read", { id: jobId }));
    expect(afterStopRead["ok"]).toBe(true);
    expect((afterStopRead["data"] as { data: string }).data).toContain("hello-2");

    const forgotten = parseStructured(await f.call("terminal_forget", { id: jobId }));
    expect(forgotten["ok"]).toBe(true);

    const listAfterForget = parseStructured(await f.call("terminal_list", {}));
    expect((listAfterForget["data"] as { jobs: unknown[] }).jobs).toEqual([]);
  });

  it("enforces workspace boundary, remote SSH rejection, plan-mode blocking, and ask-mode approval gating", async () => {
    // 1. Workspace boundary and SSH rejection
    const autoFixture = await createFixture({ permissionMode: "auto" });
    const escapedRel = parseStructured(await autoFixture.call("terminal_start", { cwd: "../outside" }));
    expect(escapedRel["ok"]).toBe(false);
    expect(escapedRel["errorCode"]).toBe("WORKSPACE_PATH_DENIED");

    const escapedAbs = parseStructured(await autoFixture.call("terminal_start", { cwd: autoFixture.outside }));
    expect(escapedAbs["ok"]).toBe(false);
    expect(escapedAbs["errorCode"]).toBe("WORKSPACE_PATH_DENIED");

    const remoteAttempt = parseStructured(await autoFixture.call(
      "terminal_start",
      {},
      autoFixture.ctx("session-ssh", "target-ssh")
    ));
    expect(remoteAttempt["ok"]).toBe(false);
    expect(remoteAttempt["errorCode"]).toBe("REMOTE_TERMINAL_UNSUPPORTED");

    // 2. Plan mode blocks mutating terminal tools
    const planFixture = await createFixture({ permissionMode: "auto", planMode: true });
    const planStart = parseStructured(await planFixture.call("terminal_start", {}));
    expect(planStart["ok"]).toBe(false);
    expect(planStart["errorCode"]).toBe("PERMISSION_DENIED");
    const planList = parseStructured(await planFixture.call("terminal_list", {}));
    expect(planList["ok"]).toBe(true);

    // 3. Ask mode requires explicit approval and fails closed when denied or absent
    const askDenied = await createFixture({
      permissionMode: "ask",
      approve: async () => false
    });
    const deniedStart = parseStructured(await askDenied.call("terminal_start", { shell: "bash" }));
    expect(deniedStart["ok"]).toBe(false);
    expect(deniedStart["errorCode"]).toBe("PERMISSION_DENIED");
    expect(askDenied.approvals).toHaveLength(1);
    expect(askDenied.approvals[0]!.tool).toBe("terminal_start");

    const askApproved = await createFixture({
      permissionMode: "ask",
      approve: async (tool) => tool === "terminal_start"
    });
    const approvedStart = parseStructured(await askApproved.call("terminal_start", { shell: "bash" }));
    expect(approvedStart["ok"]).toBe(true);
    const startedId = (approvedStart["data"] as { job: { id: string } }).job.id;
    const deniedWrite = parseStructured(await askApproved.call("terminal_write", { id: startedId, data: "rm -rf /\n" }));
    expect(deniedWrite["ok"]).toBe(false);
    expect(deniedWrite["errorCode"]).toBe("PERMISSION_DENIED");
    expect(askApproved.ptys[0]!.writes).toEqual([]);
  });
});

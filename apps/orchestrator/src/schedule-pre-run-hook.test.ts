import { rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  durableSchedulePreRunHookResult,
  executeSchedulePreRunHook,
  isIndependentPullRequestGate,
  independentGateSearchPath,
  probeScheduleWorkingDirectory,
  withSchedulePrecheckContext,
  resolveScheduleHookCommand,
  resolveSchedulePreRunHookTimeout,
  schedulePreRunFailureSummary,
  schedulePreRunSkipSummary,
  type SchedulePreRunHookPayload
} from "./schedule-pre-run-hook.js";

const payload: SchedulePreRunHookPayload = {
  event: "schedule-pre-run",
  scheduleId: "schedule-1",
  scheduleName: "Check first",
  runId: "run-1",
  firedAt: 1_700_000_000_000
};

describe("executeSchedulePreRunHook", () => {
  it("uses only absolute account and runtime locations when a PR gate starts from a GUI", () => {
    const original = join(tmpdir(), "approved-bin");
    const paths = independentGateSearchPath([original, ".", "", "project/bin", original].join(delimiter), "/home/owner").split(delimiter);
    expect(paths[0]).toBe(original);
    expect(paths.filter(item => item === original)).toHaveLength(1);
    for (const invalid of ["", ".", "project/bin"]) expect(paths).not.toContain(invalid);
    if (process.platform !== "win32") {
      expect(paths).toContain("/home/owner/.local/bin");
      for (const invalid of ["/", "/home/other:/injected", "/home/../other", "relative"]) {
        expect(independentGateSearchPath("", invalid)).toBe(independentGateSearchPath("", undefined));
      }
    }
  });

  it("keeps a safe precheck snapshot and counts only the uninterrupted failure streak", () => {
    const failed = { status: "failed", decision: "block", exitCode: 8, durationMs: 1, stdout: "", stderr: "private HTTP 503 ECONNRESET",
      stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } as const;
    const stored = durableSchedulePreRunHookResult(withSchedulePrecheckContext(failed, 'python3 "/private/每日 检查.py"', []));
    expect(stored).toMatchObject({ precheckScript: "每日 检查.py", precheckCode: "HTTP 503", precheckFailures: 1 });
    expect(JSON.stringify(stored)).not.toContain("/private/");
    const skipped = { ...failed, status: "skipped", decision: "skip", exitCode: 2, stdout: '{"incomplete":true,"error":"outage"}' } as const;
    const incomplete = { status: "skipped", detail: { preRunHook: durableSchedulePreRunHookResult(skipped) } };
    const prior = { status: "failed", detail: { preRunHook: { ...stored, precheckFailures: 4 } } };
    const command = "joko-node C:\\private\\checks.mjs";
    expect(withSchedulePrecheckContext(failed, command, [incomplete, prior])).toMatchObject({
      precheckScript: "checks.mjs", precheckCode: "HTTP 503", precheckFailures: 6
    });
    for (const reset of [
      { status: "skipped", detail: { preRunHook: { ...incomplete.detail.preRunHook, checkSucceeded: true } } },
      { status: "skipped", detail: { preRunHook: { ...incomplete.detail.preRunHook, stdoutTruncated: true } } },
      { status: "success" }, { status: "aborted" }
    ]) expect(withSchedulePrecheckContext(failed, command, [reset, prior]).precheckFailures).toBe(1);
    expect(withSchedulePrecheckContext(failed, command, Array(32).fill(incomplete)).precheckFailures).toBeUndefined();
    expect(withSchedulePrecheckContext({ ...failed, timedOut: true }, command, []).precheckCode).toBe("ETIMEDOUT");
    expect(withSchedulePrecheckContext({ ...failed, stderr: "ERR_MODULE_NOT_FOUND" }, command, []).precheckCode).toBe("ERR_MODULE_NOT_FOUND");
    expect(withSchedulePrecheckContext({ ...failed, stderr: "not a code" }, command, []).precheckCode).toBe("exit 8");
    expect(withSchedulePrecheckContext({ ...failed, aborted: true }, command, []).precheckCode).toBeUndefined();
    for (const invalid of ["node /private/job.js --token secret", "node a.sh", "node a.js && node b.js", "python3 $PRIVATE.py"]) {
      expect(withSchedulePrecheckContext(failed, invalid, []).precheckScript).toBeUndefined();
    }
  });

  it("limits independent PR gates to absolute single commands for the watched repository and number", () => {
    const url = "https://github.com/acme/app/pull/42";
    const directory = join(tmpdir(), "hook tools");
    const runner = `joko-node "${join(directory, "pr-heartbeat-gate.mjs")}"`;
    const command = `${runner} ${url} --json`;
    expect(isIndependentPullRequestGate(command, url, {})).toBe(true);
    expect(isIndependentPullRequestGate(`node "${join(directory, "pr-node.cjs")}" pr-heartbeat-gate.mjs --repo acme/app 42 --rule final --state-dir "${directory}" --max-pass-attempts 2`, url, {})).toBe(true);
    for (const invalid of [
      `node ./pr-heartbeat-gate.mjs ${url}`, `${runner} --repo other/app 42`, `${runner} 42`, `${runner} ${url}0`,
      `${runner} ${url} --state-dir relative`, `${command} --unknown`, `${command} && echo second`, `${command}\necho second`,
      `${command} --rule $(echo final)`, `${command} 42`, `${command} --max-pass-attempts 0`
    ]) expect(isIndependentPullRequestGate(invalid, url, {}), invalid).toBe(false);
    for (const env of [{ NODE_OPTIONS: "--require ./before.cjs" }, { PR_SNAPSHOT_SCRIPT: "custom" }, { JOKO_PR_STATE_DIR: "./tmp" }]) {
      expect(isIndependentPullRequestGate(command, url, env)).toBe(false);
    }
  });

  it("does not start a command after its original project authority retires", async () => {
    const result = await executeSchedulePreRunHook({
      command: nodeEval("process.stdout.write('must-not-execute')"), stdinPayload: payload,
      assertCurrent: () => { throw new Error("Project trust retired"); }
    });
    expect(result).toMatchObject({ status: "failed", decision: "block", stdout: "", exitCode: null,
      spawnError: "Project trust retired" });
  });
  it.each([
    [0, "passed", "run"],
    [2, "skipped", "skip"],
    [3, "failed", "block"]
  ] as const)("maps exit %i to %s/%s", async (exitCode, status, decision) => {
    const result = await executeSchedulePreRunHook({
      command: nodeEval(`process.exit(${exitCode})`),
      stdinPayload: payload
    });
    expect(result).toMatchObject({ exitCode, status, decision, timedOut: false, aborted: false });
  });

  it.skipIf(process.platform === "win32")("blocks a malformed POSIX command before its exit can count as a skip", async () => {
    const result = await executeSchedulePreRunHook({ command: "printf 'unterminated", stdinPayload: payload });
    expect(result).toMatchObject({ status: "failed", decision: "block", exitCode: null, stdout: "",
      error: "The pre-run hook command has invalid POSIX shell syntax." });
    expect(result.stderr).not.toBe("");
  });

  it.skipIf(process.platform === "win32")("rechecks the original authority after the shell syntax check", async () => {
    let checks = 0;
    const result = await executeSchedulePreRunHook({ command: "printf must-not-execute", stdinPayload: payload,
      assertCurrent: () => { if (++checks === 2) throw new Error("Project trust retired during validation"); } });
    expect(result).toMatchObject({ status: "failed", decision: "block", stdout: "", exitCode: null,
      spawnError: "Project trust retired during validation" });
  });

  it.each([
    ["dns", "Check DNS"], ["timeout", "timed out"], ["auth", "authentication failure"], ["rate-limit", "rate limit"]
  ] as const)("shows a fixed PR check hint for a complete blocked %s report", async (kind, hint) => {
    const source = "console.log('ordinary output');console.log('JOKO_PR_CHECK_DIAGNOSIS '+JSON.stringify(" +
      `{kind:'${kind}',host:'private.example',failures:2,retryAt:1800000,device:'untrusted-device'}));process.exitCode=1`;
    const result = await executeSchedulePreRunHook({ command: nodeEval(source), stdinPayload: payload });
    expect(result).toMatchObject({ status: "failed", decision: "block", exitCode: 1, error: expect.stringContaining(hint) });
    expect(result.stdout.trim()).toBe("ordinary output");
    expect(schedulePreRunFailureSummary(result)).toContain(hint);
    const stored = durableSchedulePreRunHookResult(result);
    expect(stored.error).toContain(hint);
    expect(stored.checkDiagnosis).toBe(kind);
    expect(JSON.stringify(stored)).not.toMatch(/untrusted-device|private\.example|PR_CHECK_DIAGNOSIS/u);
  });

  const report = "const line='JOKO_PR_CHECK_DIAGNOSIS '+JSON.stringify({kind:'dns',host:'private.example',failures:1,retryAt:1800000});";
  it.each([
    ["successful", 0, "console.log(line)"],
    ["skipped", 2, "console.log(line)"],
    ["truncated", 1, "console.log(line);console.log('x'.repeat(9000))"],
    ["duplicate", 1, "console.log(line);console.log(line)"],
    ["stderr-only", 1, "console.error(line)"],
    ["malformed", 1, "console.log(line.slice(0,-1))"],
    ["forged plugin", 1, "console.log(line.replace('dns','plugin-removed'))"],
    ["invalid DNS host", 1, "console.log(line.replace('private.example','https://private.example'))"],
    ["invalid retry", 1, "console.log(line.replace('1800000','-1'))"],
    ["invalid count", 1, "console.log(line.replace('1','0'))"]
  ] as const)("does not promote a %s PR check report", async (scenario, exitCode, output) => {
    const result = await executeSchedulePreRunHook({ command: nodeEval(`${report}${output};process.exitCode=${exitCode}`), stdinPayload: payload });
    expect(result.exitCode).toBe(exitCode);
    expect(result.stdoutTruncated).toBe(scenario === "truncated");
    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain("private.example");
    expect(result.checkDiagnosis).toBeUndefined();
  });

  it.each([
    ["passed", 0, "console.log(line)", true],
    ["skipped", 2, "console.log('normal');console.log(line+'\\r')", true],
    ["blocked", 1, "console.log(line)", false],
    ["backoff", 2, "console.log('JOKO_NEXT_CHECK_AT=2000000000000')", false],
    ["truncated", 2, "console.log(line);console.log('x'.repeat(9000))", false],
    ["stderr", 2, "console.error(line)", false],
    ["embedded", 2, "console.log('echo '+line)", false],
    ["whitespace on skip", 2, "console.log(line+' ')", false],
    ["whitespace on pass", 0, "console.log(line+' ')", true],
    ["passing without a marker", 0, "", true],
    ["passing with bounded output", 0, "console.log('x'.repeat(9000))", true],
    ["compatible marker", 2, "console.log('CINDY_PRECHECK_OK')", true]
  ] as const)("records every passing check but requires an explicit healthy check on complete stdout when skipped (%s)", async (_, exit, output, healthy) => {
    const command = nodeEval(`const line='JOKO_PRECHECK_OK';${output};process.exitCode=${exit}`);
    const result = await executeSchedulePreRunHook({ command, stdinPayload: payload });
    expect(result.exitCode).toBe(exit);
    expect(result.checkSucceeded).toBe(healthy ? true : undefined);
    const stored = durableSchedulePreRunHookResult(result);
    expect(stored.checkSucceeded).toBe(healthy ? true : undefined);
    if (healthy && output !== "console.log(line+' ')") expect(JSON.stringify(stored)).not.toMatch(/(?:JOKO|CINDY)_PRECHECK_OK/u);
  });

  it.each([
    ["current run", "console.log(line)", 0, true],
    ["split CRLF", "process.stdout.write(line.slice(0,7));setTimeout(()=>process.stdout.write(line.slice(7)+'\\r\\n'),10)", 0, true],
    ["compatible EOF", "process.stdout.write(compat)", 0, true],
    ["previous run", "console.log(line+'-old')", 0, false],
    ["trailing whitespace", "console.log(line+' ')", 0, false],
    ["stderr only", "console.error(line)", 0, false],
    ["mixed duplicate", "console.log(line);process.stdout.write(compat)", 0, false],
    ["before truncation", "console.log(compat);console.log('x'.repeat(8200))", 0, true],
    ["UTF-8 overflow", "console.log('界'.repeat(2800));console.log(line)", 0, false],
    ["newline exactly at cap", "console.log('x'.repeat(8190-line.length));console.log(line)", 0, true],
    ["newline after cap", "console.log('x'.repeat(8191-line.length));console.log(line)", 0, false],
    ["duplicate after cap", "console.log(line);console.log('x'.repeat(8200));console.log(compat)", 0, false],
    ["skipped", "console.log(line)", 2, false],
    ["failed", "console.log(line)", 1, false]
  ] as const)("accepts a single bounded recheck request from the passing occurrence (%s)", async (_, output, exit, expected) => {
    const command = nodeEval("let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{"
      + "const v=JSON.parse(d);if(v.recheckPendingSupported!==true)process.exit(8);"
      + "const line='JOKO_RECHECK_PENDING='+v.runId,compat='CINDY_RECHECK_PENDING='+v.runId;"
      + output + ";process.exitCode=" + exit + "})");
    const result = await executeSchedulePreRunHook({ command, stdinPayload: payload });
    expect(result.exitCode).toBe(exit);
    expect(result.recheckPending).toBe(expected ? true : undefined);
    expect(result.stdout).not.toContain("_RECHECK_PENDING=");
    const stored = durableSchedulePreRunHookResult(result);
    expect(stored.recheckPending).toBe(expected ? true : undefined);
    expect(stored.stdoutSummary ?? "").not.toContain("_RECHECK_PENDING=");
  });

  it.each([
    ["JOKO", 30_123, 30_123],
    ["CINDY", 60_000, 60_000],
    ["JOKO", 96 * 3_600_000, 24 * 3_600_000]
  ] as const)("reads the first valid %s next-check hint on a complete skip (+%i ms)", async (prefix, offset, expected) => {
    const now = payload.firedAt;
    const source = `console.log('JOKO_NEXT_CHECK_AT=bad');console.log('JOKO_NEXT_CHECK_AT=${now}');`
      + `console.log('  ${prefix}_NEXT_CHECK_AT=${now + offset}  ');console.log('JOKO_NEXT_CHECK_AT=${now + 5}');process.exitCode=2`;
    const result = await executeSchedulePreRunHook({ command: nodeEval(source), stdinPayload: payload, now: () => now });
    expect(result).toMatchObject({ status: "skipped", decision: "skip", nextCheckAt: now + expected });
    expect(durableSchedulePreRunHookResult(result)).not.toHaveProperty("nextCheckAt");
  });

  it.each([
    ["passing", 0, "console.log(line)"],
    ["blocked", 1, "console.log(line)"],
    ["truncated", 2, "console.log(line);console.log('x'.repeat(9000))"],
    ["stderr-only", 2, "console.error(line)"],
    ["embedded", 2, "console.log('later: '+line)"],
    ["fractional", 2, "console.log(line+'.5')"],
    ["unsafe", 2, "console.log(line+'000000')"],
    ["expired before exit", 2, `console.log('JOKO_NEXT_CHECK_AT=${payload.firedAt + 1}')`]
  ] as const)("ignores a %s next-check hint", async (scenario, exitCode, output) => {
    let clock = payload.firedAt;
    const source = `const line='JOKO_NEXT_CHECK_AT=${clock + 60_000}';${output};process.exitCode=${exitCode}`;
    const result = await executeSchedulePreRunHook({ command: nodeEval(source), stdinPayload: payload, now: () => clock++ });
    expect(result.exitCode).toBe(exitCode);
    expect(result.stdoutTruncated).toBe(scenario === "truncated");
    expect(result.nextCheckAt).toBeUndefined();
  });

  it("passes the structured schedule context on stdin", async () => {
    const source = "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const v=JSON.parse(d);console.log(v.event+':'+v.scheduleId);process.exit(v.scheduleId==='schedule-1'?2:1)})";
    const result = await executeSchedulePreRunHook({ command: nodeEval(source), stdinPayload: payload });
    expect(result).toMatchObject({ status: "skipped", decision: "skip", exitCode: 2 });
    expect(result.stdout).toContain("schedule-pre-run:schedule-1");
  });

  it("exposes PR listener health env flags only when explicitly healthy", async () => {
    const command = nodeEval("console.log([process.env.JOKO_PR_WEBHOOK_HEALTHY, process.env.CINDY_PR_WEBHOOK_HEALTHY].join(':'));process.exitCode=2");
    const healthy = await executeSchedulePreRunHook({ command, stdinPayload: payload, pullRequestListenerHealthy: true });
    expect(healthy).toMatchObject({ status: "skipped", exitCode: 2, stdout: "1:1\n" });
    const unhealthy = await executeSchedulePreRunHook({ command, stdinPayload: payload });
    expect(unhealthy).toMatchObject({ status: "skipped", exitCode: 2, stdout: ":\n" });
  });

  it("captures and byte-bounds stdout and stderr independently", async () => {
    const result = await executeSchedulePreRunHook({
      command: nodeEval("process.stdout.write('x'.repeat(9000));process.stderr.write('y'.repeat(9000))"),
      stdinPayload: payload
    });
    expect(Buffer.byteLength(result.stdout)).toBe(8 * 1024);
    expect(Buffer.byteLength(result.stderr)).toBe(8 * 1024);
    expect(result).toMatchObject({ status: "passed", stdoutTruncated: true, stderrTruncated: true });
  });

  it("fails closed on timeout and stops well before the child delay", async () => {
    const started = Date.now();
    const result = await executeSchedulePreRunHook({
      command: nodeEval("setTimeout(()=>process.exit(2),30000)"),
      timeoutMs: 250,
      stdinPayload: payload
    });
    expect(result).toMatchObject({ status: "timed_out", decision: "block", timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it("returns an immediate aborted block without spawning when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeSchedulePreRunHook({
      command: nodeEval("process.exit(0)"),
      signal: controller.signal,
      stdinPayload: payload
    });
    expect(result).toEqual({
      status: "aborted",
      decision: "block",
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: true
    });
  });

  it("tree-stops a running gate when its schedule is cancelled", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = executeSchedulePreRunHook({
      command: nodeEval("setTimeout(()=>process.exit(0),30000)"),
      timeoutMs: 60_000,
      signal: controller.signal,
      stdinPayload: payload
    });
    setTimeout(() => controller.abort(), 250);
    const result = await pending;
    expect(result).toMatchObject({ status: "aborted", decision: "block", aborted: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it("folds spawn failures into a structured blocked result", async () => {
    const result = await executeSchedulePreRunHook({
      command: nodeEval("process.exit(0)"),
      cwd: "Z:/this/path/does/not/exist/schedule-hook",
      stdinPayload: payload
    });
    expect(result).toMatchObject({ status: "failed", decision: "block", exitCode: null });
    expect(result.spawnError).toContain("working directory does not exist (ENOENT)");
    expect(result.error).not.toContain("Z:/");
  });

  it("distinguishes a file from a missing working directory before starting the shell", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-probe-"));
    try {
      const file = join(root, "regular-file");
      await writeFile(file, "");
      const result = await executeSchedulePreRunHook({ command: nodeEval("process.exit(0)"), cwd: file, stdinPayload: payload });
      expect(result).toMatchObject({ status: "failed", decision: "block", exitCode: null, timedOut: false });
      expect(result.spawnError).toContain("working directory is not a directory (ENOTDIR)");
      expect(result.spawnError).not.toContain(root);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("bounds and coalesces working directory probes without reusing stale results or overriding access errors", async () => {
    const controller = new AbortController();
    let hits = 0;
    let release!: () => void;
    const inspect = async () => {
      ++hits;
      await new Promise<void>(resolve => { release = resolve; });
      return { isDirectory: () => false };
    };
    const cancelled = probeScheduleWorkingDirectory("/busy", undefined, controller.signal, inspect);
    const timed = probeScheduleWorkingDirectory("/busy", 10, undefined, inspect);
    const live = probeScheduleWorkingDirectory("/busy", 1_000, undefined, inspect);
    controller.abort();
    expect(await cancelled).toBeUndefined();
    expect(await timed).toBeUndefined();
    expect(hits).toBe(1);
    release();
    expect(await live).toContain("ENOTDIR");
    const denied = async () => { throw Object.assign(new Error("access denied"), { code: "EACCES" }); };
    expect(await probeScheduleWorkingDirectory("/busy", 100, undefined, denied)).toBeUndefined();
  });

  it("uses a stable bundled-runtime alias for installed scripts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-hook-runtime-"));
    const script = join(directory, "gate.mjs");
    try {
      await writeFile(script, "process.exit(2);\n", "utf8");
      const resolved = resolveScheduleHookCommand(`joko-node "${script}"`);
      expect(resolved.command).toBe(`"${process.execPath}" "${script}"`);
      const result = await executeSchedulePreRunHook({
        command: `joko-node "${script}"`,
        stdinPayload: payload
      });
      expect(result).toMatchObject({ status: "skipped", exitCode: 2 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("pre-run hook projections", () => {
  it("enables timeouts only for explicit positive finite values", () => {
    expect(resolveSchedulePreRunHookTimeout(undefined)).toBeUndefined();
    expect(resolveSchedulePreRunHookTimeout(Number.NaN)).toBeUndefined();
    expect(resolveSchedulePreRunHookTimeout(0)).toBeUndefined();
    expect(resolveSchedulePreRunHookTimeout(-1)).toBeUndefined();
    expect(resolveSchedulePreRunHookTimeout(400.9)).toBe(400);
    expect(resolveSchedulePreRunHookTimeout(0.9)).toBe(1);
    expect(resolveSchedulePreRunHookTimeout(2_147_483_648)).toBe(2_147_483_647);
  });

  it("builds bounded summaries and strips raw command output at persistence boundaries", () => {
    const result = {
      status: "skipped",
      decision: "skip",
      exitCode: 2,
      durationMs: 14,
      stdout: `first line ${"x".repeat(250)}\nsecond line api_key=sk-secret-value`,
      stderr: "debug password=hunter2",
      stdoutTruncated: true,
      stderrTruncated: false,
      timedOut: false,
      aborted: false
    } as const;
    expect(schedulePreRunSkipSummary(result)).toMatch(/^Pre-run hook exit 2 — 14ms — first line/u);
    expect(schedulePreRunSkipSummary(result).length).toBeLessThan(250);
    expect(schedulePreRunFailureSummary({ ...result, status: "failed", decision: "block", exitCode: 1 }))
      .toBe("Pre-run hook failed with exit code 1.");
    const durable = durableSchedulePreRunHookResult(result);
    expect(durable).not.toHaveProperty("stdout");
    expect(durable).not.toHaveProperty("stderr");
    expect(JSON.stringify(durable)).not.toContain("sk-secret-value");
    expect(JSON.stringify(durable)).not.toContain("hunter2");
  });
});

function nodeEval(source: string): string {
  return `"${process.execPath}" -e "${source}"`;
}

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { BoundedCommandRunner, ComputerProcessError } from "./process-runner.js";

import {
  clearStaleComputerInstallLock,
  ComputerInstallActivitySampler,
  extractInstallDownloadPath
} from "./install-activity.js";

describe("computer installer activity", () => {
  it("extracts POSIX and PowerShell download targets without accepting relative paths", () => {
    const posix = process.platform === "win32" ? "C:\\Temp\\driver.zip" : "/tmp/driver.tar.gz";
    const windows = "C:\\Temp\\driver.zip";
    expect(extractInstallDownloadPath(`curl -fsSL -o "${posix}" https://example.test/archive`)).toBe(posix);
    expect(extractInstallDownloadPath(`Invoke-WebRequest -OutFile '${windows}' https://example.test/archive`))
      .toBe(process.platform === "win32" ? windows : undefined);
    expect(extractInstallDownloadPath("curl -o relative.tar.gz https://example.test/archive")).toBeUndefined();
  });

  it("counts unique Windows installer descendants, excluding the root and unrelated trees", async () => {
    const row = (pid: number, parentPid: number) => ({ pid, parentPid, cpuTime: "0", command: "installer" });
    const children = Array.from({ length: 16 }, (_, index) => row(101 + index, 100 + index)).reverse();
    const rows = [row(100, 1), row(210, 1), row(211, 210), ...children, row(101, 100)];
    const sampler = new ComputerInstallActivitySampler({ platform: "win32", searchRoots: [], readProcesses: async () => rows });
    const sample = () => sampler.sample(100, new AbortController().signal);
    expect(await sample()).toMatchObject({ descendantCount: 16 });
    rows.push(row(117, 116));
    expect(await sample()).toMatchObject({ descendantCount: 17 });
    rows.shift();
    expect((await sample())?.descendantCount).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("samples and stops only the test-owned Windows installer tree", async () => {
    const sampler = new ComputerInstallActivitySampler({ searchRoots: [] });
    const runner = new BoundedCommandRunner();
    const program = [
      'const { spawn } = require("node:child_process")',
      'const leaf = spawn(process.execPath, ["-e", "setTimeout(() => {}, 25000)"], { windowsHide: true, stdio: "ignore" })',
      'console.log(JSON.stringify([process.pid, leaf.pid]))'
    ].join("; ");
    let descendants = 0;
    let original: number | undefined;
    const failure: unknown = await runner.run({
      command: process.execPath, arguments: ["-e", program], timeoutMs: 20_000,
      onSpawn: pid => { original = pid; }, activityPollMs: 500, killProcessTree: true,
      // Exercise the real termination path with one child. The production 16/17 boundary is tested independently.
      maximumDescendantProcesses: 0, sampleProcessActivity: async (pid, signal) => {
        const sample = await sampler.sample(pid, signal);
        descendants = sample?.descendantCount ?? 0;
        return sample;
      }
    }).catch(error => error);
    expect(failure).toBeInstanceOf(ComputerProcessError);
    if (!(failure instanceof ComputerProcessError)) throw new Error("The installer did not stop");
    expect(failure.kind).toBe("descendant_limit");
    expect(descendants).toBeGreaterThan(0);
    const pids = JSON.parse(failure.result.stdout) as number[];
    expect(pids).toEqual([original, expect.any(Number)]);
    await vi.waitFor(() => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }, { timeout: 5_000 });
    expect(process.kill(process.pid, 0)).toBe(true);
  }, 30_000);

  it("reports byte growth and then a real installing phase", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-install-activity-"));
    const assetName = "cua-driver-rs-1.2.3-linux-x86_64-binary.tar.gz";
    const archive = join(root, assetName);
    writeFileSync(archive, Buffer.alloc(1_024));
    let installing = false;
    const sampler = new ComputerInstallActivitySampler({
      platform: process.platform,
      assets: [{ name: assetName, size: 4_096 }],
      searchRoots: [root],
      readProcesses: async () => [{
        pid: 12,
        parentPid: 1,
        cpuTime: installing ? "0:02" : "0:01",
        command: installing ? "tar -xf archive" : `curl -o "${archive}" https://example.test/archive`
      }]
    });
    try {
      await expect(sampler.sample(12, new AbortController().signal)).resolves.toMatchObject({
        phase: "downloading",
        downloadedBytes: 1_024,
        totalBytes: 4_096
      });
      rmSync(archive);
      installing = true;
      await expect(sampler.sample(12, new AbortController().signal)).resolves.toMatchObject({
        phase: "installing"
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes only a real stale lock owned by a confirmed dead process", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-install-lock-"));
    const lock = join(root, ".install.lock.d");
    mkdirSync(lock);
    writeFileSync(join(lock, "info"), "pid=4242\n");
    try {
      await expect(clearStaleComputerInstallLock(lock, () => true)).resolves.toBe(false);
      expect(await clearStaleComputerInstallLock(lock, () => false)).toBe(true);
      expect(await clearStaleComputerInstallLock(lock, () => false)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never follows a lock-directory symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-install-lock-root-"));
    const outside = mkdtempSync(join(tmpdir(), "joko-install-lock-outside-"));
    writeFileSync(join(outside, "info"), "pid=4242\n");
    const link = join(root, ".install.lock.d");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    try {
      await expect(clearStaleComputerInstallLock(link, () => false)).resolves.toBe(false);
      expect(() => rmSync(join(outside, "info"))).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

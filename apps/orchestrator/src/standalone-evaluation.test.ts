import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { evaluationReport, shouldStop } from "./standalone-evaluation.js";
import { runStandaloneEvaluation } from "./standalone-evaluation-cli.js";
import { standaloneExecutionClass } from "./standalone-trial-retry.js";

describe("standalone evaluation budget and infra retry classification", () => {
  it("classifies Pi process exit/close/identity and Codex app-server disconnect/unavailable codes as ERRORED_INFRA", () => {
    for (const code of [
      "PI_PROCESS_EXITED",
      "PI_PROCESS_CLOSED",
      "PI_PROCESS_IDENTITY_UNAVAILABLE",
      "CODEX_APP_SERVER_DISCONNECTED",
      "CODEX_APP_SERVER_UNAVAILABLE"
    ]) {
      expect(standaloneExecutionClass("failed", code)).toBe("ERRORED_INFRA");
    }
    expect(standaloneExecutionClass("failed", "CONTENT_POLICY")).toBe("FAILED_AGENT");
  });

  it("enforces manifest.budget shouldStop for cost-limit, fail-closed cost-unknown, and failure-limit", async () => {
    const manifest = {
      schemaVersion: 1,
      board: "same-model-harness",
      dataset: { name: "suite", revision: "rev-1", taskIds: ["t1", "t2", "t3"] },
      variants: [{ id: "joko", supportedModelIds: ["m1"] }],
      modelIds: ["m1"],
      repetitions: 1,
      seed: 7,
      budget: { maxCostUsd: 1.0, stopAfterFailures: 2 }
    };
    const row = (taskId: string, overrides: Record<string, unknown> = {}) => ({
      variantId: "joko",
      modelId: "m1",
      taskId,
      repetition: 1,
      reward: 0,
      ...overrides
    });

    expect(shouldStop(manifest, [])).toEqual({ stop: false, reason: null });
    expect(shouldStop(manifest, [row("t1")])).toEqual({ stop: true, reason: "cost-unknown" });
    expect(shouldStop([row("t1", { costUsd: null })], manifest)).toEqual({ stop: true, reason: "cost-unknown" });
    expect(shouldStop(manifest, [row("t1", { costUsd: 0.6 }), row("t2", { costUsd: 0.4 })])).toEqual({
      stop: true,
      reason: "cost-limit"
    });
    expect(shouldStop(manifest, [
      row("t1", { costUsd: 0.2, resultClass: "FAILED_AGENT" }),
      row("t2", { costUsd: 0.2, resultClass: "ERRORED_INFRA" })
    ])).toEqual({
      stop: true,
      reason: "failure-limit"
    });
    expect(shouldStop(manifest, [
      row("t1", { costUsd: 0.2, reward: 1, resultClass: "PASSED" }),
      row("t2", { costUsd: 0.2, resultClass: "FAILED_AGENT" })
    ])).toEqual({
      stop: false,
      reason: null
    });

    const report = evaluationReport(manifest, [row("t1", { costUsd: 1.2, reward: 1, resultClass: "PASSED" })]);
    expect(report.budget).toEqual({
      maxCostUsd: 1.0,
      stopAfterFailures: 2,
      stop: true,
      reason: "cost-limit"
    });

    const dir = await mkdtemp(join(tmpdir(), "joko-standalone-eval-"));
    const previousExitCode = process.exitCode;
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const manifestPath = join(dir, "manifest.json");
      const resultsPath = join(dir, "results.json");
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
      await writeFile(resultsPath, JSON.stringify([row("t1")]), "utf8");
      process.exitCode = 0;
      await runStandaloneEvaluation(["should-stop", "--manifest", manifestPath, "--results", resultsPath]);
      expect(JSON.parse(chunks.join(""))).toEqual({ stop: true, reason: "cost-unknown" });
      expect(process.exitCode).toBe(1);
    } finally {
      spy.mockRestore();
      process.exitCode = previousExitCode;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

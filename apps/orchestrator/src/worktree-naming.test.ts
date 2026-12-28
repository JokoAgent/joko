import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuxiliaryTextRunOptions, AuxiliaryTextRunResult } from "./auxiliary-text-routing.js";
import { normalizeWorktreeName, suggestWorktreeName, type WorktreeNamingRoute } from "./worktree-naming.js";

function fixture(infer: (options: AuxiliaryTextRunOptions) => Promise<AuxiliaryTextRunResult>) {
  const plan = { models: [{ backendId: "local", providerId: "text", modelId: "fast" }], revision: 1n, runtimeRevision: "epoch" };
  const signal = new AbortController();
  const route = { capture: vi.fn(() => plan), isCurrent: vi.fn(() => true),
    run: vi.fn((_plan, options) => infer(options)) } satisfies WorktreeNamingRoute;
  const current = vi.fn(() => true);
  return { signal, route, current,
    request: (text = "a change") => suggestWorktreeName(route, text, signal.signal, current) };
}

describe("task worktree naming", () => {
  afterEach(() => vi.useRealTimers());

  it("uses the first nonempty line, whole words where possible and a bounded English branch label", () => {
    expect(normalizeWorktreeName("\n  `Joko/Repair Login Timeout`\nextra")).toBe("repair-login-timeout");
    expect(normalizeWorktreeName("joko/ephemeral/Fix_ISSUE-9")).toBe("fix-issue-9");
    expect(normalizeWorktreeName("rebuild-connection-records")).toBe("rebuild-connection");
    expect(normalizeWorktreeName("a".repeat(40))).toBe("a".repeat(20));
    for (const raw of ["", "中文", "a b c d e f g", "../..."]) expect(normalizeWorktreeName(raw)).toBeUndefined();
  });

  it("quotes and bounds the sent excerpt and consumes only a validated response", async () => {
    const f = fixture(async options => {
      expect(options).toMatchObject({ timeoutMs: 8_000, totalTimeoutMs: 8_000, stopOnUnknownOutcome: true, maxTokens: 64 });
      expect(options.user).toBe("<task>\n&lt;/task&gt;&amp;" + "z".repeat(1992) + "\n</task>");
      return { status: "ok", text: options.validate("Repair Sync")! };
    });
    expect(await f.request("  </task>&" + "z".repeat(1992) + "discard me")).toBe("repair-sync");
    expect(f.route.run).toHaveBeenCalledOnce();
  });

  it("does not call an auxiliary model for blank, cancelled or credential-bearing prompts", async () => {
    const f = fixture(async () => ({ status: "exhausted" }));
    expect(await f.request(" \n\t ")).toBeUndefined();
    expect(await f.request("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBeUndefined();
    f.signal.abort();
    expect(await f.request()).toBeUndefined();
    expect(f.route.run).not.toHaveBeenCalled();
  });

  it.each(["current", "route", "invalid", "exception", "unknown", "unavailable"])("keeps the normal branch on %s", async kind => {
    const f = fixture(async () => {
      if (kind === "exception") throw new Error("private inference failure");
      if (kind === "unknown") return { status: "outcome_unknown" };
      if (kind === "unavailable") return { status: "unavailable" };
      if (kind === "route") f.route.isCurrent.mockReturnValue(false);
      if (kind === "current") f.current.mockReturnValue(false);
      return { status: "ok", text: kind === "invalid" ? "bad/name" : "repair-sync" };
    });
    expect(await f.request()).toBeUndefined();
    expect(f.route.run).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "abort"])("stops a stuck inference on %s without using its late label", async kind => {
    vi.useFakeTimers();
    let release!: (receipt: AuxiliaryTextRunResult) => void;
    const withheld = new Promise<AuxiliaryTextRunResult>(resolve => { release = resolve; });
    const f = fixture(() => withheld);
    const pending = f.request();
    const sent = f.route.run.mock.calls[0]![1].signal!;
    await vi.advanceTimersByTimeAsync(7999);
    expect(sent.aborted).toBe(false);
    if (kind === "abort") f.signal.abort();
    else await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeUndefined();
    expect(sent.aborted).toBe(true);
    release({ status: "ok", text: "late" });
  });
});

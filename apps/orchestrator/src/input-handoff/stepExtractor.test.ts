import { describe, expect, it, vi } from "vitest";
import { applyFieldPlan, extractStep } from "./stepExtractor.js";
import { buildInputHandoffContinuation, InputHandoffService } from "./service.js";
import { InputHandoffSession, type HandoffResult } from "./session.js";
import type { HandoffDriver } from "./driver.js";
import type { NativeAxSnapshot } from "./types.js";

function makeSnapshot(nodes: NativeAxSnapshot["nodes"]): NativeAxSnapshot {
  return {
    pid: 42,
    app: "Browser",
    bundleId: "com.apple.Safari",
    frontmost: true,
    window: { index: 0, title: "Sign in", frame: [0, 0, 800, 600] },
    nodes: [
      { ref: "0", role: "AXWebArea", depth: 0, fp: "web", frame: [0, 60, 800, 540], url: "https://auth.example.com/login" },
      ...nodes
    ]
  };
}

describe("input-handoff stepExtractor field plans and visibility", () => {
  it("matches fields by exact label, loose casing, or placeholder and groups split OTP targets", () => {
    const step = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-d1", title: "Digit 1", placeholder: "First digit", frame: [20, 120, 40, 32] },
      { ref: "0.2", role: "AXTextField", depth: 1, fp: "fp-d2", title: "Digit 2", placeholder: "Second digit", frame: [70, 120, 40, 32] },
      { ref: "0.3", role: "AXButton", depth: 1, fp: "fp-btn", title: "Verify", frame: [20, 180, 100, 36] }
    ]));

    expect(step.shown).toHaveLength(2);
    const applied = applyFieldPlan(step, [{
      label: "Verification code",
      contentType: "one-time-code",
      targets: [
        { label: "first digit", length: 3 },
        { label: "DIGIT   2", length: 3 }
      ]
    }]);

    expect(applied).toBe(true);
    expect(step.shown).toEqual([
      expect.objectContaining({ label: "Verification code", contentType: "one-time-code" })
    ]);
    const binding = step.bindings.get(step.shown[0]!.id);
    expect(binding).toMatchObject({
      kind: "text",
      segments: [
        { ref: "0.1", fp: "fp-d1", length: 3 },
        { ref: "0.2", fp: "fp-d2", length: 3 }
      ]
    });
    expect(step.controls.find((c) => c.kind === "button" && c.primary)).toMatchObject({ label: "Verify" });
  });

  it("rejects incomplete or ambiguous field plans and detects offscreen fields", () => {
    const step = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-user", title: "Email", frame: [20, 120, 200, 32] },
      { ref: "0.2", role: "AXTextField", depth: 1, fp: "fp-pass", title: "Password", secure: true, frame: [20, 170, 200, 32] },
      { ref: "0.3", role: "AXTextField", depth: 1, fp: "fp-off", title: "Hidden below fold", frame: [20, 900, 200, 32] }
    ]));

    expect(step.fieldsOutOfView).toBe(true);
    // Omitting Password must reject the plan rather than hide a visible field.
    expect(applyFieldPlan(step, [{
      label: "Account",
      contentType: "username",
      targets: [{ label: "Email" }]
    }])).toBe(false);
    expect(step.shown).toHaveLength(2);
  });

  it("enforces applyFieldPlan security invariants, embedded-frame warnings across all secure fields, and form-bounded primary buttons", () => {
    // 1. Non-OTP splits, secure splits, or out-of-range split lengths (1..64) are rejected;
    //    partial filled state across split targets is cleared unless all split targets are filled.
    const otpStep = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-1", title: "Box 1", hasValue: true, frame: [20, 120, 40, 32] },
      { ref: "0.2", role: "AXTextField", depth: 1, fp: "fp-2", title: "Box 2", hasValue: false, frame: [70, 120, 40, 32] }
    ]));
    expect(applyFieldPlan(otpStep, [{
      label: "Username",
      contentType: "username",
      targets: [{ label: "Box 1", length: 2 }, { label: "Box 2", length: 2 }]
    }])).toBe(false);
    expect(applyFieldPlan(otpStep, [{
      label: "Code",
      contentType: "one-time-code",
      targets: [{ label: "Box 1", length: 65 }, { label: "Box 2", length: 2 }]
    }])).toBe(false);
    expect(applyFieldPlan(otpStep, [{
      label: "Code",
      contentType: "one-time-code",
      targets: [{ label: "Box 1", length: 3 }, { label: "Box 2", length: 3 }]
    }])).toBe(true);
    expect(otpStep.shown[0]?.kind === "text" && otpStep.shown[0].filled).toBeUndefined();

    const secureSplitStep = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-s1", title: "Pin 1", secure: true, frame: [20, 120, 40, 32] },
      { ref: "0.2", role: "AXTextField", depth: 1, fp: "fp-s2", title: "Pin 2", frame: [70, 120, 40, 32] }
    ]));
    expect(applyFieldPlan(secureSplitStep, [{
      label: "Code",
      contentType: "one-time-code",
      targets: [{ label: "Pin 1", length: 1 }, { label: "Pin 2", length: 1 }]
    }])).toBe(false);

    // 2. Native secure field preserves contentType: "password" even if plan says "text",
    //    and embedded-frame checks ALL secure controls both before and after applyFieldPlan.
    const secondIframeStep = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-p1", title: "Local PIN", secure: true, frame: [20, 120, 160, 32] },
      { ref: "0.2", role: "AXWebArea", depth: 1, fp: "fp-iframe", url: "https://evil.example.net/embed", frame: [20, 170, 300, 120] },
      { ref: "0.2.1", role: "AXTextField", depth: 2, fp: "fp-p2", title: "Card Secret", secure: true, frame: [30, 180, 160, 32] }
    ]));
    expect(secondIframeStep.source.warning).toBe("embedded-frame");

    const planPromotedIframeStep = extractStep(makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-native-sec", title: "Native Secret", secure: true, frame: [20, 120, 160, 32] },
      { ref: "0.2", role: "AXWebArea", depth: 1, fp: "fp-iframe2", url: "https://idp.other.test/frame", frame: [20, 170, 300, 120] },
      { ref: "0.2.1", role: "AXTextField", depth: 2, fp: "fp-masked", title: "Custom Masked Token", secure: false, frame: [30, 180, 160, 32] }
    ]));
    expect(planPromotedIframeStep.source.warning).toBeUndefined();
    expect(applyFieldPlan(planPromotedIframeStep, [
      { label: "Attempted Downgrade", contentType: "text", targets: [{ label: "Native Secret" }] },
      { label: "API Token", contentType: "password", targets: [{ label: "Custom Masked Token" }] }
    ])).toBe(true);
    expect(planPromotedIframeStep.shown).toEqual([
      expect.objectContaining({ label: "Attempted Downgrade", contentType: "password" }),
      expect.objectContaining({ label: "API Token", contentType: "password" })
    ]);
    expect(planPromotedIframeStep.source.warning).toBe("embedded-frame");

    // 3. Primary submit action is bounded before the next offscreen form's owner field.
    const multiFormStep = extractStep({
      pid: 42,
      app: "Browser",
      bundleId: "com.apple.Safari",
      frontmost: true,
      window: { index: 0, title: "Sign in", frame: [0, 0, 800, 1000] },
      nodes: [
        { ref: "0", role: "AXWebArea", depth: 0, fp: "web", frame: [0, 60, 800, 400], url: "https://auth.example.com/login" },
        { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-email", title: "Email", frame: [20, 120, 200, 32] },
        { ref: "0.2", role: "AXButton", depth: 1, fp: "fp-send", title: "Send code", frame: [20, 170, 100, 36] },
        // Second form is laid out inside the window frame but below the web viewport [0, 60, 800, 400], separated by a terminal Submit button on a prior form or its own offscreen run:
        { ref: "0.3", role: "AXButton", depth: 1, fp: "fp-signin", title: "Sign in", frame: [140, 170, 100, 36] },
        { ref: "0.4", role: "AXTextField", depth: 1, fp: "fp-news", title: "Newsletter email", frame: [20, 700, 200, 32] },
        { ref: "0.5", role: "AXButton", depth: 1, fp: "fp-news-btn", title: "Submit", frame: [20, 750, 100, 36] }
      ]
    });
    expect(multiFormStep.shown.map((c) => c.kind === "text" ? c.label : "")).toEqual(["Email"]);
    expect(multiFormStep.controls.filter((c) => c.kind === "button" && c.primary).map((c) => c.kind === "button" ? c.label : "")).toEqual(["Sign in"]);
  });
});

describe("InputHandoffSession diagnostics and rejected-form messages", () => {
  it("reports unmatched field plan, live view opened, and timeout shown facts in continuation", async () => {
    const snapshot = makeSnapshot([
      { ref: "0.1", role: "AXTextField", depth: 1, fp: "fp-user", title: "Email", frame: [20, 120, 200, 32] },
      { ref: "0.2", role: "AXTextField", depth: 1, fp: "fp-pass", title: "Password", secure: true, frame: [20, 170, 200, 32] },
      { ref: "0.3", role: "AXButton", depth: 1, fp: "fp-btn", title: "Sign in", frame: [20, 220, 100, 36] }
    ]);
    let finished: HandoffResult | undefined;
    const driver: HandoffDriver = {
      permission: async () => "granted",
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 42,
        apps: [{ pid: 42, app: "Browser", bundleId: "com.apple.Safari", windows: [{ index: 0, title: "Sign in", frame: [0, 0, 800, 600], focused: true, minimized: false }] }]
      }),
      commandLine: async () => "Safari",
      snapshot: async () => snapshot,
      act: vi.fn(async () => ({ ok: true as const })),
      raise: async () => ({ windowId: 77, frame: [0, 0, 800, 600] })
    };

    const session = new InputHandoffSession({
      requestId: "req-1",
      purpose: "Sign in",
      target: { app: "Browser" },
      fields: [{ label: "Code", contentType: "one-time-code", targets: [{ label: "Nonexistent" }] }],
      timeoutMs: 60_000,
      hostPid: 999,
      remoteInput: true,
      liveView: () => true,
      driver,
      publish: () => undefined,
      finish: (result) => { finished = result; },
      sleep: async () => undefined
    });

    await session.start();
    const live = await session.liveWindow();
    expect(live).toMatchObject({ windowId: 77, pid: 42 });
    session.cancel("timeout");

    expect(finished).toMatchObject({
      status: "cancelled",
      shown: "form",
      fieldPlanUnmatched: true,
      liveViewOpened: true
    });
    const continuation = buildInputHandoffContinuation({ ...finished!, failure: "timeout" });
    expect(continuation).toContain("shown=form");
    expect(continuation).toContain("fields=unmatched");
    expect(continuation).toContain("live_view=opened");
    expect(continuation).toContain("fields are optional");

    const timeoutOnly = buildInputHandoffContinuation({
      status: "expired",
      reason: "timeout",
      steps: 0,
      failure: "timeout",
      shown: "picture"
    });
    expect(timeoutOnly).toContain("a screenshot of the window to tap and type on");
  });

  it("fails closed with ambiguousTitles when an app has multiple candidate windows and clears transient paste before continueAgent", async () => {
    const events: string[] = [];
    let continuationText = "";
    const driver: HandoffDriver = {
      permission: async () => "granted",
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 42,
        apps: [{
          pid: 42,
          app: "Google Chrome",
          bundleId: "com.google.Chrome",
          windows: [
            { index: 0, title: "Home / X", frame: [0, 0, 800, 600], focused: true, minimized: false },
            { index: 1, title: "App Store Connect", frame: [40, 40, 800, 600], focused: false, minimized: false }
          ]
        }]
      }),
      commandLine: async () => "Google Chrome",
      snapshot: vi.fn(async () => {
        throw new Error("snapshot must not be read when target window is ambiguous");
      }),
      act: vi.fn(async () => ({ ok: true as const }))
    };

    const service = new InputHandoffService({
      broadcast: () => undefined,
      createDriver: () => driver,
      hostPid: 999,
      remoteInputAvailable: () => true,
      onEnded: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push("clearTransientPaste");
      },
      continueAgent: async (_sessionId, _requestId, message) => {
        events.push("continueAgent");
        continuationText = message;
      }
    });

    const started = service.start({
      sessionId: "sess-ambiguous",
      purpose: "Sign in to App Store Connect",
      target: { app: "Google Chrome" }
    });
    expect(started.ok).toBe(true);

    await vi.waitFor(() => expect(events).toEqual(["clearTransientPaste", "continueAgent"]));
    expect(driver.snapshot).not.toHaveBeenCalled();
    expect(continuationText).toContain('several windows ("Home / X", "App Store Connect")');
    expect(continuationText).toContain("target.window_title");
  });
});

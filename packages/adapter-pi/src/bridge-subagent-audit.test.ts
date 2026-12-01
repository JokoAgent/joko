import { describe, expect, it } from "vitest";
import { MANAGED_BRIDGE_SOURCE } from "./bridge.js";
import { MANAGED_SUBAGENT_SOURCE } from "./managed-subagent-source.js";
import { MANAGED_SUBAGENT_RUNNER_SOURCE } from "./managed-subagent-runner-source.js";

describe("adapter-pi audit regressions", () => {
  it("imports join inside MANAGED_BRIDGE_SOURCE for resetReceiptPath", () => {
    expect(MANAGED_BRIDGE_SOURCE).toMatch(/import\s*\{[^}]*\bjoin\b[^}]*\}\s*from\s*"node:path"/u);
  });

  it("whitelists ELECTRON_RUN_AS_NODE in managed subagent and durable runner spawners", () => {
    expect(MANAGED_SUBAGENT_SOURCE).toContain('"ELECTRON_RUN_AS_NODE"');
    expect(MANAGED_SUBAGENT_RUNNER_SOURCE).toContain('"ELECTRON_RUN_AS_NODE"');
  });
});

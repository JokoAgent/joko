import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  SkillMutationCoordinator,
  skillInstallSlotMutationKey,
  skillResourceMutationKey
} from "./skill-mutation-coordinator.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SkillMutationCoordinator", () => {
  it("fails fast for overlapping resource or install-slot ownership and releases idempotently", () => {
    const coordinator = new SkillMutationCoordinator();
    const resource = skillResourceMutationKey("resource-a");
    const slot = skillInstallSlotMutationKey({
      backendId: "backend-a",
      scope: "project",
      targetId: "target-a",
      parentKey: ".agents/skills",
      name: "Writer"
    });
    const first = coordinator.acquire([slot, resource]);
    expect(first).toBeDefined();
    expect(coordinator.acquire([resource])).toBeUndefined();
    expect(coordinator.acquire([slot.toUpperCase()])).toBeUndefined();
    expect(coordinator.acquire([skillResourceMutationKey("resource-b")])).toBeDefined();

    first!.release();
    first!.release();
    expect(() => first!.assertActive()).toThrow(/no longer active/i);
    expect(coordinator.acquire([resource, slot])).toBeDefined();
  });

  it("enforces sorted cross-process file locks across independent coordinator instances", async () => {
    const lockDirectory = await mkdtemp(join(tmpdir(), "joko-skill-xproc-"));
    roots.push(lockDirectory);
    const procA = new SkillMutationCoordinator({ lockDirectory });
    const procB = new SkillMutationCoordinator({ lockDirectory });
    const slotA = skillInstallSlotMutationKey({
      backendId: "pi",
      scope: "global",
      parentKey: "~/.agents/skills",
      name: "shared-skill"
    });
    const slotB = skillInstallSlotMutationKey({
      backendId: "pi",
      scope: "global",
      parentKey: "~/.agents/skills",
      name: "other-skill"
    });

    const leaseA = procA.acquire([slotA]);
    expect(leaseA).toBeDefined();
    // Overlapping acquire from another instance must fail and roll back slotB cleanly.
    expect(procB.acquire([slotB, slotA])).toBeUndefined();
    // Disjoint slotB must remain free after rollback.
    const leaseB = procB.acquire([slotB]);
    expect(leaseB).toBeDefined();

    leaseA!.release();
    const leaseA2 = procB.acquire([slotA]);
    expect(leaseA2).toBeDefined();
    leaseB!.release();
    leaseA2!.release();
  });
});

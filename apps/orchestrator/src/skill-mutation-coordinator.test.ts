import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import {
  SkillMutationCoordinator,
  skillInstallSlotMutationKey,
  skillResourceMutationKey,
  skillWorkspaceSlotMutationKey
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

  it("keeps an aged live lock exclusive across processes and fences a replaced nonce", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-skill-live-owner-"));
    roots.push(root);
    const workspaceLockDirectory = join(root, "shared-locks");
    const slot = join(root, "workspace", ".agents", "skills", "shared");
    const coordinator = new SkillMutationCoordinator({ lockDirectory: join(root, "profile-a"), workspaceLockDirectory, heartbeatMs: 120_000 });
    const lease = coordinator.acquire([skillResourceMutationKey("first-resource"), skillWorkspaceSlotMutationKey(slot)]);
    expect(lease).toBeDefined();
    const [lockName] = await readdir(workspaceLockDirectory);
    const lock = join(workspaceLockDirectory, lockName!);
    const contender = () => promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
      const { SkillMutationCoordinator, skillResourceMutationKey, skillWorkspaceSlotMutationKey } = await import(process.argv[1]);
      const contender = new SkillMutationCoordinator({ lockDirectory: process.argv[2], workspaceLockDirectory: process.argv[3] });
      const lease = contender.acquire([skillResourceMutationKey("second-resource"), skillWorkspaceSlotMutationKey(process.argv[4])]);
      process.stdout.write(lease ? "held" : "busy");
      lease?.release();
    `, new URL("./skill-mutation-coordinator.ts", import.meta.url).href, join(root, "profile-b"), workspaceLockDirectory, slot], { timeout: 10_000 });
    try {
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      expect((await contender()).stdout).toBe("busy");
      expect(() => lease!.assertActive()).not.toThrow();
      await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: "replacement", startedAt: Date.now() }));
      expect(() => lease!.assertActive()).toThrow("no longer active");
    } finally {
      lease!.release();
    }
    expect((await contender()).stdout).toBe("busy");
    await rm(lock);
    expect((await contender()).stdout).toBe("held");
  }, 35_000);
});

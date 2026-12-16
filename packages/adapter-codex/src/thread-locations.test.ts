import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodexThreadLocations,
  DamagedCodexThreadLocationError,
  historyHomeForRollout,
  locateDamagedCodexThreadIndex,
  matchesCompletedCodexTurn,
} from "./thread-locations.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function makeTempRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-loc-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function createSlotStateDb(slotHome: string, threadId: string, rolloutPath: string, version = 5): void {
  const db = new DatabaseSync(join(slotHome, `state_${version}.sqlite`));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)`);
    db.prepare(`INSERT INTO threads (id, rollout_path) VALUES (?, ?)`).run(threadId, rolloutPath);
  } finally {
    db.close();
  }
}

async function writeRollout(slotHome: string, threadId: string, lines: readonly unknown[]): Promise<string> {
  const sessionsDir = join(slotHome, "sessions", "2026", "12", "16");
  await mkdir(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, `rollout-2026-12-16T10-00-00-${threadId}.jsonl`);
  await writeFile(rolloutPath, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return rolloutPath;
}

describe("CodexThreadLocations & damaged index cross-slot recovery", () => {
  const threadId = "11111111-1111-4111-8111-111111111111";

  it("records, reads, and resolves multi-slot storage homes", async () => {
    const root = await makeTempRoot();
    const indexDir = join(root, "thread-index");
    const slotA = join(root, "slot-a");
    const rollout = await writeRollout(slotA, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
    ]);
    const locations = new CodexThreadLocations(indexDir);
    await locations.record(threadId, rollout, slotA);
    expect(await locations.read(threadId)).toBe(rollout);
    expect(historyHomeForRollout(rollout)).toBe(slotA);
    expect(await locations.readStorage(threadId)).toEqual({
      historyHome: slotA,
      sqliteHome: slotA,
      rolloutPath: rollout,
    });
  });

  it("rebuilds a damaged thread location index from the owning account slot and verifies the completed turn anchor", async () => {
    const root = await makeTempRoot();
    const accountsDir = join(root, "accounts");
    const indexDir = join(accountsDir, "thread-index");
    const slotA = join(accountsDir, "slot-a");
    const slotB = join(accountsDir, "slot-b");
    await mkdir(slotA, { recursive: true });
    await mkdir(slotB, { recursive: true });
    await mkdir(indexDir, { recursive: true });

    const rolloutB = await writeRollout(slotB, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-42" } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-42" } },
    ]);
    createSlotStateDb(slotB, threadId, rolloutB, 5);
    await writeFile(join(indexDir, `${threadId}.json`), "{corrupt json", "utf8");

    const locations = new CodexThreadLocations(indexDir, undefined, {
      locate: id => locateDamagedCodexThreadIndex({
        threadId: id,
        accountsDirectory: accountsDir,
        expectedTurnId: "turn-42",
      }),
      check: () => {},
      checkDirectory: () => {},
    });

    const resolved = await locations.prepareResume(threadId, async () => undefined);
    expect(resolved).toBe(rolloutB);
    const rewritten = JSON.parse(await readFile(join(indexDir, `${threadId}.json`), "utf8")) as {
      threadId: string;
      path: string;
      sqliteHome: string;
    };
    expect(rewritten).toEqual({ threadId, path: rolloutB, sqliteHome: slotB });
  });

  it("fails closed when the index points to a different thread, turn anchor mismatches, or multiple slots claim the thread", async () => {
    const root = await makeTempRoot();
    const accountsDir = join(root, "accounts");
    const indexDir = join(accountsDir, "thread-index");
    const slotA = join(accountsDir, "slot-a");
    const slotB = join(accountsDir, "slot-b");
    await mkdir(slotA, { recursive: true });
    await mkdir(slotB, { recursive: true });
    await mkdir(indexDir, { recursive: true });

    // 1. Mismatched threadId in index never triggers blind overwrite.
    await writeFile(join(indexDir, `${threadId}.json`), JSON.stringify({
      threadId: "22222222-2222-4222-8222-222222222222",
      path: join(slotA, "sessions", "rollout.jsonl"),
    }), "utf8");
    const locations = new CodexThreadLocations(indexDir, undefined, {
      locate: id => locateDamagedCodexThreadIndex({ threadId: id, accountsDirectory: accountsDir, expectedTurnId: "turn-1" }),
      check: () => {},
      checkDirectory: () => {},
    });
    await expect(locations.prepareResume(threadId, async () => undefined)).rejects.toThrow(/different thread/i);

    // 2. Wrong turn anchor or aborted turn fails recovery closed.
    const rolloutA = await writeRollout(slotA, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
      { type: "event_msg", payload: { type: "turn_aborted", turn_id: "turn-2" } },
    ]);
    createSlotStateDb(slotA, threadId, rolloutA);
    expect(await matchesCompletedCodexTurn(rolloutA, "turn-1")).toBe(false);
    await writeFile(join(indexDir, `${threadId}.json`), "truncated", "utf8");
    await expect(locations.prepareResume(threadId, async () => undefined)).rejects.toBeInstanceOf(DamagedCodexThreadLocationError);

    // 3. Ambiguous thread present in two slots fails closed.
    const goodRolloutA = await writeRollout(slotA, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-9" } },
    ]);
    const goodRolloutB = await writeRollout(slotB, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-9" } },
    ]);
    createSlotStateDb(slotA, threadId, goodRolloutA, 6);
    createSlotStateDb(slotB, threadId, goodRolloutB, 6);
    expect(await locateDamagedCodexThreadIndex({
      threadId,
      accountsDirectory: accountsDir,
      expectedTurnId: "turn-9",
    })).toBeUndefined();

    // 4. Owner scope invalidation aborts recovery.
    expect(await locateDamagedCodexThreadIndex({
      threadId,
      accountsDirectory: accountsDir,
      expectedTurnId: "turn-9",
      isCurrent: () => false,
    })).toBeUndefined();
  });

  it("aborts atomic index repair if the damaged index changed concurrently during recovery", async () => {
    const root = await makeTempRoot();
    const accountsDir = join(root, "accounts");
    const indexDir = join(accountsDir, "thread-index");
    const slotA = join(accountsDir, "slot-a");
    await mkdir(slotA, { recursive: true });
    await mkdir(indexDir, { recursive: true });

    const rolloutA = await writeRollout(slotA, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-7" } },
    ]);
    createSlotStateDb(slotA, threadId, rolloutA);
    const indexFile = join(indexDir, `${threadId}.json`);
    await writeFile(indexFile, "{damaged-v1", "utf8");

    let mutated = false;
    const locations = new CodexThreadLocations(indexDir, undefined, {
      locate: async id => {
        const found = await locateDamagedCodexThreadIndex({
          threadId: id,
          accountsDirectory: accountsDir,
          expectedTurnId: "turn-7",
        });
        if (!mutated) {
          mutated = true;
          await writeFile(indexFile, "{damaged-v2", "utf8");
        }
        return found;
      },
      check: () => {},
      checkDirectory: () => {},
    });

    await expect(locations.prepareResume(threadId, async () => undefined)).rejects.toBeInstanceOf(DamagedCodexThreadLocationError);
    expect(await readFile(indexFile, "utf8")).toBe("{damaged-v2");
  });

  it("rejects symlinked slot entries inside the accounts directory", async () => {
    const root = await makeTempRoot();
    const accountsDir = join(root, "accounts");
    const realSlot = join(root, "outside-slot");
    await mkdir(accountsDir, { recursive: true });
    await mkdir(realSlot, { recursive: true });
    const rollout = await writeRollout(realSlot, threadId, [
      { type: "session_meta", payload: { id: threadId } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
    ]);
    createSlotStateDb(realSlot, threadId, rollout);
    try {
      await symlink(realSlot, join(accountsDir, "linked-slot"), "junction");
    } catch {
      return; // Skip only if OS forbids symlinks/junctions in test sandbox.
    }
    expect(await locateDamagedCodexThreadIndex({
      threadId,
      accountsDirectory: accountsDir,
      expectedTurnId: "turn-1",
    })).toBeUndefined();
  });
});

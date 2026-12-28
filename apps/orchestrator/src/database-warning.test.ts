import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Code } from "@connectrpc/connect";
import { OperationalStore } from "@joko/store";
import { expect, it, onTestFinished } from "vitest";
import { commitDatabaseWarning, measureDatabaseBytes, projectDatabaseWarning, readDatabaseWarning } from "./database-warning.js";

function database() {
  const directory = mkdtempSync(join(tmpdir(), "joko-database-warning-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "history.sqlite");
}

it("measures only regular SQLite database family members, including an optional rollback journal, distinguishing zero from missing", () => {
  const file = database();
  expect(measureDatabaseBytes(":memory:")).toBeUndefined();
  expect(measureDatabaseBytes(file)).toBeUndefined();
  writeFileSync(file, "");
  expect(measureDatabaseBytes(file)).toBe(0n);
  writeFileSync(file, "db");
  writeFileSync(file + "-wal", "log");
  writeFileSync(file + "-journal", "journal");
  writeFileSync(file + ".backup", "backup");
  mkdirSync(file + "-shm");
  expect(measureDatabaseBytes(file)).toBe(12n);
  rmSync(file + "-shm", { recursive: true });
  writeFileSync(file + "-shm", "shm");
  expect(measureDatabaseBytes(file)).toBe(15n);
});

it("persists sparse changes on the original node and never resets an unreadable policy by accident", () => {
  const file = database();
  let store = new OperationalStore(file);
  onTestFinished(() => store.close());
  const first = commitDatabaseWarning(store, { thresholdGiB: 1024, disabled: true }, 0n);
  const second = commitDatabaseWarning(store, { thresholdGiB: 10 }, BigInt(first));
  store.close(); store = new OperationalStore(file);
  expect(readDatabaseWarning(store)).toEqual({ value: { thresholdGiB: 10, disabled: true }, overrides: { disabled: true }, revision: second });
  expect(measureDatabaseBytes(file)).toBeGreaterThanOrEqual(BigInt(statSync(file).size));
  const reset = commitDatabaseWarning(store, undefined, BigInt(second));
  expect(BigInt(reset)).toBeGreaterThan(BigInt(second));
  expect(readDatabaseWarning(store)?.overrides).toEqual({});
  store.setSetting("service", "orchestrator", "settings.database_warning", { thresholdGiB: "unknown" });
  expect(projectDatabaseWarning(store, 123n).settings).toBeUndefined();
  expect(() => commitDatabaseWarning(store, undefined, BigInt(reset))).toThrow(expect.objectContaining({ code: Code.FailedPrecondition }));
  expect(store.findSetting("service", "orchestrator", "settings.database_warning")?.value).toEqual({ thresholdGiB: "unknown" });
});

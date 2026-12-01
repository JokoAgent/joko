import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { readSilentStopAutoResumeEnabled, silentStopAutoResumeFilename } from "./silent-stop-auto-resume-settings.js";
import { SetupSilentStopAutoResume } from "./setup-silent-stop-auto-resume.js";

it("reads a live, local silent-stop choice and carries only the explicit normalized field", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-silent-stop-profile-")), file = join(directory, silentStopAutoResumeFilename);
  const store = new OperationalStore(join(directory, "node.db")), profile = new SetupSilentStopAutoResume(directory, store);
  try {
    expect(readSilentStopAutoResumeEnabled(directory)).toBe(true);
    expect(profile.overrides()).toEqual({});
    await writeFile(file, JSON.stringify({ enabled: false, other: "local" }));
    expect(readSilentStopAutoResumeEnabled(directory)).toBe(false);
    expect(profile.overrides()).toEqual({ enabled: false });
    await writeFile(file, JSON.stringify({ enabled: "invalid" }));
    expect(readSilentStopAutoResumeEnabled(directory)).toBe(true);
    expect(profile.overrides()).toEqual({ enabled: true });
    await writeFile(file, "broken JSON");
    expect(readSilentStopAutoResumeEnabled(directory)).toBe(true);
    expect(() => profile.overrides()).toThrow();
    expect(await readFile(file, "utf8")).toBe("broken JSON");
    await rm(file);
    expect(profile.overrides()).toEqual({});
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

it("recovers an interrupted file publication using the SQLite operation and preserves later local edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-silent-stop-setup-")), file = join(directory, silentStopAutoResumeFilename);
  const db = join(directory, "node.db");
  let store = new OperationalStore(db), profile = new SetupSilentStopAutoResume(directory, store);
  const connections = new ConnectionManager(store), challenge = connections.issuePairing("Original owner");
  const { connection } = connections.completePairing({ code: challenge.code, challengeId: challenge.id, connectionName: "Original owner" });
  const commit = (id: string, enabled: boolean, fail?: boolean) => store.runAuthorizedOperation(connection.id, connection.authKeyDigest,
    { id, kind: "applySetupSettingsGroup", body: { enabled } }, () => {
      const result = profile.apply(id, enabled);
      if (fail) throw new Error("Injected final transaction failure");
      return result;
    });
  const reopen = () => { store.close(); store = new OperationalStore(db); profile = new SetupSilentStopAutoResume(directory, store); profile.recover(); };
  try {
    expect(() => commit("failed-new", false, true)).toThrow("Injected");
    expect(readSilentStopAutoResumeEnabled(directory)).toBe(false);
    reopen();
    expect(profile.overrides()).toEqual({});
    const previous = '{ "futureKey" : 72 }\n';
    await writeFile(file, previous);
    expect(() => commit("failed-existing", false, true)).toThrow("Injected");
    reopen();
    expect(await readFile(file, "utf8")).toBe(previous);
    expect(() => commit("failed-and-edited", false, true)).toThrow("Injected");
    await writeFile(`${file}.local`, JSON.stringify({ enabled: true, localOnly: true }));
    await rename(`${file}.local`, file);
    reopen();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ enabled: true, localOnly: true });
    expect(commit("retain-local", false).value).toEqual({ appliedFields: 0, retainedFields: 1 });
    await writeFile(file, previous);
    const original = commit("original-success", true);
    expect(original.value).toEqual({ appliedFields: 1, retainedFields: 0 });
    reopen();
    expect(profile.overrides()).toEqual({ enabled: true });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ futureKey: 72, enabled: true });
    await rm(file);
    expect(commit("original-success", true)).toMatchObject({ replayed: true, value: original.value });
    expect(profile.overrides()).toEqual({});
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

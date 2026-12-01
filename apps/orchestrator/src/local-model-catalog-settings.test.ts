import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { SetupBaseModelDisplayEntriesSchema, SetupLocalModelCatalogSchema } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { LocalModelCatalogSettings, toSetupBaseModelDisplay, toSetupLocalModelCatalog } from "./local-model-catalog-settings.js";

it("keeps local catalog sections and external edits through interrupted publication and SQLite receipt recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-local-catalog-"));
  const db = join(directory, "node.db"), file = join(directory, "model-catalog-overrides.json");
  let store = new OperationalStore(db), owner = new LocalModelCatalogSettings(directory, store);
  const connections = new ConnectionManager(store), challenge = connections.issuePairing("Original owner");
  const { connection } = connections.completePairing({ code: challenge.code, challengeId: challenge.id, connectionName: "Original owner" });
  const local = { featuredIds: [], patches: { "qwen35-4b": { name: "Study model", aliases: [], descriptions: {} } } };
  const portable = toSetupLocalModelCatalog(local);
  const commit = (id: string, fail?: boolean) => store.runAuthorizedOperation(connection.id, connection.authKeyDigest,
    { id, kind: "applySetupSettingsGroup", body: { local } }, () => {
      const result = owner.apply(id, portable);
      if (fail) throw new Error("Injected final transaction failure");
      return result;
    });
  const reopen = () => { store.close(); store = new OperationalStore(db); owner = new LocalModelCatalogSettings(directory, store); owner.recover(); };
  try {
    const previous = '{ "version": 1, "baseModels": {"original":{}} }\n';
    await writeFile(file, previous);
    expect(owner.snapshot()).toEqual({ customized: false, partial: true });
    expect(() => commit("uncommitted", true)).toThrow("Injected");
    reopen();
    expect(await readFile(file, "utf8")).toBe(previous);
    expect(() => commit("replaced-after-failure", true)).toThrow("Injected");
    await writeFile(`${file}.manual`, '{"version":1,"localModels":{"additions":[{}]}}');
    await rename(`${file}.manual`, file);
    reopen();
    expect(owner.snapshot()).toEqual({ customized: true, partial: true });
    expect(commit("preserve").value).toEqual({ appliedFields: 0, retainedFields: 1 });
    expect(JSON.parse(await readFile(file, "utf8")).localModels).toEqual({ additions: [{}] });
    await writeFile(file, previous);
    const original = commit("completed");
    expect(original.value).toEqual({ appliedFields: 1, retainedFields: 0 });
    reopen();
    expect(owner.snapshot()).toEqual({ customized: true, partial: true, values: local });
    expect(toSetupLocalModelCatalog(owner.current()!)).toEqual(portable);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, baseModels: { original: {} }, localModels: local });
    await rm(file);
    expect(commit("completed")).toMatchObject({ replayed: true, value: original.value });
    expect(owner.snapshot()).toEqual({ customized: false, partial: false });
    const invalid = create(SetupLocalModelCatalogSchema, { patches: { entries: [{ modelId: "a" }, { modelId: "a" }] } });
    expect(() => owner.apply("duplicate-patch", invalid)).toThrowError(expect.objectContaining({ code: Code.InvalidArgument }));
    await writeFile(file, '[1,2]');
    expect(() => owner.snapshot()).toThrow();
    expect(owner.current()).toBeUndefined();
    expect(() => commit("preserve-invalid-document")).toThrow();
    expect(await readFile(file, "utf8")).toBe("[1,2]");
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

it("publishes both chosen sections once, recovers the original bytes and replays mixed copied and retained counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-base-models-"));
  const db = join(directory, "node.db"), file = join(directory, "model-catalog-overrides.json");
  let store = new OperationalStore(db), owner = new LocalModelCatalogSettings(directory, store);
  const connections = new ConnectionManager(store), challenge = connections.issuePairing("Original owner");
  const { connection } = connections.completePairing({ code: challenge.code, challengeId: challenge.id, connectionName: "Original owner" });
  const publicId = "qwen/qwen3.5-4b";
  const base = { [publicId]: { name: "Study four", description: "Public note" } }, local = { featuredIds: [] };
  const commit = (id: string, fail = false) => store.runAuthorizedOperation(connection.id, connection.authKeyDigest,
    { id, kind: "applySetupSettingsGroup", body: { base, local } }, () => {
      const counts = owner.applySections(id, toSetupLocalModelCatalog(local), toSetupBaseModelDisplay(base));
      if (fail) throw new Error("Injected final transaction failure");
      return counts;
    });
  const reopen = () => { store.close(); store = new OperationalStore(db); owner = new LocalModelCatalogSettings(directory, store); owner.recover(); };
  try {
    const previous = '{ "version":1, "privateEntry":{} }\n';
    await writeFile(file, previous);
    expect(() => commit("both-failed", true)).toThrow("Injected");
    reopen(); expect(await readFile(file, "utf8")).toBe(previous);
    expect(owner.baseSnapshot()).toEqual({ customized: false, partial: false });
    expect(commit("both").value).toEqual({ appliedFields: 2, retainedFields: 0 });
    reopen();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, privateEntry: {}, baseModels: base, localModels: local });
    expect(owner.modelDisplay("pi", "qwen3.5:4b-q4_K_M", { managedOllama: true })).toEqual(base[publicId]);
    expect(owner.modelDisplay("pi", "qwen3.5:4b-q4_K_M", {})).toBeUndefined();
    expect(owner.modelDisplay("pi", publicId, { explicit: { name: "Owner name" } })).toEqual({ description: "Public note" });
    await writeFile(file, '{"version":1,"baseModels":{}}');
    expect(owner.baseDisplay()).toEqual({});
    expect(commit("retain-base").value).toEqual({ appliedFields: 1, retainedFields: 1 });
    reopen();
    expect(owner.baseDisplay()).toEqual({});
    expect(owner.snapshot().values).toEqual(local);
    await rm(file);
    expect(commit("both")).toMatchObject({ replayed: true, value: { appliedFields: 2, retainedFields: 0 } });
    expect(commit("retain-base")).toMatchObject({ replayed: true, value: { appliedFields: 1, retainedFields: 1 } });
    expect(owner.baseDisplay()).toBeUndefined();
    for (const entries of [[{ modelRef: publicId }, { modelRef: publicId }], [{ modelRef: "private/unknown", name: "Private" }]]) {
      expect(() => owner.applySections("invalid", toSetupLocalModelCatalog(local), create(SetupBaseModelDisplayEntriesSchema, { entries })))
        .toThrowError(expect.objectContaining({ code: Code.InvalidArgument }));
    }
    expect(owner.snapshot().customized).toBe(false);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

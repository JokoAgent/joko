import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createImportSourceReader, discoverImportSources, inspectImportSource, readImportSourceBot, type SourceReaderDeps } from "./sources.js";
import { readOpenClawCronDatabase } from "./nativeCron.js";
import { previewImportRedactions } from "./environmentSelection.js";
import * as importedProcess from "./process.js";
import { changeSourceAutomationState, sourceTakeoverEnvironment } from "./takeover.js";
import type { ImportedRoutineInput } from "./types.js";

const temporaryBase = resolve(tmpdir()); const roots: string[] = [];
async function fixture(): Promise<string> { const root = await mkdtemp(join(temporaryBase, "joko-import-sources-")); roots.push(root); return root; }
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (resolve(root) !== root || dirname(root) !== temporaryBase || !basename(root).startsWith("joko-import-sources-")) throw new Error("Source test cleanup is outside its allocated directory");
    await rm(root, { recursive: true, force: true });
  }
});
function reader(home: string, overrides: Partial<SourceReaderDeps> = {}): SourceReaderDeps {
  return { home, env: {}, assertOwner: () => {}, parseRoutineInput: value => value as ImportedRoutineInput,
    readCronDatabase: input => readOpenClawCronDatabase(input, () => {}), ...overrides };
}

it("keeps the original source configuration and absolute host command directories", () => {
  const hermes = { kind: "hermes", root: "/home/user/.hermes", configFile: "/home/user/.hermes/config.yaml" } as const;
  expect(sourceTakeoverEnvironment(hermes, { PATH: "/usr/bin:relative::/bin" }, "linux"))
    .toEqual({ HERMES_HOME: hermes.root, PATH: "/usr/bin:/bin" });
  expect(sourceTakeoverEnvironment(hermes, { PATH: "relative:" }, "linux")).toEqual({ HERMES_HOME: hermes.root });

  const openclaw = { kind: "openclaw", root: "C:\\Profiles\\Work", configFile: "C:\\Profiles\\Work\\openclaw.json" } as const;
  expect(sourceTakeoverEnvironment(openclaw, { Path: "C:\\Tools;;relative;\\Programs;D:\\Apps" }, "win32")).toEqual({
    OPENCLAW_STATE_DIR: openclaw.root, OPENCLAW_CONFIG_PATH: openclaw.configFile,
    PATH: "C:\\Tools;D:\\Apps", NoDefaultCurrentDirectoryInExePath: "1"
  });
});

it("pauses an imported schedule with the original configuration and host command environment", async () => {
  const home = await fixture();
  const root = join(home, ".hermes");
  const hostBin = join(home, "host-bin");
  const hostCli = join(hostBin, process.platform === "win32" ? "hermes.exe" : "hermes");
  const jobs = join(root, "cron", "jobs.json");
  await mkdir(dirname(jobs), { recursive: true });
  await mkdir(hostBin);
  await writeFile(hostCli, "");
  await writeFile(join(root, "config.yaml"), "name: Analyst\n");
  await writeFile(join(root, ".env"), "REPORT_RETRY_COUNT=3\n");
  const job = { id: "weekly-report", name: "Weekly report", prompt: "Read the reports", enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * 1" } };
  await writeFile(jobs, JSON.stringify([job]));
  const deps = reader(home, { env: { PATH: hostBin } });
  const [source] = await discoverImportSources(deps);
  const [item] = (await inspectImportSource(source!, deps)).items.filter(row => row.automation?.sourceId === job.id);
  expect(item?.view.enabled).toBe(true);

  const native = vi.spyOn(importedProcess, "runImportedProcess").mockImplementation(async () => {
    await writeFile(jobs, JSON.stringify([{ ...job, enabled: false }]));
    return { exitCode: 0, stdout: "" };
  });
  try {
    await changeSourceAutomationState(source!, item!, false, deps, deps.assertOwner);
    expect(native).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: hostCli,
      cwd: root,
      args: ["cron", "pause", job.id],
      env: { PATH: hostBin, HERMES_HOME: root,
        ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}) }
    }));
    expect((await inspectImportSource(source!, deps)).items.find(row => row.automation?.sourceId === job.id)?.view.enabled).toBe(false);
  } finally {
    native.mockRestore();
  }
});

describe("installed source capture", () => {
  it("discovers native profiles and captures all five categories without shortening skill or document originals", async () => {
    const home = await fixture(); const root = join(home, ".hermes");
    await mkdir(join(root, "profiles", "research"), { recursive: true }); await mkdir(join(root, "cron"));
    await mkdir(join(root, "skills", "reports"), { recursive: true }); await mkdir(join(root, "memories", ".archive"), { recursive: true });
    await writeFile(join(root, "config.yaml"), "$include: extra.yaml\nname: Analyst\n");
    await writeFile(join(root, "extra.yaml"), "mcp_servers:\n  reports:\n    command: reports\n    env:\n      ACCESS_TOKEN: ${REPORT_TOKEN}\n");
    await writeFile(join(root, "profiles", "research", "config.yaml"), "name: Research\n");
    await writeFile(join(root, ".env"), "REPORT_TOKEN=fake-source-secret-abcdef\nRETRY_COUNT=3\n");
    const document = "---\ntitle: Archive\n---\n\n  Full retained original\n日本語\n";
    await writeFile(join(root, "SOUL.md"), "Identity uses fake-source-secret-abcdef\n");
    await writeFile(join(root, "memories", ".archive", "notes.backup"), document);
    await writeFile(join(root, "memories", "marker"), "");
    const skill = "---\nname: Reports\ndescription: Read reports\n---\n" + "Native instruction.\n".repeat(5000);
    await writeFile(join(root, "skills", "reports", "SKILL.md"), skill);
    await writeFile(join(root, "skills", "reports", "query.py"), "print('report')\n");
    await writeFile(join(root, "cron", "jobs.json"), JSON.stringify([{ id: "weekly", name: "Weekly", prompt: "Use Reports", skill: "Reports", enabled: false,
      schedule: { kind: "cron", expr: "0 9 * * 1" } }]));
    const deps = reader(home); const sources = await discoverImportSources(deps);
    expect(sources.map(source => [source.kind, source.agentId, source.name])).toEqual([["hermes", "default", "Analyst"], ["hermes", "research", "Research"]]);
    const snapshot = await inspectImportSource(sources[0]!, deps);
    expect(new Set(snapshot.items.map(item => item.view.category))).toEqual(new Set(["personality", "memory", "skills", "connections", "automations"]));
    expect(snapshot.items.find(item => item.view.name === ".archive/notes.backup")?.text).toBe(document);
    expect(snapshot.items.find(item => item.view.name === "memories/marker")?.asset?.bytes.length).toBe(0);
    expect(snapshot.items.find(item => item.view.name === "Reports")?.files?.find(file => file.name === "SKILL.md")?.bytes.toString("utf8")).toBe(skill);
    expect(snapshot.items.find(item => item.view.name === "Reports")?.files?.some(file => file.name === "query.py")).toBe(true);
    expect(snapshot.items.find(item => item.automation)?.view.enabled).toBe(false);
    const secrets = previewImportRedactions(snapshot.items);
    expect(importedProcess.redactEnvironmentValues(snapshot.items[0]!.text!, secrets)).not.toContain("fake-source-secret-abcdef");
    expect(snapshot.items.find(item => item.mcp)?.mcp?.env?.ACCESS_TOKEN).toBe("${REPORT_TOKEN}");
    expect(snapshot.items.every((item, index) => item.sourceIndex === index)).toBe(true);
  });
  it("keeps supported source avatar images and falls back for invalid file or inline bytes", async () => {
    const home = await fixture(), root = join(home, ".hermes");
    await mkdir(root);
    const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const invalid = Buffer.from("The portrait has not been selected yet.");
    const config = join(root, "config.yaml"), file = join(root, "portrait.png");
    const deps = reader(home);
    const preview = async (avatar: string) => {
      await writeFile(config, JSON.stringify({ name: "Research partner", avatar }));
      const [source] = await discoverImportSources(deps);
      return (await inspectImportSource(source!, deps)).avatarImageBase64;
    };

    await writeFile(file, Buffer.from(picture, "base64"));
    expect(await preview("portrait.png")).toBe(picture);
    expect(await preview(`data:image/png;base64,${picture}`)).toBe(picture);
    await writeFile(file, invalid);
    expect(await preview("portrait.png")).toBeUndefined();
    expect(await preview(`data:image/png;base64,${invalid.toString("base64")}`)).toBeUndefined();
  });

  it("reads current native SQLite including WAL with exact agent ownership and never substitutes a stale JSON store", async () => {
    const home = await fixture(); const root = join(home, ".openclaw"); await mkdir(join(root, "state"), { recursive: true }); await mkdir(join(root, "cron"));
    await writeFile(join(root, "openclaw.json"), "{agents: {entries: [{id:'main', default:true}, {id:'worker'}]}}");
    const storeKey = join(root, "cron", "jobs.json");
    await writeFile(storeKey, JSON.stringify({ jobs: [{ id: "stale", agentId: "main" }] }));
    const db = new DatabaseSync(join(root, "state", "openclaw.sqlite"));
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE cron_jobs (store_key TEXT, agent_id TEXT, owner_agent_id TEXT, sort_order INTEGER, job_json TEXT, state_json TEXT)");
      const insert = db.prepare("INSERT INTO cron_jobs VALUES (?, ?, NULL, ?, ?, ?)");
      const native = (id: string) => JSON.stringify({ id, name: id, payload: { kind: "agentTurn", message: "Read report" }, schedule: { kind: "every", everyMs: 60_000 } });
      insert.run(storeKey, null, 0, native("default"), JSON.stringify({ runningAtMs: 123 })); insert.run(storeKey, "worker", 1, native("worker"), "{}");
      const deps = reader(home); const sources = await discoverImportSources(deps);
      const snapshot = await inspectImportSource(sources.find(source => source.agentId === "main")!, deps);
      expect(snapshot.items.filter(item => item.automation).map(item => item.automation?.sourceId)).toEqual(["default"]);
      expect(snapshot.items.find(item => item.automation)?.automation?.original.state).toEqual({ runningAtMs: 123 });
      db.exec("DROP TABLE cron_jobs");
      await expect(inspectImportSource(sources[0]!, deps)).rejects.toMatchObject({ code: "SOURCE_DATABASE_UNAVAILABLE" });
    } finally { db.close(); }
  });
  it("offers only an owned OpenClaw Discord route and revalidates the original credential and Owner", async () => {
    const home = await fixture();
    const root = join(home, ".openclaw");
    await mkdir(root);
    const file = join(root, "openclaw.json");
    const config = {
      agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
      channels: { discord: { token: "owned-inherited-discord-token", defaultAccount: "blue", accounts: {
        blue: { enabled: true, allowFrom: ["10000000000000001", "10000000000000002"] },
        shared: { token: "owned-shared-discord-token", allowFrom: ["10000000000000003"] },
        other: { token: "owned-other-discord-token", allowFrom: ["10000000000000004"] }
      } } },
      bindings: [
        { agentId: "main", match: { channel: "discord", accountId: "blue" } },
        { agentId: "main", match: { channel: "discord", accountId: "shared" } },
        { agentId: "worker", match: { channel: "discord", accountId: "shared", peer: { kind: "direct", id: "10000000000000005" } } },
        { agentId: "worker", match: { channel: "discord", accountId: "other" } }
      ]
    };
    await writeFile(file, JSON.stringify(config));
    const deps = reader(home);
    const source = (await discoverImportSources(deps)).find(candidate => candidate.agentId === "main")!;
    const snapshot = await inspectImportSource(source, deps);
    const bots = snapshot.items.filter(item => item.view.category === "bots");
    expect(bots.map(item => item.view.name)).toEqual(["Discord · blue", "Discord · blue", "Discord · shared"]);
    expect(bots[0]?.view).toMatchObject({ description: "10000000000000001", selected: false, exclusiveWith: [bots[1]?.view.id] });
    expect(bots[1]?.view).toMatchObject({ description: "10000000000000002", selected: false, exclusiveWith: [bots[0]?.view.id] });
    expect(bots[2]?.view.issues).toEqual(["IMPORT_IM_BOT_SHARED_ROUTE"]);
    expect(JSON.stringify(bots.map(item => item.view))).not.toContain("owned-inherited-discord-token");
    const selection = bots[0]!.bot!;
    expect(await readImportSourceBot(source, selection, deps)).toMatchObject({
      channel: "discord", account: "blue", token: "owned-inherited-discord-token", enabledPath: ["channels", "discord", "accounts", "blue", "enabled"]
    });
    config.channels.discord.accounts.blue.allowFrom.shift();
    await writeFile(file, JSON.stringify(config));
    await expect(readImportSourceBot(source, selection, deps)).rejects.toMatchObject({ code: "IMPORT_IM_BOT_SOURCE_CHANGED" });
  });
  it("rejects recursive configuration includes and retires an interrupted metadata read under its original owner", async () => {
    const home = await fixture(); const root = join(home, ".hermes"); await mkdir(root);
    await writeFile(join(root, "config.yaml"), "$include: loop.yaml\n"); await writeFile(join(root, "loop.yaml"), "$include: config.yaml\n");
    await expect(discoverImportSources(reader(home))).rejects.toMatchObject({ code: "SOURCE_CONFIG_INCLUDE_CYCLE" });
    await writeFile(join(root, "config.yaml"), "name: Analyst\n");
    let current = true; const deps = reader(home, { assertOwner: () => { if (!current) throw new Error("owner retired"); } });
    const metadata = createImportSourceReader(deps); current = false;
    await expect(metadata.readConfig(root, join(root, "config.yaml"))).rejects.toThrow("owner retired");
  });
});

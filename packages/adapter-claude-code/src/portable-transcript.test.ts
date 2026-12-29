import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readClaudePortableTranscript, repairClaudeStoredTranscript, stageClaudePortableTranscript } from "./portable-transcript.js";
import { repairClaudeTranscriptRows, repairClaudeTranscriptText } from "./transcript-tool-ids.js";

async function backupFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-bak-")));
  const sessionId = randomUUID(), profile = join(root, "profile"), projectDirectoryName = "backup";
  const directory = join(profile, "projects", projectDirectoryName);
  await mkdir(directory, { recursive: true });
  const path = join(directory, sessionId + ".jsonl");
  const clean = Buffer.from(JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "Recorded" } }) + "\n");
  const raw = Buffer.concat([clean, Buffer.from([0xe4, 0xb8])]);
  await writeFile(path, raw, { mode: 0o600 });
  const mode = (await lstat(path)).mode & 0o777;
  const hash = createHash("sha256").update(raw).digest();
  const key = hash.toString("base64url").slice(0, 18);
  const version = hash.toString("hex") + "-" + mode.toString(8);
  const source = { profile, workspace: root, sessionId, projectDirectoryName, assertCurrent: () => undefined };
  return { root, directory, source, path, clean, raw, version, mode, target: path + ".bak." + key,
    collision: path + ".bak." + key.slice(0, 16) + "-1" };
}

describe("Claude portable transcript project ownership", () => {
  it("removes unparsed calls and their failed request blobs before resuming, preserving the original bytes and tail", async () => {
    const f = await backupFixture();
    try {
      const call = { type: "tool_use", name: "Read", id: "toolu_cut", input: { __unparsedToolInput: { len: 8 } } };
      const failure = { type: "tool_result", tool_use_id: call.id, is_error: true,
        content: [{ type: "text", text: "InputValidationError: Read input" }, { type: "text", text: "could not be parsed as JSON" }] };
      const keep = '  {"type":"user","uuid":"root","message":{"role":"user","content":"read"}}  ';
      const raw = [keep,
        JSON.stringify({ type: "assistant", uuid: "broken", parentUuid: "root", message: { content: [call] } }),
        JSON.stringify({ type: "user", uuid: "result", parentUuid: "broken", sourceToolAssistantUUID: "broken",
          message: { content: [failure] } }),
        JSON.stringify({ type: "api-request-blob", hash: "broken-request", message: { role: "user", content: [failure] } }),
        JSON.stringify({ type: "api-request-blob", hash: "valid-request", message: { content: [{ type: "text", text: "good" }] } }),
        JSON.stringify({ type: "assistant", uuid: "retry", parentUuid: "result", message: {
          role: "assistant", content: [{ ...call, input: { file_path: "log" } }] } }),
        JSON.stringify({ type: "user", uuid: "success", parentUuid: "retry", message: {
          role: "user", content: [{ ...failure, is_error: false }] } }),
        '{"unfinished":'
      ].join("\r\n");
      await writeFile(f.path, raw);
      await repairClaudeStoredTranscript(f.source);
      const cleaned = await readFile(f.path, "utf8");
      const lines = cleaned.split("\r\n");
      expect(lines).toHaveLength(5);
      expect(lines[0]).toBe(keep);
      expect(JSON.parse(lines[1]!)).toMatchObject({ hash: "valid-request" });
      expect(JSON.parse(lines[2]!)).toMatchObject({ uuid: "retry", parentUuid: "root" });
      expect(JSON.parse(lines[3]!)).toMatchObject({ message: { content: [{ ...failure, is_error: false }] } });
      expect(lines[4]).toBe('{"unfinished":');
      const key = createHash("sha256").update(raw).digest("base64url").slice(0, 18);
      expect(await readFile(f.path + ".bak." + key, "utf8")).toBe(raw);
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path, "utf8")).toBe(cleaned);
      expect(await readdir(f.directory)).toHaveLength(2);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("limits unparsed cleanup to the failed child block and its own JSON validation result", () => {
    const broken = { type: "tool_use", id: "same", name: "Write", input: { __unparsedToolInput: true } };
    const good = { type: "tool_use", id: "other", name: "Read", input: { file_path: "log" } };
    const parse = { type: "tool_result", tool_use_id: "same", is_error: true,
      content: "InputValidationError: Write arguments could not be parsed as JSON" };
    const schema = { ...parse, content: "InputValidationError: expected a string" };
    const rows = [
      { uuid: "child", parent_tool_use_id: "agent", message: { role: "assistant", content: [broken, good] } },
      { uuid: "mixed", parent_tool_use_id: "agent", sourceToolAssistantUUID: "child",
        message: { role: "user", content: [parse, schema] }, toolUseResult: "InputValidationError: JSON parse failed" },
      { uuid: "unrelated", sourceToolAssistantUUID: "other", message: { role: "user", content: [parse] } },
      { uuid: "different", parent_tool_use_id: "another-agent", message: { role: "user", content: [parse] } }
    ];
    const raw = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    const cleaned = repairClaudeTranscriptText(raw);
    expect(cleaned.trimEnd().split("\n").map(line => JSON.parse(line))).toEqual([
      { uuid: "child", parent_tool_use_id: "agent", message: { role: "assistant", content: [good] } },
      { uuid: "mixed", parent_tool_use_id: "agent", sourceToolAssistantUUID: "child", message: { role: "user", content: [schema] } },
      rows[2], rows[3]
    ]);
    expect(repairClaudeTranscriptText(cleaned)).toBe(cleaned);
    const damaged = "{broken\n" + raw;
    expect(repairClaudeTranscriptText(damaged)).toBe(damaged);
  });

  it("binds replayed parallel results to their original calls without consuming a later open call", () => {
    const call = { type: "tool_use", id: "Read_9", name: "Read", input: { file_path: "file" } };
    const result = (uuid: string, values: string[], source = "pair", error = false) => ({
      uuid, sourceToolAssistantUUID: source, message: { role: "user", content: values.map(text => ({
        type: "tool_result", tool_use_id: call.id, is_error: error, content: [{ type: "text", text }]
      })) }
    });
    const rows = [
      { uuid: "pair", message: { role: "assistant", content: [call, call] } },
      result("left", ["same"]), result("right", ["same"]),
      result("right", ["changed"], "pair", true),
      { type: "system", subtype: "compact_boundary" },
      { uuid: "later", message: { role: "assistant", content: [call] } },
      result("copy", ["changed"], "pair", true),
      result("copy-with-different-status", ["changed"]),
      result("whole-copy", ["same", "same"]),
      result("late", ["new"], "later")
    ];
    const repaired = repairClaudeTranscriptText(rows.map(row => JSON.stringify(row)).join("\n"));
    const entries = repaired.split("\n").map(line => JSON.parse(line) as {
      message: { content: { id: string; tool_use_id: string }[] };
    });
    const ids = (index: number) => entries[index]!.message.content.map(block => block.id ?? block.tool_use_id);
    const [left, right] = ids(0), [later] = ids(5);
    expect(new Set([left, right, later]).size).toBe(3);
    expect([1, 2, 3, 6, 7, 8, 9].map(ids)).toEqual([[left], [right], [right], [right], [left], [left, right], [later]]);
    expect(repairClaudeTranscriptText(repaired)).toBe(repaired);
  });

  it("does not mistake an earlier source's late copy for the next unsourced result", () => {
    const call = { type: "tool_use", name: "Edit", id: "Edit_8", input: {} };
    const output = { type: "tool_result", tool_use_id: call.id, content: "ok" };
    const raw = [
      { uuid: "first", message: { role: "assistant", content: [call] } },
      { uuid: "r1", sourceToolAssistantUUID: "first", message: { role: "user", content: [output] } },
      { uuid: "second", message: { role: "assistant", content: [call] } },
      { uuid: "late", sourceToolAssistantUUID: "first", message: { role: "user", content: [output] } },
      { uuid: "r2", message: { role: "user", content: [output] } }
    ];
    const rows = JSON.parse(JSON.stringify(raw)) as { message: { content: [{ id?: string; tool_use_id?: string }] } }[];
    repairClaudeTranscriptRows(rows);
    const [first, r1, second, late, r2] = rows.map(row => row.message.content[0]);
    expect(first!.id).not.toBe(second!.id);
    expect([r1!.tool_use_id, late!.tool_use_id, r2!.tool_use_id]).toEqual([first!.id, first!.id, second!.id]);
  });

  it("stages Claude subagent and tool results beside the isolated transcript and retires only its owned files", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-sidecars-")));
    try {
      const profile = join(root, "profile");
      const directory = join(profile, "projects", "sidecar-test");
      await mkdir(directory, { recursive: true });
      const sessionId = randomUUID();
      const transcript = Buffer.from(JSON.stringify({ type: "user", sessionId, cwd: "/old/workspace", message: { content: "Keep this run" } }) + "\n");
      const row = { type: "assistant", uuid: randomUUID(), sessionId, cwd: "/old/workspace", message: { content: "Child result" } };
      const toolBytes = Buffer.from([0x00, 0xe7, 0xff]);
      const localSidecars = [
        { path: ["subagents", "agent-1.jsonl"], bytes: Buffer.from(JSON.stringify(row) + "\n") },
        { path: ["tool-results", "opaque.bin"], bytes: toolBytes },
        { path: ["tool-results", "empty.txt"], bytes: Buffer.alloc(0) }
      ];
      const input = { profile, workspace: root, projectDirectoryName: "sidecar-test", operationIdentity: "original-import",
        bytes: transcript, localSidecars, assertCurrent: () => undefined };
      const originalTranscript = join(directory, `${sessionId}.jsonl`);
      await writeFile(originalTranscript, transcript);
      const staged = await stageClaudePortableTranscript(input);
      const sidecarRoot = join(directory, staged.sessionId);
      expect(staged.sessionId).not.toBe(sessionId);
      expect(JSON.parse(await readFile(join(sidecarRoot, "subagents", "agent-1.jsonl"), "utf8"))).toEqual({
        ...row, sessionId: staged.sessionId, cwd: root
      });
      expect(await readFile(join(sidecarRoot, "tool-results", "opaque.bin"))).toEqual(toolBytes);
      expect(await readFile(join(sidecarRoot, "tool-results", "empty.txt"))).toEqual(Buffer.alloc(0));

      const repeated = await stageClaudePortableTranscript({ ...input, localSidecars: [...localSidecars].reverse() });
      expect(repeated.sessionId).toBe(staged.sessionId);
      await repeated.rollback();
      expect(await readFile(join(sidecarRoot, "tool-results", "opaque.bin"))).toEqual(toolBytes);
      await staged.rollback();
      expect(await readdir(directory)).toEqual([`${sessionId}.jsonl`]);
      expect(await readFile(originalTranscript)).toEqual(transcript);

      await expect(stageClaudePortableTranscript({ ...input, operationIdentity: "cancelled-import", assertCurrent: () => {
        if (readdirSync(directory, { withFileTypes: true }).some(entry => entry.isDirectory() && !entry.name.startsWith("."))) {
          throw new Error("Import cancelled after publishing its sidecars");
        }
      } })).rejects.toThrow("Import cancelled after publishing its sidecars");
      expect(await readdir(directory)).toEqual([`${sessionId}.jsonl`]);

      const interruptedInput = { ...input, operationIdentity: "interrupted-import" };
      const interrupted = await stageClaudePortableTranscript(interruptedInput);
      const published = join(directory, `${interrupted.sessionId}.jsonl`);
      const orphan = join(directory, `.${randomUUID()}.portable.tmp`);
      await link(published, orphan);
      const recovered = await stageClaudePortableTranscript(interruptedInput);
      expect(recovered.sessionId).toBe(interrupted.sessionId);
      await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(directory, recovered.sessionId, "tool-results", "opaque.bin"))).toEqual(toolBytes);
      expect(await readFile(originalTranscript)).toEqual(transcript);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["short", "configured", "long"])("reads the exact native project directory for a %s workspace", async (kind) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-project-")));
    try {
      const workspace = kind === "long" ? join(root, "first".repeat(22), "second".repeat(17)) : join(root, "workspace");
      const projectDirectoryName = kind === "configured" ? "configured-project" : undefined;
      const profile = join(root, "profile");
      await mkdir(workspace, { recursive: true });
      const nativeWorkspace = await realpath(workspace);
      const path = process.platform === "darwin" ? nativeWorkspace.normalize("NFC") : nativeWorkspace;
      const sanitized = path.replace(/[^a-zA-Z0-9]/g, "-");
      const hash = path.split("").reduce((value, character) => (value * 31 + character.charCodeAt(0)) | 0, 0);
      const nativeKey = projectDirectoryName ?? (kind === "long"
        ? `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`
        : sanitized);
      const localDirectory = join(profile, "projects", nativeKey);
      const sessionId = randomUUID();
      const content = Buffer.from(JSON.stringify({ type: "user", sessionId, cwd: nativeWorkspace, message: { content: "Ordinary message" } }) + "\n");
      await mkdir(localDirectory, { recursive: true });
      const source = { profile, workspace, sessionId, assertCurrent: () => undefined,
        ...(projectDirectoryName === undefined ? {} : { projectDirectoryName }) };
      await expect(readClaudePortableTranscript(source)).resolves.toBeUndefined();
      await writeFile(join(localDirectory, `${sessionId}.jsonl`), content);
      expect(await readClaudePortableTranscript(source)).toMatchObject({ nativeSessionId: sessionId, bytes: content });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("writes and reuses a content-addressed .bak.<sha256_base64url_18> backup before rewriting repaired transcripts", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-backup-")));
    try {
      const workspace = join(root, "workspace");
      const profile = join(root, "profile");
      const projectDirectoryName = "backup-project";
      const localDirectory = join(profile, "projects", projectDirectoryName);
      await mkdir(workspace, { recursive: true });
      await mkdir(localDirectory, { recursive: true });
      const sessionId = randomUUID();
      const transcriptPath = join(localDirectory, `${sessionId}.jsonl`);
      const source = { profile, workspace, sessionId, projectDirectoryName, assertCurrent: () => undefined };

      const clean = Buffer.from(JSON.stringify({
        type: "user",
        sessionId,
        message: { role: "user", content: "No minted tool IDs" }
      }) + "\n");
      await writeFile(transcriptPath, clean);
      await repairClaudeStoredTranscript(source);
      expect(await readdir(localDirectory)).toEqual([`${sessionId}.jsonl`]);

      const raw = Buffer.from(JSON.stringify({
        type: "assistant",
        sessionId,
        uuid: "a1",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "Bash_12", name: "Bash", input: { command: "pwd" } }]
        }
      }) + "\n");
      const expectedBackupName = `${sessionId}.jsonl.bak.${createHash("sha256").update(raw).digest("base64url").slice(0, 18)}`;
      const expectedBackupPath = join(localDirectory, expectedBackupName);
      await writeFile(transcriptPath, raw);
      await repairClaudeStoredTranscript(source);

      const repairedText = await readFile(transcriptPath, "utf8");
      expect(repairedText).toContain("toolu_joko_");
      expect(repairedText).not.toContain("\"Bash_12\"");
      expect(await readFile(expectedBackupPath)).toEqual(raw);

      await writeFile(transcriptPath, raw);
      await repairClaudeStoredTranscript(source);
      expect((await readdir(localDirectory)).sort()).toEqual([`${sessionId}.jsonl`, expectedBackupName].sort());
      expect(await readFile(expectedBackupPath)).toEqual(raw);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps task IDs distinct from row UUIDs and consumes matching scalar tool references once per row on resume", async () => {
    const f = await backupFixture();
    try {
      const shared = randomUUID();
      const agent = { type: "tool_use", id: "Agent_1", name: "Agent", input: {} };
      const frame = { type: "stream_event", parent_tool_use_id: "Agent_1", tool_use_id: "Agent_1", event: { type: "message_stop" } };
      const raw = [
        { type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [
          agent, agent, agent, agent, { type: "tool_use", id: "Read_2", name: "Read", input: {} }
        ] } },
        { type: "task_started", task_id: shared, uuid: randomUUID(), tool_use_id: "Agent_1" },
        { ...frame, uuid: shared },
        { type: "task_progress", task_id: shared, uuid: randomUUID(), tool_use_id: "Agent_1" },
        frame,
        { ...frame, tool_use_id: "Read_2" }
      ].map(row => JSON.stringify({ ...row, sessionId: f.source.sessionId }) + "\n").join("");
      await writeFile(f.path, raw);
      await repairClaudeStoredTranscript(f.source);
      const repaired = await readFile(f.path, "utf8");
      const lines = repaired.trimEnd().split("\n");
      const assistant = JSON.parse(lines[0]!) as { message: { content: { id: string }[] } };
      const ids = assistant.message.content.map(block => block.id);
      expect(new Set(ids).size).toBe(5);
      expect(ids.every(id => id.startsWith("toolu_joko_"))).toBe(true);
      expect(lines.slice(1).map(line => JSON.parse(line) as unknown)).toMatchObject([
        { task_id: shared, tool_use_id: ids[0] },
        { uuid: shared, parent_tool_use_id: ids[1], tool_use_id: ids[1] },
        { task_id: shared, tool_use_id: ids[0] },
        { parent_tool_use_id: ids[2], tool_use_id: ids[2] },
        { parent_tool_use_id: ids[3], tool_use_id: ids[4] }
      ]);
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path, "utf8")).toBe(repaired);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("maps repeated tool summary IDs to the latest preceding calls without borrowing later calls on resume", async () => {
    const f = await backupFixture();
    try {
      const assistant = (...ids: string[]) => ({ type: "assistant", message: { role: "assistant",
        content: ids.map(id => ({ type: "tool_use", id, name: "Read", input: { file_path: "Read_5" } })) } });
      const summary = (...ids: unknown[]) => ({ type: "tool_use_summary", preceding_tool_use_ids: ids });
      const raw = [
        assistant("Read_5", "Read_5"),
        summary("Read_5", "Read_7", "Read_9"),
        { ...assistant("Read_7", "Read_5"), preceding_tool_use_ids: ["Read_7"] },
        summary("Read_5", "Read_7", "Read_5"),
        summary("Read_7", "unknown", null, "Read_7"),
        assistant("Read_5", "Read_7")
      ].map(row => JSON.stringify({ ...row, sessionId: f.source.sessionId, uuid: randomUUID() }) + "\n").join("");
      await writeFile(f.path, raw);
      await repairClaudeStoredTranscript(f.source);
      const repaired = await readFile(f.path, "utf8");
      const rows = repaired.trimEnd().split("\n").map(line => JSON.parse(line) as {
        message: { content: { id: string; input: { file_path: string } }[] };
        preceding_tool_use_ids: unknown[];
      });
      const calls = [rows[0]!, rows[2]!, rows[5]!].flatMap(row => row.message.content);
      const ids = calls.map(call => call.id);
      expect(new Set(ids).size).toBe(6);
      expect(calls.every(call => call.id.startsWith("toolu_joko_") && call.input.file_path === "Read_5")).toBe(true);
      expect(rows[1]!.preceding_tool_use_ids).toEqual([ids[1], "Read_7", "Read_9"]);
      expect(rows[2]!.preceding_tool_use_ids).toEqual(["Read_7"]);
      expect(rows[3]!.preceding_tool_use_ids).toEqual([ids[1], ids[2], ids[3]]);
      expect(rows[4]!.preceding_tool_use_ids).toEqual([ids[2], "unknown", null, ids[2]]);
      expect(repairClaudeTranscriptRows(rows)).toEqual({ changed: new Set(), removed: new Set() });
      const key = createHash("sha256").update(raw).digest("base64url").slice(0, 18);
      expect(await readFile(f.path + ".bak." + key, "utf8")).toBe(raw);
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path, "utf8")).toBe(repaired);
      expect(await readdir(f.directory)).toHaveLength(2);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it.each(["timestamp", "version", "mode-key"])("reuses a verified same-transcript %s backup without moving it", async kind => {
    const f = await backupFixture();
    try {
      const suffix = kind === "timestamp" ? "20261212-120000123-1" : kind === "version" ? f.version + "-3"
        : createHash("sha256").update(f.version).digest("base64url").slice(0, 18);
      const legacy = f.path + ".bak." + suffix;
      await writeFile(legacy, f.raw, { mode: f.mode });
      const before = await lstat(legacy);
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path)).toEqual(f.clean);
      expect(await readFile(legacy)).toEqual(f.raw);
      expect(await lstat(legacy)).toMatchObject({ ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs });
      expect(await readdir(f.directory)).toHaveLength(2);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it.each(["pending", "named", "already published"])("finishes a verified same-transcript %s backup", async kind => {
    const f = await backupFixture();
    try {
      const staged = kind === "pending" ? f.path + ".bak." + f.version + ".pending-" + randomUUID()
        : f.path + ".backup-abcdefghijk.tmp";
      await writeFile(staged, f.raw, { mode: f.mode });
      const originalStage = await lstat(staged);
      if (kind === "already published") await link(staged, f.target);
      const occupied = Buffer.alloc(f.raw.length, 0x61);
      if (kind === "pending") await writeFile(f.target, occupied, { mode: f.mode });

      await repairClaudeStoredTranscript(f.source);
      const published = kind === "pending" ? f.collision : f.target;
      expect(await readFile(f.path)).toEqual(f.clean);
      expect(await readFile(published)).toEqual(f.raw);
      expect(await lstat(published)).toMatchObject({ ino: originalStage.ino, mode: originalStage.mode, nlink: 1 });
      await expect(lstat(staged)).rejects.toMatchObject({ code: "ENOENT" });
      if (kind === "pending") expect(await readFile(f.target)).toEqual(occupied);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("rejects adjacent, temporary, partial and different same-length transcript backups", async () => {
    const f = await backupFixture();
    try {
      const candidates = [
        [join(f.directory, randomUUID() + ".jsonl.bak.20261212-120000123"), f.raw],
        [join(f.directory, randomUUID() + ".jsonl.backup-abcdefghijk.tmp"), f.raw],
        [f.path + ".bak." + f.version + ".pending-" + randomUUID(), f.clean],
        [join(f.directory, "." + randomUUID() + ".claude-backup.tmp"), f.raw],
        [f.path + ".bak.20261212-120000123-other", f.raw],
        [f.path + ".bak.20261212-120000123-1", f.clean],
        [f.path + ".bak." + f.version, Buffer.alloc(f.raw.length, 0x61)]
      ] as const;
      for (const [file, bytes] of candidates) await writeFile(file, bytes, { mode: f.mode });
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path)).toEqual(f.clean);
      expect(await readFile(f.target)).toEqual(f.raw);
      for (const [file, bytes] of candidates) expect(await readFile(file)).toEqual(bytes);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("keeps backup permissions and rejects existing hard links and symlinks", async () => {
    const f = await backupFixture();
    try {
      const other = join(f.directory, "other");
      await writeFile(other, f.raw, { mode: f.mode });
      await link(other, f.path + ".bak.20261212-120000123");
      await symlink(other, f.path + ".bak." + f.version);
      for (const path of [f.target, f.path + ".bak.20261212-120000123-1"]) {
        await writeFile(path, f.raw);
        await chmod(path, 0o644);
      }
      await repairClaudeStoredTranscript(f.source);
      expect(await readFile(f.path)).toEqual(f.clean);
      expect(await readFile(f.collision)).toEqual(f.raw);
      expect((await lstat(f.collision)).mode & 0o777).toBe(f.mode);
      expect((await lstat(f.target)).mode & 0o777).toBe(0o644);
      expect((await lstat(other)).nlink).toBe(2);
      expect((await lstat(f.path + ".bak." + f.version)).isSymbolicLink()).toBe(true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("recovers crash-truncated trailing UTF-8 after the last newline while rejecting corrupt complete lines", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-utf8-")));
    try {
      const workspace = join(root, "workspace");
      const profile = join(root, "profile");
      const projectDirectoryName = "utf8-project";
      const localDirectory = join(profile, "projects", projectDirectoryName);
      await mkdir(workspace, { recursive: true });
      await mkdir(localDirectory, { recursive: true });
      const sessionId = randomUUID();
      const transcriptPath = join(localDirectory, `${sessionId}.jsonl`);
      const source = { profile, workspace, sessionId, projectDirectoryName, assertCurrent: () => undefined };

      const completeLine = JSON.stringify({
        type: "user",
        sessionId,
        message: { role: "user", content: "Complete line before crash" }
      }) + "\n";
      const crashTruncated = Buffer.concat([
        Buffer.from(completeLine + "{\"type\":\"assistant\",\"message\":{\"content\":\"", "utf8"),
        Buffer.from([0xe4, 0xb8])
      ]);
      const expectedBackupPath = `${transcriptPath}.bak.${createHash("sha256").update(crashTruncated).digest("base64url").slice(0, 18)}`;

      await writeFile(transcriptPath, crashTruncated);
      await repairClaudeStoredTranscript(source);

      expect(await readFile(transcriptPath, "utf8")).toBe(completeLine);
      expect(await readFile(expectedBackupPath)).toEqual(crashTruncated);

      const corruptCompleteLine = Buffer.concat([
        Buffer.from("{\"type\":\"user\",\"text\":\"", "utf8"),
        Buffer.from([0xe4]),
        Buffer.from("\"}\n", "utf8")
      ]);
      await writeFile(transcriptPath, corruptCompleteLine);
      await expect(repairClaudeStoredTranscript(source)).rejects.toThrow(TypeError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readClaudePortableTranscript, repairClaudeStoredTranscript } from "./portable-transcript.js";

describe("Claude portable transcript project ownership", () => {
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

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readClaudePortableTranscript } from "./portable-transcript.js";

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
});

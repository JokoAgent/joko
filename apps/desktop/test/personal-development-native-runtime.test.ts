import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  personalRuntimeDigest,
  verifyPersonalNativeRuntime,
  type PersonalNativeRuntime
} from "../src/personal-development-native-runtime.js";

const paths: string[] = [];
afterEach(async () => {
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
});

describe("verifyPersonalNativeRuntime", () => {
  it("requires canonical executable containment inside the non-symlink runtime directory", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-native-verify-")));
    paths.push(root);
    const runtimeDir = join(root, "runtime");
    const outsideDir = join(root, "outside");
    await mkdir(runtimeDir);
    await mkdir(outsideDir);
    const insideExec = join(runtimeDir, "app.exe");
    const outsideExec = join(outsideDir, "evil.exe");
    await writeFile(insideExec, "good-binary", "utf8");
    await writeFile(outsideExec, "evil-binary", "utf8");
    const digest = await personalRuntimeDigest(runtimeDir);
    const valid: PersonalNativeRuntime = {
      id: "personal",
      generation: "gen-1",
      runtimeDirectory: runtimeDir,
      executable: insideExec,
      runtimeDigest: digest,
      compatibilityIdentity: "c".repeat(64),
      version: "0.1.0",
      development: false
    };

    await expect(verifyPersonalNativeRuntime(valid)).resolves.toBeUndefined();
    await expect(verifyPersonalNativeRuntime({ ...valid, executable: outsideExec })).rejects.toThrow(/identity changed/u);

    const linkedDir = join(root, "linked-runtime");
    await symlink(runtimeDir, linkedDir, "junction");
    await expect(verifyPersonalNativeRuntime({
      ...valid,
      runtimeDirectory: linkedDir,
      executable: join(linkedDir, "app.exe")
    })).rejects.toThrow(/identity changed/u);
  });
});

import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deviceSshKey, publishDeviceSshKeys } from "./device-ssh-authorized-keys.js";
import { makeTestDirectory } from "./test-paths.js";

function publicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  return "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]).toString("base64");
}

async function fixture() {
  const home = await makeTestDirectory(join(tmpdir(), "joko-ssh-access-"));
  const directory = join(home, ".ssh");
  const file = join(directory, "authorized_keys");
  const publicId = publicKey();
  const key = deviceSshKey(publicId + " first laptop", "My\n device");
  const apply = (scope: string, keys = [key], check = () => {}) => publishDeviceSshKeys(home, scope, keys, check);
  return { home, directory, file, publicId, key, apply };
}

describe("desktop SSH authorized keys", () => {
  it("only removes stale entries while the original Desktop is offline", async () => {
    const { home, key, file, apply } = await fixture();
    const enrolled = deviceSshKey(publicKey(), "paired", "controller");
    const revoke = () => publishDeviceSshKeys(home, "host", [key], () => {}, true);
    expect(await revoke()).toEqual([]);
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    await apply("host", [key, enrolled]);
    expect(await revoke()).toEqual([key.fingerprint]);
    expect(await readFile(file, "utf8")).not.toContain(enrolled.identity);
    await apply("host", [enrolled]);
    expect(await revoke()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("");
  });

  it("preserves unrelated bytes and other profiles across stable enrollment, rotation and removal", async () => {
    const { directory, file, key, publicId, apply } = await fixture();
    await apply("empty", []);
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(directory, { mode: 0o700 });
    const outside = "# local\r\n" + publicKey() + " 手动";
    await writeFile(file, outside, { mode: 0o600 });
    expect(key.label).toBe("My device");
    await apply("first");
    const enrolled = await readFile(file, "utf8");
    expect(enrolled).toContain(publicId + " joko-manual\n");
    expect(enrolled.endsWith(outside)).toBe(true);
    const before = await lstat(file);
    await apply("first");
    expect((await lstat(file)).ino).toBe(before.ino);
    if (process.platform !== "win32") expect(before.mode & 0o777).toBe(0o600);
    const peer = deviceSshKey(publicKey(), "peer", "paired");
    await apply("second", [peer]);
    await apply("first", [deviceSshKey(publicKey(), "next")]);
    const rotated = await readFile(file, "utf8");
    expect(rotated).not.toContain(publicId);
    expect(rotated).toContain(peer.identity + " joko-device");
    await apply("first", []);
    await apply("second", []);
    expect(await readFile(file, "utf8")).toBe(outside);
  });

  it("leaves a restricted key, duplicate owner and malformed section untouched", async () => {
    const { directory, publicId, file, apply } = await fixture();
    await mkdir(directory, { mode: 0o700 });
    const cases = ['from="127.0.0.1" ' + publicId + " local", "# joko ssh begin " + "a".repeat(64), "# joko ssh end invalid"];
    for (const original of cases) {
      await writeFile(file, original);
      await expect(apply("first")).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(original);
    }
    await writeFile(file, "");
    await apply("first");
    const managed = await readFile(file, "utf8");
    await expect(apply("second")).rejects.toThrow();
    await writeFile(file, managed + managed);
    await expect(apply("first", [])).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(managed + managed);
    expect(() => deviceSshKey(publicId + "\n" + publicKey(), "invalid")).toThrow();
    expect(() => deviceSshKey("ssh-ed25519 " + "z".repeat(68), "invalid")).toThrow();
  });

  it("rechecks authority and original file identity after staging", async () => {
    const { file, apply } = await fixture();
    await apply("first");
    const before = await readFile(file, "utf8");
    let checks = 0;
    await expect(apply("first", [], () => {
      if (++checks === 3) throw new Error("revoked");
    })).rejects.toThrow("revoked");
    expect(await readFile(file, "utf8")).toBe(before);
    checks = 0;
    await expect(apply("first", [], () => {
      if (++checks === 3) writeFileSync(file, "# changed externally");
    })).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("# changed externally");
  });

  it.each(["directory", "hard link", "unsafe mode"])("refuses an unsafe %s", async kind => {
    const { home, directory, file, apply } = await fixture();
    const outside = join(home, "outside");
    if (kind === "directory") {
      await mkdir(outside);
      await symlink(outside, directory, "junction");
    } else {
      await mkdir(directory, { mode: 0o700 });
      await writeFile(outside, "unrelated");
      if (kind === "hard link") await link(outside, file);
      else {
        await writeFile(file, Buffer.from([0xff]));
        if (process.platform !== "win32") await chmod(file, 0o666);
      }
    }
    await expect(apply("first")).rejects.toThrow();
    if (kind === "directory") await expect(lstat(join(outside, "authorized_keys"))).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(outside, "utf8")).toBe("unrelated");
  });
});

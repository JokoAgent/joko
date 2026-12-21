import { readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ProviderSharingOwnedSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { exportProviderShareRoster } from "../src/provider-share-roster.js";
import { mkdtemp } from "./test-paths.js";

function share() {
  return create(ProviderSharingOwnedSchema, {
    shareId: "share", backendId: "source", providerId: "provider", generation: 1n, revision: 3n,
    invitations: [{ linkId: "private" }], requests: [{ requestId: "request", pairingCode: "123456" }],
    members: [
      { memberId: "one", person: { name: ' =SUM("a",2)' }, generation: 1n, homeServerId: "sensitive", joinedAtMs: 52n, status: "active" },
      { memberId: "two", person: { name: "'原名" }, generation: 2n, joinedAtMs: 53n, status: "paused" }
    ],
    memberNotes: [{ memberId: "two", text: "＠user", revision: 3n }, { memberId: "one", text: "研发,一组", revision: 2n }]
  });
}

it("saves only the chosen local roster as BOM UTF-8 CSV with original names, guarded cells and one capture time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-roster-")), path = join(directory, "members.csv");
  const read = vi.fn(async () => [share(), { ...share(), shareId: "other" }]);
  const choose = vi.fn(async (_suggestion: string) => path);
  const result = await exportProviderShareRoster("share", read, choose, () => {});
  const bytes = await readFile(path);
  expect(result?.bytes).toBe(bytes.length);
  expect(read).toHaveBeenCalledTimes(2);
  const csv = bytes.toString("utf8"), time = csv.match(/"(\d{4}-\d{2}-\d{2}T[\d:.]+Z)"/u)?.[1];
  expect(time).toBeDefined();
  expect(choose).toHaveBeenCalledWith("joko-member-roster-" + time!.replace(/[:.]/gu, "-") + ".csv");
  expect(csv).toBe([
    "\uFEFFshare_id,member_id,display_name,note,status,captured_at",
    `"share","one","' =SUM(""a"",2)","研发,一组","active","${time}"`,
    `"share","two","''原名","'＠user","paused","${time}"`, ""
  ].join("\r\n"));
});

it("cancels without staging or rereading and refuses a partial, duplicate or empty roster before opening the picker", async () => {
  const read = vi.fn(async () => [share()]), choose = vi.fn(async () => undefined);
  await expect(exportProviderShareRoster("share", read, choose, () => {})).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  for (const shares of [[], [share(), share()], [{ ...share(), members: [], memberNotes: [] }], [{ ...share(), memberNotes: [] }],
    [{ ...share(), members: [share().members[0]!, share().members[0]!] }]]) {
    await expect(exportProviderShareRoster("share", async () => shares, choose, () => {})).rejects.toThrow();
  }
  expect(choose).toHaveBeenCalledTimes(1);
});

it.each(["member", "home", "joined", "status", "name", "note", "note-revision", "backend", "generation", "retired", "offline"])(
  "keeps the existing file intact and cleans staging on a %s change during the final read", async change => {
    const directory = await mkdtemp(join(tmpdir(), "joko-roster-")), path = join(directory, "members.csv");
    await writeFile(path, "original");
    let active = true;
    const read = vi.fn(async () => {
      const current = share(), member = current.members[0]!;
      if (change === "member") { member.memberId = "new"; current.memberNotes[1]!.memberId = "new"; }
      if (change === "home") member.homeServerId = "another";
      if (change === "joined") member.joinedAtMs++;
      if (change === "status") member.status = "paused";
      if (change === "name") member.person!.name = "changed";
      if (change === "note") current.memberNotes[0]!.text = "changed";
      if (change === "note-revision") current.memberNotes[0]!.revision++;
      if (change === "backend") current.backendId = "another";
      if (change === "generation") current.generation++;
      if (change === "retired") active = false;
      if (change === "offline") throw new Error("offline");
      return [current];
    }).mockResolvedValueOnce([share()]);
    await expect(exportProviderShareRoster("share", read, async () => path, () => {
      if (!active) throw new Error("retired");
    })).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
    expect(await readFile(path, "utf8")).toBe("original");
    expect(await readdir(directory)).toEqual(["members.csv"]);
  }
);

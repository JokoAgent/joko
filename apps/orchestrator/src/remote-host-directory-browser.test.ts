import { Code, ConnectError } from "@connectrpc/connect";
import type { RemoteFileTransportPort } from "@joko/remote-ssh";
import { expect, it, vi } from "vitest";

import { inspectRemoteHostDirectory, listRemoteHostDirectories, validateRemoteHostDirectoryPath } from "./remote-host-directory-browser.js";

const signal = new AbortController().signal;
const stat = { kind: "directory" as const, size: 0, modifiedAt: 0, mode: 0o755 };

it("keeps literal SSH siblings distinct through listing, selection and inspection", async () => {
  const files = {
    realpath: vi.fn(async (path: string) => path === "." ? "/srv" : path),
    stat: vi.fn(async () => stat),
    list: vi.fn(async (path: string) => (path === "/" ? ["srv"] : path === "/srv" ? ["repo", "repo ", "  "] : [])
      .map(name => ({ name, kind: "directory" as const })))
  } as unknown as RemoteFileTransportPort;
  const listing = await listRemoteHostDirectories(files, "~", signal, () => undefined);
  expect(listing.directories).toHaveLength(3);
  for (const name of ["repo", "repo ", "  "]) {
    const path = "/srv/" + name;
    expect(listing.directories).toContainEqual({ name, path });
    await expect(inspectRemoteHostDirectory(files, path, signal, () => undefined)).resolves.toEqual({ kind: "directory", path });
    await expect(listRemoteHostDirectories(files, path, signal, () => undefined)).resolves.toMatchObject({ path, parentPath: "/srv" });
  }
});

it("starts at the SSH home, lists only directories, resolves directory links, and preserves parent navigation", async () => {
  const files = {
    realpath: vi.fn(async (path: string) => path === "." ? "/home/maker" : path === "/home/maker/shared" ? "/srv/shared" : path),
    stat: vi.fn(async (path: string) => path === "/home/maker/file" ? { ...stat, kind: "file" as const } : stat),
    list: vi.fn(async () => [
      { name: "zeta", kind: "directory" as const },
      { name: "file", kind: "file" as const },
      { name: "shared", kind: "symbolic_link" as const },
      { name: "alpha", kind: "directory" as const }
    ])
  } as unknown as RemoteFileTransportPort;
  const assertCurrent = vi.fn();
  await expect(listRemoteHostDirectories(files, "", signal, assertCurrent)).resolves.toEqual({
    path: "/home/maker", parentPath: "/home", truncated: false,
    directories: [
      { name: "alpha", path: "/home/maker/alpha" },
      { name: "shared", path: "/srv/shared" },
      { name: "zeta", path: "/home/maker/zeta" }
    ]
  });
  expect(files.realpath).toHaveBeenCalledWith(".", signal);
  expect(assertCurrent).toHaveBeenCalled();
  await expect(listRemoteHostDirectories(files, "~", signal, assertCurrent)).resolves.toMatchObject({ path: "/home/maker" });
  await expect(listRemoteHostDirectories(files, "~/shared", signal, assertCurrent)).resolves.toMatchObject({ path: "/srv/shared", parentPath: "/srv" });
  await expect(listRemoteHostDirectories(files, "/", signal, assertCurrent)).resolves.toMatchObject({ path: "/", parentPath: "/" });
});

it("rejects malformed paths before transport effects and caps directory output", async () => {
  for (const path of ["relative", "/bad/../path", "/bad\u0000path", "~someone/project", "~//absolute", "~\\windows", "~/bad/../path"]) {
    expect(() => validateRemoteHostDirectoryPath(path)).toThrow(ConnectError);
  }
  const files = {
    realpath: vi.fn(async (path: string) => path),
    stat: vi.fn(async () => stat),
    list: vi.fn(async () => Array.from({ length: 220 }, (_, index) => ({ name: `folder-${String(index).padStart(3, "0")}`, kind: "directory" as const })))
  } as unknown as RemoteFileTransportPort;
  await expect(listRemoteHostDirectories(files, "relative", signal, () => undefined)).rejects.toMatchObject({ code: Code.InvalidArgument });
  expect(files.realpath).not.toHaveBeenCalled();
  const listing = await listRemoteHostDirectories(files, "/home/maker", signal, () => undefined);
  expect(listing.directories).toHaveLength(200);
  expect(listing.truncated).toBe(true);
});

it("checks the captured authority after delayed transport work", async () => {
  let finish!: (path: string) => void;
  const files = {
    realpath: () => new Promise<string>(resolve => { finish = resolve; }),
    stat: vi.fn(async () => stat),
    list: vi.fn(async () => [])
  } as unknown as RemoteFileTransportPort;
  let current = true;
  const pending = listRemoteHostDirectories(files, "", signal, () => {
    if (!current) throw new ConnectError("Host changed", Code.Aborted);
  });
  current = false;
  finish("/home/maker");
  await expect(pending).rejects.toMatchObject({ code: Code.Aborted });
  expect(files.stat).not.toHaveBeenCalled();
});

it("classifies only an absent SSH entry as missing and keeps existing directories canonical", async () => {
  const list = vi.fn(async (path: string) => ({
    "/": [{ name: "home", kind: "directory" }],
    "/home": [{ name: "maker", kind: "directory" }],
    "/home/maker": [{ name: "link", kind: "symbolic_link" }, { name: "file", kind: "file" }]
  } as Record<string, readonly { name: string; kind: "directory" | "symbolic_link" | "file" }[]>)[path] ?? []);
  const files = {
    realpath: vi.fn(async (path: string) => path === "." ? "/home/maker" : path === "/home/maker/link" ? "/srv/shared" : path),
    stat: vi.fn(async (path: string) => path === "/home/maker/file" ? { ...stat, kind: "file" } : stat),
    list
  } as unknown as RemoteFileTransportPort;
  await expect(inspectRemoteHostDirectory(files, "~", signal, () => undefined))
    .resolves.toEqual({ kind: "directory", path: "/home/maker" });
  await expect(inspectRemoteHostDirectory(files, "/home/maker/link", signal, () => undefined))
    .resolves.toEqual({ kind: "directory", path: "/srv/shared" });
  await expect(inspectRemoteHostDirectory(files, "/home/maker/link/new", signal, () => undefined, true))
    .rejects.toMatchObject({ code: Code.Aborted });
  await expect(inspectRemoteHostDirectory(files, "~/link", signal, () => undefined, true))
    .rejects.toMatchObject({ code: Code.InvalidArgument });
  await expect(inspectRemoteHostDirectory(files, "/home/maker/new/sub", signal, () => undefined))
    .resolves.toEqual({ kind: "missing", path: "/home/maker/new/sub" });
  await expect(inspectRemoteHostDirectory(files, "~/link/new/sub", signal, () => undefined))
    .resolves.toEqual({ kind: "missing", path: "/srv/shared/new/sub" });
  expect(files.realpath).not.toHaveBeenCalledWith("/srv/shared/new", signal);
  await expect(inspectRemoteHostDirectory(files, "~/file", signal, () => undefined))
    .resolves.toEqual({ kind: "file", path: "/home/maker/file" });
  await expect(inspectRemoteHostDirectory(files, "~/file/sub", signal, () => undefined))
    .rejects.toMatchObject({ code: Code.FailedPrecondition });
  list.mockRejectedValueOnce(new Error("Permission denied"));
  await expect(inspectRemoteHostDirectory(files, "/home/maker/new", signal, () => undefined))
    .rejects.toThrow("Permission denied");
  expect(files.realpath).not.toHaveBeenCalledWith("/home/maker/new", signal);
});

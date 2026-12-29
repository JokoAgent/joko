import { create } from "@bufbuild/protobuf";
import {
  ExtraDirectoryAccess, GetProjectDirectoryReviewResponseSchema, ListProjectDirectoriesResponseSchema,
  SnapshotSchema, TargetSchema, TargetState, WorkspaceKind
} from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { editableProject, mobileProjectMutation, readMobileDirectoryPage, readMobileProjectReview } from "./mobile-projects";

const readOnly = ExtraDirectoryAccess.READ_ONLY, writable = ExtraDirectoryAccess.READ_WRITE;
const reviewKey = "sha256:" + "d".repeat(64);
const original = { serverPath: "D:\\Library", access: readOnly } as const;
const target = create(TargetSchema, { targetId: "work", state: TargetState.ACTIVE, workspaceId: "fs", displayName: "Project",
  version: { revision: { value: 9n } }, projectNotificationsMuted: false, projectDirectoryReviewAvailable: true,
  location: { kind: { case: "serviceNode", value: {} } } });

describe("mobile project review", () => {
  it("distinguishes padded service project siblings and treats POSIX backslashes literally", () => {
    const directories = ["repo", "repo ", " ", "\\repo "].map(name => ({ name, path: "/home/user/" + name }));
    const listing = create(ListProjectDirectoriesResponseSchema, { path: "/home/user", parentPath: "/home", directories });
    expect(readMobileDirectoryPage(listing).directories).toMatchObject(directories);
    expect(readMobileDirectoryPage({ ...listing, path: "/home/user/repo ", parentPath: "/home/user", directories: [] }).path)
      .toBe("/home/user/repo ");
    expect(() => readMobileDirectoryPage({ ...listing, path: "D:\\repo ", parentPath: "D:\\" })).toThrow();
  });
  it("only exposes one active project with a matching workspace and current feature support", () => {
    const owner = create(SnapshotSchema, { targets: [target], workspaces: [{ workspaceId: "fs", targetId: "work", kind: WorkspaceKind.USER_PROJECT }] });
    expect(editableProject(owner, "work")?.revision).toBe(9n);
    expect(editableProject({ ...owner, targets: [target, target] }, "work")).toBeUndefined();
    expect(editableProject({ ...owner, workspaces: [...owner.workspaces, ...owner.workspaces] }, "work")).toBeUndefined();
    expect(editableProject({ ...owner, workspaces: [] }, "work")).toBeUndefined();
    expect(editableProject({ ...owner, targets: [{ ...target, projectNotificationsMuted: undefined }] }, "work")).toBeUndefined();
    expect(editableProject({ ...owner, targets: [{ ...target, state: TargetState.ARCHIVED }] }, "work")).toBeUndefined();
  });

  it("filters disguised paths and rejects unbounded or relative pages from the computer", () => {
    const result = create(ListProjectDirectoriesResponseSchema, { path: "D:\\Repo", parentPath: "D:\\", directories: [
      { name: "Code", path: "D:\\Repo\\Code" }, { name: "src", path: "D:\\other" },
      { name: "..", path: "D:\\Repo\\.." }, { name: "a\u202eb", path: "D:\\Repo\\a\u202eb" }] });
    expect(readMobileDirectoryPage(result)).toMatchObject({ truncated: true, directories: [{ name: "Code" }] });
    expect(() => readMobileDirectoryPage({ ...result, path: "../Repo" })).toThrow();
    expect(() => readMobileDirectoryPage({ ...result, directories: Array(201).fill(result.directories[0]) })).toThrow();
  });

  it("retains least privilege across Windows aliases, removed grants, order changes and an explicit clear", () => {
    const reply = create(GetProjectDirectoryReviewResponseSchema, { targetId: "work", targetRevision: { value: 9n },
      reviewKey, canAdd: true, directories: [original] });
    const read = (next = reply) => readMobileProjectReview("work", 9n, next);
    const review = read();
    expect(() => read({ ...reply, targetId: "other" })).toThrow();
    expect(() => read({ ...reply, reviewKey: "" })).toThrow();
    const alias = { ...reply.directories[0]!, serverPath: "d:\\LIBRARY" };
    expect(() => read({ ...reply, directories: [...reply.directories, alias] })).toThrow();
    const next = { serverPath: "D:\\Build", access: writable } as const;
    expect(() => mobileProjectMutation(target, { directoryChange: { review, next: [{ ...alias, access: writable }] } })).toThrow();
    expect(() => mobileProjectMutation(target, { directoryChange: { review: { ...review, canAdd: false }, next: [next] } })).toThrow();
    expect(mobileProjectMutation(target, { directoryChange: { review, next: [next, original] } }).payload)
      .toMatchObject({ case: "updateTarget", value: { projectDirectories: { reviewKey, directories: [next, original] } } });
    expect(mobileProjectMutation(target, { projectIcon: "", directoryChange: { review, next: [] } }).payload)
      .toMatchObject({ case: "updateTarget", value: { projectIcon: "", projectDirectories: { reviewKey, directories: [] } } });
    expect(mobileProjectMutation(target, { projectNotificationsMuted: false }).payload.value).not.toHaveProperty("projectDirectories", expect.anything());
  });
});

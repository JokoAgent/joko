import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { OperationService, OperationState, ProjectClonePhase, ProjectCreationDraftSchema, ProjectImportJobSchema,
  ProjectImportState, TargetService, TargetState } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createProjectCreationClient } from "./project-creation.js";

const draft = create(ProjectCreationDraftSchema, { backendId: "pi", repositoryUrl: "owner/source", parentPath: "/projects" });
const review = { reviewKey: "sha256:" + "1".repeat(64), displayName: "source-2", requestedPath: "/projects/source",
  serverPath: "/projects/source-2", projectsRoot: "/projects", repositoryUrl: "https://github.com/owner/source.git", requestedPathIsDirectory: true };
const controller = new AbortController();
const receipt = { operationId: "op", connectionId: "owner", state: OperationState.SUCCEEDED,
  mutation: { payload: { case: "createReviewedProject" as const, value: {} } },
  result: { payload: { case: "target" as const, value: { targetId: "new", backendId: "pi", workspaceId: "new-workspace",
    location: { kind: { case: "serviceNode" as const, value: {} } }, version: { revision: { value: 1n } }, state: TargetState.ACTIVE } } } };

describe("project creation client", () => {
  it("distinguishes padded POSIX roots from their unpadded siblings without changing extra-directory requirements", async () => {
    const leaf = "\\repo ", serverPath = "/projects/" + leaf;
    const selected = create(ProjectCreationDraftSchema, { backendId: "pi", serverPath });
    const transport = createRouterTransport(router => router.service(TargetService, {
      getProjectCreationReview: () => ({ ...review, requestedPath: serverPath, serverPath, existingDirectory: true,
        displayName: JSON.stringify(leaf), repositoryUrl: "" })
    }));
    const client = createProjectCreationClient(transport, "owner", controller.signal);
    expect((await client.review(selected)).serverPath).toBe(serverPath);
    for (const invalid of [serverPath.trim(), "D:\\repo ", "/projects/../repo ", "/projects/\nrepo"])
      await expect(client.review({ ...selected, serverPath: invalid })).rejects.toThrow("reviewed project");
    await expect(client.review(create(ProjectCreationDraftSchema, { backendId: "pi", serverPath,
      directories: [{ serverPath: "/extra ", access: 1 }] }))).rejects.toThrow("reviewed project");
  });
  it.each(["wrong-parent", "wrong-destination", "another-repository", "invalid-review", "invalid-name", "unselected"])(
    "rejects a substituted creation preview before submission (%s)", async mode => {
      const transport = createRouterTransport(router => router.service(TargetService, {
        getProjectCreationReview: () => ({ ...review,
          ...(mode === "wrong-parent" && { projectsRoot: "/etc", serverPath: "/etc/source-2", requestedPath: "/etc/source" }),
          ...(mode === "wrong-destination" && { serverPath: "/projects/elsewhere" }),
          ...(mode === "another-repository" && { repositoryUrl: "https://github.com/team/other.git" }),
          ...(mode === "invalid-review" && { reviewKey: "" }),
          ...(mode === "invalid-name" && { displayName: "Example" }),
          ...(mode === "unselected" && { existingDirectory: true })
        })
      }));
      await expect(createProjectCreationClient(transport, "owner", controller.signal).review(draft)).rejects.toThrow("reviewed project");
    });

  it.each(["created", "pending", "missing", "foreign", "different"])("reads a lost reply once without resubmitting (%s)", async mode => {
    const sent = vi.fn(), read = vi.fn();
    const transport = createRouterTransport(router => {
      router.service(TargetService, { getProjectCreationReview: () => review });
      router.service(OperationService, {
        submitOperation: request => { sent(request); throw new ConnectError("Lost", Code.Unavailable); },
        getOperation: request => {
          read(request.operationId);
          if (mode === "missing") throw new ConnectError("Not ready", Code.NotFound);
          return { operation: { ...receipt, ...(mode === "foreign" && { connectionId: "other" }),
            ...(mode === "different" && { operationId: "op2" }), ...(mode === "pending" && { state: OperationState.RUNNING, result: undefined }) } };
        }
      });
    });
    const port = createProjectCreationClient(transport, "owner", controller.signal);
    const before = await port.review(draft);
    expect(await port.submit("op", draft, before)).toEqual(mode === "created" ? { state: "created", targetId: "new" }
      : { state: mode === "pending" ? "pending" : "uncertain" });
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "op", connectionId: "owner" }));
    expect(sent.mock.calls[0]![0].mutation.payload).toMatchObject({ case: "createReviewedProject",
      value: { reviewKey: review.reviewKey, draft, confirmRepository: true, confirmDirectories: false } });
    expect(read).toHaveBeenCalledExactlyOnceWith("op");
  });

  it("accepts a canonical selected directory and rejects wrong job IDs, duplicate jobs, invalid progress and retired calls", async () => {
    const lifetime = new AbortController();
    const job = create(ProjectImportJobSchema, { draft: { ...draft, repositoryUrl: review.repositoryUrl },
      operationId: "original", serverPath: review.serverPath, startedAtMs: 1n, updatedAtMs: 2n,
      state: ProjectImportState.CLONING, progress: { phase: ProjectClonePhase.RECEIVING, done: 2n, total: 4n } });
    let jobs = [job];
    const remove = vi.fn();
    const transport = createRouterTransport(router => router.service(TargetService, {
      getProjectCreationReview: () => ({ ...review, requestedPath: "C:\\Folder", serverPath: "C:\\Folder", projectsRoot: "C:\\",
        existingDirectory: true, displayName: "Folder", repositoryUrl: "" }),
      listProjectImports: () => ({ jobs }), cancelProjectImport: () => ({ job }),
      dismissProjectImport: () => { remove(); return {}; }
    }));
    const port = createProjectCreationClient(transport, "owner", lifetime.signal);
    const selected = create(ProjectCreationDraftSchema, { backendId: "pi", serverPath: "C:\\Folder" });
    expect((await port.review(selected)).serverPath).toBe("C:\\Folder");
    expect(await port.list()).toEqual([job]);
    jobs = [job, job];
    await expect(port.list()).rejects.toThrow("reviewed project");
    await expect(port.cancel("other")).rejects.toThrow("reviewed project");
    jobs = [job];
    job.progress!.done = 5n;
    await expect(port.list()).rejects.toThrow("reviewed project");
    lifetime.abort();
    await expect(port.dismiss("original")).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
  });
});

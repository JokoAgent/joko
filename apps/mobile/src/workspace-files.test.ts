import { create } from "@bufbuild/protobuf";
import {
  ArtifactKind,
  ArtifactSchema,
  CapabilitySupport,
  EntityVersionSchema,
  FileKind,
  FileRevisionSchema,
  SessionLocalWorkspaceSchema,
  SessionWorktreeSchema,
  SessionWorktreeState,
  SnapshotSchema,
  TargetState,
  WorkspaceDescriptorSchema,
  WorkspaceEntrySchema,
  WorkspaceKind,
  capabilityNames
} from "@joko/contracts";
import { describe, expect, it } from "vitest";
import {
  canonicalWorkspacePath,
  filterWorkspaceFileNames,
  isTextFilePreviewMetadata,
  resolveMobileWorkspaceAuthority,
  sortArtifacts,
  sortWorkspaceEntries,
  workspaceBasename,
  workspaceEntryRevisionKey,
  workspaceParentPath
} from "./workspace-files";

function fileSnapshot(workspaceId = "workspace") {
  return create(SnapshotSchema, {
    snapshotId: "owner-1",
    generation: 3n,
    revision: { etag: "snapshot-3", value: 3n },
    backends: [{
      backendId: "backend",
      entityVersion: { revision: { etag: "backend-2", value: 2n } },
      capabilities: { capabilities: [
        { name: capabilityNames.workspaceFiles, support: CapabilitySupport.SUPPORTED },
        { name: capabilityNames.workspaceFilesWatch, support: CapabilitySupport.SUPPORTED }
      ] }
    }],
    targets: [{
      targetId: "target", backendId: "backend", workspaceId,
      version: { revision: { etag: "target-4", value: 4n } }
    }],
    workspaces: [{
      workspaceId, targetId: "target", displayName: "Project", kind: WorkspaceKind.USER_PROJECT,
      version: { revision: { etag: "workspace-5", value: 5n } }
    }],
    sessions: [{
      sessionId: "session", targetId: "target", backendId: "backend",
      nativeBinding: { runtimeGeneration: 6n }, version: { revision: { etag: "session-7", value: 7n } }
    }]
  });
}

describe("mobile Workspace file ownership and presentation", () => {
  it("keeps the approved Worker subdirectory within an isolated task workspace and rejects an obsolete registration", () => {
    const owner = fileSnapshot();
    owner.targets[0]!.state = TargetState.ACTIVE;
    const task = owner.sessions[0]!;
    task.localWorkspace = create(SessionLocalWorkspaceSchema, { workspaceId: "worker", path: "/checkout/subproject" });
    const registered = create(WorkspaceDescriptorSchema, { workspaceId: "worker", targetId: "target", trusted: true,
      serverPathDisplay: "/checkout/subproject", location: { kind: { case: "serviceNode", value: {} } }, version: task.version });
    owner.workspaces.push(registered);
    const current = () => resolveMobileWorkspaceAuthority(owner, owner, "session");
    expect(current()?.workspace).toBe(registered);
    task.worktree = create(SessionWorktreeSchema, { leaseId: "lease", workspaceId: "worker",
      workingPathDisplay: "/checkout", state: SessionWorktreeState.ACTIVE });
    expect(current()?.workspace).toBe(registered);
    expect(resolveMobileWorkspaceAuthority(owner, undefined, "session")).toBeUndefined();
    registered.serverPathDisplay = "/checkout";
    expect(current()).toBeUndefined();
    registered.serverPathDisplay = task.localWorkspace.path;
    task.worktree.checkoutPending = true;
    expect(current()).toBeUndefined();
  });

  it("recognizes project and configuration text reported as a generic download", () => {
    for (const path of ["Directory.Build.props", "project.csproj.user", "project.FSPROJ.USER", "project.vbproj.user", "UI.razor", "workspace.slnx", "diagram.mermaid", "LICENSE"]) {
      expect(isTextFilePreviewMetadata("application/octet-stream", path), path).toBe(true);
    }
    for (const path of ["project.csproj.user.bak", "project.user", "document.docx", "sheet.xlsx", "deck.pptx"]) {
      expect(isTextFilePreviewMetadata("application/octet-stream", path), path).toBe(false);
    }
  });

  it("requires the exact Session to Target to Workspace chain and advertised capability", () => {
    const owner = fileSnapshot();
    const authority = resolveMobileWorkspaceAuthority(owner, owner, "session");

    expect(authority).toMatchObject({
      sessionId: "session", targetId: "target", backendId: "backend", watchSupported: true,
      workspace: { workspaceId: "workspace" }
    });
    expect(resolveMobileWorkspaceAuthority(owner, fileSnapshot("other-workspace"), "session")).toBeUndefined();
    expect(resolveMobileWorkspaceAuthority(create(SnapshotSchema, {
      ...owner,
      backends: [{ ...owner.backends[0]!, capabilities: undefined }]
    }), undefined, "session")).toBeUndefined();
    expect(resolveMobileWorkspaceAuthority(owner, owner, "different-session")).toBeUndefined();
    const reread = create(SnapshotSchema, { ...owner, snapshotId: "owner-2",
      revision: { ...owner.revision!, etag: "snapshot-4", value: 4n } });
    expect(resolveMobileWorkspaceAuthority(reread, create(SnapshotSchema, { ...owner, snapshotId: "detail-2" }), "session")?.key)
      .toBe(authority?.key);
    const revision = { ...owner.revision!, etag: "entity-8", value: 8n };
    const changedVersion = create(EntityVersionSchema, { revision });
    for (const changed of [
      create(SnapshotSchema, { ...reread, generation: 4n }),
      create(SnapshotSchema, { ...reread, sessions: [{ ...reread.sessions[0]!, version: changedVersion }] }),
      create(SnapshotSchema, { ...reread, targets: [{ ...reread.targets[0]!, version: changedVersion }] }),
      create(SnapshotSchema, { ...reread, workspaces: [{ ...reread.workspaces[0]!, version: changedVersion }] }),
      create(SnapshotSchema, { ...reread, backends: [{ ...reread.backends[0]!, entityVersion: changedVersion }] })
    ]) {
      expect(resolveMobileWorkspaceAuthority(changed, reread, "session")?.key).not.toBe(authority?.key);
      expect(resolveMobileWorkspaceAuthority(reread, changed, "session")?.key).not.toBe(authority?.key);
    }
  });

  it("accepts only canonical POSIX paths and derives parents without decoding aliases", () => {
    expect(canonicalWorkspacePath("src/screens/App.tsx")).toBe("src/screens/App.tsx");
    expect(canonicalWorkspacePath("", true)).toBe("");
    expect(workspaceParentPath("src/screens/App.tsx")).toBe("src/screens");
    expect(workspaceBasename("src/screens/App.tsx")).toBe("App.tsx");
    for (const path of ["", "/root", "src/", "src//file", "src/../file", "src\\file", "src\u0000file"]) {
      expect(() => canonicalWorkspacePath(path)).toThrow(/non-canonical/);
    }
  });

  it("sorts directories before files with deterministic natural ordering", () => {
    const entries = [
      create(WorkspaceEntrySchema, { workspaceId: "workspace", relativePath: "z10.txt", displayName: "z10.txt", kind: FileKind.REGULAR }),
      create(WorkspaceEntrySchema, { workspaceId: "workspace", relativePath: "folder", displayName: "folder", kind: FileKind.DIRECTORY }),
      create(WorkspaceEntrySchema, { workspaceId: "workspace", relativePath: "z2.txt", displayName: "z2.txt", kind: FileKind.REGULAR })
    ];

    expect(sortWorkspaceEntries(entries).map((entry) => entry.relativePath)).toEqual(["folder", "z2.txt", "z10.txt"]);
  });

  it("performs literal name search over the complete file index and same-task Artifacts", () => {
    const artifacts = [
      create(ArtifactSchema, { artifactId: "b", sessionId: "session", kind: ArtifactKind.FILE, title: "Report 10" }),
      create(ArtifactSchema, { artifactId: "a", sessionId: "session", kind: ArtifactKind.FILE, title: "report 2" })
    ];

    expect(sortArtifacts(artifacts).map((artifact) => artifact.artifactId)).toEqual(["a", "b"]);
    expect(filterWorkspaceFileNames(["src/A+B.ts", "docs/report.md"], artifacts, "a+b", false).results)
      .toEqual([{ kind: "workspace-name", relativePath: "src/A+B.ts" }]);
    expect(filterWorkspaceFileNames(["src/A+B.ts"], artifacts, "a+b", true).results).toEqual([]);
    expect(filterWorkspaceFileNames(["docs/report.md"], artifacts, "report", false).results.map((result) => result.kind))
      .toEqual(["workspace-name", "artifact", "artifact"]);
  });

  it("ranks canonically equivalent names and paths before limiting the list, retaining the original file identities", () => {
    const paths = Array.from({ length: 60 }, (_, i) => `Cafe\u0301/${i}.txt`);
    const prefix = "dir/Cafe\u0301.md", substring = "xCafe\u0301.md";
    const artifact = create(ArtifactSchema, { artifactId: "note", title: "Cafe\u0301" });
    const match = filterWorkspaceFileNames([...paths, substring, prefix], [artifact], "CAFÉ", false);
    expect(match.totalMatches).toBe(63);
    expect(match.results).toHaveLength(51);
    expect(match.results.slice(0, 3)).toEqual([prefix, substring, paths[0]].map(relativePath => ({ kind: "workspace-name", relativePath })));
    expect(match.results.at(-1)).toEqual({ kind: "artifact", artifact });
    expect(filterWorkspaceFileNames([prefix], [], "café", true).results).toEqual([]);
    expect(filterWorkspaceFileNames(["dir/Café.md"], [], "Cafe\u0301", true).results).toEqual([{ kind: "workspace-name", relativePath: "dir/Café.md" }]);
  });

  it("keys the full observed file revision, including size, digest, timestamp and opaque fence", () => {
    const first = create(FileRevisionSchema, { opaqueRevision: "opaque", sha256Hex: "a".repeat(64), byteSize: 8n,
      modifiedAt: { seconds: 2n, nanos: 3 } });
    expect(workspaceEntryRevisionKey(first)).toBe(`opaque:${"a".repeat(64)}:8:2.3`);
    expect(workspaceEntryRevisionKey(create(FileRevisionSchema, { ...first, byteSize: 9n }))).not.toBe(workspaceEntryRevisionKey(first));
    expect(() => workspaceEntryRevisionKey(create(FileRevisionSchema, { ...first, opaqueRevision: "" }))).toThrow(/unfenced/);
  });
});

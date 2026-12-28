import { describe, expect, it } from "vitest";
import { parseProjectRepository, projectCreationFolder } from "./project-repository.js";

describe("project repository addresses", () => {
  it.each([
    ["owner/repo", "https://github.com/owner/repo.git", "repo"],
    ["github.com/group/test.git/tree/dev?tab=doc#edit", "https://github.com/group/test.git", "test"],
    ["gitlab.example/team/sub/test/-/tree/main", "https://gitlab.example/team/sub/test.git", "test"],
    ["git@code.example:team/sub/src.git", "ssh://git@code.example/team/sub/src.git", "src"],
    ["ssh://user@code.example:2222/owner/%E6%B5%8B%E8%AF%95", "ssh://user@code.example:2222/owner/%E6%B5%8B%E8%AF%95.git", "测试"],
    ["http://[::1]:8080/git/red%20blue/", "http://[::1]:8080/git/red%20blue.git", "red blue"]
  ])("normalizes %s without forwarding web-only components", (value, url, name) => {
    expect(parseProjectRepository(value)).toEqual({ url, name });
    expect(parseProjectRepository(url)).toEqual({ url, name });
  });

  it("rejects local paths, command transports, user info, misleading names and traversal before approval", () => {
    for (const address of ["", "-u", "/tmp/repo", "file:///tmp/repo", "D:\\Repo", "../a", "ext::command", "--upload-pack=bad",
      "https://user@code.test/repo", "https://name:pw@code.test/a", "ssh://u:pw@host/repo", "git@-oBatch:repo",
      "https://example.test/a/%2E%2e/b", "https://example.test/a/%2E/b", "https://example.test/a/%5cfoo",
      "https://example.test/b/%0Arepo", "https://github.com/owner", "https://example.test/.git", "a/b\nc",
      "https://example.test/invalid%", "ssh://-p@host/example", "https://code.example/" + "a".repeat(4096)]) {
      expect(parseProjectRepository(address), address).toBeUndefined();
    }
  });

  it("uses a single portable folder segment without splitting a Unicode scalar", () => {
    expect(projectCreationFolder("  one/b:c*? . ")).toBe("one-b-c--");
    for (const name of ["", "..", "aux.dat", "NUL", "lPt9"]) expect(projectCreationFolder(name)).toBe("Project");
    expect(projectCreationFolder("a".repeat(79) + "📎")).toBe("a".repeat(79));
  });
});

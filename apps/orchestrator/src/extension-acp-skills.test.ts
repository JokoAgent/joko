import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expandAcpSkillInvocation,
  formatAcpMentionsContext,
  formatAcpSkillBriefing,
  listAcpWorkspaceSkills
} from "./extension-acp-skills.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("extension-acp-skills", () => {
  it("discovers workspace and ancestor skills with managed-first dedup and excludes cua-driver", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-acp-skills-"));
    tempRoots.push(root);
    const project = join(root, "packages", "app");
    mkdirSync(join(project, ".agents", "skills", "deploy-app"), { recursive: true });
    mkdirSync(join(project, ".claude", "skills", "deploy-app"), { recursive: true });
    mkdirSync(join(project, ".pi", "skills", "cua-driver"), { recursive: true });
    mkdirSync(join(root, ".agents", "skills", "repo-lint"), { recursive: true });

    writeFileSync(
      join(project, ".agents", "skills", "deploy-app", "SKILL.md"),
      "---\nname: deploy-app\ndescription: Custom deploy\n---\nCustom body\n"
    );
    writeFileSync(
      join(project, ".claude", "skills", "deploy-app", "SKILL.md"),
      "---\nname: deploy-app\ndescription: Managed deploy\n---\nManaged body\n"
    );
    writeFileSync(
      join(project, ".pi", "skills", "cua-driver", "SKILL.md"),
      "---\nname: cua-driver\ndescription: Excluded internal skill\n---\nSecret\n"
    );
    writeFileSync(
      join(root, ".agents", "skills", "repo-lint", "SKILL.md"),
      "---\nname: repo-lint\ndescription: Ancestor lint helper\n---\nRun lint\n"
    );

    const skills = await listAcpWorkspaceSkills(project, {
      managedSkillDirs: [".claude/skills/deploy-app"],
      includeAncestors: true,
      ancestorStopRoot: root
    });
    expect(skills.map(skill => skill.name)).toEqual(["deploy-app", "repo-lint"]);
    expect(skills[0]).toMatchObject({
      name: "deploy-app",
      description: "Managed deploy",
      scope: "user",
      managed: true
    });
    expect(skills[1]).toMatchObject({
      name: "repo-lint",
      description: "Ancestor lint helper",
      scope: "repo"
    });

    const briefing = formatAcpSkillBriefing(skills);
    expect(briefing).toContain("<available_skills>");
    expect(briefing).toContain("deploy-app");
    expect(briefing).toContain("Managed deploy");
    expect(briefing).toContain("repo-lint");
    expect(briefing).not.toContain("cua-driver");

    const expanded = await expandAcpSkillInvocation("/joko:deploy-app prod", skills);
    expect(expanded).toContain("<skill name=\"deploy-app\"");
    expect(expanded).toContain("Managed body");
    expect(expanded).toContain("prod");
    expect(await expandAcpSkillInvocation("/unknown-skill", skills)).toBeNull();
  });

  it("formats workspace file, directory, resource, artifact, and session mentions", () => {
    const context = formatAcpMentionsContext([
      { kind: "workspace_file", label: "index.ts", reference: "src/index.ts", lineRange: { startLine: 10, endLine: 25 } },
      { kind: "workspace_directory", label: "src", reference: "src" },
      { kind: "session", label: "Prior task", reference: "session-42" }
    ]);
    expect(context).toContain("<referenced_context>");
    expect(context).toContain("File: src/index.ts (lines 10-25)");
    expect(context).toContain("Directory: src");
    expect(context).toContain("Referenced task: Prior task (session-42)");
  });
});

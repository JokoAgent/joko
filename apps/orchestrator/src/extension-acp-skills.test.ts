import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expandAcpSkillInvocation,
  findInvokedAcpSkill,
  formatAcpMentionsContext,
  formatAcpSkillBriefing,
  listAcpWorkspaceSkills,
  mergeAcpBriefingSkills
} from "./extension-acp-skills.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("extension-acp-skills", () => {
  it("keeps a single approved source for hosted aliases, with primary names winning over an alias", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-acp-alias-"));
    tempRoots.push(root);
    const shadow = join(root, "shadow");
    const managed = join(shadow, ".agents", "skills", "approved-7");
    const links = join(shadow, ".claude", "skills");
    const outside = join(root, "outside");
    for (const dir of [managed, links, outside]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(managed, "SKILL.md"), "---\nname: Publish\ndescription: Use /release or https://example.com/release\n---\nApproved");
    writeFileSync(join(outside, "SKILL.md"), "Outside");
    const link = (dir: string, name: string) => symlinkSync(dir, join(links, name), process.platform === "win32" ? "junction" : "dir");
    link(managed, "release");
    link(outside, "forbidden");
    link(managed, "cua-driver");
    const options = { hosted: true, managedSkillDirs: [".agents/skills/approved-7"] };
    const skills = await listAcpWorkspaceSkills(shadow, options);
    expect(skills).toMatchObject([{ managed: true, name: "Publish", path: join(managed, "SKILL.md"), aliases: ["release"] }]);
    const briefing = formatAcpSkillBriefing(skills)!;
    expect(briefing.match(/^- /gmu)).toHaveLength(1);
    expect(briefing).toContain("Use release or https://example.com/release");
    expect(briefing).not.toContain(".claude");
    expect(await expandAcpSkillInvocation("/skill:RELEASE staging", skills)).toContain("Approved\n</skill>\n\nstaging");
    const independent = { name: "RELEASE", path: join(shadow, "other.md"), scope: "repo" as const };
    expect(findInvokedAcpSkill("/release", [...skills, independent])?.skill).toBe(independent);
    expect(await expandAcpSkillInvocation("/forbidden", skills)).toBeNull();
    unlinkSync(join(links, "release"));
    link(outside, "release");
    expect(await expandAcpSkillInvocation("/release", skills)).toContain("Approved");
    expect(await expandAcpSkillInvocation("/release", await listAcpWorkspaceSkills(shadow, options))).toBeNull();
  });

  it("ranks managed and project skills before globals and counts only unique paths within both limits", () => {
    const user = { name: "duplicate", path: "C:\\Root\\tools\\..\\publish", scope: "user" as const };
    const managed = { name: "publish", path: "c:/root/PUBLISH/SKILL.md", scope: "user" as const, managed: true };
    const project = { name: "workspace", path: "/repo/SKILL.md", scope: "repo" as const };
    const globals = Array.from({ length: 123 }, (_, i) => ({ ...user, name: "a" + i, path: "/global/" + i + ".md" }));
    expect(mergeAcpBriefingSkills([managed], [user])).toMatchObject([{ ...managed, aliases: ["duplicate"] }]);
    const skills = [...globals, user, project, managed];
    const lines = formatAcpSkillBriefing(skills)!.split("\n").filter(line => line.startsWith("- "));
    expect(lines).toHaveLength(120);
    expect(lines[0]).toContain("publish");
    expect(lines[1]).toContain("workspace");
    expect(formatAcpSkillBriefing(skills)).toContain("Omitted 5 additional skills");
    const limited = formatAcpSkillBriefing(skills.map(skill => ({ ...skill, description: "x".repeat(900) })))!;
    expect(limited.length).toBeLessThanOrEqual(24_000);
    expect(limited).toContain("Omitted " + (125 - limited.match(/^- /gmu)!.length) + " additional skills");
    expect(limited.endsWith("</available_skills>")).toBe(true);
  });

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

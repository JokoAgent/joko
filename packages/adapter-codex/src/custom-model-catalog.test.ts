import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CODEX_TOOL_DECLARATION_EDIT_GUIDANCE,
  buildCodexModelCatalogSpawnArgs,
  findCodexCatalogModel,
  isNativeOpenAiCodexSlug,
  nativeCodexFallbackModel,
  needsCustomCodexModelCatalog,
  patchCodexModelMaxContextWindow,
  prepareCodexCustomContextCatalog,
  rewriteApplyPatchEditGuidance
} from "./custom-model-catalog.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "joko-codex-custom-catalog-"));
  dirs.push(dir);
  return dir;
}

describe("Codex custom model catalog and non-OpenAI fallback", () => {
  it("builds non-OpenAI fallback entries with tool-declaration edit guidance and without apply_patch_tool_type", () => {
    expect(isNativeOpenAiCodexSlug("gpt-5.4")).toBe(true);
    expect(isNativeOpenAiCodexSlug("openai/gpt-5.6-terra")).toBe(true);
    expect(isNativeOpenAiCodexSlug("o3-mini")).toBe(true);
    expect(isNativeOpenAiCodexSlug("claude-sonnet-4-6")).toBe(false);
    expect(isNativeOpenAiCodexSlug("deepseek-v4.1-flash")).toBe(false);

    const entry = nativeCodexFallbackModel("deepseek-v4.1-flash", {
      displayName: "DeepSeek V4.1 Flash",
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      thinkingLevels: ["low", "high", "max"],
      supportsImages: false,
      instructions: "Intro\n## Planning\nYou have access to an `update_plan` tool\n## Task\n- Use the `apply_patch` tool to edit files.\n- Verify work."
    });

    expect(entry.slug).toBe("deepseek-v4.1-flash");
    expect(entry["apply_patch_tool_type"]).toBeUndefined();
    expect(entry["context_window"]).toBe(1_000_000);
    expect(entry["max_context_window"]).toBe(1_000_000);
    expect(entry["max_output_tokens"]).toBe(65_536);
    expect(entry["shell_type"]).toBe("unified_exec");
    expect(String(entry["base_instructions"])).toContain(CODEX_TOOL_DECLARATION_EDIT_GUIDANCE);
    expect(String(entry["base_instructions"])).not.toContain("You have access to an `update_plan` tool");
    expect(rewriteApplyPatchEditGuidance("Header\n- Use the `apply_patch` tool to edit files cleanly")).toContain(
      CODEX_TOOL_DECLARATION_EDIT_GUIDANCE
    );
  });

  it("patches >272K context windows, declares custom service_tiers, and strips apply_patch_tool_type on non-OpenAI models", async () => {
    const home = await makeTempHome();
    await writeFile(join(home, "models_cache.json"), JSON.stringify({
      models: [
        {
          slug: "gpt-5.4",
          display_name: "GPT 5.4",
          context_window: 272_000,
          max_context_window: 272_000,
          apply_patch_tool_type: "freeform",
          base_instructions: "- Use the `apply_patch` tool to edit files."
        }
      ]
    }), "utf8");

    expect(needsCustomCodexModelCatalog({ modelId: "gpt-5.4", isManagedProvider: false, contextWindow: 272_000 })).toBe(false);
    expect(needsCustomCodexModelCatalog({ modelId: "gpt-5.4", isManagedProvider: false, contextWindow: 500_000 })).toBe(true);
    expect(needsCustomCodexModelCatalog({ modelId: "deepseek-v4.1-flash", isManagedProvider: true, contextWindow: 128_000 })).toBe(true);

    const prepared = await prepareCodexCustomContextCatalog({
      codexHome: home,
      modelId: "deepseek-v4.1-flash",
      contextWindow: 1_000_000,
      compactionPct: 80,
      declareFastMode: true,
      declareUltrafastMode: true
    });

    expect(prepared.extraArgs).toEqual(buildCodexModelCatalogSpawnArgs(prepared.catalogPath));
    const written = JSON.parse(await readFile(prepared.catalogPath, "utf8")) as {
      models: Array<Record<string, unknown> & { slug: string }>;
    };
    const custom = written.models.find((item) => item.slug === "deepseek-v4.1-flash")!;
    expect(custom).toBeDefined();
    expect(custom["apply_patch_tool_type"]).toBeUndefined();
    expect(custom["context_window"]).toBe(1_000_000);
    expect(custom["max_context_window"]).toBe(1_000_000);
    expect(custom["auto_compact_token_limit"]).toBe(800_000);
    expect(custom["service_tiers"]).toEqual([
      { id: "priority", name: "Fast", description: "Fast mode" },
      { id: "ultrafast", name: "Ultrafast", description: "Ultrafast mode" }
    ]);
    expect(String(custom["base_instructions"])).toContain(CODEX_TOOL_DECLARATION_EDIT_GUIDANCE);

    // Native OpenAI slug raises max_context_window above 272K while keeping native match.
    const raised = patchCodexModelMaxContextWindow({ models: written.models }, "openai/gpt-5.4", 400_000);
    expect(findCodexCatalogModel(raised, "openai/gpt-5.4")).toMatchObject({
      slug: "openai/gpt-5.4",
      max_context_window: 400_000
    });
  });
});

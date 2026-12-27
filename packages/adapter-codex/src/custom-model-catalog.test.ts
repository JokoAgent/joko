import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
  normalizeCodexNativeInstructions,
  patchCodexModelMaxContextWindow,
  prepareCodexCustomContextCatalog,
  rewriteApplyPatchEditGuidance
} from "./custom-model-catalog.js";

import { readProgramCatalog } from "./catalog-source.js";
import { readCodexModelContextCatalog } from "./model-context-catalog.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "joko-codex-custom-catalog-"));
  dirs.push(dir);
  return realpath(dir);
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
    expect(entry["tool_mode"]).toBe("code_mode_only");
    expect(nativeCodexFallbackModel(entry.slug, { multiAgentV2: true })["tool_mode"]).toBeNull();
    expect(String(entry["base_instructions"])).toContain(CODEX_TOOL_DECLARATION_EDIT_GUIDANCE);
    expect(String(entry["base_instructions"])).not.toContain("You have access to an `update_plan` tool");
    expect(rewriteApplyPatchEditGuidance("Header\n- Use the `apply_patch` tool to edit files cleanly")).toContain(
      CODEX_TOOL_DECLARATION_EDIT_GUIDANCE
    );
  });

  it("keeps configured prompts separate from the authenticated model cache", async () => {
    const home = await makeTempHome();
    const cache = { identity: "a".repeat(64), fetched_at: "2026-01-01T10:00:00Z",
      models: [{ slug: "gpt-5.4", visibility: "list", supported_in_api: true, context_window: 111_000 }] };
    await writeFile(join(home, "models_cache.json"), JSON.stringify(cache));
    await mkdir(join(home, "catalogs"));
    const selected = join(home, "catalogs", "custom #1.json");
    await writeFile(selected, JSON.stringify({ ...cache, identity: "b".repeat(64),
      models: [{ ...cache.models[0], context_window: 500_000, base_instructions: "Use profile prompt", custom_field: true }] }));
    await writeFile(join(home, "config.toml"), [
      "profile = 'work'",
      "model_catalog_json = 'catalogs/custom #1.json' # root",
      "[data]", "model_catalog_json = 'unused.json'"
    ].join("\n"));
    await writeFile(join(home, "work.config.toml"), "model = 'gpt-5.4'");
    const prepared = await prepareCodexCustomContextCatalog({ codexHome: home, modelId: "gpt-5.4", contextWindow: 420_000 });
    expect(JSON.parse(await readFile(prepared.catalogPath, "utf8"))).toMatchObject({
      models: [{ slug: "gpt-5.4", context_window: 420_000, custom_field: true, base_instructions: "Use profile prompt" }]
    });
    const account = await readCodexModelContextCatalog(home);
    expect(account?.identity).toBe(cache.identity);
    expect(account?.models.get("gpt-5.4")?.contextWindow).toBe(111_000);
    expect(JSON.parse(await readFile(selected, "utf8")).models[0].context_window).toBe(500_000);
  });

  it.each(["profile = '../other'", "profile = 'missing'", "model_catalog_json = 'absent.json'",
    "model_catalog_json = 'broken.json'", "model_catalog_json = 'alias/other.json'", "model_catalog_json = 7"])(
    "never substitutes stale cached instructions when explicit config is invalid (%s)", async config => {
      const home = await makeTempHome();
      const cache = JSON.stringify({ models: [{ slug: "gpt-5.4", base_instructions: "stale" }] });
      await writeFile(join(home, "models_cache.json"), cache);
      await writeFile(join(home, "config.toml"), config);
      await writeFile(join(home, "broken.json"), JSON.stringify({ models: [{ slug: "gpt-5.4" }, null] }));
      if (config.includes("alias")) {
        const outside = await makeTempHome();
        await writeFile(join(outside, "other.json"), cache);
        await symlink(outside, join(home, "alias"), process.platform === "win32" ? "junction" : "dir");
      }
      await expect(prepareCodexCustomContextCatalog({ codexHome: home, modelId: "gpt-5.4" })).rejects.toThrow();
    }
  );

  it.each(["\n", "\r\n"])("uses the launched Codex executable on a cache miss with %j line endings", async newline => {
    const home = await makeTempHome();
    const executable = join(home, "owned-binary");
    const model = { slug: "gpt-6-embedded", base_instructions: 'literal } " { and \\', custom: { revision: 1 } };
    const install = async () => {
      const prefix = Buffer.alloc(1024 * 1024 - 7, 0xff);
      prefix.write('{\n  "models": [ {} ] }\n');
      const embedded = JSON.stringify({ models: [model] }, null, 2).replaceAll("\n", newline);
      await writeFile(executable, Buffer.concat([prefix, Buffer.from(embedded), Buffer.from([0, 0xff])]));
    };
    const input = { codexHome: home, executable, modelId: model.slug, contextWindow: 420_000 };
    const selected = async () => {
      const result = await prepareCodexCustomContextCatalog(input);
      return JSON.parse(await readFile(result.catalogPath, "utf8")).models[0];
    };
    await install();
    expect(await selected()).toMatchObject(model);
    await writeFile(join(home, "models_cache.json"), "not a catalog");
    model.custom.revision = 100;
    await install();
    expect(await selected()).toMatchObject(model);
    await writeFile(join(home, "models_cache.json"), JSON.stringify({ models: [{ ...model, custom: "cached" }] }));
    expect(await selected()).toMatchObject({ custom: "cached" });
    await writeFile(join(home, "config.toml"), "model_catalog_json = 'removed.json'");
    await expect(selected()).rejects.toThrow();
  });

  it.skipIf(!process.env["JOKO_CODEX_HOSTED_TEST_BINARY"])("reads a cold catalog from the installed native Codex before applying a custom window", async () => {
    const home = await makeTempHome();
    const executable = process.env["JOKO_CODEX_HOSTED_TEST_BINARY"]!;
    const prepared = await prepareCodexCustomContextCatalog({
      codexHome: home, executable, modelId: "custom-test-model", contextWindow: 540_000
    });
    const data = JSON.parse(await readFile(prepared.catalogPath, "utf8")) as { models: Array<Record<string, unknown>> };
    // The pinned program carries its native prompts in model_messages. A synthetic
    // fallback or a catalog containing only slugs cannot satisfy these assertions.
    const native = (await readProgramCatalog(executable))!.value.models;
    expect(native.some(item => item.slug.startsWith("gpt-"))).toBe(true);
    expect(data.models.map(item => item["slug"])).toEqual([...native.map(item => item.slug), "custom-test-model"]);
    let persistent = 0;
    for (const original of native) {
      const messages = original["model_messages"] as Record<string, unknown>;
      expect(messages["instructions_template"]).toEqual(expect.stringMatching(/\S/u));
      const template = normalizeCodexNativeInstructions(messages["instructions_template"] as string);
      expect(template.trim().length).toBeGreaterThan(0);
      if (typeof messages["persistent_instructions"] === "string" && messages["persistent_instructions"].trim()) persistent++;
      const patched = data.models.find(item => item["slug"] === original.slug);
      expect(patched?.["model_messages"]).toEqual({ ...messages, instructions_template: template });
      expect(patched?.["tool_mode"]).toEqual(original["tool_mode"]);
    }
    expect(persistent).toBeGreaterThan(0);
    expect(data.models.find(item => item["slug"] === "custom-test-model")).toMatchObject({
      context_window: 540_000, auto_compact_token_limit: 486_000, tool_mode: "code_mode_only"
    });
    expect(await readCodexModelContextCatalog(home)).toBeUndefined();
  });

  it("isolates native and bridged fallback declarations for the same provider model and budget", async () => {
    const input = { codexHome: await makeTempHome(), modelId: "custom-chat", contextWindow: 420_000 };
    const native = await prepareCodexCustomContextCatalog(input);
    const bridge = await prepareCodexCustomContextCatalog({ ...input, directTools: true });
    expect(native.catalogPath).not.toBe(bridge.catalogPath);
    for (const [result, mode] of [[native, "code_mode_only"], [bridge, null]] as const) {
      expect(JSON.parse(await readFile(result.catalogPath, "utf8"))).toMatchObject({
        models: [{ slug: input.modelId, tool_mode: mode, shell_type: "unified_exec", context_window: input.contextWindow }]
      });
    }
    const selected = await prepareCodexCustomContextCatalog({ ...input, directTools: true,
      baseCatalog: { models: [{ slug: input.modelId, tool_mode: "code_mode_only", base_instructions: "Template" }] } });
    expect(JSON.parse(await readFile(selected.catalogPath, "utf8")).models[0].tool_mode).toBe("code_mode_only");
  });

  it("limits a guest catalog to the current grant and never borrows account metadata or profile prompts", async () => {
    const home = await makeTempHome(), executable = join(home, "codex");
    const privateCatalog = { identity: "private-identity", models: [
      { slug: "gpt-5.4", base_instructions: "private-instructions" }, { slug: "private-model" }
    ] };
    await writeFile(join(home, "models_cache.json"), JSON.stringify(privateCatalog));
    await writeFile(join(home, "config.toml"), "model_catalog_json = 'models_cache.json'");
    await writeFile(executable, JSON.stringify({ models: [
      { slug: "gpt-5.4", base_instructions: "Public template" }, { slug: "not-shared" }
    ] }, null, 2));
    const input = { codexHome: home, executable, modelId: "gpt-5.4", sharedModelIds: ["gpt-5.4", "another-shared"] };
    const catalog = await prepareCodexCustomContextCatalog(input);
    const contents = await readFile(catalog.catalogPath, "utf8");
    expect(contents).not.toMatch(/private-|not-shared/u);
    expect(JSON.parse(contents)).toMatchObject({ models: [
      { slug: "gpt-5.4", base_instructions: "Public template" }, { slug: "another-shared", tool_mode: null }
    ] });
    const updated = await prepareCodexCustomContextCatalog({ ...input, sharedModelIds: ["gpt-5.4"] });
    expect(updated.catalogPath).not.toBe(catalog.catalogPath);
    expect(JSON.parse(await readFile(updated.catalogPath, "utf8")).models).toHaveLength(1);
    await expect(prepareCodexCustomContextCatalog({ ...input, sharedModelIds: [] })).rejects.toThrow();
    await expect(prepareCodexCustomContextCatalog({ ...input, modelId: "not-shared" })).rejects.toThrow();
  });

  it("rejects a guest catalog directory redirected outside the original home", async () => {
    const home = await makeTempHome(), outside = await makeTempHome();
    await symlink(outside, join(home, "joko-runtime"), process.platform === "win32" ? "junction" : "dir");
    const input = { codexHome: home, modelId: "guest-model", sharedModelIds: ["guest-model"] };
    await expect(prepareCodexCustomContextCatalog(input)).rejects.toThrow();
  });

  it("preserves exact third-party instructions and routing metadata while changing the window", async () => {
    const home = await makeTempHome();
    const entry = { slug: "managed-vision", multi_agent_version: "v2", tool_mode: null, base_instructions: "Use the selected image tools.",
      max_context_window: 820_000, apply_patch_tool_type: "freeform", supported_reasoning_levels: [{ effort: "max" }] };
    const prepared = await prepareCodexCustomContextCatalog({
      codexHome: home, modelId: entry.slug, baseCatalog: { models: [entry] }, contextWindow: 460_000
    });
    const output = JSON.parse(await readFile(prepared.catalogPath, "utf8")).models[0];
    expect(output).toMatchObject({ slug: entry.slug, multi_agent_version: "v2", tool_mode: null, context_window: 460_000,
      max_context_window: 820_000, supported_reasoning_levels: entry.supported_reasoning_levels });
    expect(output.base_instructions).toContain(entry.base_instructions);
    expect(output).not.toHaveProperty("apply_patch_tool_type");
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
    const limited = await prepareCodexCustomContextCatalog({
      codexHome: home, modelId: "deepseek-v4.1-flash", contextWindow: 1_000_001, compactionPct: 95
    });
    const capped = JSON.parse(await readFile(limited.catalogPath, "utf8")) as typeof written;
    expect(capped.models.find(item => item.slug === "deepseek-v4.1-flash")?.["auto_compact_token_limit"]).toBe(900_000);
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

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { ProviderModel } from "@joko/core";

export const CODEX_DEFAULT_CONTEXT_WINDOW = 272_000;

export const CODEX_TOOL_DECLARATION_EDIT_GUIDANCE =
  "- Follow the current tool declarations for file edits. Use `tools.apply_patch` inside the execution tool only when declared there, or call a declared standalone `apply_patch` tool directly, using its declared input format. If no patch tool is declared, the shell command `apply_patch` may still be available through the declared shell tool; pass the patch text as its input. Otherwise use available file-editing tools or shell commands. Do not call undeclared tools or guess their argument format.";

const DEFAULT_FALLBACK_INSTRUCTIONS = [
  "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. You are expected to be precise, safe, and helpful.",
  "",
  "## Task execution",
  "- Use the `apply_patch` tool to edit files.",
  "- Fix the problem at the root cause rather than applying surface-level patches, when possible.",
  "- Keep changes consistent with the style of the existing codebase. Changes should be minimal and focused on the task.",
  "- Verify your changes before reporting completion."
].join("\n");

export interface CodexCatalogModelRecord extends Record<string, unknown> {
  readonly slug: string;
}

export interface CodexModelCatalog extends Record<string, unknown> {
  readonly models: readonly CodexCatalogModelRecord[];
}

export interface NativeCodexFallbackModelOptions {
  readonly displayName?: string;
  readonly instructions?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly thinkingLevels?: readonly string[];
  readonly supportsImages?: boolean;
  readonly multiAgentV2?: boolean;
  readonly visibility?: "list" | "none";
  readonly priority?: number;
}

export function isNativeOpenAiCodexSlug(modelId: string): boolean {
  return /(?:^|\/)(?:gpt-\d|o[1-9]|codex-)[^/]*$/iu.test(modelId.trim());
}

export function normalizeCodexNativeInstructions(text: string): string {
  return text
    .replace(
      /^## (Planning|`update_plan`|Plan tool|Plan Mode vs update_plan tool)\r?\n[\s\S]*?(?=^#{1,2} |$(?![\s\S]))/gm,
      (section, title: string) =>
        title !== "Planning" || /^(You have access to an `update_plan` tool|When `update_plan` is available, follow this section)/m.test(section)
          ? ""
          : section
    )
    .replace(/^Progress visibility:\r?\nIf update_plan is available[^\n]*\n(?:\s*\n)?/gm, "")
    .replace(/^- (?:Use the plan tool |If you create a checklist or task list,)[^\n]*\n(?:[ \t]+[^\n]*\n)*/gm, "");
}

export function rewriteApplyPatchEditGuidance(instructions: string): string {
  const normalized = normalizeCodexNativeInstructions(instructions);
  if (/^- Use the `apply_patch` tool to edit files[^\r\n]*/m.test(normalized)) {
    return normalized.replace(/^- Use the `apply_patch` tool to edit files[^\r\n]*/m, CODEX_TOOL_DECLARATION_EDIT_GUIDANCE);
  }
  return `${normalized.trimEnd()}\n\n${CODEX_TOOL_DECLARATION_EDIT_GUIDANCE}\n`;
}

export function nativeCodexFallbackModel(
  slug: string,
  options: NativeCodexFallbackModelOptions = {}
): CodexCatalogModelRecord {
  const window = typeof options.contextWindow === "number" && Number.isSafeInteger(options.contextWindow) && options.contextWindow > 0
    ? options.contextWindow
    : CODEX_DEFAULT_CONTEXT_WINDOW;
  const displayName = options.displayName?.trim() || slug;
  const reasoningLevels = options.thinkingLevels && options.thinkingLevels.length > 0
    ? options.thinkingLevels.map((effort) => ({ effort, description: `${displayName} ${effort} reasoning` }))
    : [];
  const baseInstructions = rewriteApplyPatchEditGuidance(options.instructions ?? DEFAULT_FALLBACK_INSTRUCTIONS);
  return {
    slug,
    display_name: displayName,
    description: null,
    supported_reasoning_levels: reasoningLevels,
    shell_type: "unified_exec",
    visibility: options.visibility ?? "none",
    supported_in_api: true,
    priority: options.priority ?? 99,
    base_instructions: baseInstructions,
    include_skills_usage_instructions: options.multiAgentV2 === true,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
    supports_reasoning_summary_parameter: true,
    default_reasoning_summary: "auto",
    support_verbosity: false,
    truncation_policy: { mode: "bytes", limit: 10_000 },
    context_window: window,
    max_context_window: window,
    ...(typeof options.maxOutputTokens === "number" && Number.isSafeInteger(options.maxOutputTokens) && options.maxOutputTokens > 0
      ? { max_output_tokens: options.maxOutputTokens }
      : {}),
    ...(options.supportsImages === undefined
      ? {}
      : { input_modalities: options.supportsImages ? ["text", "image"] : ["text"] }),
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    ...(options.multiAgentV2 === true
      ? {
          use_responses_lite: false,
          tool_mode: null,
          multi_agent_version: "v2"
        }
      : {})
  };
}

export function findCodexCatalogModel(catalog: CodexModelCatalog, modelId: string): CodexCatalogModelRecord | undefined {
  const find = (id: string) =>
    catalog.models
      .filter((model) => id.startsWith(model.slug))
      .sort((left, right) => right.slug.length - left.slug.length)[0];
  return find(modelId) ?? (/^[a-zA-Z0-9_-]+\/[^/]+$/u.test(modelId) ? find(modelId.slice(modelId.indexOf("/") + 1)) : undefined);
}

export function normalizeNativeCodexCatalog(catalog: CodexModelCatalog): CodexModelCatalog {
  return {
    ...catalog,
    models: catalog.models.map((model) => {
      const messages = isRecord(model["model_messages"]) ? model["model_messages"] : null;
      return {
        ...model,
        ...(typeof model["base_instructions"] === "string"
          ? { base_instructions: normalizeCodexNativeInstructions(model["base_instructions"]) }
          : {}),
        ...(messages && typeof messages["instructions_template"] === "string"
          ? {
              model_messages: {
                ...messages,
                instructions_template: normalizeCodexNativeInstructions(messages["instructions_template"])
              }
            }
          : {})
      };
    })
  };
}

export function patchCodexModelMaxContextWindow(
  catalog: CodexModelCatalog,
  modelId: string,
  contextWindow: number,
  options: Omit<NativeCodexFallbackModelOptions, "contextWindow"> = {}
): CodexModelCatalog {
  const window = Math.floor(contextWindow);
  if (!modelId || !Number.isFinite(window) || window <= 0) {
    throw new Error("Custom Codex context catalog requires a model and positive context window.");
  }
  const matched = isNativeOpenAiCodexSlug(modelId) ? findCodexCatalogModel(catalog, modelId) : undefined;
  const selected = matched ?? nativeCodexFallbackModel(modelId, { ...options, contextWindow: window });
  const existingMax = typeof selected["max_context_window"] === "number" && Number.isFinite(selected["max_context_window"])
    ? selected["max_context_window"]
    : 0;
  const model: CodexCatalogModelRecord = {
    ...selected,
    slug: modelId,
    max_context_window: Math.max(existingMax, window)
  };
  return {
    ...catalog,
    models: catalog.models.some((entry) => entry.slug === modelId)
      ? catalog.models.map((entry) => (entry.slug === modelId ? model : entry))
      : [...catalog.models, model]
  };
}

export function buildCodexModelCatalogSpawnArgs(catalogPath: string): readonly string[] {
  if (!isAbsolute(catalogPath)) {
    throw new Error("Codex model catalog path must be absolute.");
  }
  return ["-c", `model_catalog_json=${JSON.stringify(catalogPath)}`];
}

export function needsCustomCodexModelCatalog(input: {
  readonly modelId: string;
  readonly isManagedProvider: boolean;
  readonly contextWindow?: number;
  readonly declareFastMode?: boolean;
  readonly declareUltrafastMode?: boolean;
}): boolean {
  if (input.isManagedProvider || !isNativeOpenAiCodexSlug(input.modelId)) return true;
  if (typeof input.contextWindow === "number" && input.contextWindow > CODEX_DEFAULT_CONTEXT_WINDOW) return true;
  if (input.declareFastMode === true || input.declareUltrafastMode === true) return true;
  return false;
}

export async function prepareCodexCustomContextCatalog(params: {
  readonly codexHome: string;
  readonly modelId: string;
  readonly model?: ProviderModel;
  readonly contextWindow?: number;
  readonly compactionPct?: number;
  readonly declareFastMode?: boolean;
  readonly declareUltrafastMode?: boolean;
  readonly baseCatalog?: CodexModelCatalog;
}): Promise<{ readonly catalogPath: string; readonly extraArgs: readonly string[] }> {
  const codexHome = resolve(params.codexHome);
  if (!isAbsolute(codexHome)) throw new Error("Codex home must be absolute.");
  const loadedBase = params.baseCatalog !== undefined
    ? normalizeNativeCodexCatalog(params.baseCatalog)
    : await readExistingModelsCache(codexHome);
  let base: CodexModelCatalog = loadedBase ?? { models: [] };

  const fallbackOptions: Omit<NativeCodexFallbackModelOptions, "contextWindow"> = {
    ...(params.model?.displayName ? { displayName: params.model.displayName } : {}),
    ...(params.model?.maxOutputTokens ? { maxOutputTokens: params.model.maxOutputTokens } : {}),
    ...(params.model?.thinkingLevels ? { thinkingLevels: params.model.thinkingLevels } : {}),
    ...(params.model?.supportsImages !== undefined ? { supportsImages: params.model.supportsImages } : {})
  };
  const effectiveWindow = validPositiveInt(params.contextWindow) ?? validPositiveInt(params.model?.contextWindow);

  if (!base.models.some((entry) => entry.slug === params.modelId)) {
    const native = isNativeOpenAiCodexSlug(params.modelId) ? findCodexCatalogModel(base, params.modelId) : undefined;
    const entry = native !== undefined
      ? { ...native, slug: params.modelId }
      : nativeCodexFallbackModel(params.modelId, {
          ...fallbackOptions,
          ...(effectiveWindow === undefined ? {} : { contextWindow: effectiveWindow })
        });
    base = { ...base, models: [...base.models, entry] };
  } else if (!isNativeOpenAiCodexSlug(params.modelId)) {
    // Never keep GPT-specific apply_patch_tool_type on third-party models.
    base = {
      ...base,
      models: base.models.map((entry) => {
        if (entry.slug !== params.modelId) return entry;
        const { apply_patch_tool_type: _omit, ...rest } = entry;
        return {
          ...rest,
          ...(typeof rest["base_instructions"] === "string"
            ? { base_instructions: rewriteApplyPatchEditGuidance(rest["base_instructions"]) }
            : {})
        };
      })
    };
  }

  const patched = effectiveWindow === undefined
    ? base
    : patchCodexModelMaxContextWindow(base, params.modelId, effectiveWindow, fallbackOptions);

  const compactionPct = typeof params.compactionPct === "number" && Number.isFinite(params.compactionPct) && params.compactionPct >= 1 && params.compactionPct <= 100
    ? params.compactionPct
    : 90;

  const models = patched.models.map((entry) => {
    if (entry.slug !== params.modelId) return entry;
    const tiers: unknown[] = Array.isArray(entry["service_tiers"]) ? entry["service_tiers"] : [];
    const addedTiers: Array<Record<string, string>> = [];
    if (params.declareFastMode && !tiers.some((tier) => isRecord(tier) && tier["id"] === "priority")) {
      addedTiers.push({ id: "priority", name: "Fast", description: "Fast mode" });
    }
    if (params.declareUltrafastMode && !tiers.some((tier) => isRecord(tier) && tier["id"] === "ultrafast")) {
      addedTiers.push({ id: "ultrafast", name: "Ultrafast", description: "Ultrafast mode" });
    }
    const withTiers: CodexCatalogModelRecord = addedTiers.length > 0
      ? { ...entry, service_tiers: [...tiers, ...addedTiers] }
      : entry;
    if (effectiveWindow === undefined) return withTiers;
    const existingMax = typeof withTiers["max_context_window"] === "number" && Number.isFinite(withTiers["max_context_window"])
      ? withTiers["max_context_window"]
      : 0;
    return {
      ...withTiers,
      context_window: effectiveWindow,
      max_context_window: Math.max(existingMax, effectiveWindow),
      auto_compact_token_limit: Math.max(1, Math.floor(effectiveWindow * (compactionPct / 100)))
    };
  });

  const content = `${JSON.stringify({ ...patched, models })}\n`;
  const catalogPath = await persistCatalog(codexHome, content);
  return {
    catalogPath,
    extraArgs: buildCodexModelCatalogSpawnArgs(catalogPath)
  };
}

async function readExistingModelsCache(codexHome: string): Promise<CodexModelCatalog | undefined> {
  try {
    const raw = await readFile(join(codexHome, "models_cache.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed["models"]) || parsed["models"].length === 0) return undefined;
    const models = parsed["models"].filter(
      (entry): entry is CodexCatalogModelRecord => isRecord(entry) && typeof entry["slug"] === "string" && entry["slug"].length > 0
    );
    if (models.length === 0) return undefined;
    return normalizeNativeCodexCatalog({ ...parsed, models });
  } catch {
    return undefined;
  }
}

async function persistCatalog(codexHome: string, content: string): Promise<string> {
  const directory = join(codexHome, "joko-runtime", "model-catalogs");
  const digest = createHash("sha256").update(content).digest("hex");
  const file = join(directory, `catalog-${digest}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const existing = await readFile(file, "utf8");
    if (existing === content) return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(directory, `.catalog-${digest}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    try {
      const existing = await readFile(file, "utf8");
      if (existing === content) return file;
    } catch { /* Rethrow original error below. */ }
    throw error;
  }
  if ((await stat(file)).isFile()) return file;
  throw new Error("Persisted Codex model catalog is not a regular file.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validPositiveInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

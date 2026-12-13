import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LSP_IDLE_DISPOSE_MS, TypeScriptLspBridge } from "./provider.js";
import { LSP_TOOL_ACTIONS } from "./types.js";
import { TypeScriptWorkspace } from "./workspace.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("TypeScript LSP bridge capabilities", () => {
  it.each(["abort", "deadline"] as const)("keeps a second cold hover alive after the first caller's %s", async retirement => {
    const fixture = await workspaceFixture(), bridge = new TypeScriptLspBridge();
    const firstOwner = new AbortController();
    let releaseIndex!: () => void;
    const scanning = new Promise<void>(resolve => { releaseIndex = resolve; });
    const createWorkspace = TypeScriptWorkspace.create;
    const initialize = vi.spyOn(TypeScriptWorkspace, "create").mockImplementationOnce(async (...input) => {
      await scanning;
      return createWorkspace(...input);
    });
    const request = { action: "hover" as const, workspaceRoot: fixture.root, file: "lib.ts", line: 2, column: 18 };
    const settled = vi.fn();
    const first = bridge.call(request, { signal: firstOwner.signal, timeoutMs: retirement === "deadline" ? 100 : 10_000 })
      .then(result => { settled(result); return result; });
    const second = bridge.call(request, { timeoutMs: 10_000 });
    try {
      expect(initialize).toHaveBeenCalledTimes(1);
      if (retirement === "abort") firstOwner.abort();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: false,
        error: expect.objectContaining({ code: retirement === "abort" ? "ABORTED" : "DEADLINE_EXCEEDED" }) })), { timeout: 3_000 });
      expect(initialize.mock.calls[0]?.[2].signal?.aborted).toBe(false);
      expect(bridge.workspaceCount).toBe(1);

      releaseIndex();
      await expect(second).resolves.toMatchObject({ ok: true, result: { action: "hover",
        items: [expect.objectContaining({ display: expect.stringContaining("greet") })] } });
      expect(initialize).toHaveBeenCalledTimes(1);
    } finally {
      releaseIndex();
      await Promise.allSettled([first, second]);
      initialize.mockRestore();
      bridge.dispose();
    }
  });

  it("retires an unfinished cold index when its last caller cancels", async () => {
    const fixture = await workspaceFixture(), bridge = new TypeScriptLspBridge();
    let releaseIndex!: () => void;
    const scanning = new Promise<void>(resolve => { releaseIndex = resolve; });
    const createWorkspace = TypeScriptWorkspace.create;
    const initialize = vi.spyOn(TypeScriptWorkspace, "create").mockImplementationOnce(async (...input) => {
      await scanning;
      return createWorkspace(...input);
    });
    const controller = new AbortController();
    const request = { action: "hover" as const, workspaceRoot: fixture.root, file: "lib.ts", line: 2, column: 18 };
    const settled = vi.fn();
    const first = bridge.call(request, { signal: controller.signal }).then(result => { settled(result); return result; });
    try {
      controller.abort();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: false,
        error: expect.objectContaining({ code: "ABORTED" }) })), { timeout: 3_000 });
      expect(bridge.workspaceCount).toBe(0);
      expect(initialize.mock.calls[0]?.[2].signal?.aborted).toBe(true);
      releaseIndex();
      await expect(bridge.call(request)).resolves.toMatchObject({ ok: true });
      expect(initialize).toHaveBeenCalledTimes(2);
      expect(bridge.workspaceCount).toBe(1);
    } finally {
      releaseIndex();
      await Promise.allSettled([first, initialize.mock.results[0]?.value]);
      initialize.mockRestore();
      bridge.dispose();
    }
  });

  it.each(["types", "exports"])("resolves installed package %s metadata without exposing dependency locations", async (metadata) => {
    const fixture = await workspaceFixture();
    const packageRoot = join(fixture.root, "node_modules", "example-lib");
    await mkdir(join(packageRoot, "types"), { recursive: true });
    const packageManifest = (file: string) => JSON.stringify({
      name: "example-lib", type: "module",
      ...(metadata === "types" ? { types: file } : { exports: { ".": { types: `./${file}` } } })
    });
    await writeFile(join(fixture.root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(packageRoot, "package.json"), packageManifest("types/count.d.ts"));
    const declaration = "export function getCount(): number;\n";
    await writeFile(join(packageRoot, "types", "count.d.ts"), declaration);
    const main = 'import { getCount } from "example-lib";\nexport const count = getCount();\n';
    await writeFile(join(fixture.root, "main.ts"), main);
    const bridge = new TypeScriptLspBridge();
    const request = { workspaceRoot: fixture.root, file: "main.ts", ...oneBased(main, "getCount()") };
    try {
      expect((await bridge.hover(request)).items[0]?.display).toContain("number");
      expect((await bridge.gotoDefinition(request)).items).toEqual([]);
      const references = await bridge.findReferences({
        workspaceRoot: fixture.root, file: "node_modules/example-lib/types/count.d.ts",
        ...oneBased(declaration, "getCount"), includeDeclaration: true
      });
      expect(references.items.some((item) => item.location.path === "main.ts")).toBe(true);
      expect(references.items.every((item) => !item.location.path.startsWith("node_modules/"))).toBe(true);
      expect((await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "main.ts", query: "getCount" }))
        .items.every((item) => !item.location.path.startsWith("node_modules/"))).toBe(true);

      await writeFile(join(packageRoot, "types", "count.d.ts"), "export function getCount(): string;\n");
      expect((await bridge.hover(request)).items[0]?.display).toContain("string");
      await writeFile(join(packageRoot, "types", "replacement.d.ts"), "export function getCount(): boolean;\n");
      await writeFile(join(packageRoot, "package.json"), packageManifest("types/replacement.d.ts"));
      expect((await bridge.hover(request)).items[0]?.display).toContain("boolean");
    } finally { bridge.dispose(); }
  });

  it.each([true, false])("loads workspace type packages with explicit types configured: %s", async (explicitTypes) => {
    const fixture = await workspaceFixture();
    const packageRoot = join(fixture.root, "node_modules", "@types", "example-env");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ types: "environment.d.ts" }));
    await writeFile(join(packageRoot, "environment.d.ts"), 'declare const toolEnvironment: { label: "configured" };\n');
    await writeFile(join(fixture.root, "tsconfig.json"), JSON.stringify({
      compilerOptions: { ...(explicitTypes ? { types: ["example-env"] } : {}) }, files: ["main.ts"]
    }));
    const main = "export const label = toolEnvironment.label;\n";
    await writeFile(join(fixture.root, "main.ts"), main);
    const bridge = new TypeScriptLspBridge();
    try {
      const result = await bridge.hover({ workspaceRoot: fixture.root, file: "main.ts", ...oneBased(main, "toolEnvironment") });
      expect(result.items[0]?.display).toContain('"configured"');
    } finally { bridge.dispose(); }
  });

  it("uses ignored source for semantic queries while filtering its discovery locations", async () => {
    const fixture = await workspaceFixture();
    await mkdir(join(fixture.root, "generated"));
    await writeFile(join(fixture.root, ".gitignore"), "generated/\n");
    await writeFile(join(fixture.root, "tsconfig.json"), JSON.stringify({ include: ["**/*.ts"] }));
    const declaration = 'export function hiddenValue(): "generated" { return "generated"; }\n';
    await writeFile(join(fixture.root, "generated", "values.ts"), declaration);
    const main = 'import { hiddenValue } from "./generated/values.js";\nexport const value = hiddenValue();\n';
    await writeFile(join(fixture.root, "main.ts"), main);
    const bridge = new TypeScriptLspBridge();
    const request = { workspaceRoot: fixture.root, file: "main.ts", ...oneBased(main, "hiddenValue()") };
    const hidden = { workspaceRoot: fixture.root, file: "generated/values.ts", ...oneBased(declaration, "hiddenValue") };
    try {
      expect((await bridge.hover(request)).items[0]?.display).toContain('"generated"');
      expect((await bridge.hover(hidden)).items[0]?.display).toContain('"generated"');
      const outline = await bridge.outline({ workspaceRoot: fixture.root, file: "generated/values.ts" });
      expect(outline.items).toEqual([expect.objectContaining({
        name: "hiddenValue", location: expect.objectContaining({ path: "generated/values.ts" })
      })]);
      expect((await bridge.gotoDefinition(request)).items).toEqual([]);
      const references = await bridge.findReferences({ ...hidden, includeDeclaration: true });
      expect(references.items.some((item) => item.location.path === "main.ts")).toBe(true);
      expect(references.items.every((item) => !item.location.path.startsWith("generated/"))).toBe(true);
      expect((await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "main.ts", query: "hiddenValue" }))
        .items.every((item) => !item.location.path.startsWith("generated/"))).toBe(true);
    } finally { bridge.dispose(); }
  });

  it.each(["tsconfig.json", "jsconfig.json"])("uses %s for position queries and switches between configured projects", async (configName) => {
    const fixture = await workspaceFixture();
    const extension = configName === "jsconfig.json" ? "js" : "ts";
    const main = 'import { configuredValue } from "@app/value";\nexport function run() { return configuredValue(); }';
    for (const name of ["first", "second"]) {
      await mkdir(join(fixture.root, name, "src"), { recursive: true });
      await writeFile(join(fixture.root, name, configName), JSON.stringify({
        compilerOptions: { allowJs: true, strict: true, module: "ESNext", moduleResolution: "Bundler",
          baseUrl: ".", paths: { "@app/*": ["src/*"] } }, include: [`**/*.${extension}`]
      }));
      await writeFile(join(fixture.root, name, `main.${extension}`), main);
      await writeFile(join(fixture.root, name, "src", `value.${extension}`),
        `export function configuredValue() { return "${name}"; }`);
    }
    const bridge = new TypeScriptLspBridge();
    try {
      for (const name of ["first", "second", "first"]) {
        const request = { workspaceRoot: fixture.root, file: `${name}/main.${extension}`, ...oneBased(main, "configuredValue()") };
        expect((await bridge.hover(request)).items[0]?.display).toContain("string");
        expect((await bridge.gotoDefinition(request)).items.some((item) => item.location.path === `${name}/src/value.${extension}`)).toBe(true);
        const declaration = { workspaceRoot: fixture.root, file: `${name}/src/value.${extension}`, line: 1, column: 17 };
        expect((await bridge.findReferences(declaration)).items.some((item) => item.location.path === `${name}/main.${extension}`)).toBe(true);
        expect((await bridge.incomingCalls(declaration)).items.some((item) => item.from.location.path === `${name}/main.${extension}`)).toBe(true);
      }
    } finally { bridge.dispose(); }
  });

  it("refreshes a cached workspace after additions, renames, deletions and ignore changes", async () => {
    const fixture = await workspaceFixture();
    await writeFile(join(fixture.root, "tsconfig.json"), JSON.stringify({ include: ["**/*.ts"] }));
    const bridge = new TypeScriptLspBridge();
    const symbols = () => bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "main.ts", query: "addedValue" });
    try {
      expect((await symbols()).items).toEqual([]);
      await mkdir(join(fixture.root, "new"));
      await writeFile(join(fixture.root, "new", "added.ts"), "export const addedValue = 1;");
      expect((await symbols()).items.map((item) => item.location.path)).toEqual(["new/added.ts"]);
      expect((await bridge.hover({ workspaceRoot: fixture.root, file: "new/added.ts", line: 1, column: 14 })).items).toHaveLength(1);
      await rename(join(fixture.root, "new", "added.ts"), join(fixture.root, "renamed.ts"));
      expect((await symbols()).items.map((item) => item.location.path)).toEqual(["renamed.ts"]);
      await expect(bridge.outline({ workspaceRoot: fixture.root, file: "new/added.ts" })).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
      await writeFile(join(fixture.root, ".gitignore"), "renamed.ts\n");
      expect((await symbols()).items).toEqual([]);
      await expect(bridge.outline({ workspaceRoot: fixture.root, file: "renamed.ts" }))
        .resolves.toMatchObject({ items: [expect.objectContaining({ name: "addedValue" })] });
      await writeFile(join(fixture.root, ".gitignore"), "");
      expect((await symbols()).items.map((item) => item.location.path)).toEqual(["renamed.ts"]);
      await rm(join(fixture.root, "renamed.ts"));
      expect((await symbols()).items).toEqual([]);
      expect(bridge.workspaceCount).toBe(1);
    } finally { bridge.dispose(); }
  });
  it("filters declaration locations and selects the anchor's configured project for empty and named queries", async () => {
    const fixture = await workspaceFixture();
    for (const name of ["first", "second"]) {
      await mkdir(join(fixture.root, name));
      await writeFile(join(fixture.root, name, "tsconfig.json"), JSON.stringify({ files: ["main.ts", "extra.ts"] }));
      await writeFile(join(fixture.root, name, "main.ts"), `export const ${name}Main = 1;`);
      await writeFile(join(fixture.root, name, "extra.ts"), `export const ${name}Extra = 2;`);
    }
    const bridge = new TypeScriptLspBridge();
    try {
      const position = oneBased(fixture.librarySource, "greet");
      const request = { workspaceRoot: fixture.root, file: "lib.ts", ...position };
      const without = await bridge.findReferences(request);
      const withDeclaration = await bridge.findReferences({ ...request, includeDeclaration: true });
      expect(without.items.some((item) => item.location.path === "lib.ts" && item.location.range.start.line === position.line)).toBe(false);
      expect(withDeclaration.items.some((item) => item.location.path === "lib.ts" && item.location.range.start.line === position.line)).toBe(true);
      const first = await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "first/main.ts" });
      expect(first.items.map((item) => item.name)).toEqual(expect.arrayContaining(["firstMain", "firstExtra"]));
      expect(first.items.every((item) => item.location.path.startsWith("first/"))).toBe(true);
      const second = await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "second/main.ts", query: "" });
      expect(second.items.map((item) => item.name)).toEqual(expect.arrayContaining(["secondMain", "secondExtra"]));
      expect(second.items.every((item) => item.location.path.startsWith("second/"))).toBe(true);
      expect((await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "second/main.ts", query: "first" })).items).toEqual([]);
      await expect(bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "../outside.ts" })).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
    } finally { bridge.dispose(); }
  });
  it("advertises the six stable bridge actions", () => {
    expect(LSP_TOOL_ACTIONS).toEqual([
      "hover",
      "goto_definition",
      "find_references",
      "outline",
      "workspace_symbol",
      "incoming_calls"
    ]);
  });

  it("serves hover, definition, references, outline, workspace symbols, and incoming calls", async () => {
    const fixture = await workspaceFixture();
    const bridge = new TypeScriptLspBridge({ idleDisposeMs: 5_000 });
    try {
      const callPosition = oneBased(fixture.mainSource, "greet");
      const declarationPosition = oneBased(fixture.librarySource, "greet");

      const hover = await bridge.hover({
        workspaceRoot: fixture.root,
        file: "main.ts",
        ...callPosition
      });
      expect(hover.items).toHaveLength(1);
      expect(hover.items[0]?.display).toContain("greet");
      expect(hover.items[0]?.range.start.line).toBe(callPosition.line);

      const definition = await bridge.gotoDefinition({
        workspaceRoot: fixture.root,
        file: "main.ts",
        ...callPosition
      });
      expect(definition.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "greet", location: expect.objectContaining({ path: "lib.ts" }) })
      ]));

      const references = await bridge.findReferences({
        workspaceRoot: fixture.root,
        file: "lib.ts",
        ...declarationPosition
      });
      expect(references.items.some((item) => item.location.path === "main.ts")).toBe(true);

      const outline = await bridge.outline({ workspaceRoot: fixture.root, file: "lib.ts" });
      expect(outline.items.map((item) => item.name)).toEqual(expect.arrayContaining(["User", "greet", "format"]));
      expect(outline.items.every((item) => item.location.path === "lib.ts")).toBe(true);

      const symbols = await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "main.ts", query: "greet" });
      expect(symbols.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "greet", location: expect.objectContaining({ path: "lib.ts" }) })
      ]));

      const incoming = await bridge.incomingCalls({
        workspaceRoot: fixture.root,
        file: "lib.ts",
        ...declarationPosition
      });
      expect(incoming.items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          from: expect.objectContaining({ name: "run", location: expect.objectContaining({ path: "main.ts" }) })
        })
      ]));
      expect(bridge.workspaceCount).toBe(1);
    } finally {
      bridge.dispose();
    }
  });

  it("returns a structured bridge envelope without leaking internal failures", async () => {
    const fixture = await workspaceFixture();
    const bridge = new TypeScriptLspBridge();
    try {
      const response = await bridge.call({
        action: "hover",
        workspaceRoot: fixture.root,
        file: "main.ts",
        line: 0,
        column: 1
      });
      expect(response).toEqual({
        ok: false,
        error: expect.objectContaining({ code: "INVALID_ARGUMENT" })
      });
      expect(JSON.stringify(response)).not.toContain(fixture.root);
    } finally {
      bridge.dispose();
    }
  });

  it("resolves pnpm symlinked dependencies, @types packages, and workspace package links inside the workspace", async context => {
    const fixture = await workspaceFixture();
    const storeLib = join(fixture.root, "node_modules", ".pnpm", "pnpm-lib@1.0.0", "node_modules", "pnpm-lib");
    const storeTypes = join(fixture.root, "node_modules", ".pnpm", "@types+pnpm-env@1.0.0", "node_modules", "@types", "pnpm-env");
    const workspaceLib = join(fixture.root, "packages", "lib");
    const appRoot = join(fixture.root, "packages", "app");
    await mkdir(join(storeLib, "types"), { recursive: true });
    await mkdir(storeTypes, { recursive: true });
    await mkdir(join(workspaceLib, "src"), { recursive: true });
    await mkdir(join(appRoot, "src"), { recursive: true });
    await mkdir(join(fixture.root, "node_modules", "@types"), { recursive: true });
    await mkdir(join(appRoot, "node_modules", "@mono"), { recursive: true });

    await writeFile(join(storeLib, "package.json"), JSON.stringify({ name: "pnpm-lib", type: "module", types: "types/value.d.ts" }));
    const depDecl = 'export function pnpmValue(): "from-pnpm";\n';
    await writeFile(join(storeLib, "types", "value.d.ts"), depDecl);

    await writeFile(join(storeTypes, "package.json"), JSON.stringify({ name: "@types/pnpm-env", types: "index.d.ts" }));
    await writeFile(join(storeTypes, "index.d.ts"), 'declare const pnpmGlobal: { tag: "pnpm-global" };\n');

    await writeFile(join(workspaceLib, "package.json"), JSON.stringify({ name: "@mono/lib", type: "module", types: "src/index.ts" }));
    await writeFile(join(workspaceLib, "src", "index.ts"), 'export function workspaceHelper(): "from-workspace" { return "from-workspace"; }\n');

    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      await symlink(storeLib, join(fixture.root, "node_modules", "pnpm-lib"), linkType);
      await symlink(storeTypes, join(fixture.root, "node_modules", "@types", "pnpm-env"), linkType);
      await symlink(workspaceLib, join(appRoot, "node_modules", "@mono", "lib"), linkType);
    } catch (error) {
      if (process.env["CI"] || !isSymlinkUnavailable(error)) throw error;
      return context.skip("This machine cannot create directory links.");
    }

    await writeFile(join(appRoot, "tsconfig.json"), JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", strict: true },
      include: ["src/**/*.ts"]
    }));
    const appMain = [
      'import { pnpmValue } from "pnpm-lib";',
      'import { workspaceHelper } from "@mono/lib";',
      "export const a = pnpmValue();",
      "export const b = workspaceHelper();",
      "export const c = pnpmGlobal.tag;",
      ""
    ].join("\n");
    await writeFile(join(appRoot, "src", "main.ts"), appMain);

    const bridge = new TypeScriptLspBridge();
    try {
      const pnpmCall = { workspaceRoot: fixture.root, file: "packages/app/src/main.ts", ...oneBased(appMain, "pnpmValue()") };
      expect((await bridge.hover(pnpmCall)).items[0]?.display).toContain('"from-pnpm"');
      expect((await bridge.gotoDefinition(pnpmCall)).items).toEqual([]);

      const refs = await bridge.findReferences({
        workspaceRoot: fixture.root,
        file: "node_modules/pnpm-lib/types/value.d.ts",
        ...oneBased(depDecl, "pnpmValue")
      });
      expect(refs.items.some((item) => item.location.path === "packages/app/src/main.ts")).toBe(true);
      expect(refs.items.every((item) => !item.location.path.startsWith("node_modules/"))).toBe(true);

      const wsCall = { workspaceRoot: fixture.root, file: "packages/app/src/main.ts", ...oneBased(appMain, "workspaceHelper()") };
      expect((await bridge.hover(wsCall)).items[0]?.display).toContain('"from-workspace"');
      expect((await bridge.gotoDefinition(wsCall)).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "workspaceHelper", location: expect.objectContaining({ path: "packages/lib/src/index.ts" }) })
      ]));

      const globalRef = { workspaceRoot: fixture.root, file: "packages/app/src/main.ts", ...oneBased(appMain, "pnpmGlobal") };
      expect((await bridge.hover(globalRef)).items[0]?.display).toContain('"pnpm-global"');
    } finally {
      bridge.dispose();
    }
  });

  it("tolerates non-fatal tsconfig diagnostics, supports pnpm extends, and resolves solution project references", async context => {
    const fixture = await workspaceFixture();
    const baseStore = join(fixture.root, "node_modules", ".pnpm", "@tsconfig+base@1.0.0", "node_modules", "@tsconfig", "base");
    await mkdir(baseStore, { recursive: true });
    await mkdir(join(fixture.root, "node_modules", "@tsconfig"), { recursive: true });
    await mkdir(join(fixture.root, "src"), { recursive: true });
    await writeFile(join(baseStore, "tsconfig.json"), JSON.stringify({
      compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true,
        baseUrl: fixture.root, paths: { "@src/*": ["src/*"] } }
    }));
    try {
      await symlink(baseStore, join(fixture.root, "node_modules", "@tsconfig", "base"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (process.env["CI"] || !isSymlinkUnavailable(error)) throw error;
      return context.skip("This machine cannot create directory links.");
    }

    await writeFile(join(fixture.root, "tsconfig.json"), JSON.stringify({
      files: [],
      references: [{ path: "./tsconfig.app.json" }]
    }));
    await writeFile(join(fixture.root, "tsconfig.app.json"), JSON.stringify({
      // Only the linked base can resolve the query's alias.
      extends: "@tsconfig/base/tsconfig.json",
      compilerOptions: { unknownFutureCompilerOption: true },
      include: ["src/**/*.ts"]
    }));
    await writeFile(join(fixture.root, "src", "helper.ts"), 'export function answer(): "ok" { return "ok"; }\n');
    const entry = 'import { answer } from "@src/helper";\nexport const value = answer();\n';
    await writeFile(join(fixture.root, "src", "entry.ts"), entry);

    const bridge = new TypeScriptLspBridge();
    try {
      const call = { workspaceRoot: fixture.root, file: "src/entry.ts", ...oneBased(entry, "answer()") };
      expect((await bridge.hover(call)).items[0]?.display).toContain('"ok"');
      expect((await bridge.gotoDefinition(call)).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "answer", location: expect.objectContaining({ path: "src/helper.ts" }) })
      ]));
    } finally {
      bridge.dispose();
    }
  });

  it("reuses the warm semantic cache across unchanged queries and updates incrementally on in-place edits", async () => {
    const fixture = await workspaceFixture();
    await writeFile(join(fixture.root, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
    const createWorkspace = TypeScriptWorkspace.create;
    let capturedWorkspace: TypeScriptWorkspace | undefined;
    const spy = vi.spyOn(TypeScriptWorkspace, "create").mockImplementationOnce(async (...input) => {
      const workspace = await createWorkspace(...input);
      capturedWorkspace = workspace;
      return workspace;
    });
    const bridge = new TypeScriptLspBridge();
    const callPos = oneBased(fixture.mainSource, "greet");
    try {
      await bridge.hover({ workspaceRoot: fixture.root, file: "main.ts", ...callPos });
      const versionAfterFirst = capturedWorkspace?.projectVersion;
      expect(versionAfterFirst).toBeDefined();
      expect(capturedWorkspace?.semanticCacheResetCount).toBe(0);

      await bridge.gotoDefinition({ workspaceRoot: fixture.root, file: "main.ts", ...callPos });
      await bridge.outline({ workspaceRoot: fixture.root, file: "lib.ts" });
      expect(capturedWorkspace?.projectVersion).toBe(versionAfterFirst);
      expect(capturedWorkspace?.semanticCacheResetCount).toBe(0);

      // Same-length rapid in-place edit: should incrementally refresh without wiping the semantic cache.
      await writeFile(join(fixture.root, "lib.ts"), fixture.librarySource.replace("): string {", "): number {").replace("return format(user.name);", "return user.name.length; "));
      const updated = await bridge.hover({ workspaceRoot: fixture.root, file: "main.ts", ...callPos });
      expect(updated.items[0]?.display).toContain("number");
      expect(capturedWorkspace?.semanticCacheResetCount).toBe(0);
      expect(capturedWorkspace?.projectVersion).not.toBe(versionAfterFirst);

      // Adding a new file changes workspace structure and refreshes the semantic graph.
      await writeFile(join(fixture.root, "extra.ts"), "export const extraAdded = 42;\n");
      const symbols = await bridge.workspaceSymbol({ workspaceRoot: fixture.root, anchorFile: "main.ts", query: "extraAdded" });
      expect(symbols.items).toEqual([expect.objectContaining({ name: "extraAdded" })]);
      expect(capturedWorkspace?.semanticCacheResetCount).toBe(1);
    } finally {
      spy.mockRestore();
      bridge.dispose();
    }
  });

  it("defaults idle workspace disposal to 10 minutes", async () => {
    expect(DEFAULT_LSP_IDLE_DISPOSE_MS).toBe(10 * 60 * 1000);
    const fixture = await workspaceFixture();
    vi.useFakeTimers();
    const bridge = new TypeScriptLspBridge();
    try {
      await bridge.outline({ workspaceRoot: fixture.root, file: "lib.ts" });
      expect(bridge.workspaceCount).toBe(1);
      vi.advanceTimersByTime(9 * 60 * 1000);
      expect(bridge.workspaceCount).toBe(1);
      vi.advanceTimersByTime(60 * 1000 + 1);
      expect(bridge.workspaceCount).toBe(0);
    } finally {
      bridge.dispose();
      vi.useRealTimers();
    }
  });
});

async function workspaceFixture() {
  const created = await mkdtemp(join(tmpdir(), "joko-lsp-capabilities-"));
  roots.push(created);
  const root = await realpath(created);
  const librarySource = [
    "export interface User { name: string; }",
    "export function greet(user: User): string {",
    "  return format(user.name);",
    "}",
    "export function format(value: string): string {",
    "  return `Hello ${value}`;",
    "}",
    ""
  ].join("\n");
  const mainSource = [
    'import { greet } from "./lib.js";',
    "export function run(): string {",
    '  return greet({ name: "Ada" });',
    "}",
    ""
  ].join("\n");
  await writeFile(join(root, "lib.ts"), librarySource, "utf8");
  await writeFile(join(root, "main.ts"), mainSource, "utf8");
  return { root, librarySource, mainSource };
}

function oneBased(source: string, needle: string): { readonly line: number; readonly column: number } {
  const offset = source.indexOf(needle);
  if (offset < 0) throw new Error("Fixture token was not found.");
  const prefix = source.slice(0, offset);
  const lines = prefix.split("\n");
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function isSymlinkUnavailable(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOTSUP");
}

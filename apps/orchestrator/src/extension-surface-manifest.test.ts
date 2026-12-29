import { describe, expect, it } from "vitest";

import { parseExtensionHostUi, parseExtensionSurfaceManifest, validateExtensionRecommendations } from "./extension-surface-manifest.js";

const entries = ["extensions/review.ts", "extensions/search/index.js"];
const files = [...entries, "ui/review/index.html", "ui/review/app.js", "ui/search.html", "faces/sans.ttf"];

describe("Extension surface manifest", () => {
  it("binds task controls and tool commands only to tools inspected in the same runtime", () => {
    const command = { id: "run", title: "Run", tool: "approved", arguments: { scope: "fixed" } };
    const dynamic = { ...command, position: "composer.header", dynamicItems: true, visible: true };
    const choice = { id: "choose", title: "Choose", tool: "approved", kind: "select", position: "composer.toolbar", options: [{ label: "Only", value: "one" }] };
    const inspect = (hostUi: unknown) => parseExtensionSurfaceManifest({ joko: { extensionSurfaces: {
      schemaVersion: 1, extensions: [{ entry: entries[0], hostUi, runtime: { html: "ui/review/index.html",
        tools: [{ name: "approved", description: "Use a choice", inputSchema: { type: "object" }, readOnly: true }] } }]
    } } }, entries, files);
    const parsed = inspect({ commands: [command], contributions: [dynamic, choice] })[0]!.hostUi!;
    expect(parsed).toMatchObject({ commands: [command], contributions: [dynamic, choice] });
    expect(parseExtensionHostUi(parsed)).toEqual(parsed);
    const remote = { id: "paired", title: "Check", kind: "button", position: "statusbar", tool: "approved", remoteSessions: true };
    const popup = { ...remote, id: "device", position: "statusbar.trailing", tool: undefined, view: "details", presentation: "popover" };
    const status = { ...remote, id: "state", tool: undefined, kind: "status" };
    const slots = { capabilities: ["history"], views: [{ id: "details", title: "Details", html: files[4], scope: "task" }],
      contributions: [remote, popup, status] };
    const approved = inspect(slots)[0]!.hostUi!;
    expect(approved.contributions.filter(item => item.remoteSessions)).toHaveLength(3);
    expect(parseExtensionHostUi(approved)).toEqual(approved);
    const live = inspect({ ...slots, contributions: [remote, popup, status,
      { ...remote, id: "local", remoteSessions: false }].map(item => ({ ...item, liveStatus: true })) })[0]!.hostUi!;
    expect(parseExtensionHostUi(live)).toEqual(live);
    expect(live.contributions.every(item => item.liveStatus)).toBe(true);
    for (const invalid of [{ ...remote, liveStatus: 1 }, { ...dynamic, kind: "button", liveStatus: true },
      { ...status, liveStatus: true, position: "message.menu" }, { ...remote, liveStatus: true, visible: false }])
      expect(() => inspect({ ...slots, contributions: [invalid] })).toThrow();
    expect(() => inspect({ ...slots, capabilities: ["draft"] })).toThrow();
    for (const invalid of [{ ...remote, kind: undefined }, { ...remote, position: "composer.header" }, { ...remote, dynamicItems: true },
      { ...remote, tool: "unknown" }, { ...popup, presentation: undefined }, { ...popup, presentation: "dialog" },
      { ...remote, kind: "select", options: choice.options }, { ...remote, remoteSessions: 1 }])
      expect(() => inspect({ ...slots, contributions: [invalid] })).toThrow();
    const reply = { ...command, position: "message.actions", messageAccess: "transform", icon: "A", iconOnly: true };
    for (const messageAccess of ["read", "append", "transform"]) {
      const current = inspect({ contributions: [{ ...reply, messageAccess }] })[0]!.hostUi!;
      expect(current.contributions[0]).toMatchObject({ ...reply, messageAccess });
      expect(parseExtensionHostUi(current)).toEqual(current);
    }
    for (const patch of [{ arguments: { message: {} } }, { position: "message.selection" }, { tool: "foreign" },
      { match: { roles: ["user", "assistant"] } }, { messageAccess: "write" }, { remoteSessions: true },
      { kind: "select", options: choice.options }, { icon: undefined }, { iconOnly: 1 }])
      expect(() => inspect({ contributions: [{ ...reply, ...patch }] })).toThrow();
    for (const bad of [{ commands: [{ ...command, tool: "unknown" }] }, { commands: [{ ...command, view: "view" }] },
      { commands: [{ ...command, arguments: { dir_deposit: { token: "foreign" } } }] },
      { contributions: [{ ...dynamic, position: "settings.section" }] }, { contributions: [{ ...dynamic, position: "session.menu" }] },
      { contributions: [{ ...dynamic, arguments: { value: "forged" } }] }, { contributions: [{ ...choice, options: [...choice.options, ...choice.options] }] },
      { contributions: [{ ...choice, kind: "status" }] }, { contributions: [{ ...choice, options: [] }] }]) expect(() => inspect(bad)).toThrow();
  });
  it("binds host slots and a separate composer pet to their inspected pages", () => {
    const views = [
      { id: "review", title: "Review", html: files[2], scope: "task" },
      { id: "companion", title: "Companion", html: files[4] }
    ];
    const contribution = { id: "review", title: "Review", position: "composer.header", view: "review", inline: true };
    const command = { id: "open-review", title: "Open review", view: "review", shortcut: "Mod+Shift+Y" };
    const composerPet = { view: "companion", width: 48, height: 48, overhang: 4,
      hitArea: [{ x: 0, y: 0 }, { x: 48, y: 0 }, { x: 48, y: 44 }], menu: [{ id: "wave", title: "Wave" }] };
    const inspect = (hostUi: unknown) => parseExtensionSurfaceManifest({ joko: { extensionSurfaces: {
      schemaVersion: 1, extensions: [{ entry: entries[0], hostUi }]
    } } }, entries, files);
    expect(inspect({ views, contributions: [contribution], composerPet })[0]?.hostUi).toMatchObject({
      views: [views[0], { ...views[1], scope: "global" }], contributions: [contribution], composerPet
    });
    expect(inspect({ views, commands: [command] })[0]?.hostUi?.commands).toEqual([command]);
    const body = { id: "display", title: "Display", position: "message.body", view: "review", match: { roles: ["assistant"] } };
    const snippet = { ...body, position: "message.selection", arguments: { filter: "quote" } };
    expect(inspect({ views, contributions: [snippet] })[0]?.hostUi?.contributions).toEqual([snippet]);
    for (const change of [{ arguments: { selection: "forged" } }, { arguments: { sessionId: "other" } },
      { inline: true }, { view: "missing" }, { kind: "status" }, { match: { roles: ["system"] } },
      { kind: "select", view: undefined, tool: "open", options: [{ label: "Option", value: "one" }] }]) {
      expect(() => inspect({ views, contributions: [{ ...snippet, ...change }] })).toThrow();
    }
    const tool = { ...body, id: "detail", position: "tool.body", match: { tools: ["inspect"], plugins: ["sample"] } };
    const positions = ["workdir.menu", "window.titlebar", "message.actions", "message.menu", "turn.footer"]
      .map((position, index) => ({ id: "slot-" + index, position, title: "Inspect", view: "review" }));
    const contributions = [body, tool, ...positions];
    expect(inspect({ views, contributions, capabilities: ["context"] })[0]?.hostUi).toMatchObject({ contributions, capabilities: ["context"] });
    expect(inspect({ views, contributions, capabilities: ["draft", "context", "visibility"] })[0]?.hostUi?.capabilities)
      .toEqual(["draft", "context", "visibility"]);
    expect(inspect({ views, contributions })[0]?.hostUi?.capabilities).toBeUndefined();
    expect(inspect({ views, contributions, capabilities: ["appearance"] })[0]?.hostUi?.appearance?.fields)
      .toEqual(["uiFont", "codeFont", "bodyFont", "reading", "wallpaper"]);
    expect(inspect({ views, contributions, appearance: { fields: ["codeFont"] } })[0]?.hostUi?.appearance)
      .toEqual({ fields: ["codeFont"] });
    const font = { id: "sans", kind: "font", path: "faces/sans.ttf" };
    const appearance = { fields: ["bodyFont"], resources: [font] };
    expect(inspect({ views, contributions, appearance })[0]?.hostUi?.appearance).toEqual(appearance);
    for (const resources of [[font, font], [{ ...font, id: "a/b" }], [{ ...font, kind: "script" }],
      [{ ...font, path: "../outside" }], [{ ...font, path: "missing.ttf" }], [{ ...font, url: "file:///local" }],
      Array.from({ length: 65 }, (_, i) => ({ ...font, id: String(i) }))]) {
      expect(() => inspect({ views, contributions, appearance: { ...appearance, resources } })).toThrow();
    }
    for (const bad of [
      { views, contributions, appearance: { fields: [] } },
      { views, contributions, appearance: { fields: ["codeFont", "codeFont"] } },
      { views, contributions, appearance: { fields: ["uiFont", "theme"] } },
      { views, contributions, appearance: { fields: ["terminalFont"] } },
      { views, contributions, appearance: { fields: ["uiFont"], css: "*" } },
      { views, contributions, capabilities: ["all"] },
      { views, contributions, capabilities: ["draft", "draft"] },
      { views, contributions, capabilities: [] },
      { views, contributions, capabilities: ["context", "context"] },
      { views, contributions: [{ ...body, match: { roles: ["system"] } }] },
      { views, contributions: [{ ...body, match: { tools: ["read", "read"] } }] },
      { views, contributions: [{ ...body, match: { plugins: [] } }] },
      { views, contributions: [{ ...body, position: "workdir.menu" }] },
      { views, contributions: [{ ...body, tool: "invoke" }] },
      { views, contributions: [{ ...body, position: "message.menu", kind: "select" }] },
      { views: [{ ...views[0], html: "ui/not-inspected.html" }], contributions: [contribution] },
      { views, contributions: [{ ...contribution, view: "another-plugin" }] },
      { views, contributions: [{ ...contribution, view: "companion" }] },
      { views, contributions: [contribution, contribution] },
      { views, contributions: [{ id: "settings", position: "settings.section", title: "Settings", view: "review" }] },
      { views, commands: [{ ...command, view: "other-package" }] },
      { views, commands: [{ ...command, shortcut: "Mod+Ctrl+Y" }] },
      { views, commands: [{ ...command, shortcut: "Shift+Y" }] },
      { views, commands: [command, command] },
      { views, composerPet: { ...composerPet, view: "review" } },
      { views, composerPet: { ...composerPet, hitArea: [{ x: 49, y: 3 }, ...composerPet.hitArea] } }
    ]) expect(() => inspect(bad)).toThrow();
  });

  it("binds MCP App pages to inspected files, declared tools, package roots and approved network hosts", () => {
    const resource = { uri: "ui://review/card", file: "ui/review/index.html", assetRoot: "ui/review",
      csp: { connectDomains: ["https://data.example.com"] }, prefersBorder: false };
    const tools = { review: { resourceUri: resource.uri }, save: { visibility: ["app"] } };
    const inspect = (resources: unknown[], bindings: unknown) => parseExtensionSurfaceManifest({ joko: { extensionSurfaces: {
      schemaVersion: 1, extensions: [{ entry: entries[0], runtime: { html: "ui/search.html", network: { hosts: ["data.example.com"] },
        tools: ["review", "save"].map(name => ({ name, description: name, inputSchema: { type: "object" } })),
        mcpApps: { ui: { resources, tools: bindings } } } }]
    } } }, entries, files);
    expect(inspect([resource], tools)[0]?.runtime?.mcpApps?.ui).toEqual({ resources: [resource], tools });
    const local = { ...resource, localOnly: true, browserFeatures: ["worker", "wasm"] };
    expect(inspect([local], tools)[0]?.runtime?.mcpApps?.ui.resources).toEqual([local]);
    for (const bad of [{ localOnly: null }, { localOnly: "yes" }, { browserFeatures: ["worker", "worker"] },
      { browserFeatures: "worker" }, { browserFeatures: ["wasm", "worker", "wasm"] }, { browserFeatures: ["scripts"] },
      { uri: "file:///review" }, { file: "ui/review/missing.html" }, { assetRoot: "ui/review-old" },
      { assetRoot: "ui/../ui" }, { file: "ui/review/app.js" }, { csp: { connectDomains: ["https://other.example.com"] } }]) {
      expect(() => inspect([{ ...resource, ...bad }], tools)).toThrow();
    }
    expect(() => inspect([resource, resource], tools)).toThrow();
    for (const bad of [{ review: { resourceUri: "ui://other" } }, { ...tools, unknown: {} },
      { ...tools, save: { visibility: ["private"] } }, { review: { ...tools.review, visibility: ["app"] } }]) {
      expect(() => inspect([resource], bad)).toThrow();
    }
  });

  it("inspects a task page independently of the global page and permits its resident runtime without tools", () => {
    const mainView = { html: "ui/review/index.html", title: "Dashboard" };
    const taskView = { html: "ui/search.html", title: "Task evidence" };
    const runtime = { html: "ui/review/index.html", tools: [] };
    const manifest = (task: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1,
      extensions: [{ entry: entries[0], mainView, taskView: task, runtime }] } } });
    expect(parseExtensionSurfaceManifest(manifest(taskView), entries, files)).toEqual([{ entry: entries[0], mainView, taskView, runtime }]);
    for (const invalid of [undefined, { ...taskView, html: "../outside.html" }, { ...taskView, html: "ui/missing.html" },
      { ...taskView, title: "x".repeat(65) }, { ...taskView, url: "https://example.invalid/" }]) {
      expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
    }
  });
  it("requires an explicit native directory choice declaration without granting Node or Library access", () => {
    const manifest = (runtime: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime }] } } });
    const runtime = { html: "ui/review/index.html", tools: [], pick: true };
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const invalid of [false, "true", {}, { path: "/private" }]) expect(() => parseExtensionSurfaceManifest(manifest({ ...runtime, pick: invalid }), entries, files)).toThrow();
    expect(() => parseExtensionSurfaceManifest(manifest({ ...runtime, node: true }), entries, files)).toThrow();
  });
  it("keeps original author settings separate from main-view and runtime authority", () => {
    const manifest = (settings: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], settings }] } } });
    const settings = { html: "ui/review/index.html", mobileHtml: "ui/search.html", title: "Configure", height: 320 };
    const binding = parseExtensionSurfaceManifest(manifest(settings), entries, files)[0]!;
    expect(binding).toEqual({ entry: entries[0], settings });
    expect(binding.mainView).toBeUndefined(); expect(binding.runtime).toBeUndefined();
    for (const invalid of [{ ...settings, html: "../index.html" }, { ...settings, mobileHtml: "ui/not-inspected.html" },
      { ...settings, mobileHtml: "ui/review/app.js" }, { ...settings, height: 159 }, { ...settings, height: 801 },
      { ...settings, network: true }, { ...settings, html: "index.html" }]) {
      expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
    }
  });
  it("validates default placement and explicit multiple instances without granting runtime authority", () => {
    const manifest = (mainView: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], mainView }] } } });
    const mainView = { html: "ui/review/index.html", open: "sidebar", side: "bottom", multiple: true };
    expect(parseExtensionSurfaceManifest(manifest(mainView), entries, files)[0]?.mainView).toEqual(mainView);
    for (const invalid of [{ ...mainView, open: "remote" }, { ...mainView, open: "page" }, { ...mainView, side: "other" }, { ...mainView, multiple: false }]) expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
  });
  it("requires an explicit device sync capability and supports its resident runtime without model tools", () => {
    const manifest = (runtime: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime }] } } });
    const runtime = { html: "ui/review/index.html", tools: [], deviceSync: true };
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const deviceSync of [false, {}, "true"]) expect(() => parseExtensionSurfaceManifest(manifest({ ...runtime, deviceSync }), entries, files)).toThrow();
  });
  it("declares Provider usage independently from task and device management", () => {
    const manifest = (runtime: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime }] } } });
    const runtime = { html: "ui/review/index.html", tools: [], usage: true };
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const usage of [false, {}, "true", { settings: true }]) expect(() => parseExtensionSurfaceManifest(manifest({ ...runtime, usage }), entries, files)).toThrow();
  });
  it("requires an explicit targets declaration together with managed tasks", () => {
    const manifest = (runtime: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime }] } } });
    const runtime = { html: "ui/review/index.html", tools: [], tasks: {}, targets: true };
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const invalid of [{ ...runtime, tasks: undefined }, { ...runtime, targets: false }, { ...runtime, targets: {} }]) {
      expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
    }
  });
  it("admits only the declared turn and task topics, message hooks and memory search", () => {
    const manifest = (subscribe: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{
      entry: entries[0], runtime: { html: "ui/review/index.html", tools: [], subscribe }
    }] } } });
    const subscribe = { topics: ["turn", "session"], hooks: ["will-user-message", "will-assistant-message", "will-search-memory"] };
    expect(parseExtensionSurfaceManifest(manifest(subscribe), entries, files)[0]?.runtime?.subscribe).toEqual(subscribe);
    for (const invalid of [{}, { topics: ["message"] }, { topics: ["turn", "turn"] },
      { hooks: ["will-tool-call"] }, { hooks: "will-user-message" }, { hooks: ["will-user-message"], payload: "all" }]) {
      expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
    }
  });
  it("admits task/text runtimes without tools and treats preferences visibility as presentation only", () => {
    const manifest = (runtime: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime }] } } });
    const runtime = { html: "ui/review/index.html", tools: [], card: {}, tasks: { hidden: true }, text: { oneshot: true }, showTaskPreferences: false };
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const invalid of [{ ...runtime, tasks: { hidden: false } }, { ...runtime, tasks: { hidden: true, allTasks: true } }, { ...runtime, text: { oneshot: false } },
      { ...runtime, showTaskPreferences: "false" }, { html: runtime.html, tools: [], card: {} }]) expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
  });
  it("binds resident tools, cards, mail readers and optional continuation to inspected files", () => {
    const runtime = { html: "ui/review/index.html", tools: [{ name: "read", description: "Read mail", inputSchema: { type: "object" }, readOnly: true }], card: { externalLinks: true }, mail: true,
      mailReader: { tool: "read", hosts: ["mail.example.test"], markRead: true }, agent: true };
    const manifest = (value: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0], runtime: value }] } } });
    expect(parseExtensionSurfaceManifest(manifest(runtime), entries, files)[0]?.runtime).toEqual(runtime);
    for (const invalid of [{ ...runtime, html: "ui/missing.html" }, { ...runtime, tools: [...runtime.tools, ...runtime.tools] },
      { ...runtime, mail: false }, { ...runtime, agent: false }, { ...runtime, mailReader: { tool: "undeclared", hosts: ["mail.example.test"] } },
      { ...runtime, tools: [{ ...runtime.tools[0], inputSchema: { type: "array" } }] }, { ...runtime, privilegedNode: true }]) {
      expect(() => parseExtensionSurfaceManifest(manifest(invalid), entries, files)).toThrow();
    }
    const base = parseExtensionSurfaceManifest(manifest({ html: runtime.html, tools: runtime.tools, card: {} }), entries, files)[0]?.runtime;
    expect(base?.agent).toBeUndefined(); expect(base?.mail).toBeUndefined();
  });
  it("admits a resident event publisher only with inspected HTML and unique bounded declarations", () => {
    const binding = { entry: entries[0], routineEvents: { html: "ui/review/index.html", events: [{ type: "changed", name: "Changed", fields: ["scope"] }] } };
    const manifest = (value: unknown) => ({ joko: { extensionSurfaces: { schemaVersion: 1, extensions: [value] } } });
    expect(parseExtensionSurfaceManifest(manifest(binding), entries, files)).toEqual([binding]);
    for (const routineEvents of [{ ...binding.routineEvents, html: "ui/missing/index.html" },
      { ...binding.routineEvents, events: [binding.routineEvents.events[0], binding.routineEvents.events[0]] },
      { ...binding.routineEvents, events: [{ type: "changed", name: "Changed", fields: ["scope", "scope"] }] }]) {
      expect(() => parseExtensionSurfaceManifest(manifest({ ...binding, routineEvents }), entries, files)).toThrow();
    }
  });
  it("accepts the single strict v1 shape and exact discovered entry", () => {
    expect(parseExtensionSurfaceManifest({
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{
            entry: "extensions/review.ts",
            mainView: { html: "ui/review/index.html", title: "Review", icon: "layout" },
            library: { schemaVersion: 1 }
          }]
        }
      }
    }, entries, files)).toEqual([{
      entry: "extensions/review.ts",
      mainView: { html: "ui/review/index.html", title: "Review", icon: "layout" },
      library: { schemaVersion: 1 }
    }]);
  });

  it("accepts a Library-only declaration bound to a discovered Extension", () => {
    expect(parseExtensionSurfaceManifest({
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{ entry: "extensions/search/index.js", library: { schemaVersion: 1 } }]
        }
      }
    }, entries, files)).toEqual([{
      entry: "extensions/search/index.js",
      library: { schemaVersion: 1 }
    }]);
  });

  it("accepts a recommendation-only binding with exact commands and localized author text", () => {
    expect(parseExtensionSurfaceManifest({
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{
            entry: "extensions/review.ts",
            recommendations: [{
              id: "review-changes",
              label: "Review changes",
              prompt: "Review the current changes.\nCall out risky behavior.",
              command: "review",
              locales: {
                "zh-CN": { label: "审查改动", prompt: "审查当前改动。\n指出有风险的行为。" }
              }
            }]
          }]
        }
      }
    }, entries, files)).toEqual([{
      entry: "extensions/review.ts",
      recommendations: [{
        id: "review-changes",
        label: "Review changes",
        prompt: "Review the current changes.\nCall out risky behavior.",
        command: "review",
        locales: {
          "zh-CN": { label: "审查改动", prompt: "审查当前改动。\n指出有风险的行为。" }
        }
      }]
    }]);
  });

  it("fails an invalid optional recommendation set closed without dropping valid surfaces", () => {
    expect(parseExtensionSurfaceManifest({
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{
            entry: "extensions/review.ts",
            mainView: { html: "ui/review/index.html" },
            recommendations: [{ id: "review", label: "Review", prompt: "Review this", command: "not/a-slug" }]
          }]
        }
      }
    }, entries, files)).toEqual([{
      entry: "extensions/review.ts",
      mainView: { html: "ui/review/index.html" },
      recommendations: []
    }]);
  });

  it("validates bounded exact recommendation sets and preserves an explicit empty withdrawal", () => {
    expect(validateExtensionRecommendations([])).toEqual({ ok: true, items: [] });
    expect(parseExtensionSurfaceManifest({
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{ entry: "extensions/review.ts", recommendations: [] }]
        }
      }
    }, entries, files)).toEqual([{ entry: "extensions/review.ts", recommendations: [] }]);
    for (const invalid of [
      [{ id: "same", label: "One", prompt: "First" }, { id: "same", label: "Two", prompt: "Second" }],
      [{ id: "upper-CASE", label: "Label", prompt: "Prompt" }],
      [{ id: "task", label: "Bad\nlabel", prompt: "Prompt" }],
      [{ id: "task", label: "Label", prompt: "Bad\rprompt" }],
      [{ id: "task", label: "Label", prompt: "Prompt", locales: { fr: { label: "Tâche", prompt: "Faire" } } }],
      [{ id: "task", label: "Label", prompt: "Prompt", extra: true }],
      Array.from({ length: 25 }, (_unused, index) => ({ id: `task-${index}`, label: "Label", prompt: "Prompt" })),
      [{ id: "task", label: "Label", prompt: "x".repeat(8_001) }],
      Array.from({ length: 9 }, (_unused, index) => ({ id: `task-${index}`, label: "Label", prompt: "x".repeat(7_500) }))
    ]) expect(validateExtensionRecommendations(invalid).ok).toBe(false);
  });

  it("treats packages without a Joko declaration as having no surfaces", () => {
    expect(parseExtensionSurfaceManifest({ name: "headless" }, entries, files)).toEqual([]);
  });

  it.each([
    ["unknown schema", { schemaVersion: 2, extensions: [] }],
    ["unknown manifest key", { schemaVersion: 1, extensions: [], legacyViews: [] }],
    ["empty declarations", { schemaVersion: 1, extensions: [] }],
    ["entry alias", { schemaVersion: 1, extensions: [{ entry: "./extensions/review.ts", mainView: { html: "ui/review/index.html" } }] }],
    ["undiscovered entry", { schemaVersion: 1, extensions: [{ entry: "extensions/other.ts", mainView: { html: "ui/review/index.html" } }] }],
    ["escaping HTML", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", mainView: { html: "../index.html" } }] }],
    ["root HTML", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", mainView: { html: "index.html" } }] }],
    ["unknown icon", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", mainView: { html: "ui/review/index.html", icon: "reference-mark" } }] }],
    ["empty capability declaration", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts" }] }],
    ["boolean Library alias", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", library: true }] }],
    ["unknown Library version", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", library: { schemaVersion: 2 } }] }],
    ["unknown Library field", { schemaVersion: 1, extensions: [{ entry: "extensions/review.ts", library: { schemaVersion: 1, legacyPath: true } }] }]
  ])("rejects %s", (_label, extensionSurfaces) => {
    expect(() => parseExtensionSurfaceManifest({ joko: { extensionSurfaces } }, entries, files)).toThrow();
  });

  it("rejects duplicate declarations and non-regular HTML", () => {
    const declaration = { entry: "extensions/review.ts", mainView: { html: "ui/review/index.html" } };
    expect(() => parseExtensionSurfaceManifest({
      joko: { extensionSurfaces: { schemaVersion: 1, extensions: [declaration, declaration] } }
    }, entries, files)).toThrow(/more than once/u);
    expect(() => parseExtensionSurfaceManifest({
      joko: { extensionSurfaces: { schemaVersion: 1, extensions: [declaration] } }
    }, entries, entries)).toThrow(/not an inspected regular/u);
  });
});

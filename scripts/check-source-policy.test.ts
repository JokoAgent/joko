import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkSourcePolicy } from "./check-source-policy.js";

const cleanups: string[] = [];

afterEach(() => {
  for (const root of cleanups.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("source policy boundaries", () => {
  it("allows generated contracts and inert brand assets as Web UI workspace dependencies", () => {
    const root = fixture();
    source(root, "apps/web/src/view.ts", [
      'import type { Snapshot } from "@joko/contracts";',
      'import { DeviceAuthorizationReceiver } from "@joko/connection-transport/device-authorization";',
      'import iconUrl from "@joko/brand-assets/icon-light.svg?url";',
      'export type View = Snapshot;',
      'void iconUrl;'
    ].join("\n"));

    expect(checkSourcePolicy({ workspaceRoot: root })).toEqual([]);
  });

  it("skips an uninstalled dependency link before inspecting its target", () => {
    const root = fixture();
    const dependencies = join(root, "apps", "web", "src", "node_modules");
    mkdirSync(dependencies, { recursive: true });
    symlinkSync(join(root, "absent-package"), join(dependencies, "package"), "junction");
    expect(checkSourcePolicy({ workspaceRoot: root })).toEqual([]);
  });

  it("checks package boundaries in public scripts and client entry modules", () => {
    const root = fixture();
    source(root, "apps/web/public/surface.js", 'import "../../../packages/tool-terminal/src/index.js";');
    source(root, "apps/mobile/index.js", 'import "better-sqlite3";');
    source(root, "apps/desktop/src/surface.richjs", 'void import("@joko/remote-ssh");');
    expect(checkSourcePolicy({ workspaceRoot: root })).toEqual(expect.arrayContaining([
      expect.stringContaining("relative path (found ../../../packages/tool-terminal/src/index.js)"),
      expect.stringContaining("backend dependency better-sqlite3"),
      expect.stringContaining("backend package @joko/remote-ssh")
    ]));
  });

  it("rejects direct Web imports from implementation packages", () => {
    const root = fixture();
    source(root, "apps/web/src/view.ts", 'import { Store } from "@joko/store";\nvoid Store;\n');

    expect(checkSourcePolicy({ workspaceRoot: root })).toEqual([
      expect.stringContaining("Web UI may import only generated contracts or inert brand assets")
    ]);
  });

  it("rejects require(), relative backend escapes, and direct backend imports in mobile and desktop sources", () => {
    const root = fixture();
    source(root, "apps/web/src/escape.ts", 'const store = require("../../packages/store/src/index.js");\nvoid store;\n');
    source(root, "apps/mobile/src/bad.ts", 'import { OperationalStore } from "@joko/store";\nvoid OperationalStore;\n');
    source(root, "apps/desktop/src/bad.ts", 'import { PiAdapter } from "@joko/adapter-pi";\nvoid PiAdapter;\n');

    expect(checkSourcePolicy({ workspaceRoot: root })).toEqual(expect.arrayContaining([
      expect.stringContaining("Web UI must not import backend implementation files via relative path"),
      expect.stringContaining("apps/mobile/src/bad.ts".replaceAll("/", process.platform === "win32" ? "\\" : "/")),
      expect.stringContaining("apps/desktop/src/bad.ts".replaceAll("/", process.platform === "win32" ? "\\" : "/"))
    ]));
  });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "joko-source-policy-"));
  cleanups.push(root);
  return root;
}

function source(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_APPEARANCE_PREFERENCES,
  applyAppearanceTypography,
  clampWindowZoom,
  normalizeAppearancePreferences,
  windowZoomAfterIntent
} from "./appearance-settings.js";

const WEB_SRC_ROOT = fileURLToPath(new URL(".", import.meta.url));

function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (/\.(?:css|ts|tsx)$/u.test(entry.name) && !/\.test\./u.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("appearance preferences", () => {
  it("normalizes untrusted persisted values with the supported bounds and defaults", () => {
    expect(normalizeAppearancePreferences({
      uiFamily: "  Inter  ",
      codeFamily: 42,
      terminalFamily: "  Terminal Mono  ",
      uiSize: 99,
      codeSize: 9.6,
      terminalSize: 18.2,
      windowZoom: 1.26
    })).toEqual({
      typography: {}, chatLayout: "standard", chatWidthPercent: 75,
      uiFamily: "Inter",
      codeFamily: "",
      terminalFamily: "Terminal Mono",
      uiSize: 24,
      codeSize: 10,
      terminalSize: 18,
      windowZoom: 1.3
    });
    expect(normalizeAppearancePreferences(null)).toEqual(DEFAULT_APPEARANCE_PREFERENCES);
    expect(normalizeAppearancePreferences({ chatLayout: "wide", chatWidthPercent: 95 })).toMatchObject({ chatLayout: "wide", chatWidthPercent: 95 });
    expect(normalizeAppearancePreferences({ chatWidthPercent: 56 }).chatWidthPercent).toBe(75);
    expect(clampWindowZoom(Number.NaN)).toBe(1);
    expect(windowZoomAfterIntent(1.2, "increase")).toBe(1.3);
    expect(windowZoomAfterIntent(0.5, "decrease")).toBe(0.5);
    expect(windowZoomAfterIntent(2.4, "reset")).toBe(1);
  });

  it("updates both root and detached-document body targets and removes empty overrides", () => {
    const setProperty = vi.fn();
    const removeProperty = vi.fn();
    const target = { style: { setProperty, removeProperty } } as unknown as Pick<HTMLElement, "style">;
    applyAppearanceTypography(DEFAULT_APPEARANCE_PREFERENCES, [target, target]);
    expect(setProperty).toHaveBeenCalledWith("--app-ui-font-size", "14px");
    expect(setProperty).toHaveBeenCalledWith("--app-code-font-size", "14px");
    expect(removeProperty).toHaveBeenCalledWith("--app-font-ui");
    expect(removeProperty).toHaveBeenCalledWith("--app-font-code");
    expect(removeProperty).toHaveBeenCalledWith("--app-font-terminal");
    expect(removeProperty).toHaveBeenCalledWith("--app-terminal-font-size");
  });

  it("keeps all shipped web stylesheets free of undefined custom properties and raw non-token radii", () => {
    const sourceFiles = collectSourceFiles(WEB_SRC_ROOT);
    const definedProperties = new Set<string>();
    for (const filePath of sourceFiles) {
      const content = readFileSync(filePath, "utf8");
      for (const match of content.matchAll(/['"]?(--[a-zA-Z0-9_-]+)['"]?\s*:/gu)) {
        definedProperties.add(match[1]!);
      }
      for (const match of content.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9_-]+)['"]/gu)) {
        definedProperties.add(match[1]!);
      }
    }

    const undefinedUsages: string[] = [];
    const rawRadii: string[] = [];
    const allowedRadiusToken = /^(?:0(?:px)?(?:\s+(?:0(?:px)?|var\(--radius[a-z-]*\)))*|var\(--radius[a-z-]*\)(?:\s+(?:0(?:px)?|var\(--radius[a-z-]*\)))*|var\(--rich-borderRadius,\s*var\(--radius\)\)|inherit|initial|unset)(?:\s*!important)?$/u;

    for (const filePath of sourceFiles.filter((candidate) => candidate.endsWith(".css"))) {
      const relPath = relative(WEB_SRC_ROOT, filePath).replaceAll("\\", "/");
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/gu)) {
          const property = match[1]!;
          if (!definedProperties.has(property)) {
            undefinedUsages.push(`${relPath}:${index + 1} (${property})`);
          }
        }
        for (const match of line.matchAll(/border(?:-[a-z]+)*-radius:\s*([^;}]+)/gu)) {
          const value = match[1]!.trim();
          if (!allowedRadiusToken.test(value)) {
            rawRadii.push(`${relPath}:${index + 1} (${value})`);
          }
        }
      });
    }

    expect(undefinedUsages).toEqual([]);
    expect(rawRadii).toEqual([]);

    const rootCss = readFileSync(join(WEB_SRC_ROOT, "styles.css"), "utf8").replaceAll("\r\n", "\n");
    expect(rootCss).toContain(':root[data-desktop-platform="darwin"] .inspector__header { height: 46px; min-height: 46px; align-items: end; }');
    expect(rootCss).toContain(':root[data-desktop-platform="darwin"] .inspector-tabs__sortable { align-items: end; }');
    expect(rootCss).toContain(".inspector__header { height: 36px; min-height: 36px; display: flex; align-items: end; gap: 2px; border-bottom: 0; box-shadow: inset 0 -1px 0 var(--line);");
    expect(rootCss).toContain(".startup-update-overlay__spinner, .startup-update-overlay__spinner::before { animation: none !important; }");
    expect(rootCss).toContain("@media (prefers-reduced-motion: reduce) {\n  .model-picker { animation: none; background: var(--surface-raised); }");
    expect(rootCss).toContain(".app.has-navigation.has-inspector:not(:has(.inspector-dock-layout)) { grid-template-columns: var(--sidebar-width) minmax(0, 1fr) var(--inspector-width); }");
  });

  it("applies task control hover feedback only on hover-capable devices", () => {
    const styles = readFileSync(join(WEB_SRC_ROOT, "styles.css"), "utf8");
    const hoverMedia = /@media\s*\(any-hover:\s*hover\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/gu;
    const otherRules = styles.replace(hoverMedia, "");
    for (const control of [".message-user__collapse-toggle", ".error-tail-banner__dismiss", ".pinned-plan-pill", ".context-capacity-ring--button"]) {
      expect(styles).toContain(`${control}:hover { opacity:`);
      expect(otherRules).not.toContain(`${control}:hover`);
    }
  });
});

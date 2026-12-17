// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { activateVimHint, collectVimHints, vimHintLabels, vimNavigationAction } from "./vim-navigation.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function keyFor(element: HTMLElement, key: string, modifiers: KeyboardEventInit = {}) {
  let action: ReturnType<typeof vimNavigationAction>;
  element.addEventListener("keydown", event => { action = vimNavigationAction(event); }, { once: true });
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...modifiers }));
  return action;
}

describe("Vim navigation ownership", () => {
  it("keeps ordinary fields, input composition, terminals, and embedded code editors in control", () => {
    document.body.innerHTML = `
      <button id="task">Task</button><input id="search">
      <div class="xterm"><textarea id="terminal"></textarea></div>
      <div class="cm-editor"><div id="code" tabindex="0"></div></div>
      <div data-vim-mode="normal"><div id="composer" contenteditable="true" tabindex="0"></div></div>`;
    const task = document.getElementById("task")!;
    const search = document.getElementById("search")!;
    const terminal = document.getElementById("terminal")!;
    const code = document.getElementById("code")!;
    const composer = document.getElementById("composer")!;
    for (const field of [search, terminal, code]) {
      field.focus();
      expect(keyFor(field, "f")).toBeUndefined();
      expect(keyFor(field, "j")).toBeUndefined();
      expect(keyFor(field, "d", { ctrlKey: true })).toBeUndefined();
    }
    composer.focus();
    expect(keyFor(composer, "f", { isComposing: true })).toBeUndefined();
    expect(keyFor(composer, "j")).toBeUndefined();
    expect(keyFor(composer, "f")).toBe("hints");
    task.focus();
    expect(keyFor(task, "j")).toBe("down");
    expect(keyFor(task, "d", { ctrlKey: true })).toBe("half-down");
    expect(keyFor(task, "J", { altKey: true, code: "KeyJ" })).toBe("sidebar-down");
  });

  it("limits hints to the open dialog and rechecks the exact control before activation", () => {
    document.body.innerHTML = `
      <button id="background">Background</button>
      <section role="dialog" aria-label="Current question">
        <button id="current">Current choice</button><button disabled>Unavailable choice</button>
      </section>`;
    for (const element of document.querySelectorAll<HTMLElement>("button, section")) {
      vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 140, 50));
    }
    const current = document.querySelector<HTMLButtonElement>("#current")!;
    const click = vi.fn();
    current.addEventListener("click", click);
    const hints = collectVimHints(document);
    expect(hints.map(hint => hint.element)).toEqual([current]);
    activateVimHint(hints[0]!.element);
    current.disabled = true;
    activateVimHint(hints[0]!.element);
    current.remove();
    activateVimHint(hints[0]!.element);
    expect(click).toHaveBeenCalledOnce();
  });

  it("allocates unique labels with no label a prefix of another", () => {
    const labels = vimHintLabels(43);
    expect(new Set(labels).size).toBe(43);
    expect(labels.some(label => labels.some(other => other !== label && other.startsWith(label)))).toBe(false);
  });
});

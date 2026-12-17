import { closeHistory, redo, undo } from "@tiptap/pm/history";
import { Fragment, type Node } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { skipComposerListNormalization } from "./composer-list-normalization.js";
import { scrollVimPage } from "../vim-navigation.js";

export type ComposerVimMode = "insert" | "normal";
type Operator = "d" | "y" | "c";
type Unit = { readonly from: number; readonly to: number; readonly kind: "space" | "word" | "punctuation" | "single" };
interface Line {
  readonly start: number;
  readonly end: number;
  readonly block: number;
  readonly blockEnd: number;
  readonly units: readonly Unit[];
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const arrows: Readonly<Record<string, string>> = { ArrowLeft: "h", ArrowRight: "l", ArrowDown: "j", ArrowUp: "k" };
const wordMotions = /^[wbeWBE]$/u;
const isOperator = (key: string): key is Operator => key === "d" || key === "y" || key === "c";

function logicalLines(doc: Node): readonly Line[] {
  const lines: Line[] = [];
  doc.descendants((node, block) => {
    if (!node.isTextblock) return true;
    const blockEnd = block + node.nodeSize;
    let start = block + 1;
    let units: Unit[] = [];
    node.forEach((child, offset) => {
      const from = block + 1 + offset;
      if (child.type.name === "hardBreak") {
        lines.push({ start, end: from, block, blockEnd, units });
        start = from + child.nodeSize;
        units = [];
      } else if (child.text !== undefined) {
        for (const { index, segment } of graphemes.segment(child.text)) {
          let kind: Unit["kind"] = "punctuation";
          if (/^\s/u.test(segment)) kind = "space";
          else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(segment)) kind = "single";
          else if (/^[\p{L}\p{N}_]/u.test(segment)) kind = "word";
          units.push({ from: from + index, to: from + index + segment.length, kind });
        }
      } else {
        units.push({ from, to: from + child.nodeSize, kind: "single" });
      }
    });
    lines.push({ start, end: blockEnd - 1, block, blockEnd, units });
    return false;
  });
  return lines;
}

function locate(lines: readonly Line[], pos: number): { readonly row: number; readonly column: number } {
  const row = Math.max(0, lines.findLastIndex(line => line.start <= pos));
  const units = lines[row]?.units ?? [];
  const next = units.findIndex(unit => unit.to > pos);
  return { row, column: next < 0 ? units.length : next };
}

function normalPosition(line: Line, column: number): number {
  return line.units[Math.max(0, Math.min(column, line.units.length - 1))]?.from ?? line.start;
}

function placeCursor(tr: Transaction, pos: number, mode: ComposerVimMode): Transaction {
  const lines = logicalLines(tr.doc);
  const { row, column } = locate(lines, pos);
  const line = lines[row];
  if (!line) return tr;
  const target = mode === "normal" ? normalPosition(line, column) : Math.max(line.start, Math.min(pos, line.end));
  return tr.setSelection(TextSelection.create(tr.doc, target)).scrollIntoView();
}

function firstNonBlank(line: Line): number {
  return line.units.find(unit => unit.kind !== "space")?.from ?? line.start;
}

function wordDestination(lines: readonly Line[], pos: number, key: string, count: number): Unit | undefined {
  const units = lines.flatMap(line => line.units.map(unit => ({ unit, line })));
  const bigWord = key === key.toUpperCase();
  const direction = key.toLowerCase();
  const space = (index: number) => units[index]?.unit.kind === "space";
  const sameWord = (left: number, right: number) => {
    const a = units[left];
    const b = units[right];
    return a !== undefined && b !== undefined && a.line === b.line && !space(left) && !space(right)
      && (bigWord || a.unit.kind !== "single" && a.unit.kind === b.unit.kind);
  };
  let index = units.findIndex(({ unit }) => unit.from >= pos);
  if (index < 0) index = units.length;
  const atUnit = units[index]?.unit.from === pos;
  for (let step = 0; step < count; step += 1) {
    if (direction === "b") {
      index -= 1;
      while (index > 0 && space(index)) index -= 1;
      while (sameWord(index, index - 1)) index -= 1;
      if (index <= 0) return units[0]?.unit;
    } else if (direction === "w") {
      if (step > 0 || atUnit) {
        while (sameWord(index, index + 1)) index += 1;
        if (!space(index)) index += 1;
      }
      while (space(index)) index += 1;
      if (index >= units.length) return undefined;
    } else {
      if (step > 0 || atUnit) index += 1;
      while (space(index)) index += 1;
      while (sameWord(index, index + 1)) index += 1;
      if (index >= units.length) return undefined;
    }
  }
  return units[index]?.unit;
}

function inlineRange(doc: Node, lines: readonly Line[], from: number, to: number): readonly Node[][] {
  return lines.filter(line => line.end >= from && line.start <= to).map(line => {
    const start = Math.max(line.start, from);
    const end = Math.min(line.end, to);
    const content = doc.resolve(line.start).parent.content.cut(start - line.block - 1, end - line.block - 1);
    const nodes: Node[] = [];
    content.forEach(node => nodes.push(node));
    return nodes;
  });
}

export class ComposerVim {
  mode: ComposerVimMode = "insert";
  #operator: Operator | undefined;
  #prefix = false;
  #count = "";
  #motionCount = "";
  #preferredColumn: number | undefined;
  #yank: { readonly lines: readonly Node[][]; readonly linewise: boolean } | undefined;

  get pending(): string { return this.#count + (this.#operator ?? "") + this.#motionCount + (this.#prefix ? "g" : ""); }

  cancel(): void {
    this.#operator = undefined;
    this.#prefix = false;
    this.#count = this.#motionCount = "";
    this.#preferredColumn = undefined;
  }

  reset(clearYank = false): void {
    this.mode = "insert";
    this.cancel();
    if (clearYank) this.#yank = undefined;
  }

  handle(view: EditorView, event: KeyboardEvent): boolean {
    if (view.composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return false;
    const key = arrows[event.key] ?? event.key;
    const modified = event.altKey || event.ctrlKey || event.metaKey;
    if (this.mode === "insert" && (key !== "Escape" || modified || event.shiftKey || event.repeat)) return false;
    if (this.mode === "normal") {
      if (key === "Enter" || key === "Tab") { this.cancel(); return false; }
      if (key === "Escape" && !modified) {
        const pending = this.pending !== "";
        this.cancel();
        return pending;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && key === "r") {
        this.cancel();
        this.#history(view, redo);
        return true;
      }
      if (modified || ["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(key)) return false;
    }

    const { state } = view;
    const lines = logicalLines(state.doc);
    const { row, column } = locate(lines, state.selection.head);
    const line = lines[row];
    if (!line) return false;
    if (this.mode === "insert") {
      this.mode = "normal";
      view.dispatch(placeCursor(closeHistory(state.tr), normalPosition(line, column - 1), "normal"));
      return true;
    }

    const inputCount = this.#operator ? this.#motionCount : this.#count;
    if (!this.#prefix && (/^[1-9]$/u.test(key) || key === "0" && inputCount !== "")) {
      if (this.#operator) this.#motionCount = (inputCount + key).slice(0, 3);
      else this.#count = (inputCount + key).slice(0, 3);
      return true;
    }
    if (!this.#prefix && key === "g") { this.#prefix = true; return true; }
    if (!this.#prefix && !this.#operator && isOperator(key)) { this.#operator = key; return true; }

    const operator = this.#operator;
    const motion = this.#prefix ? key === "g" ? "gg" : "" : key;
    const explicitCount = this.#count !== "" || this.#motionCount !== "";
    const count = (Number(this.#count) || 1) * (Number(this.#motionCount) || 1);
    const preferredColumn = this.#preferredColumn ?? column;
    this.cancel();
    const caret = normalPosition(line, column);

    if (motion === "j" || motion === "k" || motion === "gg" || motion === "G" || operator && motion === operator) {
      let next = row;
      if (motion === "j" || motion === "k") {
        next = row + (motion === "j" ? count : -count);
      } else if (motion === "gg" || motion === "G") {
        next = explicitCount || motion === "gg" ? count - 1 : lines.length - 1;
      } else {
        next = row + count - 1;
      }
      next = Math.max(0, Math.min(next, lines.length - 1));
      if (operator) {
        this.#lineOperator(view, lines, operator, Math.min(row, next), Math.max(row, next));
      } else if ((key === "j" || key === "k") && next === row) {
        scrollVimPage(key === "j" ? "down" : "up", view.dom);
      } else {
        const vertical = motion === "j" || motion === "k";
        if (vertical) this.#preferredColumn = preferredColumn;
        const target = lines[next]!;
        view.dispatch(placeCursor(state.tr, vertical ? normalPosition(target, preferredColumn) : firstNonBlank(target), "normal"));
      }
      return true;
    }

    let destination: number | undefined;
    if (motion === "0") destination = line.start;
    if (motion === "^") destination = firstNonBlank(line);
    if (motion === "$") destination = lines[Math.min(row + count - 1, lines.length - 1)]!.end;
    if (motion === "h") destination = normalPosition(line, column - count);
    if (motion === "l") destination = line.units[column + count]?.from ?? line.end;
    if (wordMotions.test(motion)) {
      const changeWord = operator === "c" && (motion === "w" || motion === "W") && line.units[column]?.kind !== "space";
      const wordKey = changeWord ? (motion === "W" ? "E" : "e") : motion;
      const unit = changeWord && count === 1 && !sameNextWordUnit(line, column, motion === "W")
        ? line.units[column] : wordDestination(lines, caret, wordKey, count);
      destination = (operator && /^[eE]$/u.test(wordKey) ? unit?.to : unit?.from) ?? lines.at(-1)!.end;
    }
    if (destination !== undefined) {
      if (operator) this.#rangeOperator(view, lines, operator, caret, destination);
      else view.dispatch(placeCursor(state.tr, destination, "normal"));
      return true;
    }
    if (operator) return true;

    switch (motion) {
      case "i": case "a": case "I": case "A": case "o": case "O": {
        let pos = caret;
        let tr = closeHistory(state.tr);
        if (motion === "a") pos = line.units[column]?.to ?? line.end;
        if (motion === "I") pos = firstNonBlank(line);
        if (motion === "A") pos = line.end;
        if (motion === "o" || motion === "O") {
          pos = motion === "o" ? line.end : line.start;
          tr = tr.insert(pos, state.schema.nodes["hardBreak"]!.create());
          if (motion === "o") pos += 1;
        }
        this.mode = "insert";
        view.dispatch(placeCursor(skipComposerListNormalization(tr), pos, "insert"));
        return true;
      }
      case "x": case "s": case "Delete": {
        const end = line.units[column + count - 1]?.to ?? line.end;
        this.#rangeOperator(view, lines, motion === "s" ? "c" : "d", caret, end);
        return true;
      }
      case "X": case "Backspace":
        this.#rangeOperator(view, lines, "d", normalPosition(line, column - count), caret);
        return true;
      case "D": case "C":
        this.#rangeOperator(view, lines, motion === "D" ? "d" : "c", caret, line.end);
        return true;
      case "Y": case "S":
        this.#lineOperator(view, lines, motion === "Y" ? "y" : "c", row, Math.min(row + count - 1, lines.length - 1));
        return true;
      case "p": case "P":
        this.#paste(view, line, column, motion === "P", count);
        return true;
      case "u":
        this.#history(view, undo);
        return true;
      default:
        return event.key.length === 1 || motion === "";
    }
  }

  #capture(view: EditorView, lines: readonly Line[], from: number, to: number, linewise: boolean): void {
    const picked = inlineRange(view.state.doc, lines, from, to);
    this.#yank = { lines: picked, linewise };
    const text = picked.map(line => line.map(node => node.text ?? node.attrs["serialized"] ?? node.attrs["text"] ?? "").join("")).join("\n");
    const clipboard = view.dom.ownerDocument.defaultView?.navigator.clipboard;
    if (text && clipboard) void clipboard.writeText(text).catch(() => undefined);
  }

  #rangeOperator(view: EditorView, lines: readonly Line[], operator: Operator, left: number, right: number): void {
    const from = Math.min(left, right);
    const to = Math.max(left, right);
    if (from !== to) this.#capture(view, lines, from, to, false);
    if (operator !== "y") this.#replace(view, operator, from, to);
  }

  #lineOperator(view: EditorView, lines: readonly Line[], operator: Operator, first: number, last: number): void {
    const begin = lines[first]!;
    const end = lines[last]!;
    this.#capture(view, lines.slice(first, last + 1), begin.start, end.end, true);
    if (operator === "y") return;
    let from = begin.start;
    let to = end.end;
    if (operator === "d") {
      const before = lines[first - 1];
      if (end.end < end.blockEnd - 1) to += 1;
      else if (before?.block === begin.block) from = before.end;
      else if (first > 0 || last < lines.length - 1) {
        from = begin.block;
        to = end.blockEnd;
      }
    }
    this.#replace(view, operator, from, to, operator === "d" ? first : undefined);
  }

  #replace(view: EditorView, operator: "d" | "c", from: number, to: number, originalRow?: number): void {
    if (operator === "c") this.mode = "insert";
    const tr = skipComposerListNormalization(closeHistory(view.state.tr).delete(from, to));
    let position = tr.mapping.map(from);
    if (originalRow !== undefined) {
      const remaining = logicalLines(tr.doc);
      const next = remaining[Math.min(originalRow, remaining.length - 1)];
      if (next) position = firstNonBlank(next);
    }
    view.dispatch(placeCursor(tr, position, this.mode));
  }

  #paste(view: EditorView, line: Line, column: number, before: boolean, count: number): void {
    if (!this.#yank) return;
    const { lines, linewise } = this.#yank;
    const { state } = view;
    const paragraphBreak = state.schema.nodes["hardBreak"]!.create();
    const content = lines.flatMap((nodes, index) => index > 0 ? [paragraphBreak, ...nodes] : nodes);
    if (!linewise && content.length === 0) return;
    const nodes = Array.from({ length: Math.min(count, 100) }, (_, index) =>
      linewise && index > 0 ? [paragraphBreak, ...content] : content).flat();
    let pos = before ? normalPosition(line, column) : line.units[column]?.to ?? line.end;
    let target: number;
    if (linewise) {
      pos = before ? line.start : line.end;
      if (before) nodes.push(paragraphBreak);
      else nodes.unshift(paragraphBreak);
      target = before ? pos : pos + 1;
    } else {
      target = pos + nodes.reduce((length, node) => length + node.nodeSize, 0) - 1;
    }
    const tr = closeHistory(state.tr).insert(pos, Fragment.fromArray(nodes));
    view.dispatch(placeCursor(skipComposerListNormalization(tr), target, "normal"));
  }

  #history(view: EditorView, command: typeof undo): void {
    command(view.state, tr => view.dispatch(placeCursor(tr, tr.selection.head, "normal")));
  }
}

function sameNextWordUnit(line: Line, column: number, bigWord: boolean): boolean {
  const current = line.units[column];
  const next = line.units[column + 1];
  return current !== undefined && next !== undefined && next.kind !== "space"
    && (bigWord || current.kind !== "single" && current.kind === next.kind);
}

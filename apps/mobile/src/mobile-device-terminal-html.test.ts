import { afterEach, expect, it } from "vitest";
import runtime from "./device-terminal-runtime.terminaljs";
import { deviceTerminalHtml } from "./mobile-device-terminal-html";

interface Cell {
  getChars(): string;
  isBold(): number;
  isDim(): number;
  isUnderline(): number;
  getFgColor(): number;
}
interface Emulator {
  buffer: { active: { cursorX: number; getLine(index: number): { translateToString(trim: boolean): string; getCell(col: number): Cell } } };
  reset(): void;
  dispose(): void;
  write(data: string, done: () => void): void;
}

// Exercise the exact pinned emulator delivered by Metro, without the WebView's
// canvas renderer. The same frames can be split after any escape or character.
const html = deviceTerminalHtml(runtime, "11111111-2222-3333-4444-555555555555", false);
const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/u)![1];
const { Terminal } = new Function("globalThis", script + "\nreturn globalThis.jokoDeviceTerminalRuntime;")({}) as {
  Terminal: new (options: { cols: number; rows: number; disableStdin: boolean }) => Emulator;
};
let terminal: Emulator;
afterEach(() => terminal?.dispose());

function open(cols = 80) {
  terminal = new Terminal({ cols, rows: 8, disableStdin: true });
  const row = (index = 0) => terminal.buffer.active.getLine(index);
  return {
    write: (data: string) => new Promise<void>(resolve => terminal.write(data, resolve)),
    line: (index = 0) => row(index).translateToString(true),
    cell: (col: number) => row().getCell(col)
  };
}

it("preserves combining characters across frames, overwrites and wide cells", async () => {
  const view = open();
  await view.write("cafe");
  await view.write("\u0301");
  expect(view.line()).toBe("cafe\u0301");
  expect(terminal.buffer.active.cursorX).toBe(4);
  await view.write("\b \b!");
  expect(view.line()).toBe("caf!");
  terminal.reset();
  await view.write("한".normalize("NFD") + " ");
  expect(terminal.buffer.active.cursorX).toBe(3);
  await view.write("\x1b[3GX");
  expect(view.line()).toBe("한".normalize("NFD") + "X");
  terminal.reset();
  await view.write("⚠\ufe0f ok\x1b[3GOK");
  expect(view.line()).toBe("⚠\ufe0f OK");
});

it("drops orphan marks and bounds a single displayed cell across arbitrary frame boundaries", async () => {
  const view = open();
  await view.write("\u0301keep\r\nx" + "\u0301".repeat(12));
  await view.write("\u0301".repeat(24_000));
  await view.write("\u0301".repeat(24_000));
  await view.write("!");
  expect(view.line()).toBe("keep");
  expect(view.line(1)).toBe("x" + "\u0301".repeat(31) + "!");
  terminal.reset();
  await view.write("\u0301ready");
  expect(view.line()).toBe("ready");
});

it("keeps private key reporting out of text styles and preserves ordinary and colon SGR", async () => {
  const view = open();
  await view.write("\x1b[?2004h\x1b[>4;1m\x1b=$ \x1b[>4;2mls");
  expect(view.line()).toBe("$ ls");
  expect(view.cell(0).isBold()).toBe(0);
  expect(view.cell(2).isDim()).toBe(0);
  expect(view.cell(2).isUnderline()).toBe(0);
  await view.write("\x1b[1;32m\x1b[>4;0m\x1b[?4mok\x1b[ma\x1b[4:3mb");
  expect(view.cell(4).isBold()).toBeTruthy();
  expect(view.cell(4).getFgColor()).toBe(2);
  expect(view.cell(6).isBold()).toBe(0);
  expect(view.cell(7).isUnderline()).toBeTruthy();
});

it("hides private control strings split across frames and retires an unfinished string on reset", async () => {
  const view = open();
  for (const sequence of ["\x1bP+q696e\x1b\\", "\x1b]0;title\x07", "\x1b]0;title\x1b\\", "\x1bXnote\x1b\\",
    "\x1b^note\x1b\\", "\x1b_Ga=q;AAAA\x1b\\", "\x1bPq\x07payload\x1b\\", "\x1bPstop\x18", "\x1b]0;stop\x1a"]) {
    for (let cut = 0; cut <= sequence.length; cut++) {
      terminal.reset();
      await view.write("a" + sequence.slice(0, cut));
      await view.write(sequence.slice(cut) + "b");
      expect(view.line()).toBe("ab");
    }
  }
  terminal.reset();
  await view.write("see \x1b]8;;https://example.test/" + "x".repeat(500));
  await view.write("\x1b\\docs\x1b]8;;\x1b\\ now");
  expect(view.line()).toBe("see docs now");
  terminal.reset();
  await view.write("\x1b]0;title\x1b[31mred");
  expect(view.cell(0).getFgColor()).toBe(1);
  await view.write("\x1b]0;title");
  terminal.reset();
  await view.write("ready");
  expect(view.line()).toBe("ready");
});

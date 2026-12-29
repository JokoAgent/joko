import { execFile } from "node:child_process";
import { expect, it, vi } from "vitest";
import { readTerminalDuringSend } from "./android-terminal-reader.js";

const attached = "INSTRUMENTATION_STATUS: terminalAttached=true\r\n";

it("taps once on a live, split terminal reader status and preserves the exact report", async () => {
  const report = "INSTRUMENTATION_RESULT: row=Original PTY reply abc123def0\nINSTRUMENTATION_CODE: -1\n";
  let release!: () => void;
  const tap = vi.fn(async () => release());
  const result = await readTerminalDuringSend(output => new Promise<Buffer>((resolve, reject) => {
    // The reader process cannot finish until the driver reacts to its live stdout.
    const child = execFile(process.execPath, ["-e", String.raw`process.stdout.write(process.argv[1]);
      process.stdin.once("end", () => process.stdout.write(process.argv[2])); process.stdin.resume();`, attached + attached, report],
    { timeout: 5000, encoding: "buffer", windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
    release = () => child.stdin!.end();
    child.stdout!.on("data", (chunk: Buffer) => {
      for (const byte of chunk) output(Buffer.of(byte));
    });
  }), tap);
  expect(result).toBe(attached + attached + report);
  expect(tap).toHaveBeenCalledOnce();
});

it.each(["", "INSTRUMENTATION_RESULT: terminalAttached=true\n", "quoted " + attached, attached.trimEnd()])(
  "never taps on an absent, quoted or truncated attachment status %j", async text => {
    const tap = vi.fn(async () => {});
    await expect(readTerminalDuringSend(async output => {
      output(Buffer.from(text));
      return Buffer.from(text);
    }, tap)).rejects.toThrow("before attaching");
    expect(tap).not.toHaveBeenCalled();
  }
);

it("propagates a failed tap without replaying it on repeated reader updates", async () => {
  const tap = vi.fn(async () => { throw new Error("Tap failed"); });
  await expect(readTerminalDuringSend(async output => {
    output(Buffer.from(attached));
    output(Buffer.from(attached));
    return Buffer.from(attached);
  }, tap)).rejects.toThrow("Tap failed");
  expect(tap).toHaveBeenCalledOnce();
});

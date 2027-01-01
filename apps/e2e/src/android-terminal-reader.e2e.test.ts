import { execFile } from "node:child_process";
import { expect, it, vi } from "vitest";
import { confirmDeviceTerminal, protectedPdfControl, readDeviceTerminal } from "./android-terminal-reader.js";

it("requires a complete original PDF document and its two secure form controls after each layout", () => {
  const report = ["webView=true", "completeTree=true", "originalPdf=true", "outputs=1", "surfaces=1",
    "webChildren=1", "secureFields=1", "openButtons=1", "controls=true", "control=pdf-field", "center=318,601"]
    .map(value => "INSTRUMENTATION_RESULT: " + value).join("\r\n") + "\r\nINSTRUMENTATION_CODE: -1\r\n";
  expect(protectedPdfControl(report, "pdf-field")).toEqual(["318", "601"]);
  const moved = report.replace("pdf-field", "pdf-open").replace("318,601", "922,409");
  expect(protectedPdfControl(moved, "pdf-open")).toEqual(["922", "409"]);
  for (const bad of [moved, report + report, report.replace("originalPdf=true", "originalPdf=false"),
    report.replace("outputs=1", "outputs=2"), report.replace("surfaces=1", "surfaces=0"),
    report.replace("surfaces=1", "surfaces=2"), report.replace("secureFields=1", "secureFields=2"),
    report.replace("openButtons=1", "openButtons=0"), report.replace("completeTree=true", "completeTree=false"),
    report.replace("controls=true", "controls=false"), report.replace("webChildren=1", "webChildren=0"),
    report.replace("318,601", "-1,0"), report.replace("CODE: -1", "CODE: 0"),
    report + "INSTRUMENTATION_RESULT: center=320,602", report.replace("secureFields=1", "secureFields=private")]) {
    expect(() => protectedPdfControl(bad, "pdf-field")).toThrow(/Missing the protected PDF form.*webView=true/u);
    expect(() => protectedPdfControl(bad, "pdf-field")).not.toThrow(/private|318,601|922,409/u);
  }
});

const open = "INSTRUMENTATION_STATUS: terminalControl=open,11,22\r\n";
const input = "INSTRUMENTATION_STATUS: terminalControl=input,333,444\r\n";
const send = "INSTRUMENTATION_STATUS: terminalControl=send,888,1444\r\n";

it("keeps a single reader through opening, entering and sending once and preserves the exact report", async () => {
  const report = "INSTRUMENTATION_RESULT: row=Original PTY reply abc123def0\nINSTRUMENTATION_CODE: -1\n";
  let release!: () => void;
  const tap = vi.fn(async (control: string) => { if (control === "send") release(); });
  const events = send + open + open + input + send + send;
  const result = await readDeviceTerminal(output => new Promise<Buffer>((resolve, reject) => {
    // The reader process cannot finish until the driver reacts to its live stdout.
    const child = execFile(process.execPath, ["-e", String.raw`process.stdout.write(process.argv[1]);
      process.stdin.once("end", () => process.stdout.write(process.argv[2])); process.stdin.resume();`, events, report],
    { timeout: 5000, encoding: "buffer", windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
    release = () => child.stdin!.end();
    child.stdout!.on("data", (chunk: Buffer) => {
      for (const byte of chunk) output(Buffer.of(byte));
    });
  }), tap);
  expect(result).toBe(events + report);
  expect(tap.mock.calls).toEqual([["open", "11", "22"], ["input", "333", "444"], ["send", "888", "1444"]]);
});

it.each(["", input, send, open.replace("STATUS", "RESULT"), "quoted " + open, open.trimEnd(), open.replace("11", "0")])(
  "never taps on an absent, out-of-order, malformed or truncated opening status %j", async text => {
    const tap = vi.fn(async () => {});
    await expect(readDeviceTerminal(async output => {
      output(Buffer.from(text));
      return Buffer.from(text);
    }, tap)).rejects.toThrow("before locating open");
    expect(tap).not.toHaveBeenCalled();
  }
);

it.each([[open + send, "input"], [open + input, "send"]])("requires every control before sending %j", async (text, missing) => {
  const tap = vi.fn(async () => {});
  await expect(readDeviceTerminal(async output => {
    output(Buffer.from(text));
    return Buffer.from(text);
  }, tap)).rejects.toThrow("before locating " + missing);
  expect(tap).toHaveBeenCalledTimes(missing === "input" ? 1 : 2);
});

it("reports only terminal control counts and owner checks on a reader timeout", async () => {
  const tap = vi.fn(async () => {});
  const report = ["INSTRUMENTATION_RESULT: originalDevice=true", "INSTRUMENTATION_RESULT: buttons=1",
    "INSTRUMENTATION_RESULT: completeTree=true", "INSTRUMENTATION_RESULT: announced=open",
    "INSTRUMENTATION_RESULT: row=private", "INSTRUMENTATION_RESULT: fields=1 secret",
    "INSTRUMENTATION_RESULT: focused=private", "INSTRUMENTATION_CODE: 0"].join("\r\n");
  await expect(readDeviceTerminal(async () => Buffer.from(report), tap)).rejects.toEqual(
    new Error("The terminal reader ended before locating open. originalDevice=true, buttons=1, completeTree=true, announced=open"));
  expect(tap).not.toHaveBeenCalled();
});

it("propagates a failed input without replaying or sending on repeated reader updates", async () => {
  const tap = vi.fn(async (control: string) => { if (control === "input") throw new Error("Tap failed"); });
  await expect(readDeviceTerminal(async output => {
    output(Buffer.from(open + input));
    output(Buffer.from(input + send));
    return Buffer.from(open + input + input + send);
  }, tap)).rejects.toThrow("Tap failed");
  expect(tap).toHaveBeenCalledTimes(2);
});

it("rejects a focused virtual document without the original row and reports only structural evidence", () => {
  const report = ["originalDevice=true", "originalTerminal=true", "terminalScreens=1", "controls=true", "outputs=1", "surfaces=1",
    "afterSend=true", "webChildren=1", "visibleRows=2", "documentPath=2", "documentDepth=2", "documentChildren=0", "documentFocused=true",
    "documentChildren=private", "row=private"].map(field => "INSTRUMENTATION_RESULT: " + field).join("\n") + "\nINSTRUMENTATION_CODE: -1";
  expect(() => confirmDeviceTerminal(report, "Original PTY reply abc123def0"))
    .toThrow(/visibleRows=2, documentPath=2, documentDepth=2, documentChildren=0, documentFocused=true$/u);
});

it("requires the exact visible reply after Send in the same terminal surface and never prints row contents", () => {
  const expected = "Original PTY reply abc123def0";
  const report = ["originalDevice=true", "originalTerminal=true", "terminalScreens=1", "controls=true", "outputs=1", "surfaces=1",
    "documents=2", "webChildren=1", "completeTree=true", "stableOutput=true", "initialRows=2", "initialContent=true", "visibleRows=36",
    "afterSend=true", "outputFocused=true", "row=" + expected].map(value => "INSTRUMENTATION_RESULT: " + value).join("\r\n")
    + "\r\nINSTRUMENTATION_CODE: -1\r\n";
  confirmDeviceTerminal(report, expected);
  for (const bad of [report.replace("originalDevice=true", "originalDevice=false"), report.replace("surfaces=1", "surfaces=2"),
    report.replace("terminalScreens=1", "terminalScreens=2"), report.replace("terminalScreens=1", "terminalScreens=0"),
    report.replace("outputs=1", "outputs=2"), report.replace("outputs=1", "outputs=0"),
    report.replace("controls=true", "controls=false"), report.replace("surfaces=1", "surfaces=0"),
    report.replace("completeTree=true", "completeTree=false"), report.replace("stableOutput=true", "stableOutput=false"),
    report.replace("initialContent=true", "initialContent=false"), report.replace("initialContent=true", "initialContent=private"),
    report.replace("initialContent=true", ""), report.replace("initialRows=2", "initialRows=0"), report.replace("initialRows=2", "initialRows=private"),
    report.replace("afterSend=true", "afterSend=false"), report.replace("originalTerminal=true", "originalTerminal=false"),
    report.replace("abc123def0", "0123456789"), report.replace("CODE: -1", "CODE: 0"), report + report]) {
    expect(() => confirmDeviceTerminal(bad, expected)).toThrow(/Missing the exact original device PTY row.*visibleRows=36/u);
    expect(() => confirmDeviceTerminal(bad, expected)).not.toThrow(/abc123def0|0123456789|Original PTY reply/u);
  }
});

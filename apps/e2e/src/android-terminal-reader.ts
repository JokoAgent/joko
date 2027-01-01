export function protectedPdfControl(report: string, mode: "pdf-field" | "pdf-open"): [string, string] {
  const lines = report.split(/\r?\n/u);
  const value = (key: string) => {
    const prefix = "INSTRUMENTATION_RESULT: " + key + "=";
    const entries = lines.filter(line => line.startsWith(prefix));
    return entries.length === 1 ? entries[0]!.slice(prefix.length) : undefined;
  };
  const center = /^([1-9]\d{0,4}),([1-9]\d{0,4})$/u.exec(value("center") ?? "");
  const codes = lines.filter(line => line.startsWith("INSTRUMENTATION_CODE:"));
  if (codes.length !== 1 || codes[0] !== "INSTRUMENTATION_CODE: -1" || value("control") !== mode || !center
    || !["webView", "completeTree", "originalPdf", "controls"].every(key => value(key) === "true")
    || !["outputs", "surfaces", "secureFields", "openButtons"].every(key => value(key) === "1")
    || !/^[1-9]\d{0,4}$/u.test(value("webChildren") ?? "")) {
    const counts = report.matchAll(
      /^INSTRUMENTATION_RESULT: (webView|nodeCount|completeTree|originalPdf|controls|outputs|surfaces|documents|webChildren|focused|secureFields|openButtons)=(true|false|\d{1,5})\r?$/gmu);
    throw new Error("Missing the protected PDF form for " + mode + ". " + Array.from(counts, field => field[1] + "=" + field[2]).join(", "));
  }
  return [center[1]!, center[2]!];
}

export type TerminalControl = "open" | "input" | "send";

/** One observer spans creation of the WebView, exact native input and output.
 * The test driver alone operates the visible controls, once and in order. */
export async function readDeviceTerminal(
  observe: (output: (chunk: Buffer) => void) => Promise<Buffer>,
  act: (control: TerminalControl, x: string, y: string) => Promise<void>
): Promise<string> {
  const controls = ["open", "input", "send"] as const;
  const ready = controls.map(() => {
    let resolve!: (point: [string, string]) => void;
    const promise = new Promise<[string, string]>(accept => { resolve = accept; });
    return { promise, resolve };
  });
  let next = 0;
  let pending = "";
  const report = observe(chunk => {
    const lines = (pending + chunk.toString("utf8")).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      const event = /^INSTRUMENTATION_STATUS: terminalControl=(open|input|send),([1-9]\d{0,3}),([1-9]\d{0,3})\r?$/u.exec(line);
      if (event && event[1] === controls[next]) ready[next++]!.resolve([event[2]!, event[3]!]);
    }
  });
  const finished = report.then(buffer => {
    return terminalDiagnostics(buffer.toString("utf8"));
  });
  const drive = async () => {
    for (const [index, control] of controls.entries()) {
      const point = await Promise.race([ready[index]!.promise, finished]);
      if (typeof point === "string") throw new Error("The terminal reader ended before locating " + control + "." + (point ? " " + point : ""));
      await act(control, ...point);
    }
  };
  const [reading, action] = await Promise.allSettled([report, drive()]);
  if (reading.status === "rejected") throw reading.reason;
  if (action.status === "rejected") throw action.reason;
  return reading.value.toString("utf8");
}

// Only structural observations can be sent to CI diagnostics. Keep the
// random reply and command inside the process that owns the test fixture.
function terminalDiagnostics(report: string): string {
  const fields = report.matchAll(
    /^INSTRUMENTATION_RESULT: (originalDevice|originalTerminal|buttons|fields|completeTree|nodeCount|terminalScreens|controls|documents|outputs|surfaces|visibleRows|initialRows|initialContent|stableOutput|webView|webChildren|documentPath|documentDepth|documentChildren|documentFocused|focused|outputFocused|afterSend|announced)=(true|false|\d{1,5}|open|input|send)\r?$/gmu);
  return Array.from(fields, field => field[1] + "=" + field[2]).join(", ");
}

export function confirmDeviceTerminal(report: string, expected: string): void {
  const rows = [...report.matchAll(/^INSTRUMENTATION_RESULT: row=(Original PTY reply [a-f0-9]{10})\r?$/gmu)];
  if (!/^INSTRUMENTATION_CODE: -1\r?$/mu.test(report) || rows.length !== 1 || rows[0]![1] !== expected
    || !/^INSTRUMENTATION_RESULT: originalDevice=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: originalTerminal=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: completeTree=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: stableOutput=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: initialContent=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: initialRows=[1-9]\d{0,3}\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: afterSend=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: terminalScreens=1\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: controls=true\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: outputs=1\r?$/mu.test(report)
    || !/^INSTRUMENTATION_RESULT: surfaces=1\r?$/mu.test(report)) {
    throw new Error("Missing the exact original device PTY row. " + terminalDiagnostics(report));
  }
}

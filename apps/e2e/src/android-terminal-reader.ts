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
    // Neither raw instrumentation output nor command arguments belong in the log.
    const fields = buffer.toString("utf8").matchAll(
      /^INSTRUMENTATION_RESULT: (originalDevice|buttons|fields|completeTree|nodeCount|webView|webChildren|focused|announced)=(true|false|\d{1,5}|open|input|send)\r?$/gmu);
    return Array.from(fields, field => field[1] + "=" + field[2]).join(", ");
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

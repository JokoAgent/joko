/** The reader observes the signed app. Only the test driver can tap Send.
 * The attachment record may be split across adb stdout chunks. */
export async function readTerminalDuringSend(
  observe: (output: (chunk: Buffer) => void) => Promise<Buffer>,
  tap: () => Promise<void>
): Promise<string> {
  let attached!: () => void;
  const ready = new Promise<void>(resolve => { attached = resolve; });
  let pending = "";
  const report = observe(chunk => {
    const lines = (pending + chunk.toString("utf8")).split("\n");
    pending = lines.pop()!;
    if (lines.some(line => /^INSTRUMENTATION_STATUS: terminalAttached=true\r?$/u.test(line))) attached();
  });
  const finished = report.then(() => { throw new Error("The terminal reader ended before attaching to the WebView."); });
  const send = Promise.race([ready, finished]).then(tap);
  const [reading, action] = await Promise.allSettled([report, send]);
  if (reading.status === "rejected") throw reading.reason;
  if (action.status === "rejected") throw action.reason;
  return reading.value.toString("utf8");
}

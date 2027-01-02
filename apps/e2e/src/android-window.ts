import { parseAndroidUiNodes, type AndroidUiNode } from "@joko/tool-android";

export function normalizeNativeXmlAttributes(xml: string): string {
  // Android's serializer uses single-quoted attributes for literal JSON text.
  return xml.replace(/(\s[\w:-]+)=(?:"[^"]*"|'([^']*)')/gu, (attribute, name: string, single: string | undefined) =>
    single === undefined ? attribute : name + '="' + single.replaceAll('"', '&quot;') + '"');
}

export function parseAndroidHierarchy(xml: string): readonly AndroidUiNode[] {
  const parsed = parseAndroidUiNodes(normalizeNativeXmlAttributes(xml));
  if (parsed.truncated) throw new Error("The native Android hierarchy exceeded its bounded node budget.");
  return parsed.nodes;
}

// Only expand the control aligned with the ongoing Joko notification. The
// task receipt and the Android system group can have their own expanders.
export function notificationListenerControl(nodes: readonly AndroidUiNode[]) {
  const system = nodes.filter(node => node.packageName === "com.android.systemui" && node.enabled
    && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1);
  const labeled = (node: AndroidUiNode, label: string) =>
    [node.text, node.contentDescription].some(value => value?.toLowerCase() === label);
  const [title, duplicate] = system.filter(node => labeled(node, "joko is listening for notifications"));
  if (!title || duplicate) return;
  const [stop, second] = system.filter(node => labeled(node, "stop listening"));
  if (stop) {
    if (!second && stop.clickable && stop.bounds.y1 >= title.bounds.y2) return { action: "stop", button: stop } as const;
    return;
  }
  const middle = (title.bounds.y1 + title.bounds.y2) / 2;
  const [expand, other] = system.filter(node => node.clickable && node.bounds.x1 >= title.bounds.x2
    && node.bounds.y1 <= middle && middle < node.bounds.y2
    && (node.resourceId?.endsWith("/expand_button") || labeled(node, "expand")));
  if (expand && !other) return { action: "expand", button: expand } as const;
}

export function readMobileWindow(report: string): readonly AndroidUiNode[] {
  const summary = [...report.matchAll(/^INSTRUMENTATION_RESULT: windowBytes=(\d+),(\d+)\r?$/gmu)];
  const chunks = [...report.matchAll(/^INSTRUMENTATION_STATUS: mobileWindow=(\d+),([A-Za-z0-9+/]+=*)\r?$/gmu)];
  const failure = new Error("Incomplete Android app window observation.");
  if (!/^INSTRUMENTATION_CODE: -1\r?$/mu.test(report) || summary.length !== 1 || !chunks.length
    || chunks.length !== Number(summary[0]![2]) || Number(summary[0]![1]) > 2 * 1024 * 1024) throw failure;
  const bytes = Buffer.concat(chunks.map(([, sequence, payload], index) => {
    if (Number(sequence) !== index) throw failure;
    const part = Buffer.from(payload!, "base64");
    if (part.length > 24_576 || part.toString("base64") !== payload) throw failure;
    return part;
  }));
  if (bytes.length !== Number(summary[0]![1])) throw failure;
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!/^<hierarchy(?:\s*\/>|>[\s\S]*<\/hierarchy>)\s*$/u.test(xml)) throw failure;
  const nodes = parseAndroidHierarchy(xml);
  if (nodes.some(node => node.packageName !== "app.joko.mobile")) throw failure;
  return nodes;
}

export function checkMobileHome(reference: readonly AndroidUiNode[], current: readonly AndroidUiNode[]): void {
  for (const label of ["Open menu", "Create Partner or group"]) {
    const controls = (nodes: readonly AndroidUiNode[]) => nodes.filter(node => node.enabled && node.clickable
      && node.packageName === "app.joko.mobile" && (node.text === label || node.contentDescription === label));
    const before = controls(reference), after = controls(current);
    if (before.length !== 1 || after.length !== 1
      || before[0]!.className !== after[0]!.className || before[0]!.resourceId !== after[0]!.resourceId
      || (["x1", "x2", "y1", "y2"] as const).some(key => before[0]!.bounds[key] !== after[0]!.bounds[key])) {
      throw new Error("The isolated app reader disagrees with the Android system hierarchy on Home.");
    }
  }
}

// Inspecting the node inserts its identity card above the button. Android can
// expose the text or a clipped button at the WebView edge during that reflow.
export function visiblePairingRequest(nodes: readonly AndroidUiNode[]): AndroidUiNode | undefined {
  const [button, duplicate] = nodes.filter(node => node.enabled && node.clickable
    && (node.text === "Request pairing" || node.contentDescription === "Request pairing"));
  if (!button || duplicate) return undefined;
  const { x1, x2, y1, y2 } = button.bounds;
  if (x2 <= x1 || y2 <= y1) return undefined;
  const view = nodes.find(node => node.scrollable && node.className === "android.webkit.WebView");
  if (view && (y1 <= view.bounds.y1 || y2 >= view.bounds.y2 || x1 < view.bounds.x1 || x2 > view.bounds.x2)) return undefined;
  return button;
}

// The hierarchy reports the whole string even when the form clips its last line.
export function visibleWorktreeText(nodes: readonly AndroidUiNode[], text: string) {
  const [form, other] = nodes.filter(node => node.enabled && node.scrollable && node.resourceId?.endsWith("newTask.form"));
  const [line, duplicate] = nodes.filter(node => node.text === text);
  if (!form || other || !line || duplicate) return;
  const { x1, x2, y1, y2 } = line.bounds;
  if (x1 < form.bounds.x1 || x2 > form.bounds.x2 || x2 <= x1
    || y1 <= form.bounds.y1 || y2 >= form.bounds.y2 || y2 <= y1) return;
  return line;
}

// While a favorite write is in flight both buttons can be disabled. Their
// geometry still tells the scroll driver to stop, never where to long press.
export function groupChoiceFrame(nodes: readonly AndroidUiNode[], group: string) {
  const [form, other] = nodes.filter(node => node.scrollable && node.resourceId?.endsWith("newTask.form"));
  if (!form || other) return;
  const { y1, y2 } = form.bounds;
  const controls = (label: string) => nodes.filter(node => (node.clickable || !node.enabled)
    && (node.contentDescription === label || node.text === label)
    && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1);
  const [row, duplicate] = controls(group);
  const [exact, extra] = controls("Use a specific model");
  if (!row || duplicate || !exact || extra || exact.bounds.y1 <= y1
    || exact.bounds.y2 > row.bounds.y1 || row.bounds.y2 >= y2) return;
  return { exact, row };
}

// A group name is also present in the system alert and in the model search
// results. Only use the expanded chooser's enabled row for the next long press.
export function visibleGroupChoice(nodes: readonly AndroidUiNode[], group: string): AndroidUiNode | undefined {
  const frame = groupChoiceFrame(nodes, group);
  if (!frame) return;
  const { row, exact } = frame;
  if (!row.clickable || !row.enabled || !exact.clickable || !exact.enabled
    || !(exact.selected || exact.checked) || row.selected || row.checked) return;
  return row;
}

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

// A group name is also present in the system alert and in the model search
// results. Only use the expanded chooser's row for the next long press.
export function visibleGroupChoice(nodes: readonly AndroidUiNode[], group: string): AndroidUiNode | undefined {
  const controls = (label: string) => nodes.filter(node => node.clickable && node.enabled
    && (node.contentDescription === label || node.text === label));
  const [form] = nodes.filter(node => node.scrollable && node.resourceId?.endsWith("newTask.form"));
  const [row, duplicate] = controls(group);
  const [exact, extra] = controls("Use a specific model");
  if (!form || !row || duplicate || !exact || extra || !(exact.selected || exact.checked) || row.selected || row.checked) return;
  const { y1, y2 } = form.bounds;
  if (exact.bounds.y1 <= y1 || exact.bounds.y2 > row.bounds.y1 || row.bounds.y2 >= y2) return;
  return row;
}

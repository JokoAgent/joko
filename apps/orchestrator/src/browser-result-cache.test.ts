import { expect, it } from "vitest";
import { BrowserResultCache, type BrowserResultSource } from "./browser-result-cache.js";
const source: BrowserResultSource = { owner: "session-a:1", epoch: "browser:1", pages: ["page-one"] };
const payload = (value = "large text ".repeat(2_000)) => ({ ok: true, action: "extract", data: { value } });
function descriptor(cache: BrowserResultCache, value = payload(), scope = source) {
  const result = cache.digest(value, scope)!;
  return (result.data as { fullResult: { id: string; chars: number } }).fullResult;
}
it("retains only the last four originals per tool session and does not advertise oversized or small results", () => {
  const cache = new BrowserResultCache(), first = descriptor(cache);
  for (let index = 0; index < 4; index++) descriptor(cache);
  expect(cache.source(first.id, source.owner)).toBeUndefined();
  const other = descriptor(cache, payload(), { ...source, owner: "session-b:1" });
  expect(cache.source(other.id, source.owner)).toBeUndefined();
  expect(cache.read(other.id, source.owner, 0, 12_000)).toMatchObject({ ok: false });
  expect(cache.digest(payload("x".repeat(2_000_000)), source)).toBeUndefined();
  expect(cache.digest(payload("small"), source)).toBeUndefined();
});
it("reconstructs complete sanitized JSON across Unicode-safe pages without another Browser action", () => {
  const cache = new BrowserResultCache(), value = payload("你好🙂 ".repeat(4_000)), full = descriptor(cache, value);
  let offset: number | null = 0, output = "";
  while (offset !== null) {
    const page = cache.read(full.id, source.owner, offset, 127)["data"] as { text: string; nextOffset: number | null };
    expect(page.text).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/u); output += page.text; offset = page.nextOffset;
  }
  expect(output.length).toBe(full.chars); expect(JSON.parse(output)).toEqual(value);
  expect(cache.read(full.id, source.owner, full.chars + 1, 10)).toMatchObject({ ok: false });
  cache.clearOwner(source.owner); expect(cache.read(full.id, source.owner, 0, 10)).toMatchObject({ ok: false });
});
it("includes both head and tail excerpts when truncating long strings and snapshots", () => {
  const cache = new BrowserResultCache();
  const longText = `HEAD_MARKER_${"middle ".repeat(3_000)}_TAIL_MARKER`;
  const extracted = cache.digest(payload(longText), source)!;
  const summaryValue = ((extracted.data as { summary: { value: string } }).summary).value;
  expect(summaryValue).toContain("HEAD_MARKER_");
  expect(summaryValue).toContain("_TAIL_MARKER");

  const smallSnapshotText = `- heading Top\n${"- item row\n".repeat(450)}- button BottomSubmit`;
  const smallSnapshot = cache.digest({ ok: true, action: "snapshot", data: { snapshot: smallSnapshotText } }, source)!;
  const smallData = smallSnapshot.data as {
    truncated: boolean;
    snapshot: string;
    snapshotPreview: { tail: string; chars: number };
    fullResult: { id: string };
  };
  expect(smallData.truncated).toBe(true);
  expect(smallData.snapshot).toContain("- heading Top");
  expect(smallData.snapshotPreview.tail).toContain("- button BottomSubmit");
  expect(smallData.snapshotPreview.chars).toBe(smallSnapshotText.length);

  const largeSnapshotText = `- heading Start\n${"- link Entry 🙂\n".repeat(1_500)}- footer EndFooter`;
  const largeSnapshot = cache.digest({ ok: true, action: "snapshot", data: { snapshot: largeSnapshotText } }, source)!;
  const largePreview = (largeSnapshot.data as { snapshotPreview: { head: string; tail: string; chars: number } }).snapshotPreview;
  expect(largePreview.head).toContain("- heading Start");
  expect(largePreview.tail).toContain("- footer EndFooter");
  expect(largePreview.chars).toBe(largeSnapshotText.length);
});

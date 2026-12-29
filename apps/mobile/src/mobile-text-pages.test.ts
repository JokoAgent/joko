import { describe, expect, it, vi } from "vitest";
import { findMobileTextPages, inlineMobileTextBytes, mobileTextDocument, mobileTextPageRows } from "./mobile-text-pages";

const encode = (text: string) => new TextEncoder().encode(text);
const read = (text: string) => mobileTextDocument(encode(text), new AbortController().signal);

describe("full mobile text pages", () => {
  it("preserves every UTF-8 byte and original line number across hard, soft and CRLF boundaries", async () => {
    expect((await read("x".repeat(inlineMobileTextBytes))).pages).toBeUndefined();
    const text = "a".repeat(65_535) + "😀" + "b".repeat(65_532) + "\r\n" + "abc\rdef\n"
      + "📔".repeat(250_000) + "\r\nLast";
    const document = await read(text);
    const pages = document.pages!;
    expect(pages.read(0).text.endsWith("😀")).toBe(true);
    expect(pages.read(1).text.endsWith("\r\n")).toBe(true);
    expect(pages.read(2).firstLine).toBe(2);
    expect(Array.from({ length: pages.count }, (_, index) => pages.read(index).text).join("")).toBe(text);
    expect(document.totalLines).toBe(5);
    const numbers: number[] = [];
    for (let index = 0; index < pages.count; index++) {
      const rows = mobileTextPageRows(pages.read(index));
      expect(rows.lines.every(row => row.length <= 4_096 && !/[\uD800-\uDBFF]$/u.test(row))).toBe(true);
      for (const number of rows.numbers) if (number !== null) numbers.push(number);
    }
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
    expect(pages.locate(1, 65_538)).toEqual({ page: 1, row: 0, offset: 0 });
    expect(pages.locate(5)?.page).toBe(pages.count - 1);
    expect(pages.locate(6)).toBeUndefined();
    expect(() => pages.read(-1)).toThrow();
    expect(() => pages.read(pages.count)).toThrow();
  });

  it("finds distant matches, caps only after the 200th and aborts scans and indexing", async () => {
    const pages = (await read("match\n" + "c".repeat(1_100_000) + "\nMaTch\n" + "found\n".repeat(200) + "found-extra")).pages!;
    const signal = new AbortController().signal;
    expect((await findMobileTextPages(pages, "MATCH", signal)).matches.map(item => item.page)).toEqual([0, pages.count - 1]);
    const capped = await findMobileTextPages(pages, "found", signal);
    expect(capped.matches).toHaveLength(200);
    expect(capped.truncated).toBe(true);
    const controller = new AbortController();
    const indexing = mobileTextDocument(encode("x".repeat(inlineMobileTextBytes + 1)), controller.signal);
    const searching = findMobileTextPages(pages, "not present", controller.signal);
    controller.abort();
    await expect(Promise.all([indexing, searching])).rejects.toMatchObject({ name: "AbortError" });
    await expect(searching).rejects.toMatchObject({ name: "AbortError" });
    await expect(indexing).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects malformed or binary data even when it only occurs at the end", async () => {
    const bytes = encode("x".repeat(inlineMobileTextBytes + 10));
    for (const bad of [0, 0xff]) {
      bytes[bytes.length - 1] = bad;
      await expect(mobileTextDocument(bytes, new AbortController().signal)).rejects.toThrow();
    }
  });

  it("finds across display rows and hard pages in source order without joining separate lines", async () => {
    const text = "a".repeat(4_095) + "XY" + "b".repeat(65_535 - 4_097) + "XY" + "c".repeat(9_000)
      + "\r\nx\r\ny\nx\ry\n" + "XYxy".repeat(2) + "\n" + "d".repeat(inlineMobileTextBytes);
    const pages = (await read(text)).pages!;
    const signal = new AbortController().signal;
    const { matches } = await findMobileTextPages(pages, "xy", signal);
    expect(matches.map(({ page, row }) => [page, row])).toEqual([[0, 0], [0, 15], [1, 7]]);
    expect(matches.map(hit => hit.offset)).toEqual([4_095, 4_095, 0]);
    expect((await findMobileTextPages(pages, "bXYc", signal)).matches).toMatchObject([{ page: 0, row: 15 }]);
    expect((await findMobileTextPages(pages, "x\ry", signal)).matches).toMatchObject([{ page: 1, row: 5 }]);
    const query = "中".repeat(50_000) + "😀";
    const large = (await read("[".repeat(65_534) + query + "z".repeat(inlineMobileTextBytes))).pages!;
    expect((await findMobileTextPages(large, query, signal)).matches).toMatchObject([{ page: 0, row: 15 }]);
  });

  it("retains case context across pages and counts hits on each original starting row once", async () => {
    const text = "a".repeat(65_534) + "Σ" + "\u0301".repeat(75_000) + "B\n" + "Z".repeat(4_096) + "Σ!"
      + " ".repeat(inlineMobileTextBytes);
    const pages = (await read(text)).pages!;
    const signal = new AbortController().signal;
    expect((await findMobileTextPages(pages, "aσ", signal)).matches).toMatchObject([{ page: 0, row: 15 }]);
    expect((await findMobileTextPages(pages, "aς", signal)).matches).toEqual([]);
    expect((await findMobileTextPages(pages, "ς!", signal)).matches).toHaveLength(1);
    expect((await findMobileTextPages(pages, "σ!", signal)).matches).toEqual([]);
    const expanded = (await read("İ".repeat(4_096) + "A".repeat(4_095) + "bc" + " ".repeat(inlineMobileTextBytes))).pages!;
    expect((await findMobileTextPages(expanded, "ABC", signal)).matches).toMatchObject([{ page: 0, row: 1 }]);
  });

  it.each(["tr", "lt", "en"])("uses the same casing on either side of a page break (%s)", async locale => {
    const original = String.prototype.toLocaleLowerCase;
    const spy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
      return original.call(this, locale);
    });
    try {
      const source = "I" + "\u0323".repeat(4_800) + "\u0307end";
      const pages = (await read("x".repeat(65_535) + source + " ".repeat(inlineMobileTextBytes))).pages!;
      const signal = new AbortController().signal;
      const query = original.call(source, locale);
      expect((await findMobileTextPages(pages, query, signal)).matches).toEqual([{ page: 0, row: 15, offset: 4_095 }]);
      const row = (await read("İ".repeat(25) + "xyz" + " ".repeat(inlineMobileTextBytes))).pages!;
      expect((await findMobileTextPages(row, "xy", signal)).matches).toEqual([{ page: 0, row: 0, offset: 25 }]);
    } finally { spy.mockRestore(); }
  });
});

type ReadExpression =
  | { readonly kind: "literal"; readonly value: string | number | boolean | null }
  | { readonly kind: "title" | "readyState" }
  | { readonly kind: "visible" | "text"; readonly selector: string }
  | { readonly kind: "not" | "boolean"; readonly value: ReadExpression }
  | { readonly kind: "equals"; readonly left: ReadExpression; readonly right: ReadExpression }
  | { readonly kind: "array"; readonly values: readonly ReadExpression[] }
  | { readonly kind: "record"; readonly fields: readonly (readonly [string, ReadExpression])[] };

function unsupportedRead(): Error {
  return new Error("Browser evaluate accepts bounded visible-page reads and literal values. Credential, storage, network and general code are outside this input.");
}

/** Compile caller-provided syntax to data. Only the implementation below runs in the page. */
export function compileBrowserRead(source: string): ReadExpression {
  const arrow = /^(?:async\s+)?\(\s*\)\s*=>\s*/u.exec(source.trim());
  const body = arrow === null
    ? /^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*\)\s*(\{[\s\S]*\})$/u.exec(source.trim())?.[1]
    : source.trim().slice(arrow[0].length);
  if (body === undefined) throw unsupportedRead();
  const expression = body.startsWith("{") ? /^\{\s*return\s+([\s\S]+)\}$/u.exec(body)?.[1] : body;
  if (expression === undefined) throw unsupportedRead();
  return new ReadParser(expression).parse();
}

class ReadParser {
  readonly #lex = /\s*("(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|===|\?\.|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_$][\w$]*|[()[\]{},:;.!])/uy;
  readonly #source: string;
  #token: string | undefined;
  #nodes = 0;

  constructor(source: string) {
    this.#source = source.trim();
    this.#advance();
  }

  parse(): ReadExpression {
    const expression = this.#expression(0);
    this.#accept(";");
    if (this.#token !== undefined) throw unsupportedRead();
    return expression;
  }

  #advance(): void {
    if (this.#lex.lastIndex === this.#source.length) {
      this.#token = undefined;
      return;
    }
    const next = this.#lex.exec(this.#source);
    if (next === null) throw unsupportedRead();
    this.#token = next[1];
  }

  #accept(expected: string): boolean {
    if (this.#token !== expected) return false;
    this.#advance();
    return true;
  }

  #expect(expected: string): void {
    if (!this.#accept(expected)) throw unsupportedRead();
  }

  #expression(depth: number): ReadExpression {
    const left = this.#value(depth);
    return this.#accept("===") ? { kind: "equals", left, right: this.#value(depth + 1) } : left;
  }

  #value(depth: number): ReadExpression {
    if (++this.#nodes > 128 || depth > 12) throw unsupportedRead();
    if (this.#accept("(")) {
      const value = this.#expression(depth + 1);
      this.#expect(")");
      return value;
    }
    if (this.#accept("!")) return { kind: "not", value: this.#value(depth + 1) };
    if (this.#accept("Boolean")) {
      this.#expect("(");
      const value = this.#expression(depth + 1);
      this.#expect(")");
      return { kind: "boolean", value };
    }
    if (this.#accept("[")) return { kind: "array", values: this.#list("]", () => this.#expression(depth + 1)) };
    if (this.#accept("{")) return { kind: "record", fields: this.#list("}", () => {
      const key = this.#readStringOrIdentifier();
      this.#expect(":");
      return [key, this.#expression(depth + 1)] as const;
    }) };
    if (this.#accept("document")) return this.#documentRead();
    const token = this.#token;
    if (token === undefined) throw unsupportedRead();
    if (token.startsWith("'") || token.startsWith('"')) return { kind: "literal", value: this.#readStringOrIdentifier() };
    if (!/^(?:true|false|null|-?\d)/u.test(token)) throw unsupportedRead();
    this.#advance();
    let value: number | boolean | null;
    try { value = JSON.parse(token) as number | boolean | null; }
    catch { throw unsupportedRead(); }
    if (typeof value === "number" && !Number.isFinite(value)) throw unsupportedRead();
    return { kind: "literal", value };
  }

  #list<T>(end: string, value: () => T): T[] {
    const entries: T[] = [];
    while (!this.#accept(end)) {
      entries.push(value());
      if (!this.#accept(",")) {
        this.#expect(end);
        break;
      }
    }
    return entries;
  }

  #readStringOrIdentifier(): string {
    const token = this.#token;
    if (token === undefined) throw unsupportedRead();
    this.#advance();
    if (token.startsWith('"')) {
      try { return JSON.parse(token) as string; } catch { throw unsupportedRead(); }
    }
    if (token.startsWith("'")) {
      const contents = token.slice(1, -1);
      if (!/^(?:[^\\]|\\[\\'"])*$/u.test(contents)) throw unsupportedRead();
      return contents.replace(/\\([\\'"])/gu, "$1");
    }
    if (!/^[A-Za-z_$][\w$]*$/u.test(token)) throw unsupportedRead();
    return token;
  }

  #documentRead(): ReadExpression {
    this.#expect(".");
    if (this.#accept("title")) return { kind: "title" };
    if (this.#accept("readyState")) return { kind: "readyState" };
    if (this.#accept("body")) {
      this.#expect(".");
      if (!this.#accept("innerText") && !this.#accept("textContent")) throw unsupportedRead();
      return { kind: "text", selector: "body" };
    }
    this.#expect("querySelector");
    this.#expect("(");
    if (!this.#token?.startsWith("'") && !this.#token?.startsWith('"')) throw unsupportedRead();
    const selector = this.#readStringOrIdentifier();
    if (!selector.trim() || selector.length > 4_096 || selector.includes("\0")) throw unsupportedRead();
    this.#expect(")");
    if (!this.#accept(".") && !this.#accept("?.")) return { kind: "visible", selector };
    if (!this.#accept("innerText") && !this.#accept("textContent")) throw unsupportedRead();
    return { kind: "text", selector };
  }
}

/** Kept self-contained so Playwright can serialize this implementation with the data plan. */
export function readVisiblePage(expression: ReadExpression): unknown {
  const read = (node: ReadExpression): unknown => {
    switch (node.kind) {
      case "literal": return node.value;
      case "title": return document.title.slice(0, 32_768);
      case "readyState": return document.readyState;
      case "equals": return read(node.left) === read(node.right);
      case "not": return !read(node.value);
      case "boolean": return Boolean(read(node.value));
      case "array": return node.values.map(read);
      case "record": return Object.fromEntries(node.fields.map(([key, value]) => [key, read(value)]));
      case "visible":
      case "text": {
        const element = document.querySelector(node.selector);
        const readable = element instanceof HTMLElement && element.getClientRects().length > 0
          && !element.closest("script, style, template, input, textarea, select, [contenteditable], [hidden], [aria-hidden=true]")
          && getComputedStyle(element).visibility === "visible";
        if (node.kind === "visible") return readable;
        return readable ? element.innerText.slice(0, 32_768) : undefined;
      }
    }
  };
  return read(expression);
}

// Match only the engine's own task completion envelope, at the beginning
// of a line outside a Markdown fence. A command's output may itself contain XML.
const intro = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
const opening = intro + "\n\n<SYSTEM_MESSAGE>\n[Message]\n";
const headers = [opening, "user\n" + opening];
const terminator = "</SYSTEM_MESSAGE>";
const signature = /^timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\nsender=([a-f0-9-]{36}\/task-\d+)\npriority=MESSAGE_PRIORITY_HIGH\ncontent=Task id "\1" (?:finished|failed|was cancel(?:l)?ed)(?=[\s:.])/iu;
const limit = 1024;

function probe(raw: string): "hold" | "receipt" | "reply" {
  const text = raw.slice(0, limit).replace(/\r\n/gu, "\n").replace(/\r$/u, "");
  for (const prefix of headers) {
    if (prefix.startsWith(text)) return "hold";
    if (!text.startsWith(prefix)) continue;
    const fields = text.slice(prefix.length);
    if (signature.test(fields)) return "receipt";
    if (raw.length < limit && fields.split("\n").length < 5) return "hold";
  }
  return "reply";
}

export class AntigravityTaskReceipts {
  #pending = "";
  #mode: "start" | "plain" | "body" | "skip" = "start";
  #fence = "";
  #messageId?: string;

  get pending(): string { return this.#mode === "start" ? this.#pending : ""; }

  // A tool or plan splits an unconfirmed prefix from later text, but cannot
  // end a confirmed receipt. A different native message always can.
  flush(end = false): string {
    if (!end && (this.#mode === "body" || this.#mode === "skip")) return "";
    const text = this.pending;
    this.#pending = "";
    this.#mode = "start";
    this.#fence = "";
    this.#messageId = undefined;
    return text;
  }

  push(text: string, messageId?: string): string {
    let output = "";
    if (messageId && this.#messageId && messageId !== this.#messageId) output = this.flush(true);
    if (messageId) this.#messageId = messageId;
    for (let at = 0; at < text.length;) {
      const next = text.indexOf("\n", at);
      const end = next < 0 ? text.length : next + 1;
      output += this.#line(text.slice(at, end), next >= 0);
      at = end;
    }
    return output;
  }

  #line(part: string, complete: boolean): string {
    if (this.#mode === "plain" || this.#mode === "skip") {
      const plain = this.#mode === "plain";
      if (complete) this.#mode = plain ? "start" : "body";
      return plain ? part : "";
    }
    const raw = this.#pending + part;
    this.#pending = "";
    if (this.#mode === "body") {
      if (complete) {
        if (raw === terminator + "\n" || raw === terminator + "\r\n") this.#mode = "start";
      } else if (terminator.startsWith(raw) || raw === terminator + "\r") this.#pending = raw;
      else this.#mode = "skip";
      return "";
    }
    if (!complete && raw.length < limit && /^ {0,3}(?:`+|~+)?[ \t]*\r?$/u.test(raw)) {
      this.#pending = raw;
      return "";
    }
    const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)/u.exec(raw);
    if (this.#fence) {
      if (marker?.[1]?.startsWith(this.#fence) && !marker[2]?.trim()) this.#fence = "";
    } else if (marker) {
      this.#fence = marker[1]!;
    } else {
      const decision = probe(raw);
      if (decision === "hold") {
        this.#pending = raw;
        return "";
      }
      if (decision === "receipt") {
        this.#mode = complete ? "body" : "skip";
        return "";
      }
      // A failed multiline candidate may end with the start of another one.
      const last = raw.lastIndexOf("\n", raw.length - (complete ? 2 : 1)) + 1;
      if (last > 0 && last < raw.length) return raw.slice(0, last) + this.#line(raw.slice(last), complete);
    }
    this.#mode = complete ? "start" : "plain";
    return raw;
  }
}

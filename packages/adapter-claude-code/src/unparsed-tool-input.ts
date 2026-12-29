import { MAX_NATIVE_CONTENT_BLOCKS, ProjectionLimitError, record, stringValue, type ResultProjection } from "./projection.js";

type Row = Record<string, unknown>;

export function isUnparsedToolInput(input: unknown): boolean {
  const object = record(input);
  return object !== undefined && Object.hasOwn(object, "__unparsedToolInput");
}

export function isToolInputParseFailure(block: Row): boolean {
  if (block["type"] !== "tool_result" || block["is_error"] !== true) return false;
  const content = block["content"];
  const text = Array.isArray(content) ? content.map(value => {
    const part = record(value);
    return part?.["type"] === "text" ? stringValue(part["text"]) : undefined;
  }).join("\n") : stringValue(content);
  return text !== undefined && validationError(text);
}

function validationError(text: string, summary = false): boolean {
  const start = text.indexOf("InputValidationError:");
  return start !== -1 && (text.includes("could not be parsed as JSON", start) || summary && text.includes("JSON parse failed", start));
}

/** One parent turn or one native child owns the call IDs. An API request can
 * end before the SDK sends the diagnostic for its last malformed block. */
export class LiveToolInputs {
  readonly #broken = new Map<string, string | undefined>();
  readonly #sources = new Set<string>();
  #interrupted = false;
  #sawCall = false;

  constructor(private readonly limit: number) {}

  beginRequest(): void { this.#interrupted = false; }

  ignored(id: unknown): boolean {
    return typeof id === "string" && this.#broken.has(id);
  }

  assistant(envelope: Readonly<Row>): Readonly<Row> {
    this.beginRequest();
    const uuid = stringValue(envelope["uuid"]);
    return this.#filter(envelope, block => {
      if (block["type"] !== "tool_use") return true;
      const id = stringValue(block["id"]);
      if (!isUnparsedToolInput(block["input"])) {
        this.#sawCall = true;
        if (id) this.#broken.delete(id);
        return true;
      }
      this.#interrupted = true;
      if (id) {
        this.#broken.set(id, uuid);
        if (uuid) this.#sources.add(JSON.stringify([uuid, id]));
        if (this.#broken.size > this.limit || this.#sources.size > this.limit) {
          throw new ProjectionLimitError("The invalid tool input count exceeded its limit.");
        }
      }
      return false;
    });
  }

  user(envelope: Readonly<Row>): Readonly<Row> {
    const source = stringValue(envelope["sourceToolAssistantUUID"]);
    return this.#filter(envelope, block => {
      const id = stringValue(block["tool_use_id"]);
      if (!id || block["type"] !== "tool_result") return true;
      const owner = source ?? this.#broken.get(id);
      if (owner ? !this.#sources.delete(JSON.stringify([owner, id])) : !this.#broken.has(id)) return true;
      if (this.#broken.get(id) === owner) this.#broken.delete(id);
      return !isToolInputParseFailure(block);
    });
  }

  result(projected: ResultProjection, visible: boolean): ResultProjection {
    if (!this.#interrupted || (projected.outcome === "completed" ? visible || this.#sawCall
      : projected.error?.code !== "CLAUDE_CODE_EXECUTION_FAILED")) return projected;
    return { ...projected, outcome: "failed", error: {
      code: "UPSTREAM_STREAM_INTERRUPTED", phase: "stream", retryable: false, stateMayHaveChanged: true,
      message: "The model stream ended before the tool input was complete.",
      recovery: "Check the last tool result before retrying the request."
    } };
  }

  #filter(envelope: Readonly<Row>, keep: (block: Row) => boolean): Readonly<Row> {
    const message = record(envelope["message"]);
    const content = message?.["content"];
    if (!Array.isArray(content)) return envelope;
    if (content.length > MAX_NATIVE_CONTENT_BLOCKS) throw new ProjectionLimitError("The native message exceeded the content-block limit.");
    const kept = content.filter(value => {
      const block = record(value);
      return block === undefined || keep(block);
    });
    return kept.length === content.length ? envelope : { ...envelope, message: { ...message, content: kept } };
  }
}

/** Work only on freshly decoded entries. Removed rows retain their original
 * positions so intact JSONL lines can be published byte for byte. */
export function pruneUnparsedToolCalls(rows: (Row | undefined)[], changed: Set<number>): Set<number> {
  const removed = new Set<number>();
  const parents = new Map<string, string | undefined>();
  const brokenIds = new Set<string>();
  const bySource = new Set<string>();
  const latest = new Map<string, boolean>();
  const blobs: number[] = [];

  for (const [index, row] of rows.entries()) {
    if (!row) continue;
    const message = record(row["message"]);
    const blocks = message?.["content"];
    if (!message || !Array.isArray(blocks)) continue;
    if (row["type"] === "api-request-blob") { blobs.push(index); continue; }
    const role = message["role"] ?? row["type"];
    if (role !== "assistant" && role !== "user") continue;
    if (role === "user" && brokenIds.size === 0) continue;
    const uuid = stringValue(row["uuid"]);
    const source = stringValue(row["sourceToolAssistantUUID"]);
    const scope = stringValue(row["parent_tool_use_id"]);
    const kept = blocks.filter(value => {
      const block = record(value);
      if (!block) return true;
      if (role === "assistant") {
        const id = block["type"] === "tool_use" && stringValue(block["id"]);
        if (!id) return true;
        const broken = isUnparsedToolInput(block["input"]);
        if (broken || brokenIds.has(id)) latest.set(JSON.stringify([scope, id]), broken);
        if (!broken) return true;
        brokenIds.add(id);
        if (uuid) bySource.add(JSON.stringify([uuid, id]));
        return false;
      }
      const id = stringValue(block["tool_use_id"]);
      if (!id || !brokenIds.has(id) || !isToolInputParseFailure(block)) return true;
      return source ? !bySource.has(JSON.stringify([source, id])) : !latest.get(JSON.stringify([scope, id]));
    });
    if (kept.length === blocks.length) continue;
    if (kept.length === 0) {
      if (uuid) parents.set(uuid, stringValue(row["parentUuid"]));
      removed.add(index);
      rows[index] = undefined;
      continue;
    }
    changed.add(index);
    message["content"] = kept;
    if (role === "user") {
      for (const key of ["toolUseResult", "tool_use_result"]) {
        const summary = stringValue(row[key]);
        if (summary && validationError(summary, true)) delete row[key];
      }
    }
  }

  // Request blobs are content-addressed. A damaged one cannot be edited in place.
  for (const index of blobs) {
    const blocks = record(rows[index]?.["message"])?.["content"];
    if (Array.isArray(blocks) && blocks.some(value => {
      const block = record(value);
      if (!block) return false;
      const id = stringValue(block["tool_use_id"]);
      return (block["type"] === "tool_use" && stringValue(block["id"]) && isUnparsedToolInput(block["input"]))
        || (id && brokenIds.has(id) && isToolInputParseFailure(block));
    })) {
      removed.add(index);
      rows[index] = undefined;
    }
  }

  if (parents.size > 0) {
    for (const [index, row] of rows.entries()) {
      if (!row) continue;
      let parent = stringValue(row["parentUuid"]);
      if (!parent || !parents.has(parent)) continue;
      const path = new Set<string>();
      while (parent && parents.has(parent)) {
        if (path.has(parent)) { parent = undefined; break; }
        path.add(parent);
        parent = parents.get(parent);
      }
      for (const id of path) parents.set(id, parent);
      if (parent) row["parentUuid"] = parent;
      else delete row["parentUuid"];
      changed.add(index);
    }
  }
  return removed;
}

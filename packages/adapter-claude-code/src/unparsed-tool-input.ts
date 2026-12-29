import { record, stringValue } from "./projection.js";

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

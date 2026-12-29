export const PI_REQUEST_WINDOW_STATUS = "joko-request-window";
export const PI_ON_DEMAND_SERVERS = ["joko-scheduler", "joko-document-tools", "joko-remote-host-tools",
  "joko_plugin_authoring", "joko_plugin_market", "joko_lsp",
  "joko_partner_routines", "joko_partner_workbench", "joko_partner_profile"];
export const PI_ON_DEMAND_COLLABORATION = ["create_worker", "create_workers", "create_paired_worker",
  "manage_paired_worker", "list_execution_targets"];
export const PI_CHILD_WINDOW_ERROR = "The subagent request exceeds the context window even with shortened tool results. Retry with smaller inputs.";

/** Serialized into the managed extension. Only the outgoing wire representation is
 * projected. Tool calls, persisted messages and attachment bytes stay intact. */
export function fitPiToolRequest(payload: unknown, contextWindow: number | undefined,
  observeImageRequest?: (tokens: number, window: number) => void): unknown {
  type Row = Record<string, unknown>;
  const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
  const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (!positive(contextWindow) || !record(payload)) return payload;
  const field = ["messages", "input", "contents"].find(key => Array.isArray(payload[key]));
  if (!field) return payload;
  const rows = payload[field] as unknown[];
  const isResult = (part: unknown) => record(part) && (part.type === "tool_result" || record(part.functionResponse));
  if (!rows.some(row => record(row) && (row.role === "tool" || row.type === "function_call_output"
    || (Array.isArray(row.content) && row.content.some(isResult))
    || (Array.isArray(row.parts) && row.parts.some(isResult))))) return payload;

  const config = field === "contents" && record(payload.config) ? payload.config : undefined;
  const limitKey = config?.maxOutputTokens != null ? "maxOutputTokens"
    : ["max_output_tokens", "max_completion_tokens", "max_tokens"].find(key => payload[key] != null);
  const ceiling = limitKey === "maxOutputTokens" ? config?.maxOutputTokens : limitKey && payload[limitKey];
  const thinking = record(payload.thinking) && payload.thinking.type === "enabled" ? payload.thinking.budget_tokens : undefined;
  const reserve = Math.max(positive(thinking) ? thinking + 1 : 0,
    Math.min(4096, Math.ceil(contextWindow / 8), positive(ceiling) ? ceiling : 4096));
  const overhead = [payload.instructions, payload.system, payload.tools, payload.tool_choice, payload.response_format,
    record(payload.text) ? payload.text.format : undefined, config?.systemInstruction, config?.tools,
    config?.responseSchema, config?.responseJsonSchema];

  // Count wire punctuation, allowing two more characters per field/element.
  // Charge non-ASCII UTF-16 units conservatively and images independently of base64 size.
  let hasImages = false;
  function estimate(messages: unknown[]): number {
    let units = 0;
    const wire = JSON.stringify([messages, ...overhead], (key, value: unknown) => {
      if (key) units += 2;
      if (record(value) && (value.type === "image" || value.type === "input_image" || value.type === "image_url"
        || (record(value.inlineData) && typeof value.inlineData.mimeType === "string" && value.inlineData.mimeType.startsWith("image/")))) {
        hasImages = true;
        units += 1200 * 4;
        return null;
      }
      return value;
    });
    for (let i = 0; i < wire.length; i++) units += wire.charCodeAt(i) < 128 ? 1 : 8;
    return Math.ceil(units / 4);
  }

  function preview(text: string, units: number): string {
    const notice = "\n[Tool output shortened to fit context. Request a smaller range if needed.]";
    if (text.length * 8 <= units) return text;
    let keep = 0;
    for (let i = 0; i < text.length; i++) {
      units -= text.charCodeAt(i) < 128 ? 1 : 8;
      if (units >= notice.length + 1) keep = i + 1;
      if (units < 0) {
        if (keep && /[\uD800-\uDBFF]/.test(text.charAt(keep - 1))) keep--;
        return text.slice(0, keep) + notice;
      }
    }
    return text;
  }

  function shorten(row: unknown, units: number): unknown {
    if (!record(row)) return row;
    const content = (value: unknown) => {
      if (typeof value === "string") return preview(value, units);
      if (!Array.isArray(value)) return value;
      return value.map((part: unknown) => record(part) && typeof part.text === "string"
        && (part.type === "text" || part.type === "input_text" || part.type === "output_text")
        ? { ...part, text: preview(part.text, units) } : part);
    };
    if (row.role === "tool") return { ...row, content: content(row.content) };
    if (row.type === "function_call_output") return { ...row, output: content(row.output) };
    if (Array.isArray(row.content) && row.content.some(isResult)) {
      return { ...row, content: row.content.map((block: unknown) => record(block) && block.type === "tool_result"
        ? { ...block, content: content(block.content) } : block) };
    }
    if (!Array.isArray(row.parts) || !row.parts.some(isResult)) return row;
    return { ...row, parts: row.parts.map((part: unknown) => {
      if (!record(part) || !record(part.functionResponse) || !record(part.functionResponse.response)) return part;
      const response = { ...part.functionResponse.response };
      for (const key of ["output", "error", "result"]) {
        if (typeof response[key] === "string") response[key] = preview(response[key], units);
      }
      return { ...part, functionResponse: { ...part.functionResponse, response } };
    }) };
  }

  let projected = rows;
  let cap = Math.max(32, Math.floor(contextWindow / 4));
  for (;;) {
    const available = contextWindow - estimate(projected);
    if (available >= reserve) {
      if (hasImages) observeImageRequest?.(contextWindow - available, contextWindow);
      const result = projected === rows ? payload : { ...payload, [field]: projected };
      if (!limitKey || !positive(ceiling) || ceiling <= available) return result;
      return limitKey === "maxOutputTokens" ? { ...result, config: { ...config, maxOutputTokens: available } }
        : { ...result, [limitKey]: available };
    }
    if (cap === 0) return null;
    const units = cap * 4;
    projected = rows.map(row => shorten(row, units));
    cap = cap === 32 ? 0 : Math.max(32, Math.floor(cap / 2));
  }
}

import { create } from "@bufbuild/protobuf";
import { McpInitializeIssue_Category as Category, McpInitializeIssueSchema, type McpInitializeIssue } from "@joko/contracts";

/** Recognize an authentication scheme, never a comma or Bearer inside a quoted parameter. */
function hasBearerChallenge(header: string): boolean {
  let quoted = false, start = 0;
  for (let at = 0; at <= header.length; at++) {
    if (quoted && header[at] === "\\") { at++; continue; }
    if (header[at] === '"') quoted = !quoted;
    else if (!quoted && (header[at] === "," || at === header.length)) {
      if (/^\s*bearer(?!\s*=)(?:\s|$)/iu.test(header.slice(start, at))) return true;
      start = at + 1;
    }
  }
  return false;
}

export class McpInitializeError extends Error {
  constructor(readonly issue: McpInitializeIssue) {
    super("MCP_INITIALIZE_FAILED " + Category[issue.category] + (issue.httpStatus ? " HTTP " + issue.httpStatus : ""));
  }
}

/** Per-handshake evidence. Ignore SDK text, response bodies and post-initialization traffic. */
export class McpInitializeAttempt {
  #pending = true;
  #issue: McpInitializeIssue | undefined;

  async request(send: (redirect: RequestRedirect) => Promise<Response>): Promise<Response> {
    if (!this.#pending) return send("error");
    let response: Response;
    try {
      // Inspect a rejected redirect without following it or sharing its Location.
      response = await send("manual");
    } catch (error) {
      if (this.#pending) this.#issue = create(McpInitializeIssueSchema, { category: Category.NETWORK });
      throw error;
    }
    const status = response.status;
    const category = status === 401
      ? hasBearerChallenge(response.headers.get("www-authenticate") ?? "") ? Category.BEARER_CHALLENGE : Category.UNAUTHORIZED
      : status >= 500 ? Category.HTTP_SERVER : status >= 400 ? Category.HTTP_CLIENT : status >= 300 ? Category.HTTP_REDIRECT : undefined;
    if (this.#pending) this.#issue = category === undefined ? undefined : create(McpInitializeIssueSchema, { category, httpStatus: status });
    if (category === Category.HTTP_REDIRECT) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("MCP redirect refused.");
    }
    return response;
  }

  finish(): void { this.#pending = false; this.#issue = undefined; }

  failure(error: unknown): unknown {
    const issue = this.#issue;
    this.finish();
    return issue ? new McpInitializeError(issue) : error;
  }
}

import { McpInitializeIssue_Category as Category, type McpInitializeIssue } from "@joko/contracts";
import type { MessageKey } from "../i18n.js";
import type { Translator } from "./types.js";

export function mcpInitializeMessage(issue: McpInitializeIssue, t: Translator): string {
  const key: MessageKey = issue.category === Category.UNAUTHORIZED ? "mcpApps.unauthorized"
    : issue.category === Category.BEARER_CHALLENGE ? "mcpApps.bearerChallenge"
    : issue.category === Category.HTTP_CLIENT || issue.category === Category.HTTP_REDIRECT ? "mcpApps.httpClientError"
    : issue.category === Category.HTTP_SERVER ? "mcpApps.httpServerError"
    : issue.category === Category.NETWORK ? "mcpApps.networkError" : "mcpApps.failed";
  return (issue.httpStatus && issue.httpStatus >= 300 && issue.httpStatus < 600 ? "HTTP " + issue.httpStatus + " · " : "") + t(key);
}

import { projectFeishuReads, projectGithubReads, type ProjectBusinessOperation } from "@joko/core";
import { z } from "zod";
import type { BridgeToolProvider } from "./mcp-router.js";
import type { ProjectReadCall } from "./project-business.js";

export type ProjectService = "github" | "feishu" | "xd-feishu";
export interface ProjectExtensionQuery {
  readonly service: ProjectService;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}
export interface ProjectExtensionRegistration {
  readonly service: ProjectService;
  readonly packageName: string;
  readonly tools: readonly string[];
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const keyword = z.string().trim().min(1).max(256);
const paging = {
  page_token: z.string().min(1).max(1024).optional(),
  page_size: z.int().min(1).max(50).optional()
};
const documentId = z.union([id, z.string().regex(/^https:\/\/[a-z0-9-]{1,63}\.(?:feishu\.cn|larksuite\.com)\/(?:wiki|docx)\/[A-Za-z0-9_-]{1,128}$/u)]);
const timestamp = z.union([z.string().regex(/^\d{1,15}$/u), z.int().min(0)]).optional();
const messageFilters = { start_time: timestamp, end_time: timestamp, sort_type: keyword.optional(), user_id_type: id.optional(), ...paging };
const ids = z.array(id).max(100).optional();
const feishu = {
  im_read_messages: z.strictObject({ container_id: id, container_id_type: id.optional(), ...messageFilters }),
  im_search_messages: z.strictObject({ query: keyword, chat_ids: ids, from_ids: ids, sender_ids: ids,
    message_type: keyword.optional(), chat_type: keyword.optional(), ...messageFilters }),
  wiki_read: z.strictObject({ node_id: id, space_id: id.optional() }),
  wiki_list_spaces: z.strictObject({ query: keyword.optional(), ...paging }),
  wiki_list_children: z.strictObject({ space_id: id, node_id: id }),
  docx_read: z.strictObject({ document_id: id }),
  docx_read_outline: z.strictObject({ url_or_document_id: documentId }),
  docx_search_blocks: z.strictObject({ url_or_document_id: documentId, keyword, max_results: z.int().min(1).max(50).optional() }),
  sheet_list_sheets: z.strictObject({ spreadsheet: id }),
  sheet_read_range: z.strictObject({ spreadsheet: id, sheet: keyword.optional(),
    range: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/u) }),
  bitable_list_tables: z.strictObject({ app_token: id }),
  bitable_list_fields: z.strictObject({ app_token: id, table_id: id }),
  bitable_list_records: z.strictObject({ app_token: id, table_id: id, ...paging })
} satisfies Record<typeof projectFeishuReads[number], z.ZodType>;

const githubFields = new Set((
  "owner repo org team_slug username path ref sha base head branch tag state state_reason sort direction page per_page limit "
  + "cursor first after query q order pr_number pull_number issue_number number commit_sha commit_id comment_id author committer "
  + "actor since until before type filter recursive affiliation permission role visibility anon all participating workflow_id run_id "
  + "job_id release_id check_name task environment title body labels label add_labels remove_labels assignees reviewers team_reviewers "
  + "names event name thread_id notification_id status conclusion line side start_line start_side"
).split(" "));
const githubArgs = z.record(z.string().refine(field => githubFields.has(field)),
  z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]));

export function projectExtensionQuery(operation: ProjectBusinessOperation, input: Readonly<Record<string, unknown>>): ProjectExtensionQuery | undefined {
  if (projectGithubReads.some(name => name === operation)) {
    const schema = operation === "github_info" ? z.strictObject({}) : operation === "github_list_tools"
      ? z.strictObject({ query: keyword.optional(), category: keyword.optional() }) : githubArgs;
    return { service: "github", name: operation, args: schema.parse(input) };
  }
  const legacy = operation.startsWith("xd_");
  const name = projectFeishuReads.find(item => (legacy ? "xd_" + item : item) === operation);
  if (!name) return;
  const args = feishu[name].parse(input);
  return { service: legacy ? "xd-feishu" : "feishu", name,
    args: name === "docx_read" || name === "wiki_read" ? { ...args, max_images: 0 } : args };
}

/** Match only a registered managed runtime. An external server cannot opt in
 * by advertising a familiar server or tool name. */
export function bindProjectExtension(query: ProjectExtensionQuery,
  active: () => readonly BridgeToolProvider[]): ProjectReadCall | undefined {
  const candidates = () => active().filter(provider => provider.projectExtension?.service === query.service);
  const choices = candidates();
  const provider = choices[0];
  if (choices.length !== 1 || !provider?.projectExtension) return;
  const { packageName, tools } = provider.projectExtension;
  const visible = (name: string) => tools.includes(name) && provider.tools.some(tool => tool.name === name && tool.modelVisible !== false);
  const nested = visible("call_tool");
  const available = (query.service === "github" ? projectGithubReads : projectFeishuReads)
    .filter(name => name !== "github_info" && name !== "github_list_tools" && (nested || visible(name)));
  if (!available.length) return;
  const extension = { query, packageName, assertCurrent: () => {
    const current = candidates();
    if (current.length !== 1 || current[0] !== provider) throw new Error("The project plugin selection changed.");
  } };
  const { name, args } = query;
  if (name === "github_info" || name === "github_list_tools") {
    const filter = [args["query"], args["category"]].filter((v): v is string => typeof v === "string")
      .map(value => value.toLowerCase().replaceAll(" ", "_"));
    const result = name === "github_info" ? { packageName, toolCount: available.length }
      : { tools: available.filter(tool => filter.every(part => tool.includes(part))) };
    return { serverId: provider.id, toolName: name, args, extension: { ...extension, catalog: result } };
  }
  if (!available.some(tool => tool === name)) return;
  return { serverId: provider.id, extension, ...(visible(name)
    ? { toolName: name, args } : { toolName: "call_tool", args: { name, args } }) };
}

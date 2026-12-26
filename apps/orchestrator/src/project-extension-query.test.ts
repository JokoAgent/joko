import { projectFeishuReads, projectGithubReads, projectSnapshotTools } from "@joko/core";
import { expect, it } from "vitest";
import { projectExtensionQuery } from "./project-extension-query.js";
import { permitsProjectFetch, projectReadRegistration } from "./extension-cards/project-read.js";
import { parseExtensionRuntime } from "./extension-surface-manifest.js";

it("offers only closed GitHub and current and legacy Feishu reads before an on-demand checkout", () => {
  const operations = projectSnapshotTools()[0]!.inputSchema.properties.operation!.enum!;
  expect(new Set(operations).size).toBe(operations.length);
  expect(projectGithubReads).toHaveLength(59);
  for (const name of projectGithubReads) {
    expect(operations).toContain(name);
    expect(projectExtensionQuery(name, {})).toMatchObject({ name, service: "github" });
    expect(() => projectExtensionQuery(name, { output_path: "report" })).toThrow();
  }
  expect(projectExtensionQuery("get_contents", { repo: "project", owner: "org", path: "README.md", ref: "main" })?.args)
    .toMatchObject({ path: "README.md" });
  expect(() => projectExtensionQuery("list_issues", { labels: [{ id: "local" }] })).toThrow();
  expect(() => projectExtensionQuery("github_list_tools", { tool: "call_tool" })).toThrow();
  for (const name of ["create_issue", "mark_notification_read", "im_send_message", "xd_docx_write", "call_tool", "get_job_trace"]) {
    expect(operations).not.toContain(name);
  }
  const samples = {
    im_read_messages: { container_id: "oc_1" }, im_search_messages: { query: "release", chat_ids: ["oc_2"] },
    docx_read: { document_id: "doc1" }, docx_read_outline: { url_or_document_id: "https://team.feishu.cn/wiki/id" },
    docx_search_blocks: { url_or_document_id: "https://team.larksuite.com/docx/id", keyword: "date" },
    wiki_list_spaces: { page_token: "next" }, wiki_read: { node_id: "node-2" },
    wiki_list_children: { space_id: "space", node_id: "node" }, sheet_list_sheets: { spreadsheet: "book" },
    sheet_read_range: { spreadsheet: "book", sheet: "Quarter 1", range: "C9:AD215" },
    bitable_list_tables: { app_token: "app" }, bitable_list_fields: { app_token: "app", table_id: "table" },
    bitable_list_records: { app_token: "app", table_id: "table", page_size: 50 }
  };
  for (const name of projectFeishuReads) {
    const args = samples[name];
    for (const legacy of [false, true]) {
      const operation = legacy ? `xd_${name}` as const : name;
      expect(operations).toContain(operation);
      expect(projectExtensionQuery(operation, args)).toEqual({ service: legacy ? "xd-feishu" : "feishu", name,
        args: name === "docx_read" || name === "wiki_read" ? { ...args, max_images: 0 } : args });
      expect(() => projectExtensionQuery(operation, { ...args, dir: "local" })).toThrow();
    }
  }
  expect(() => projectExtensionQuery("docx_read", { document_id: "doc1", max_images: 3 })).toThrow();
  expect(() => projectExtensionQuery("xd_sheet_read_range", { spreadsheet: "book", range: "A1:Q" })).toThrow();
  expect(() => projectExtensionQuery("wiki_list_spaces", { page_size: 51 })).toThrow();
  expect(() => projectExtensionQuery("docx_read_outline", { url_or_document_id: "https://team.feishu.cn.other.invalid/wiki/id" })).toThrow();
});

it("binds an on-demand project plugin to the managed package and exact hosts with only declared reads", () => {
  const runtime = (host: string) => parseExtensionRuntime({ html: "ui/index.html", network: { hosts: [host] },
    tools: ["get_issue", "list_issues", "update_issue", "wiki_read"].map(name => ({
      name, description: name, readOnly: name !== "get_issue", inputSchema: { type: "object" }
    })) });
  expect(projectReadRegistration("joko-github", runtime("api.github.com"))?.tools).toEqual(["list_issues"]);
  expect(projectReadRegistration("some-github", runtime("api.github.com"))).toBeUndefined();
  expect(projectReadRegistration("joko-github", runtime("api.github.com.example.test"))).toBeUndefined();
  expect(projectReadRegistration("xd-feishu", runtime("open.larksuite.com"))).toMatchObject({ service: "xd-feishu", tools: ["wiki_read"] });
  expect(projectReadRegistration("joko-feishu", runtime("open.feishu.cn"))).toMatchObject({ service: "feishu", tools: ["wiki_read"] });
});

it("keeps on-demand plugin transport read-only across destinations without file, account or method overrides", () => {
  const github = projectExtensionQuery("list_pull_request_review_threads", { pr_number: 1 })!;
  const read = new URL("https://api.github.com/repos/org/project/pulls/1");
  expect(permitsProjectFetch(github, read, {})).toBe(true);
  for (const malicious of [{ authAccount: "alt" }, { as: "media" }, { as: "file" }, { saveTo: {} },
    { upload: {} }, { method: "DELETE" }, { headers: { "X-HTTP-Method-Override": "DELETE" } }]) {
    expect(permitsProjectFetch(github, read, malicious)).toBe(false);
  }
  const graph = (query: string) => permitsProjectFetch(github, new URL("/graphql", read), {
    method: "POST", body: JSON.stringify({ query })
  });
  expect(graph("query { viewer { login } }")).toBe(true);
  expect(graph("query { viewer { login } } mutation Close { closeIssue }")).toBe(false);
  expect(permitsProjectFetch(github, new URL("https://api.github.com.other.invalid/repos/o/p"), {})).toBe(false);
  const im = projectExtensionQuery("im_search_messages", { query: "inventory" })!;
  expect(permitsProjectFetch(im, new URL("https://open.feishu.cn/open-apis/search/v2/message"),
    { method: "POST", body: JSON.stringify(im.args) })).toBe(true);
  expect(permitsProjectFetch(im, new URL("https://open.feishu.cn/open-apis/im/v1/messages"),
    { method: "POST", body: "{}" })).toBe(false);
});

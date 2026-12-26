import { projectFeishuReads, projectGithubReads } from "@joko/core";
import type { ProjectExtensionQuery, ProjectExtensionRegistration, ProjectService } from "../project-extension-query.js";
import type { ExtensionRuntimeDescriptor } from "../extension-surface-manifest.js";

const services: Record<ProjectService, { packages: readonly string[]; hosts: readonly string[] }> = {
  github: { packages: ["joko-github", "@joko/github"], hosts: ["api.github.com"] },
  feishu: { packages: ["joko-feishu", "@joko/feishu", "feishu", "joko-lark", "@joko/lark"],
    hosts: ["open.feishu.cn", "open.larksuite.com"] },
  "xd-feishu": { packages: ["xd-feishu", "@xd/feishu"], hosts: ["open.feishu.cn", "open.larksuite.com"] }
};

/** Match the approved package identity and exact service declaration, never
 * the extension display name or a wildcard host. */
export function projectReadRegistration(packageName: string, runtime: Pick<ExtensionRuntimeDescriptor, "network" | "tools">):
    ProjectExtensionRegistration | undefined {
  const service = (Object.keys(services) as ProjectService[]).find(key => services[key].packages.includes(packageName));
  if (!service || !runtime.network?.hosts.some(host => services[service].hosts.includes(host))) return;
  for (const { exchange } of runtime.network.secrets ?? []) {
    if (!exchange) continue;
    const url = URL.parse(exchange.url);
    if (!url || service === "github" || !services[service].hosts.includes(url.hostname)
      || !/^\/open-apis\/auth\/v3\/(?:tenant|app)_access_token(?:\/internal)?$/u.test(url.pathname)) return;
  }
  const allowed: readonly string[] = service === "github" ? projectGithubReads : projectFeishuReads;
  const tools = runtime.tools.filter(tool => tool.name === "call_tool" || tool.readOnly && allowed.includes(tool.name))
    .map(tool => tool.name);
  if (tools.length) return { service, packageName, tools };
}

/** Network capabilities in a project sandbox are strictly narrower than a
 * normal extension call, including after a redirect or credential refresh. */
export function permitsProjectFetch(query: ProjectExtensionQuery, url: URL, payload: Readonly<Record<string, unknown>>): boolean {
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.searchParams.has("_method")
    || !services[query.service].hosts.includes(url.hostname)
    || payload.authAccount !== undefined || payload.as !== undefined && payload.as !== "text"
    || ["upload", "uploadDir", "saveTo"].some(key => key in payload)) return false;
  if (payload.headers !== undefined && (!payload.headers || typeof payload.headers !== "object"
    || Object.entries(payload.headers).some(([key, value]) => !["accept", "content-type", "x-github-api-version", "user-agent"].includes(key.toLowerCase())
      || typeof value !== "string" || /octet-stream/iu.test(value)))) return false;
  const path = url.pathname;
  const method = payload.method ?? "GET";
  if (method === "GET" || method === "HEAD") {
    if (payload.body !== undefined) return false;
    return query.service === "github"
      ? /^\/(?:repos|orgs|users?|teams|search|notifications)(?:\/|$)/u.test(path)
        && !/\/(?:tarball|zipball|downloads|logs|zip)(?:\/|$)/u.test(path)
      : /^\/open-apis\/(?:docx|wiki|sheets|bitable|im|search)\//u.test(path)
        && !/\/(?:resources|images|files|download)(?:\/|$)/u.test(path);
  }
  if (method !== "POST" || typeof payload.body !== "string") return false;
  let body: Record<string, unknown>;
  try { body = JSON.parse(payload.body); } catch { return false; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (query.service === "github") {
    // Review threads have no REST equivalent. Permit a query document only.
    return path === "/graphql" && !url.search && query.name === "list_pull_request_review_threads"
      && Object.keys(body).every(key => ["query", "variables", "operationName"].includes(key))
      && typeof body.query === "string" && /^\s*(?:query\b|\{)/u.test(body.query)
      && !/\b(?:mutation|subscription)\b/iu.test(body.query);
  }
  if (query.name === "im_search_messages") return path === "/open-apis/search/v2/message";
  return query.name === "bitable_list_records"
    && path === "/open-apis/bitable/v1/apps/" + query.args.app_token + "/tables/" + query.args.table_id + "/records/search";
}

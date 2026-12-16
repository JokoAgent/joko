import type { ScheduleScriptCapabilityContext } from "./schedule-script-runner.js";
import { GithubReadService, type GithubReadServiceOptions } from "./github-read-service.js";

export const githubMethods = [
  { method: "github.get_pr_status", description: "Read a GitHub pull request without associating or watching it." },
  { method: "github.get_pr_changes", description: "Read observed changes after a cursor. Reads do not acknowledge changes." },
  { method: "github.get_pr_details", description: "Read checks, threads, comments, reviews or branch protection for a GitHub pull request." }
].map(entry => ({ ...entry, capability: "github.read" as const, params: "{pr:{url}|{repo,number},freshness?,kind?,after?,limit?,item?}" }));

/** Script observations have a separate, bounded cursor history. They never touch task delivery or watcher watermarks. */
export class ScheduleScriptGithub {
  readonly #service: GithubReadService;

  constructor(options: GithubReadServiceOptions | { readonly service: GithubReadService }) {
    this.#service = "service" in options ? options.service : new GithubReadService(options);
  }

  read(method: string, params: Readonly<Record<string, unknown>>, context: ScheduleScriptCapabilityContext) {
    return this.#service.readForSchedule(method, params, context);
  }
}

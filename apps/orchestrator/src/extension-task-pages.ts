import { createHash } from "node:crypto";
import { EXTENSION_HOST_UI_PERMISSION, isExtensionHostUiId, isExtensionTaskPageId } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { z } from "zod";
import type { ExtensionCatalogManager } from "./extension-catalog.js";
import { ExtensionTaskFailure, type ExtensionTaskOwner } from "./extension-tasks.js";

const PAGES = "extension-page-tasks";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value,
  (_, item: unknown) => typeof item === "bigint" ? item.toString() : item)).digest("hex");
const title = z.string().max(100).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).trim().min(1);
const detail = z.string().max(500).regex(/^[^\0\p{Cf}]+$/u).trim().min(1).nullish();
const phase = z.enum(["idle", "running", "needs-interaction", "completed", "error"]);
const creation = z.strictObject({ requestKey: z.string().min(1).max(200).refine(key => !!key.trim()), title, viewId: z.string().refine(isExtensionHostUiId) });
const patch = z.strictObject({ taskId: z.string().refine(isExtensionTaskPageId), title: title.optional(),
  preview: detail, hoverText: detail, phase: phase.optional(), unread: z.literal(true).optional() });
interface Page {
  readonly extensionId: string; readonly resourceId: string; readonly installation: string;
  readonly source: string; readonly fingerprint: string; readonly viewId: string;
  readonly title: string; readonly hoverText: string; readonly preview: string;
  readonly phase: z.infer<typeof phase>; readonly unread: boolean; readonly archived: boolean;
}
const fail = (code: ConstructorParameters<typeof ExtensionTaskFailure>[0], message: string): never => { throw new ExtensionTaskFailure(code, message); };

/** Page tasks own presentation only. They never allocate a native session,
 * task queue, workspace or model, and are not ordinary task receipts. */
export class ExtensionTaskPages {
  constructor(readonly options: {
    readonly store: OperationalStore;
    readonly catalog: Pick<ExtensionCatalogManager, "get">;
    readonly assertOwner: (owner: ExtensionTaskOwner) => void;
    readonly redact: (text: string) => string;
  }) {}
  #view(owner: ExtensionTaskOwner, viewId: string) {
    this.options.assertOwner(owner);
    const extension = this.options.catalog.get(owner.extensionId);
    const view = extension.hostUi?.views.find(candidate => candidate.id === viewId && candidate.scope === "task");
    if (!view || !extension.hostUi || extension.hostUi.extensionEntry !== extension.runtime?.extensionEntry
      || !extension.permissions.some(item => item.id === "runtime-managed-tasks" && item.granted)
      || !extension.permissions.some(item => item.id === EXTENSION_HOST_UI_PERMISSION && item.granted))
      return fail("PERMISSION_DENIED", "The installed plugin has no approved task page with this ID.");
    return { view, source: hash([owner.installation, extension.owner, extension.hostUi.extensionEntry, view]), revision: extension.revision };
  }
  #read(pageId: string, extensionId?: string) {
    const row = isExtensionTaskPageId(pageId) && this.options.store.findSetting<Page>("service", PAGES, pageId);
    if (!row || extensionId !== undefined && extensionId !== row.value.extensionId)
      return fail("TASK_NOT_FOUND", "This plugin page is unavailable.");
    const page = row.value;
    const authority = this.#view({ ...page, signal: new AbortController().signal, assertCurrent: () => {} }, page.viewId);
    if (authority.source !== page.source) return fail("TASK_NOT_FOUND", "The original plugin page changed.");
    const { title, hoverText, preview, phase, unread, archived } = page;
    return { page, revision: row.revision, authority, presentation: { extensionId: page.extensionId, extensionRevision: { value: authority.revision },
      pageId, pageRevision: { value: row.revision }, title, hoverText, preview, phase, unread, archived,
      installationId: page.installation, updatedAt: row.updatedAt } };
  }
  list() {
    return this.options.store.listSettings("service", PAGES).flatMap(row => {
      try { return [this.#read(row.key).presentation]; }
      catch { return []; }
    }).sort((left, right) => right.updatedAt - left.updatedAt || left.pageId.localeCompare(right.pageId));
  }
  view(extensionId: string, revision: bigint, pageId: string) {
    const { page, authority } = this.#read(pageId, extensionId);
    if (page.archived || revision !== authority.revision) return fail("PERMISSION_DENIED", "The original page is no longer active.");
    return authority.view;
  }
  update(extensionId: string, expected: bigint, pageId: string, expectedPage: bigint, change: "markRead" | boolean) {
    const { page, revision, authority } = this.#read(pageId, extensionId);
    if (expected !== authority.revision || expectedPage !== revision) return fail("STALE_REVISION", "The original page changed.");
    const next: Page = change === "markRead" ? { ...page, unread: false } : { ...page, unread: false, archived: change, phase: "idle" };
    this.options.store.setSetting("service", PAGES, pageId, next);
    return this.#read(pageId, extensionId).presentation;
  }
  request(owner: ExtensionTaskOwner, request: Record<string, unknown>) {
    const { kind, type: _type, callId: _callId, ...input } = request;
    this.options.assertOwner(owner);
    const present = (taskId: string, page: Page) =>
      ({ taskId, title: page.title, viewId: page.viewId, status: page.archived ? "archived" : "active" });
    const checked = (value: string) => this.options.redact(value) === value ? value
      : fail("INVALID_REQUEST", "Protected contents cannot be shown in a plugin page label.");
    if (kind === "createPage") {
      const parsed = creation.safeParse(input);
      if (!parsed.success) return fail("INVALID_REQUEST", "Invalid plugin page creation.");
      const { requestKey, title, viewId } = parsed.data;
      const { source } = this.#view(owner, viewId);
      const taskId = "plugin-page-" + hash([owner.extensionId, owner.installation, requestKey]);
      const fingerprint = hash([source, title]);
      if (this.options.store.findSetting("service", PAGES, taskId)) {
        const { page } = this.#read(taskId, owner.extensionId);
        if (page.fingerprint !== fingerprint) return fail("IDEMPOTENCY_CONFLICT", "The page creation key already has different content.");
        return present(taskId, page);
      }
      const page: Page = { extensionId: owner.extensionId, installation: owner.installation, resourceId: owner.resourceId,
        source, viewId, fingerprint, title: checked(title), hoverText: "", preview: "", phase: "idle", unread: false, archived: false };
      this.options.store.setSetting("service", PAGES, taskId, page);
      return present(taskId, page);
    }
    const parsed = patch.safeParse(input);
    if (kind !== "updatePage" || !parsed.success || Object.keys(input).every(key => key === "taskId" || input[key] === undefined))
      return fail("INVALID_REQUEST", "Invalid plugin page update.");
    const data = parsed.data;
    const { page } = this.#read(data.taskId, owner.extensionId);
    if (page.installation !== owner.installation || page.resourceId !== owner.resourceId)
      return fail("TASK_NOT_FOUND", "The original installation is unavailable.");
    const next: Page = { ...page, title: checked(data.title ?? page.title),
      hoverText: data.hoverText === undefined ? page.hoverText : checked(data.hoverText?.replace(/\s+/gu, " ") ?? ""),
      preview: data.preview === undefined ? page.preview : checked(data.preview ?? ""),
      phase: page.archived ? "idle" : data.phase ?? page.phase, unread: !page.archived && (data.unread ?? page.unread) };
    this.options.store.setSetting("service", PAGES, data.taskId, next);
    return present(data.taskId, next);
  }
}

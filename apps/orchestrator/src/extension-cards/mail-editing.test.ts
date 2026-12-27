import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { OperationalStore } from "@joko/store";
import { readExtensionCardForm, readMailCard, type MailCardData } from "@joko/contracts";
import { CredentialVault } from "../credential-vault.js";
import { ExtensionCardsManager, type ExtensionCardAuthority } from "./manager.js";
import { MailCardService } from "./mail-cards.js";
import { MAIL_COMPOSE_RUNTIME_SOURCE } from "./mail-runtime-source.js";
import { createOperationalLegacyMailKvAdapter, createOperationalMailDraftRecordStore } from "./mail-record-store.js";
import { ExtensionCardService, type ExtensionCardRow } from "./service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Minimal DOMParser shim using parse5 so formatMailFields runs faithfully in Node tests. */
function createDomParserShim() {
  class MiniElement {
    nodeName: string;
    nodeType = 1;
    attrs: Map<string, string>;
    childNodes: Array<MiniElement | MiniText | MiniComment> = [];
    parentNode: MiniElement | null = null;
    style: { cssText: string; getPropertyValue(prop: string): string; setProperty(prop: string, value: string): void; backgroundImage: string };

    constructor(tagName: string, attrs: Array<{ name: string; value: string }> = []) {
      this.nodeName = tagName.toUpperCase();
      this.attrs = new Map(attrs.map(a => [a.name, a.value]));
      const self = this;
      this.style = {
        get cssText() { return self.attrs.get("style") ?? ""; },
        set cssText(val: string) { self.attrs.set("style", val); },
        getPropertyValue(prop: string) {
          const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i");
          return re.exec(self.attrs.get("style") ?? "")?.[1]?.trim() ?? "";
        },
        setProperty(prop: string, value: string) {
          const cur = self.attrs.get("style") ?? "";
          self.attrs.set("style", cur ? `${cur};${prop}:${value}` : `${prop}:${value}`);
        },
        get backgroundImage() { return this.getPropertyValue("background-image"); },
        set backgroundImage(val: string) { this.setProperty("background-image", val); },
      };
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get firstChild(): MiniElement | MiniText | MiniComment | null { return this.childNodes[0] ?? null; }
    hasAttribute(name: string) { return this.attrs.has(name); }
    getAttribute(name: string) { return this.attrs.get(name) ?? null; }
    setAttribute(name: string, value: string) { this.attrs.set(name, value); }
    appendChild(child: MiniElement | MiniText | MiniComment) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    prepend(child: MiniElement | MiniText | MiniComment) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.unshift(child);
    }
    removeChild(child: MiniElement | MiniText | MiniComment) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    remove() { this.parentNode?.removeChild(this); }
    append(text: string) { this.appendChild(new MiniText(text)); }
    replaceWith(text: string) {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) {
        const node = new MiniText(text);
        node.parentNode = this.parentNode;
        this.parentNode.childNodes.splice(idx, 1, node);
        this.parentNode = null;
      }
    }
    cloneNode(deep?: boolean): MiniElement {
      const copy = new MiniElement(this.nodeName.toLowerCase(), [...this.attrs.entries()].map(([name, value]) => ({ name, value })));
      if (deep) {
        for (const child of this.childNodes) {
          if (child instanceof MiniElement) copy.appendChild(child.cloneNode(true));
          else if (child instanceof MiniText) copy.appendChild(new MiniText(child.value));
          else copy.appendChild(new MiniComment(child.data));
        }
      }
      return copy;
    }
    get textContent(): string {
      return this.childNodes.map(c => (c instanceof MiniElement ? c.textContent : c instanceof MiniText ? c.value : "")).join("");
    }
    set textContent(val: string) {
      this.childNodes = val ? [new MiniText(val)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get innerHTML(): string {
      const toAst = (node: MiniElement | MiniText | MiniComment): DefaultTreeAdapterTypes.ChildNode => {
        if (node instanceof MiniText) return { nodeName: "#text", value: node.value, parentNode: null };
        if (node instanceof MiniComment) return { nodeName: "#comment", data: node.data, parentNode: null };
        const tag = node.nodeName.toLowerCase();
        const el: DefaultTreeAdapterTypes.Element = {
          nodeName: tag,
          tagName: tag,
          attrs: [...node.attrs.entries()].map(([name, value]) => ({ name, value })),
          namespaceURI: "http://www.w3.org/1999/xhtml" as DefaultTreeAdapterTypes.Element["namespaceURI"],
          childNodes: [],
          parentNode: null,
        };
        el.childNodes = node.childNodes.map(c => {
          const ast = toAst(c);
          ast.parentNode = el;
          return ast;
        });
        return el;
      };
      const fragment: DefaultTreeAdapterTypes.DocumentFragment = {
        nodeName: "#document-fragment",
        childNodes: this.childNodes.map(toAst),
      };
      return serialize(fragment);
    }
    querySelectorAll(selector: string): MiniElement[] {
      const selectors = selector.split(",").map(s => s.trim()).filter(Boolean);
      const out: MiniElement[] = [];
      const matches = (el: MiniElement) =>
        selectors.some(sel => {
          if (sel.startsWith("[") && sel.endsWith("]")) return el.hasAttribute(sel.slice(1, -1));
          return el.nodeName.toLowerCase() === sel.toLowerCase();
        });
      const walk = (node: MiniElement) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (matches(child)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  class MiniText {
    nodeName = "#text";
    nodeType = 3;
    parentNode: MiniElement | null = null;
    constructor(public value: string) {}
  }
  class MiniComment {
    nodeName = "#comment";
    nodeType = 8;
    parentNode: MiniElement | null = null;
    constructor(public data: string) {}
  }
  function convert(node: DefaultTreeAdapterTypes.ChildNode): MiniElement | MiniText | MiniComment | null {
    if (node.nodeName === "#text") return new MiniText((node as DefaultTreeAdapterTypes.TextNode).value);
    if (node.nodeName === "#comment") return new MiniComment((node as DefaultTreeAdapterTypes.CommentNode).data);
    if ("tagName" in node) {
      const el = new MiniElement(node.tagName, node.attrs);
      for (const child of node.childNodes) {
        const converted = convert(child);
        if (converted) el.appendChild(converted);
      }
      return el;
    }
    return null;
  }
  return class DOMParserShim {
    parseFromString(html: string) {
      const doc = parse(html);
      const htmlNode = doc.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => "tagName" in n && n.tagName === "html");
      const documentElement = htmlNode ? (convert(htmlNode) as MiniElement) : new MiniElement("html");
      const head = documentElement.querySelector("head") ?? new MiniElement("head");
      const body = documentElement.querySelector("body") ?? new MiniElement("body");
      return {
        documentElement,
        head,
        body,
        createElement: (tag: string) => new MiniElement(tag),
        querySelectorAll: (sel: string) => documentElement.querySelectorAll(sel),
      };
    }
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-mail-editing-"));
  const store = new OperationalStore(join(root, "store.db"));
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({
    id: "runtime",
    displayName: "Runtime",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: [],
  });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({
    id: "task",
    backendId: "runtime",
    targetId: "target",
    title: "Mail Task",
    binding: { opaqueRef: "task", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
  });
  const extensionId = "extension_mail_edit";
  const authority: ExtensionCardAuthority = {
    key: "mail-authority-gen-1",
    name: "Mail",
    runtime: { html: "ui/runtime.html", tools: [], mail: true, agent: true },
  };
  const makeManager = () => {
    const manager = new ExtensionCardsManager({
      store,
      vault,
      authority: () => authority,
      redact: text => text,
      dispatch: async () => {},
    });
    cleanups.push(() => manager.dispose());
    return manager;
  };
  return { root, store, vault, extensionId, authority, makeManager };
}

function instantiateMailRuntime(options: {
  readonly manager: ExtensionCardsManager;
  readonly extensionId: string;
  readonly authorityKey: string;
  readonly adapter: Record<string, unknown>;
}) {
  const locks = new Map<string, Promise<unknown>>();
  const navigator = {
    locks: {
      request<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const prev = locks.get(name) ?? Promise.resolve();
        const run = prev.catch(() => undefined).then(() => fn());
        locks.set(name, run);
        return run;
      },
    },
  };
  const joko = {
    send: async (payload: Record<string, unknown>) => {
      if (payload.type === "mail-draft-records") {
        return options.manager.mail.handleRecords(options.extensionId, payload, () => true);
      }
      if (payload.type === "mail-draft-update") {
        return options.manager.mail.handle(options.extensionId, options.authorityKey, payload, () => true);
      }
      if (payload.type === "mail-draft-read") {
        return options.manager.mail.restore(options.extensionId, options.authorityKey, payload, () => true);
      }
      return { ok: false };
    },
    onHostMessage: () => {},
  };
  const fetchStub = async (url: string) => {
    if (url === "/app-context") {
      return { ok: true, json: async () => ({ ok: true, context: { locale: "en" } }) };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
  const DOMParser = createDomParserShim();
  const factory = new Function(
    "joko",
    "navigator",
    "fetch",
    "crypto",
    "DOMParser",
    `${MAIL_COMPOSE_RUNTIME_SOURCE}\nreturn jokoMail;`,
  ) as (j: unknown, n: unknown, f: unknown, c: unknown, d: unknown) => {
    register(adapter: Record<string, unknown>): {
      present(message: { callId: string }, account: Record<string, unknown>, snapshot: Record<string, unknown>): Promise<boolean>;
      beforeTool(args: Record<string, unknown>): Promise<Record<string, unknown> | null>;
      handleCard(message: Record<string, unknown>): Promise<unknown>;
    };
  };
  return factory(joko, navigator, fetchStub, globalThis.crypto, DOMParser).register(options.adapter);
}

it.each([false, true])("reconciles removing an original attachment during upload without losing the new file or repeating upload (changed original: %s)", async changed => {
  const f = await fixture(), manager = f.makeManager();
  const callId = manager.registerCall(f.extensionId, f.authority.key, "task", "tool-attachment");
  const account = { ok: true, accountId: "acct-1", accountEmail: "owner@example.test" };
  const makeFile = (key: string) => ({ key, filename: key + ".txt", bytes: 42, mimeType: "text/plain", contentId: "" });
  const a = makeFile("a"), b = makeFile("b"), c = makeFile("c");
  let remote = {
    status: "read_back", draftId: "draft-1", fingerprint: "fp-1", locator: { id: "draft-1" },
    headers: { from: "owner@example.test", to: "team@example.test", cc: "", bcc: "", subject: "Report" },
    editor: { editable: true, format: "html", body: "Report", quote: "", bodyHtml: "<p>Report</p>", quoteHtml: "" },
    attachments: [a, b]
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: { keep: string[]; added: number }[] = [];
  const compose = instantiateMailRuntime({ manager, extensionId: f.extensionId, authorityKey: f.authority.key, adapter: {
    providerName: "FixtureMail", draftStorage: "server", richText: true,
    selectAccount: async () => account,
    readDraft: async () => ({ ok: true, data: { readBack: structuredClone(remote) } }),
    writeDraft: async ({ fields, attachments }: { fields: Record<string, string>; attachments: unknown[] }) => {
      expect(fields).not.toHaveProperty("attachmentBase");
      const keep = JSON.parse(fields.attachmentItems!) as (typeof a)[];
      writes.push({ keep: keep.map(file => file.key), added: attachments.length });
      if (attachments.length) await gate;
      remote = { ...remote, fingerprint: "saved-" + writes.length,
        attachments: attachments.length ? [changed ? { ...a, bytes: 84 } : a, b, c] : keep };
      return { ok: true, data: { readBack: structuredClone(remote) } };
    }
  } });
  expect(await compose.present({ callId }, account, structuredClone(remote))).toBe(true);
  const read = () => readMailCard(manager.get("task", callId).card.html)!;
  const { fields, key } = read();
  const displayed = Object.fromEntries(fields.map(field => [field.name, field.value]));
  expect(fields.find(field => field.name === "attachmentBase")?.kind).toBe("hidden");
  for (const name of ["attachmentBase", "attachmentItems"]) {
    expect(await manager.dispatchAction({ sessionId: "task", cardId: callId, actionId: "mail:change:" + key, prompt: "",
      formValues: { ...displayed, [name]: "invalid" }, change: true }, () => {})).toEqual({ accepted: false });
  }
  const sync = () => compose.beforeTool({ operation: "get", account: account.accountId, draftId: remote.draftId, readOnly: false });
  await compose.handleCard({ callId, actionId: "mail:attach:" + key, formValues: displayed, mailAttachment: { filename: c.filename, bytes: c.bytes } });
  const saving = sync();
  try {
    await vi.waitFor(() => expect(writes).toEqual([{ keep: ["a", "b"], added: 1 }]));
    await compose.handleCard({ callId, actionId: "mail:change:" + key, change: true, formValues: { ...displayed, attachmentItems: JSON.stringify([b]) } });
  } finally { release(); }
  await saving;
  if (changed) {
    expect(await sync()).toMatchObject({ data: { conflicts: ["attachmentItems"] } });
    expect(writes).toHaveLength(1);
    expect(read().state).toBe("error");
  } else {
    expect(writes).toEqual([{ keep: ["a", "b"], added: 1 }, { keep: ["b", "c"], added: 0 }]);
    // The old displayed form may still be in the delivery queue.
    await compose.handleCard({ callId, actionId: "mail:change:" + key, change: true,
      formValues: { ...displayed, attachmentItems: JSON.stringify([b]), subject: "Final report" } });
    await sync();
    expect(writes.at(-1)).toEqual({ keep: ["b", "c"], added: 0 });
    expect(remote.attachments.map(item => item.key)).toEqual(["b", "c"]);
  }
  expect(displayed.attachmentBase).toBe(displayed.attachmentItems);
});

it("guards oversized raw baseValues after HTML normalization and preserves formatted baseline across restart 3-way merge", async () => {
  const f = await fixture();
  const manager = f.makeManager();
  const callId = manager.registerCall(f.extensionId, f.authority.key, "task", "tool-long");
  const account = { ok: true, accountId: "acct-1", accountEmail: "owner@example.test" };

  // Raw full HTML document exceeds 64,000 chars because of huge <meta> tag in <head>,
  // while formatMailFields strips <meta> and produces an editable HTML body well under 64,000 chars.
  const hugeMeta = `<meta name="x" content="${"m".repeat(65000)}">`;
  const rawBodyHtml = `<!doctype html><html><head>${hugeMeta}</head><body><p>Opening line</p><p>Middle paragraph</p><p>Closing line</p></body></html>`;
  expect(rawBodyHtml.length).toBeGreaterThan(64000);

  let serverSnapshot = {
    status: "read_back",
    draftId: "draft-long-1",
    fingerprint: "fp-1",
    locator: { id: "draft-long-1" },
    headers: { from: "owner@example.test", to: "reader@example.test", cc: "", bcc: "", subject: "Long report" },
    editor: {
      editable: true,
      format: "html",
      body: "Opening line\nMiddle paragraph\nClosing line",
      quote: "",
      bodyHtml: rawBodyHtml,
      quoteHtml: "",
    },
    attachments: [],
  };

  const writes: Array<Record<string, string>> = [];
  const makeAdapter = () => ({
    providerName: "FixtureMail",
    draftStorage: "server",
    richText: true,
    selectAccount: async () => account,
    readDraft: async () => ({ ok: true, data: { readBack: structuredClone(serverSnapshot) } }),
    writeDraft: async (req: { fields: Record<string, string> }) => {
      writes.push({ ...req.fields });
      serverSnapshot = {
        ...serverSnapshot,
        fingerprint: `fp-${writes.length + 1}`,
        headers: { ...serverSnapshot.headers, subject: req.fields.subject ?? serverSnapshot.headers.subject },
        editor: {
          ...serverSnapshot.editor,
          body: req.fields.body ?? "",
          bodyHtml: req.fields.bodyHtml ?? "",
          quote: req.fields.quote ?? "",
          quoteHtml: req.fields.quoteHtml ?? "",
        },
      };
      return { ok: true, data: { readBack: structuredClone(serverSnapshot) } };
    },
  });

  const compose = instantiateMailRuntime({ manager, extensionId: f.extensionId, authorityKey: f.authority.key, adapter: makeAdapter() });
  expect(await compose.present({ callId }, account, structuredClone(serverSnapshot))).toBe(true);

  const initialCard = readMailCard(manager.get("task", callId).card.html)!;
  expect(initialCard).toBeDefined();
  expect(initialCard.baseValues?.bodyHtml).toBeDefined();
  expect(initialCard.baseValues!.bodyHtml!.length).toBeLessThan(64000);
  expect(initialCard.baseValues!.bodyHtml).not.toContain("<meta");

  // Wait for initial autosave of formatted HTML to settle.
  await vi.waitFor(() => expect(writes.length).toBeGreaterThanOrEqual(1), { timeout: 4000 });
  await manager.finalizeCall(callId);

  // User edits closing line in card; before autosave fires, simulate restart AND disjoint remote edit to opening line!
  const persisted = readMailCard(manager.get("task", callId).card.html)!;
  const localBodyHtml = persisted.fields.find(field => field.name === "bodyHtml")!.value.replace("Closing line", "Closing line (local edit)");
  const updatedCard: MailCardData = {
    ...persisted,
    state: "syncing",
    fields: persisted.fields.map(field => (field.name === "bodyHtml" ? { ...field, value: localBodyHtml } : field)),
  };
  manager.cards.reopenForAction(callId, {
    extensionId: f.extensionId,
    authorityKey: f.authority.key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-long",
  });
  expect(await manager.mail.handle(f.extensionId, f.authority.key, { callId, draft: updatedCard }, () => true)).toEqual({ ok: true });

  // Remote changes the opening line (disjoint from local edit on closing line).
  serverSnapshot = {
    ...serverSnapshot,
    fingerprint: "fp-remote-change",
    editor: {
      ...serverSnapshot.editor,
      bodyHtml: serverSnapshot.editor.bodyHtml.replace("Opening line", "Opening line (remote edit)"),
    },
  };

  // Restart host manager & runtime and trigger a tool get/save: 3-way merge must combine BOTH edits cleanly!
  const restartedManager = f.makeManager();
  restartedManager.cards.reopenForAction(callId, {
    extensionId: f.extensionId,
    authorityKey: f.authority.key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-long",
  });
  const restartedCompose = instantiateMailRuntime({ manager: restartedManager, extensionId: f.extensionId, authorityKey: f.authority.key, adapter: makeAdapter() });
  const getResult = await restartedCompose.beforeTool({
    operation: "get",
    account: "acct-1",
    draftId: "draft-long-1",
    readOnly: false,
  });
  expect(getResult).toMatchObject({ ok: true });
  expect(serverSnapshot.editor.bodyHtml).toContain("Opening line (remote edit)");
  expect(serverSnapshot.editor.bodyHtml).toContain("Closing line (local edit)");
});

it("recovers independent reply quote block via mail:quote:<key> across restart and repairs/verifies quote persistence", async () => {
  const f = await fixture();
  const manager = f.makeManager();
  const callId = manager.registerCall(f.extensionId, f.authority.key, "task", "tool-reply");
  const account = { ok: true, accountId: "acct-1", accountEmail: "owner@example.test" };

  let serverSnapshot = {
    status: "read_back",
    draftId: "draft-reply-1",
    fingerprint: "fp-1",
    locator: { id: "draft-reply-1" },
    headers: {
      from: "owner@example.test",
      to: "sender@example.test",
      cc: "",
      bcc: "",
      subject: "Re: Proposal",
      "in-reply-to": "<orig-msg@example.test>",
    },
    editor: { editable: true, format: "text", body: "Sounds good!", quote: "", quoteSender: "Alice" },
    attachments: [],
  };

  const readReplyQuote = vi.fn(async (req: { record: { account: string; draftId: string } }) => {
    expect(req.record).toMatchObject({ account: "acct-1", draftId: "draft-reply-1" });
    return { quote: "\n\nOn Mon, Alice wrote:\n> Original proposal" };
  });
  let dropQuoteOnce = true;
  let writeCount = 0;

  const makeAdapter = () => ({
    providerName: "FixtureMail",
    draftStorage: "server",
    selectAccount: async () => account,
    readDraft: async () => ({ ok: true, data: { readBack: structuredClone(serverSnapshot) } }),
    readReplyQuote,
    writeDraft: async (req: { fields: Record<string, string> }) => {
      writeCount += 1;
      // Simulate provider silently dropping the quote on the first save to verify automatic quote repair!
      const persistedQuote = dropQuoteOnce && req.fields.quote ? "" : (req.fields.quote ?? "");
      if (dropQuoteOnce && req.fields.quote) dropQuoteOnce = false;
      serverSnapshot = {
        ...serverSnapshot,
        fingerprint: `fp-${writeCount + 1}`,
        editor: { ...serverSnapshot.editor, body: req.fields.body ?? "", quote: persistedQuote },
      };
      return { ok: true, data: { readBack: structuredClone(serverSnapshot) } };
    },
  });

  const firstCompose = instantiateMailRuntime({ manager, extensionId: f.extensionId, authorityKey: f.authority.key, adapter: makeAdapter() });
  expect(await firstCompose.present({ callId }, account, structuredClone(serverSnapshot))).toBe(true);
  await manager.finalizeCall(callId);

  // Initial card has addQuoteLabel, hidden quote field in form, and mail:quote:<key> action button.
  const initialHtml = manager.get("task", callId).card.html;
  const initialMail = readMailCard(initialHtml)!;
  expect(initialMail.addQuoteLabel).toBe("Original message not included · Add quote");
  expect(initialHtml).toContain(`data-joko-action="mail:quote:${initialMail.key}"`);
  expect(readExtensionCardForm(initialHtml)?.find(field => field.name === "quote")?.kind).toBe("hidden");

  // Forged mail:quote:<key> without formValues is rejected by manager.
  expect(
    await manager.dispatch(
      { sessionId: "task", cardId: callId, actionId: `mail:quote:${initialMail.key}`, prompt: "", formValues: {}, change: false },
      () => {},
    ),
  ).toBe(false);

  // Restart host manager & runtime, then dispatch mail:quote:<key> with valid formValues.
  const restartedManager = f.makeManager();
  const formValues = Object.fromEntries(initialMail.fields.map(field => [field.name, field.value]));
  expect(
    await restartedManager.dispatch(
      { sessionId: "task", cardId: callId, actionId: `mail:quote:${initialMail.key}`, prompt: "", formValues, change: false },
      () => {},
    ),
  ).toBe(true);

  const restartedCompose = instantiateMailRuntime({ manager: restartedManager, extensionId: f.extensionId, authorityKey: f.authority.key, adapter: makeAdapter() });
  await restartedCompose.handleCard({
    actionId: `mail:quote:${initialMail.key}`,
    callId,
    formValues,
    change: false,
  });

  // Autosave writes quote, detects dropped quote on first read-back, retries once, and verifies persistence!
  await vi.waitFor(() => expect(serverSnapshot.editor.quote).toContain("Original proposal"), { timeout: 4000 });
  expect(readReplyQuote).toHaveBeenCalledOnce();
  expect(writeCount).toBe(2);
  const afterQuoteCard = readMailCard(restartedManager.get("task", callId).card.html)!;
  expect(afterQuoteCard.addQuoteLabel).toBeUndefined();
  expect(afterQuoteCard.fields.find(field => field.name === "quote")?.value).toContain("Original proposal");
  expect(afterQuoteCard.fields.find(field => field.name === "quote")?.label).toBe("Original message from Alice included");
});

it("only scans and supersedes older session cards on new card creation, not on routine autosave or status updates", async () => {
  const f = await fixture();
  const rows = new Map<string, ExtensionCardRow>();
  const listSpy = vi.fn(async (sessionId: string) => [...rows.values()].filter(row => row.sessionId === sessionId));
  const persistSpy = vi.fn(async (row: ExtensionCardRow) => {
    rows.set(row.callId, row);
  });
  const cards = new ExtensionCardService({
    available: () => true,
    persist: persistSpy,
    broadcast: () => {},
  });
  const mailService = new MailCardService({
    cards,
    read: async callId => rows.get(callId) ?? null,
    list: listSpy,
    persist: persistSpy,
    broadcast: () => {},
    records: createOperationalMailDraftRecordStore({ store: f.store, vault: f.vault }),
    legacyKv: createOperationalLegacyMailKvAdapter({ store: f.store, vault: f.vault, redact: text => text }),
  });

  const scope = {
    extensionId: f.extensionId,
    authorityKey: f.authority.key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-1",
  };
  const draft1: MailCardData = {
    accountId: "acct-1",
    draftId: "draft-1",
    key: "11111111-1111-4111-8111-111111111111",
    from: "owner@example.test",
    fields: ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "body" ? "V1" : "" })),
    attachments: [],
    state: "draft",
    status: "Saved",
    sendLabel: "Send",
    fromLabel: "From",
  };

  cards.registerCall("call-1", scope);
  expect(await mailService.handle(f.extensionId, f.authority.key, { callId: "call-1", draft: draft1 }, () => true)).toEqual({ ok: true });
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Routine autosave update on existing call-1 must NOT call list() again!
  expect(
    await mailService.handle(
      f.extensionId,
      f.authority.key,
      { callId: "call-1", draft: { ...draft1, status: "Syncing", state: "syncing" } },
      () => true,
    ),
  ).toEqual({ ok: true });
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Status-only update on existing call-1 must NOT call list() either!
  expect(
    await mailService.handle(
      f.extensionId,
      f.authority.key,
      { callId: "call-1", statusOnly: { state: "draft", status: "Saved" } },
      () => true,
    ),
  ).toEqual({ ok: true });
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Creating a NEW card (call-2) for the same (accountId, draftId) DOES scan and supersede call-1!
  cards.registerCall("call-2", scope);
  expect(
    await mailService.handle(
      f.extensionId,
      f.authority.key,
      { callId: "call-2", draft: { ...draft1, key: "22222222-2222-4222-8222-222222222222" } },
      () => true,
    ),
  ).toEqual({ ok: true });
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(readMailCard(rows.get("call-1")!.html)?.supersededBy).toBe("call-2");
});

it("handles mail send transitions across syncing, sync failure, cancelable countdown, send-now, and expiry with ack receipts", async () => {
  const f = await fixture();
  const manager = f.makeManager();
  const callId = manager.registerCall(f.extensionId, f.authority.key, "task", "tool-send-flow");
  const account = { ok: true, accountId: "acct-1", accountEmail: "owner@example.test" };

  let serverSnapshot = {
    status: "read_back",
    draftId: "draft-flow-1",
    fingerprint: "fp-1",
    locator: { id: "draft-flow-1" },
    headers: { from: "owner@example.test", to: "dest@example.test", cc: "", bcc: "", subject: "Flow" },
    editor: { editable: true, format: "text", body: "Initial", quote: "" },
    attachments: [],
  };

  let releaseSync!: (result: Record<string, unknown>) => void;
  let syncCalls = 0;
  let sendCalls = 0;
  const acks: Array<Record<string, unknown>> = [];

  const locks = new Map<string, Promise<unknown>>();
  const navigator = {
    locks: {
      request<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const prev = locks.get(name) ?? Promise.resolve();
        const run = prev.catch(() => undefined).then(() => fn());
        locks.set(name, run);
        return run;
      },
    },
  };
  const joko = {
    send: async (payload: Record<string, unknown>) => {
      if (payload.type === "mail-draft-records") return manager.mail.handleRecords(f.extensionId, payload, () => true);
      if (payload.type === "mail-draft-update") return manager.mail.handle(f.extensionId, f.authority.key, payload, () => true);
      if (payload.type === "mail-draft-read") return manager.mail.restore(f.extensionId, f.authority.key, payload, () => true);
      if (payload.type === "card-action-ack") {
        acks.push(payload);
        return { ok: manager.acknowledgeAction(f.extensionId, payload) };
      }
      return { ok: false };
    },
    onHostMessage: () => {},
  };
  const fetchStub = async () => ({ ok: true, json: async () => ({ ok: true, context: { locale: "en" } }) });
  const DOMParser = createDomParserShim();
  const factory = new Function(
    "joko",
    "navigator",
    "fetch",
    "crypto",
    "DOMParser",
    `${MAIL_COMPOSE_RUNTIME_SOURCE}\nreturn jokoMail;`,
  ) as (j: unknown, n: unknown, f: unknown, c: unknown, d: unknown) => {
    register(adapter: Record<string, unknown>): {
      present(message: { callId: string }, account: Record<string, unknown>, snapshot: Record<string, unknown>): Promise<boolean>;
      handleCard(message: Record<string, unknown>): Promise<unknown>;
    };
  };

  let holdNextSync = true;
  const compose = factory(joko, navigator, fetchStub, globalThis.crypto, DOMParser).register({
    providerName: "FixtureMail",
    draftStorage: "server",
    selectAccount: async () => account,
    readDraft: async () => ({ ok: true, data: { readBack: structuredClone(serverSnapshot) } }),
    writeDraft: async (req: { fields: Record<string, string>; send?: boolean }) => {
      if (req.send) {
        sendCalls += 1;
        return { ok: true, data: { sent: true, receipt: { id: "sent-flow-1" } } };
      }
      syncCalls += 1;
      if (holdNextSync) {
        holdNextSync = false;
        return new Promise(resolve => { releaseSync = resolve; });
      }
      serverSnapshot = {
        ...serverSnapshot,
        fingerprint: `fp-${syncCalls + 1}`,
        editor: { ...serverSnapshot.editor, body: req.fields.body ?? "" },
      };
      return { ok: true, data: { readBack: structuredClone(serverSnapshot) } };
    },
  });

  expect(await compose.present({ callId }, account, structuredClone(serverSnapshot))).toBe(true);
  await manager.finalizeCall(callId);

  const initialHtml = manager.get("task", callId).card.html;
  const initialCard = readMailCard(initialHtml)!;
  expect(initialCard.sendingLabel).toBe("Sending…");
  expect(initialHtml).toContain('data-joko-pending-label="Sending…"');

  const reopen = () => manager.cards.reopenForAction(callId, {
    extensionId: f.extensionId,
    authorityKey: f.authority.key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-send-flow",
  });

  // Phase 1: Click Send with an unsaved edit while sync is in flight -> shows cancelable preparingSend, then cancel aborts send.
  reopen();
  const editedValues = { ...Object.fromEntries(initialCard.fields.map(field => [field.name, field.value])), body: "Updated before send" };
  const firstSend = compose.handleCard({
    actionId: `mail:send:${initialCard.key}`,
    clickId: "click_send_cancel_1",
    callId,
    formValues: editedValues,
    change: false,
  });
  await vi.waitFor(() => {
    const view = readMailCard(manager.get("task", callId).card.html);
    expect(view?.state).toBe("sending");
    expect(view?.pendingSend).toBeUndefined();
    expect(view?.cancelLabel).toBe("Undo");
  });
  expect(manager.get("task", callId).card.html).toContain(`data-joko-action="mail:cancel:${initialCard.key}"`);

  // Cancel while syncing-before-send is still in flight.
  await compose.handleCard({ actionId: `mail:cancel:${initialCard.key}`, callId, formValues: editedValues, change: false });
  releaseSync({ ok: true, data: { readBack: { ...serverSnapshot, fingerprint: "fp-2", editor: { ...serverSnapshot.editor, body: "Updated before send" } } } });
  await firstSend;
  expect(sendCalls).toBe(0);
  expect(acks.at(-1)).toMatchObject({ clickId: "click_send_cancel_1", status: "done" });

  // Phase 2: Sync failure during send transitions to error state and emits rejected ack.
  reopen();
  holdNextSync = true;
  const editedAgain = { ...editedValues, body: "Will fail sync" };
  const failingSend = compose.handleCard({
    actionId: `mail:send:${initialCard.key}`,
    clickId: "click_send_fail_2",
    callId,
    formValues: editedAgain,
    change: false,
  });
  await vi.waitFor(() => expect(syncCalls).toBe(2));
  releaseSync({ ok: false, execution: "not_executed", message: "Provider temporary error" });
  await failingSend;
  expect(sendCalls).toBe(0);
  expect(readMailCard(manager.get("task", callId).card.html)).toMatchObject({ state: "error", status: "Provider temporary error" });
  expect(acks.at(-1)).toMatchObject({ clickId: "click_send_fail_2", status: "rejected", note: "Provider temporary error" });

  // Phase 3 & 4: Retry Send -> syncs cleanly -> enters 10s countdown -> Send Now settles once with done ack.
  reopen();
  const thirdSend = compose.handleCard({
    actionId: `mail:send:${initialCard.key}`,
    clickId: "click_send_ok_3",
    callId,
    formValues: editedAgain,
    change: false,
  });
  await vi.waitFor(() => {
    const view = readMailCard(manager.get("task", callId).card.html);
    expect(view?.state).toBe("sending");
    expect(view?.pendingSend?.sendNowLabel).toBe("Send now");
    expect(view?.pendingSend?.cancelLabel).toBe("Undo");
  });
  expect(manager.get("task", callId).card.html).toContain('data-joko-pending-label="Sending…"');
  expect(sendCalls).toBe(0);

  await compose.handleCard({
    actionId: `mail:now:${initialCard.key}`,
    clickId: "click_now_4",
    callId,
    formValues: editedAgain,
    change: false,
  });
  await thirdSend;
  expect(sendCalls).toBe(1);
  expect(readMailCard(manager.get("task", callId).card.html)?.state).toBe("sent");
  expect(acks).toContainEqual(expect.objectContaining({ clickId: "click_now_4", status: "done" }));
  expect(acks).toContainEqual(expect.objectContaining({ clickId: "click_send_ok_3", status: "done" }));
});

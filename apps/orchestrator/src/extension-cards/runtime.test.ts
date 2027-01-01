import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { OperationalStore } from "@joko/store";
import { AnswerDesktopExtensionFormRequestSchema, ExtensionCardPendingPhase, ExtensionCardService, encodeExtensionFormValues, readMailCard, type WatchDesktopExtensionFormsResponse } from "@joko/contracts";
import { create } from "@bufbuild/protobuf";
import { ExtensionFormHost } from "../extension-form-host.js";
import { ConnectionManager } from "../connection-manager.js";
import { CredentialVault, type EncryptedCredential } from "../credential-vault.js";
import { ExtensionMainViewManager } from "../extension-main-view-manager.js";
import type { ExtensionCatalogDescriptor } from "../extension-catalog.js";
import type { PiInstalledPackageLease, PiResourceDescriptor } from "../resource-manager.js";
import type { BridgeToolProvider } from "../mcp-router.js";
import { parseExtensionHostUi, parseExtensionRuntime, type ExtensionRuntimeDescriptor } from "../extension-surface-manifest.js";
import { launchExtensionBrowser } from "../extension-browser.js";
import { AppConnection } from "../mcp-apps/connection.js";
import { ExtensionCardRuntime, validateExtensionEnvelope, validateExtensionRuntimeRequest } from "./runtime.js";
import { ExtensionCardsManager } from "./manager.js";
import { MAIL_RECORDS_SETTING_OWNER, MAIL_RECORDS_SOFT_MAX_BYTES, MAIL_RECORDS_SOFT_MAX_ENTRIES, type MailDraftRecordDocument } from "./mail-record-store.js";
import { createExtensionCardConnectService } from "./connect-service.js";
import type { ExtensionTasks, ExtensionTaskOwner } from "../extension-tasks.js";
import { ExtensionProjectPolicies, extensionProjectForTarget } from "../extension-project-policy.js";
import { ExtensionTaskViewDispatcher, extensionTaskViewInstallation, localExtensionTaskViewSession, type ExtensionTaskViewOpen } from "../extension-task-view-dispatcher.js";

const browserIt = process.env.JOKO_BROWSER_EXECUTABLE ? it : it.skip;
it("bounds every plugin envelope before asynchronous admission", () => {
  validateExtensionEnvelope({ type: "card-update", html: "<p>Safe</p>" });
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  for (const value of [cyclic, new Date(), { value: 1n }, { value: "x".repeat(4 * 1024 * 1024) }, { ignored: new Array(65_536).fill(0) }]) expect(() => validateExtensionEnvelope(value)).toThrow();
});
it("allows the bounded image envelope only for plugin task and target sends", () => {
  const attachments = [{ base64: "A".repeat(5 * 1024 * 1024) }];
  expect(() => validateExtensionRuntimeRequest({ type: "targets-request", kind: "send", attachments })).not.toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "tasks-request", kind: "send", attachments })).not.toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "tasks-request", kind: "send", contextAttachments: attachments })).not.toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "targets-request", kind: "send", contextAttachments: attachments })).toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "tasks-request", kind: "readMessages", contextAttachments: attachments })).toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "targets-request", kind: "resolve", attachments })).toThrow();
  expect(() => validateExtensionRuntimeRequest({ type: "card-update", kind: "send", attachments })).toThrow();
});
browserIt("isolates each on-demand plugin read in Chromium with no card, write, download or prior page state", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-project-plugin-")), store = new OperationalStore(join(root, "store.db"));
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "pi", instanceGeneration: 0,
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({ id: "task", backendId: "runtime", targetId: "target", title: "Task", binding: { opaqueRef: "native", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1,
    worktree: { checkoutPending: true, leaseId: "reserve", workspaceId: "worktree-task", path: join(root, "reserved"),
      repositoryRoot: root, branch: "joko/review", sourceRef: "refs/heads/main", sourceCommit: "a".repeat(40),
      sourceStrategy: "explicit", sourceRefreshed: false, state: "active", acquiredAt: 1, updatedAt: 1 } });
  const id = "extension_1123456789abcdef0123456789abcdef", revision = "sha256:" + "b".repeat(64);
  const spec = { html: "ui/index.html", tools: [{ name: "get_issue", description: "Get issue", readOnly: true, inputSchema: { type: "object" } }],
    card: {}, network: { hosts: ["api.github.com", "elsewhere.example.test"], secrets: [{ key: "key", label: "Key",
      inject: { header: "Authorization", format: "Bearer {value}" } }] } };
  const declaration = parseExtensionRuntime(spec);
  const extension = { id, revision: 1n, name: "Issues", installed: true, enabled: true, setup: { state: "ready" },
    owner: { kind: "resource", resourceId: "resource", resourceVersion: 1n, discoveredRevision: revision },
    runtime: { ...declaration, extensionEntry: "extensions/main.js" } } as unknown as ExtensionCatalogDescriptor;
  const resource = { id: "resource", kind: "package", scope: "managed", state: "installed", enabled: true, backendId: "runtime", versionNumber: 1n,
    discoveredRevision: revision, packageIdentity: "joko-github", version: "1.0.0",
    resourceDetails: [{ kind: "extension", entryPath: "extensions/main.js", runtime: declaration }] } as unknown as PiResourceDescriptor;
  const surfaces = new ExtensionMainViewManager({ rootDirectory: join(root, "surfaces"), resources: {
    acquireInstalledPackage: async (): Promise<PiInstalledPackageLease> => ({ resource,
      assertCurrent: async () => {}, release: async () => {}, snapshotTo: async destination => {
        await mkdir(join(destination, "extensions"), { recursive: true });
        await mkdir(join(destination, "ui"), { recursive: true });
        await writeFile(join(destination, "package.json"), JSON.stringify({ name: resource.packageIdentity, version: "1.0.0",
          pi: { extensions: ["extensions/main.js"] },
          joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: "extensions/main.js", runtime: spec }] } } }));
        await writeFile(join(destination, "extensions/main.js"), "export default function setup() {}\n");
        await writeFile(join(destination, "ui/index.html"), '<!doctype html><script src="./read.js"></script>');
        await writeFile(join(destination, "ui/read.js"), String.raw`
          let count = 0;
          joko.tools.register("get_issue", async ({ callId, readOnly }) => {
            const url = "https://api.github.com/repos/org/project/issues/1";
            const read = payload => joko.network.fetch({ callId, url, ...payload });
            const denied = await Promise.all([read({method:"DELETE"}), read({as:"media"}), read({as:"file"}),
              read({callId:"different"}), read({url:"https://elsewhere.example.test/repos/owner/repo"}),
              joko.card.update({callId,html:"<p>No</p>"}), joko.send({type:"tasks-request",kind:"send",callId})]);
            const result = await read({});
            return { ok: true, result: {count: ++count, readOnly, body: result.body, denied: denied.map(r => r.ok)} };
          });
        `);
        return { discoveredRevision: revision, files: 4, bytes: 2048, entries: [] };
      } })
  } });
  const cards = new ExtensionCardsManager({ store, vault, authority: () => undefined, redact: text => text, dispatch: async () => {} });
  const sent: string[] = [];
  let provider: BridgeToolProvider | undefined;
  const runtime = new ExtensionCardRuntime({ store, vault, cards, surfaces, projects: new ExtensionProjectPolicies(store),
    resources: { get: () => resource }, catalog: { get: () => extension, onAuthorityChanged: () => () => {},
      snapshot: () => ({ revision: 1n, entries: [extension], recoveredFromCorruption: false }) },
    executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, continueTask: async () => {}, redact: text => text,
    registerProvider: value => { provider = value; return () => { provider = undefined; }; },
    resolveCredential: () => "project-private-key",
    fetch: async (url, init) => {
      sent.push(String(url));
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer project-private-key");
      return new Response("issue-638 project-private-key", { headers: { "content-type": "text/plain" } });
    } });
  try {
    await surfaces.initialize();
    await runtime.start();
    expect(provider?.projectExtension).toMatchObject({ service: "github", tools: ["get_issue"] });
    const args = { owner: "org", repo: "project", issue_number: 1 };
    for (let i = 0; i < 2; i++) {
      const read = await provider!.callTool("get_issue", args, undefined, { sessionId: "task", targetId: "target", generation: 1,
        projectRead: true, projectExtension: { service: "github", name: "get_issue", args }, assertCurrent: () => {} });
      expect(read.isError).toBe(false);
      expect(JSON.parse((read.content[0] as { text: string }).text)).toEqual({ count: 1, readOnly: true,
        body: "issue-638 [REDACTED]", denied: Array(7).fill(false) });
      expect(provider?.available).toBe(true);
    }
    expect(sent).toEqual(Array(2).fill("https://api.github.com/repos/org/project/issues/1"));
    expect(store.listEvents({ sessionId: "task" }).some(event => event.payload.type === "extension_card_changed")).toBe(false);
    expect(store.listArtifacts({ sessionId: "task" })).toEqual([]);
  } finally { await runtime.stop(); await cards.dispose(); await surfaces.close(); store.close(); await rm(root, { recursive: true, force: true }); }
}, 60_000);

browserIt("runs inspected tools in Chromium, compacts settled mail by count and bytes, preserves edits through sending and revokes a disabled source", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-card-runtime-")), store = new OperationalStore(join(root, "store.db"));
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({ id: "task", backendId: "runtime", targetId: "target", title: "Task", binding: { opaqueRef: "native", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  store.upsertTarget({ id: "other-target", backendId: "runtime", displayName: "Other project", workspaceRoot: join(root, "other"), managed: false, trusted: true });
  store.createSession({ id: "other-task", backendId: "runtime", targetId: "other-target", title: "Other", binding: { opaqueRef: "other", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const projects = new ExtensionProjectPolicies(store);
  const id = "extension_0123456789abcdef0123456789abcdef", alternateId = "extension_1123456789abcdef0123456789abcdef";
  const revision = `sha256:${"a".repeat(64)}`;
  const taskView = { html: "ui/task/index.html", title: "Task evidence" };
  let usageGranted = true;
  let enabled = true, alternateEnabled = false, residentTaskViewOnly = false, changed: ((ids: readonly string[]) => void) | undefined, connectionIdentity = "original";
  const declaration: ExtensionRuntimeDescriptor = parseExtensionRuntime({ form: true, html: "ui/logic/index.html", tools: ["card", "mail", "inspect", "network", "read_mail", "transfer", "tasks", "targets", "text", "sync", "missing_handler", "usage", "edit_form"].map(name => ({ name, description: `Fixture ${name}`, inputSchema: { type: "object" }, readOnly: ["inspect", "network", "read_mail"].includes(name) })),
    mcpApps: { ui: { resources: [{ uri: "ui://sample/review", file: "ui/review/index.html", assetRoot: "ui/review",
      localOnly: true, browserFeatures: ["worker", "wasm"] }],
      tools: { inspect: { resourceUri: "ui://sample/review", visibility: ["model"] }, usage: { visibility: ["app"] } } } },
    card: { externalLinks: true, mobilePreview: true }, mail: true, agent: true, tasks: { hidden: true }, targets: true, deviceSync: true, usage: true, text: { oneshot: true }, image: ["generate"], showTaskPreferences: false,
    network: { hosts: ["api.example.test"], connections: [{ key: "service", label: "Service", inject: { header: "Authorization", format: "Bearer {value}" } }], secrets: [{ key: "key", label: "Key", inject: { header: "Authorization", format: "Bearer {value}" } }] }, mailReader: { tool: "read_mail", hosts: ["mail.example.test"], markRead: true } });
  const residentDeclaration = parseExtensionRuntime({ html: declaration.html, tools: [] }, true);
  const hostUi = parseExtensionHostUi({ contributions: [
    { id: "current", kind: "status", title: "Progress", position: "statusbar", liveStatus: true }
  ] });
  const extension = (extensionId = id) => ({ id: extensionId, revision: 1n, name: extensionId === id ? "Fixture mail" : "Alternate mail", installed: true,
    permissions: ["runtime-card-preview", "extension-host-ui", "extension-host-ui-live-status", "runtime-provider-usage"].map(permission => ({
      id: permission, granted: permission !== "runtime-provider-usage" || extensionId === id && usageGranted })),
    hostUi: { ...hostUi, extensionEntry: "extensions/main.js" },
    enabled: extensionId === id ? enabled : alternateEnabled,
    owner: { kind: "resource", resourceId: extensionId === id ? "resource" : "alternate-resource", resourceVersion: 1n, discoveredRevision: revision },
    setup: { state: "not_required" }, runtime: { ...(extensionId === alternateId && residentTaskViewOnly ? residentDeclaration : declaration), extensionEntry: "extensions/main.js" },
    taskView: { ...taskView, extensionEntry: "extensions/main.js" } } as unknown as ExtensionCatalogDescriptor);
  const resource = { id: "resource", kind: "package", scope: "managed", state: "installed", enabled: true, backendId: "runtime", versionNumber: 1n,
    discoveredRevision: revision, packageIdentity: "@sample/mail", version: "1.0.0", resourceDetails: [{ kind: "extension", entryPath: "extensions/main.js", runtime: declaration, taskView, hostUi }] } as unknown as PiResourceDescriptor;
  const alternate = { ...resource, id: "alternate-resource", packageIdentity: "@sample/alternate-mail" };
  const resident = { ...alternate, resourceDetails: [{ ...alternate.resourceDetails[0]!, runtime: residentDeclaration }] };
  const getResource = (resourceId: string) => resourceId === resource.id ? resource : residentTaskViewOnly ? resident : alternate;
  const surfaces = new ExtensionMainViewManager({ rootDirectory: join(root, "surfaces"), resources: { acquireInstalledPackage: async ({ resourceId }): Promise<PiInstalledPackageLease> => ({ resource: getResource(resourceId),
    assertCurrent: async () => { if (!(resourceId === resource.id ? enabled : alternateEnabled)) throw new Error("Disabled"); }, release: async () => {}, snapshotTo: async destination => {
      await mkdir(join(destination, "extensions"), { recursive: true }); await mkdir(join(destination, "ui/logic"), { recursive: true });
      await mkdir(join(destination, "ui/task"), { recursive: true });
      const installedResource = getResource(resourceId);
      const { form, ...manifestRuntime } = installedResource.resourceDetails[0]!.runtime!;
      await writeFile(join(destination, "package.json"), JSON.stringify({ name: installedResource.packageIdentity, version: "1.0.0", pi: { extensions: ["extensions/main.js"] },
        joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: "extensions/main.js", form, runtime: manifestRuntime, taskView, hostUi }] } } }));
      await writeFile(join(destination, "extensions/main.js"), "export default function setup() {}\n");
      await writeFile(join(destination, "ui/task/index.html"), "<!doctype html><title>Task evidence</title>");
      await mkdir(join(destination, "ui/review"));
      await writeFile(join(destination, "ui/review/index.html"), '<h1>Review</h1><script src="./review.js"></script>');
      await writeFile(join(destination, "ui/review/review.js"), 'document.body.dataset.ready = "review";');
      await writeFile(join(destination, "ui/logic/index.html"), '<!doctype html><html><head><script src="./runtime.js"></script></head><body></body></html>');
      await writeFile(join(destination, "ui/logic/runtime.js"), installedResource === resident ? "void joko.taskView({sessionId: 'other-task'});" : String.raw`
        let writes = 0, sends = 0, taskViewActions;
        const mailReads = [], settingsNotices = [], localeNotices = [], mailSource = ${JSON.stringify(getResource(resourceId).packageIdentity)};
        const taskOutcomes = {}, textOutcomes = {}, modelActions = [];
        let saved = { status: 'read_back', draftId: 'draft-one', fingerprint: 'revision-1', locator: { id: 'draft-one' },
          headers: { from: 'owner@example.test', to: 'reader@example.test', cc: '', bcc: '', subject: 'Review' },
          editor: { editable: true, format: 'html', body: 'Hello', quote: '', bodyHtml: '<p style="color:red">Hello</p>', quoteHtml: '' }, attachments: [] };
        const account = { ok: true, accountId: 'account-one', accountEmail: 'owner@example.test' };
        const compose = jokoMail.register({ providerName: 'Fixture', draftStorage: 'server', richText: true,
          selectAccount: async () => account,
          readDraft: async () => ({ ok: true, data: { readBack: structuredClone(saved) } }),
          writeDraft: async request => {
            writes++;
            if (request.send) { sends++; return { ok: true, data: { sent: true, receipt: { id: 'accepted-one' } } }; }
            saved = { ...saved, fingerprint: 'revision-' + (writes + 1), headers: { ...saved.headers, ...Object.fromEntries(['to','cc','bcc','subject'].map(name => [name, request.fields[name] || ''])) },
              editor: { ...saved.editor, body: request.fields.body, bodyHtml: request.fields.bodyHtml, quote: request.fields.quote || '', quoteHtml: request.fields.quoteHtml || '' } };
            return { ok: true, data: { readBack: structuredClone(saved) } };
          }
        });
        joko.tools.register('card', async message => {
          const published = await joko.card.update({ callId: message.callId, html: '<p>Approved source</p><button data-joko-action="verify" data-joko-task-shortcut="panel" data-joko-pending-label="Verifying">Verify</button><button data-joko-action="refresh">Refresh</button><button data-joko-action="pick" data-joko-model-select="" data-joko-model-clear-action="inherit" data-joko-model-clear-label="Follow task">Choose model</button>' });
          return { ok: published.ok, result: { published: published.ok, nodeVisible: typeof process !== 'undefined', agentVisible: !!joko.agent } };
        });
        joko.tools.register('network', async message => {
          const connections = message.arguments.connection ? await joko.network.connections('service') : undefined;
          const response = await joko.network.fetch({ callId: message.callId, url: 'https://' + (connections ? connections.connections[0].host : 'api.example.test') + '/messages' });
          return { ok: true, result: connections ? { connections, response } : response };
        });
        joko.tools.register('transfer', async message => {
          const uploaded = await joko.network.fetch({ callId: message.callId, url: 'https://api.example.test/upload', method: 'POST', uploadDir: { token: message.arguments.dir_deposit.token, fileField: 'attachment' } });
          const downloaded = await joko.network.fetch({ callId: message.callId, url: 'https://api.example.test/download', as: 'file', saveTo: { token: message.arguments.save_deposit.token } });
          return { ok: uploaded.ok && downloaded.ok, result: { uploaded, downloaded, argumentKeys: Object.keys(message.arguments) } };
        });
        joko.tools.register('tasks', async message => {
          if (message.arguments.requestKey) {
            const requestKey = message.arguments.requestKey;
            try {
              const task = await joko.tasks.create({ ...(message.arguments.resident ? {} : { callId: message.callId }), requestKey, title: 'Deferred task' });
              taskOutcomes[requestKey] = { taskId: task.taskId };
            } catch (error) { taskOutcomes[requestKey] = { errorCode: error.code }; }
            return { ok: true, result: taskOutcomes[requestKey] };
          }
          const task = await joko.tasks.create({ callId: message.callId, requestKey: 'task-one', title: 'Review', hidden: true });
          const bindings = await joko.tasks.listBindings({ callId: message.callId });
          const send = { requestKey: 'same-parent', taskId: task.taskId, expectedRevision: task.revision, text: 'Start' };
          let invalidParent;
          try { await joko.tasks.send({ ...send, invocationId: 'made-up' }); } catch (error) { invalidParent = error.code; }
          const sent = await joko.tasks.send({ ...send, invocationId: message.invocationId });
          const text = await joko.text.oneshot({ prompt: 'Return a summary', expectJson: true });
          let failureCode;
          try { await joko.tasks.get({ taskId: 'foreign-task' }); } catch (error) { failureCode = error.code; }
          return { ok: true, result: { task, bindings, text, failureCode, invalidParent,
            linked: !!message.invocationId && sent.invocationId === message.invocationId,
            taskMethods: Object.keys(joko.tasks), hasCredentials: 'credential' in joko } };
        });
        joko.tools.register('text', async message => {
          const key = message.arguments.key;
          const response = await joko.text.oneshot({ prompt: key, ...(message.arguments.resident ? {} : { callId: message.arguments.expired ? 'missing-call' : message.callId }) });
          textOutcomes[key] = response;
          return { ok: true, result: response };
        });
        joko.tools.register('targets', async message => ({ ok: true, result: {
          listed: await joko.targets.list({ callId: message.callId, targetKind: 'task' }), methods: Object.keys(joko.targets)
        } }));
        joko.tools.register('sync', async message => {
          if (message.arguments.prices) {
            const snapshot = await joko.modelPrices.quote({ models: ["openai/gpt-5.5"] });
            return { ok: true, result: { source: snapshot.source, overrides: !!snapshot.capabilities?.userOverrides,
              usage: !!joko.usage, info: !!joko.providerInfo, quotes: snapshot.quotes.map(row => row.model) } };
          }
          if (message.arguments.info) {
            const info = await joko.providerInfo.inspect({ providerId: message.arguments.info }, message.callId);
            return { ok: true, result: { info } };
          }
          if (message.arguments.quota) {
            try {
              const quota = await joko.usage.getSessionQuota({ sessionId: message.arguments.quota });
              return { ok: true, result: { quota, methods: Object.keys(joko.usage) } };
            } catch (error) { return { ok: true, result: { code: error.code } }; }
          }
          return { ok: true, result: { status: await joko.deviceSync.status(), nodeVisible: typeof process !== 'undefined' } };
        });
        joko.tools.register('read_mail', async message => {
          mailReads.push(message.arguments);
          return { ok: true, result: { accountId: 'one', messageId: 'one', from: 'Sender', to: 'Owner', cc: '', bcc: '', date: 'Today', subject: message.arguments.markRead ? 'Opened' : 'Unread', bodyHtml: '<p>Hello</p>', bodyText: mailSource, attachments: [] } };
        });
        joko.onHostMessage(async message => {
          if (message.type === "ui-consumers" && message.consumers.length) {
            await joko.hostUi.publishStatus(message.consumers.map(({id,...target}) => ({id,target,state:{title:"Ready "+target.sessionId}})));
            return;
          }
          if (message.actionId === 'verify' && message.supportsPreview) {
            await joko.card.preview({ clickId: message.clickId, immersive: true, play: true,
              html: '<button onclick="this.textContent=2">One</button><script src="main.js"></script>',
              files: [{ path: "main.js", bytes: new TextEncoder().encode("document.title='ready'") }] });
            return;
          }
          if (message.actionId === 'verify') await joko.card.ack({ clickId: message.clickId, status: 'rejected', note: 'Not ready' });
          if (message.actionId === 'pick' || message.actionId === 'inherit') modelActions.push({ actionId: message.actionId, ...(message.modelSelection ? { route: message.modelSelection } : {}) });
          if (message.type === 'device-sync-request') await joko.deviceSync.reply(message.requestId, { received: message.data });
          if (message.actionId === 'refresh') {
            await joko.card.update({ callId: message.callId, html: '<p>Refreshed</p>' });
            const open = { sessionId: 'other-task', focus: true, userActionToken: message.userActionToken };
            taskViewActions = [await joko.taskView(open), await joko.taskView(open)];
          }
          if (message.type === 'settings-changed') settingsNotices.push({ event: message, data: await (await fetch('/kv')).json() });
          if (message.type === 'host-context-changed') localeNotices.push({ event: message, data: await (await fetch('/app-context')).json() });
        });
        joko.tools.register('mail', async message => ({ ok: await compose.present(message, account, structuredClone(saved)), result: { shown: true } }));
        joko.tools.register('edit_form', async message => ({ ok: true, result: await joko.form({ callId: message.callId, title: 'Choose a label',
          fields: [{ key: 'name', type: 'text', label: 'Name', maxLength: 3 }] }) }));
        joko.tools.register('inspect', async message => ({ ok: true, result: { writes, sends, saved, taskOutcomes, textOutcomes, mailReads, settingsNotices, modelActions,
          localeNotices, appContextResponse: await (await fetch('/app-context')).json(), context: (await (await fetch('/app-context')).json()).context,
          ...(message.arguments.taskViews ? { taskViewActions, peek: await joko.taskView({ peek: true }), malformed: await joko.taskView([]),
            unsolicitedFocus: await joko.taskView({ sessionId: 'other-task', focus: true }) } : {}),
          ...(message.arguments.preference ? { preference: await joko.send({ type: 'host-preference', capability: message.arguments.preference }) } : {}) } }));
        joko.tools.register('usage', async message => {
          await window.__jokoExtensionToolAccepted(message.callId, 'forged');
          return { ok: false, result: { nonceVisible: 'usageNonce' in message } };
        });
      `);
      return { discoveredRevision: revision, files: 5, bytes: 5000, entries: [] };
    }
  }) } });
  let runtime: ExtensionCardRuntime | undefined;
  const providers = new Map<string, BridgeToolProvider>(), continuation = vi.fn(async () => {});
  const delayedTasks = new Map<string, { readonly owner: ExtensionTaskOwner; readonly release: () => void }>(), taskEffects: string[] = [];
  const delayedText = new Map<string, { readonly owner: ExtensionTaskOwner; readonly release: () => void }>(), textEffects: string[] = [], textCalls: string[] = [];
  const tasks: Pick<ExtensionTasks, "installation" | "request" | "drain"> = { installation: () => "durable-installation", drain: async () => {}, request: vi.fn(async (owner, input) => {
    owner.assertCurrent(); expect(owner.installation).toBe("durable-installation");
    if ((input as { kind: string }).kind === "listBindings") {
      expect(owner.sourceSessionId).toBe("task");
      expect(owner.extensionId).toBe(id);
      return [{ botId: "partner", ownerPaired: false }];
    }
    if ((input as { kind: string }).kind === "get") throw Object.assign(new Error("Not owned"), { code: "TASK_NOT_FOUND" });
    if ((input as { kind: string }).kind === "send") {
      expect(owner.sourceSessionId).toBeUndefined();
      expect(owner.sourceInput).toBeUndefined();
      owner.invocation!.assertCurrent(); owner.invocation!.accept();
      return { invocationId: owner.invocation!.id };
    }
    const request = input as { requestKey?: string };
    if (request.requestKey === "task-one") expect(owner.sourceInput).toEqual({ id: "original-item", runId: "original-run", attemptId: "active-attempt" });
    if (request.requestKey?.startsWith("deferred-")) {
      const key = request.requestKey;
      await new Promise<void>(release => delayedTasks.set(key, { owner, release }));
      owner.assertCurrent(); owner.signal.throwIfAborted(); taskEffects.push(key);
      return { taskId: `managed-${key}`, revision: "configuration" };
    }
    expect(owner.sourceSessionId).toBe("task"); return { taskId: "managed-task", revision: "configuration", hidden: true, usage: 1n };
  }) };
  const manager = new ExtensionCardsManager({ store, vault, assertProject: (extensionId, sessionId) => projects.assertEnabledForSession(extensionId, sessionId), authority: extensionId => runtime?.authority(extensionId), redact: value => value,
    captureModelSelection: (route, connectionId, group) => () => { expect(connectionId).not.toBe(""); expect(route.modelId).toBe("review");
      if (group) expect(group).toMatchObject({ groupId: "reviews", expectedRevision: 7n }); },
    previewMail: (request, signal, assertCurrent) => runtime!.previewMail(request, signal, assertCurrent),
    dispatch: (scope, event, assertCurrent, connectionId, beforeDelivery) => runtime!.dispatch(scope, event, assertCurrent, connectionId, beforeDelivery) });
  const taskViews = new ExtensionTaskViewDispatcher({
    authority: extensionId => {
      const descriptor = extension(extensionId), installationKey = extensionTaskViewInstallation(descriptor);
      return installationKey === undefined ? undefined : { installationKey, revision: descriptor.revision };
    },
    taskAvailable: (extensionId, sessionId) => {
      const session = localExtensionTaskViewSession(store, sessionId);
      return session !== undefined && projects.enabledForTarget(extensionId, session.targetId);
    }
  });
  const startupErrors: string[] = [];
  const syncRequests: unknown[] = [], syncActive = vi.fn(), syncInvalidated = vi.fn();
  const usageCalls: unknown[] = [];
  const openSurface = surfaces.open.bind(surfaces);
  const surfaceOpen = vi.spyOn(surfaces, "open").mockImplementation(async input => {
    try { return await openSurface(input); } catch (error) { startupErrors.push(String(error)); throw error; }
  });
  const registration = { id: "target", root, displayName: "Workspace", trusted: true };
  const forms = new ExtensionFormHost();
  runtime = new ExtensionCardRuntime({ store, vault, cards: manager, surfaces, projects, taskViews, forms, executablePath: process.env.JOKO_BROWSER_EXECUTABLE,
    imageModels: () => [{ id: "image-model", providerId: "image-provider" }],
    providerUsage: { request: async (owner, input) => {
      owner.assertCurrent(); usageCalls.push({ source: owner.sourceSessionId, backend: owner.backendId, input });
      if (usageCalls.length === 3) usageGranted = false;
      return { ok: true, result: { status: "unavailable" as const } };
    } },
    deviceSync: { setActive: syncActive, invalidatePlugin: syncInvalidated, request: async (extensionId, input, signal, current) => {
      expect(extensionId).toBe(id); current(); signal.throwIfAborted(); syncRequests.push(input);
      return { ok: true, peers: [] };
    } },
    targets: { drain: async () => {}, request: async (owner, input) => {
      owner.assertCurrent(); expect(owner.sourceSessionId).toBe("task");
      expect(input).toMatchObject({ type: "targets-request", kind: "list", targetKind: "task" });
      return { targets: [{ kind: "task", id: "task", label: "Task", detail: "" }], nextCursor: null };
    } },
    tasks, text: { oneshot: async (owner, input) => {
      owner.assertCurrent(); const key = (input as { prompt: string }).prompt; textCalls.push(key);
      if (key.startsWith("deferred-text-")) {
        await new Promise<void>(release => delayedText.set(key, { owner, release }));
        owner.assertCurrent(); owner.signal.throwIfAborted(); textEffects.push(key); return { ok: true, text: key };
      }
      return { ok: true, text: '{"summary":"Done"}' };
    } },
    workspaces: { listRegistrations: () => [registration] },
    launch: async () => {
      const browser = await launchExtensionBrowser(process.env.JOKO_BROWSER_EXECUTABLE!)
        .catch(error => { startupErrors.push(String(error)); throw error; });
      const open = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await open(options);
        context.on("page", page => { page.on("pageerror", error => startupErrors.push(error.message)); page.on("console", message => { if (message.type() === "error") startupErrors.push(message.text()); }); });
        return context;
      };
      return browser;
    },
    resources: { get: getResource }, catalog: { get: extension, snapshot: () => ({ revision: 1n, entries: [extension(), extension(alternateId)], recoveredFromCorruption: false }),
      onAuthorityChanged: listener => { changed = listener; return () => { changed = undefined; }; } },
    registerProvider: provider => { providers.set(provider.id, provider); return () => { providers.delete(provider.id); }; }, redact: value => value,
    connections: { identity: () => connectionIdentity, hosts: () => ["one.example.test"], token: () => "connection-private-key",
      list: () => [{ id: "connection-one", host: "one.example.test", label: "One", isDefault: true, configured: true, changeId: "private-change-id" }] },
    fetch: (async (url, init) => {
      const token = new URL(String(url)).hostname === "one.example.test" ? "connection-private-key" : "runtime-private-key";
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      if (new URL(String(url)).pathname === "/upload") expect(Buffer.from(init?.body as ArrayBuffer).toString()).toContain("selected bytes");
      if (new URL(String(url)).pathname === "/download") return new Response(new Uint8Array([0, 1, 2]), { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="result.zip"' } });
      return new Response(JSON.stringify({ messages: 1, echo: token }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch, resolveCredential: () => "runtime-private-key",
    continueTask: async (_scope, _text, guard) => { await guard(); await continuation(); } });
  const context = { sessionId: "task", targetId: "target", generation: 1 };
  const publicCards = () => store.listEvents({ sessionId: "task" }).flatMap(event => event.payload.type === "extension_card_changed" ? [event.payload.card] : []);
  try {
    await surfaces.initialize(); await runtime.start();
    const provider = providers.get(`${id}-runtime`)!; expect(provider, startupErrors.join("; ")).toBeDefined();
    const backend = store.getBackend("runtime");
    const renamed = store.upsertBackend({ ...backend.descriptor, displayName: "Reported Runtime" });
    expect(renamed.revision).toBeGreaterThan(backend.revision);
    expect(renamed.descriptor.instanceGeneration).toBe(backend.descriptor.instanceGeneration);
    expect(provider.tools.find(tool => tool.name === "inspect")?.appResourceUri).toBe("ui://sample/review");
    expect(provider.tools.some(tool => tool.name === "usage")).toBe(false);
    const configuration = provider.appConfig!("task");
    expect(configuration.pages).toMatchObject([{ uri: "ui://sample/review", localOnly: true, browserFeatures: ["worker", "wasm"] }]);
    const app = new AppConnection(configuration);
    const resourcePage = await app.resource("ui://sample/review");
    expect(resourcePage.result.contents[0]).toMatchObject({ text: expect.stringContaining("data:text/javascript;base64,") });
    expect(JSON.stringify(resourcePage.result)).not.toContain("runtime.js");
    const subject = { extensionId: id, packageName: "@sample/mail" };
    await expect(provider.callTool("missing_handler", {}, undefined, context)).rejects.toThrow("Tool handler unavailable");
    const stop = new AbortController();
    const status = runtime.observeStatus({ connectionId: "owner", sessionId: "task", generation: 1n, extensionId: id,
      revision: 1n, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]), assertCurrent() {} });
    try {
      expect((await status.next()).value).toMatchObject({ controls: [{ contributionId: "current", visible: true }] });
      expect((await status.next()).value, startupErrors.join("; ")).toMatchObject({ controls: [{ title: "Ready task" }] });
    } finally { stop.abort(); await status.return(undefined); }
    expect(store.readExtensionUsage(subject)).toEqual({ historyGeneration: 0n, callsLast7Days: 0n });
    await expect(provider.callTool("usage", {}, undefined, context)).resolves.toMatchObject({ isError: true, structuredContent: { nonceVisible: false } });
    expect(store.readExtensionUsage(subject)).toMatchObject({ historyGeneration: 0n, callsLast7Days: 1n, lastUsedAt: expect.any(Number) });
    const admittedBeforeClear = provider.callTool("inspect", {}, undefined, context);
    expect(store.clearExtensionUsage(subject, 0n)).toBe(true);
    await expect(admittedBeforeClear).resolves.toMatchObject({ isError: false });
    expect(store.readExtensionUsage(subject)).toEqual({ historyGeneration: 1n, callsLast7Days: 0n });
    const client = await app.getClient();
    await expect(client.callTool({ name: "inspect" })).rejects.toThrow("MCP_APP_TOOL_NOT_VISIBLE");
    await expect(client.callTool({ name: "usage" })).resolves.toMatchObject({ isError: true, structuredContent: { nonceVisible: false } });
    const callsBeforeTask = store.readExtensionUsage(subject).callsLast7Days;
    const managed = await provider.callTool("tasks", {}, undefined, { ...context,
      inputQueueItem: { id: "original-item", runId: "original-run", attemptId: "active-attempt" } });
    expect(managed.structuredContent).toMatchObject({ task: { taskId: "managed-task", revision: "configuration", hidden: true, usage: "1" },
      text: { ok: true, text: '{"summary":"Done"}' }, failureCode: "TASK_NOT_FOUND", hasCredentials: false,
      invalidParent: "INVALID_INVOCATION", linked: true });
    expect(store.readExtensionUsage(subject).callsLast7Days).toBe(callsBeforeTask + 1n);
    expect(managed.structuredContent?.bindings).toEqual([{ botId: "partner", ownerPaired: false }]);
    expect(managed.structuredContent?.taskMethods).toEqual([
      "capabilities", "models", "create", "get", "list", "setModel", "send", "getRun", "listRuns", "readMessages", "cancel",
      "setHidden", "requestWriteAccess", "startTeam", "getTeam", "setTeamPlan", "releaseWorker",
      "listBindings", "setPairingCandidates", "reportStatus", "ensureLane", "listLanes", "archiveLane", "resetLane", "setLaneModel", "imProjects", "imProjectConfig", "confirmImPermission", "followImProject", "open", "archive", "createPage", "updatePage"
    ]);
    const targetMetadata = await provider.callTool("targets", {}, undefined, context);
    expect(targetMetadata.structuredContent).toEqual({ listed: { targets: [{ kind: "task", id: "task", label: "Task", detail: "" }], nextCursor: null }, methods: ["list", "resolve", "send", "cancel"] });
    expect((await provider.callTool("sync", {}, undefined, context)).structuredContent).toEqual({ status: { ok: true, peers: [] }, nodeVisible: false });
    const readQuota = async () => (await provider.callTool("sync", { quota: "task" }, undefined, context)).structuredContent;
    expect(await readQuota()).toEqual({ quota: { status: "unavailable" },
      methods: ["getSubscriptionUsage", "getProviderUsageHistory", "getProviderGroup", "getSessionQuota"] });
    expect(usageCalls).toEqual([{ source: "task", backend: "runtime", input: { type: "provider-usage", kind: "getSessionQuota", args: { sessionId: "task" } } }]);
    expect((await provider.callTool("sync", { info: "provider" }, undefined, context)).structuredContent)
      .toEqual({ info: { status: "unavailable" } });
    expect(usageCalls[1]).toMatchObject({ source: "task", backend: "runtime", input: { type: "provider-usage",
      kind: "inspectProvider", args: { providerId: "provider" }, callId: expect.any(String) } });
    expect(await readQuota()).toEqual({ code: "PERMISSION_DENIED" });
    expect(await readQuota()).toEqual({ code: "PERMISSION_DENIED" });
    expect(usageCalls).toHaveLength(3); usageGranted = true;
    expect(syncActive).toHaveBeenCalledWith(true);
    expect(await runtime.deliverDeviceSync(id, { type: "device-sync-request", requestId: "encrypted-request", data: { note: "opaque" } }, new AbortController().signal, () => {})).toBe(true);
    await vi.waitFor(() => expect(syncRequests).toContainEqual({ type: "device-sync-request", op: "reply", requestId: "encrypted-request", data: { received: { note: "opaque" } } }));
    for (const reason of ["cancel", "generation", "bridge-authority", "resident"] as const) {
      const key = `deferred-${reason}`, source = new AbortController(); let bridgeCurrent = true;
      const failed = provider.callTool("tasks", { requestKey: key, ...(reason === "resident" ? { resident: true } : {}) }, source.signal,
        { ...context, assertCurrent: () => { if (!bridgeCurrent) throw new Error("Original tool authority revoked"); } }).then(() => false, () => true);
      await vi.waitFor(() => expect(delayedTasks.has(key)).toBe(true));
      const deferred = delayedTasks.get(key)!;
      if (reason === "generation") store.updateSession("task", { binding: { opaqueRef: "replacement-native", generation: 2 } });
      else if (reason === "bridge-authority") bridgeCurrent = false;
      else source.abort();
      if (reason === "cancel") expect(deferred.owner.signal.aborted).toBe(true);
      if (reason === "resident") { expect(deferred.owner.sourceSessionId).toBeUndefined(); expect(deferred.owner.signal.aborted).toBe(false); }
      else expect(() => deferred.owner.assertCurrent()).toThrow();
      deferred.release(); expect(await failed).toBe(true);
      if (reason === "generation") context.generation = 2;
      await vi.waitFor(async () => {
        const inspected = await provider.callTool("inspect", {}, undefined, context);
        expect(inspected.structuredContent).toMatchObject({ taskOutcomes: { [key]: reason === "resident" ? { taskId: `managed-${key}` } : { errorCode: "INTERNAL" } } });
      });
      expect(taskEffects.includes(key)).toBe(reason === "resident");
    }
    const beforeExpiredText = textCalls.length;
    const expiredText = await provider.callTool("text", { key: "expired-text", expired: true }, undefined, context);
    expect(expiredText.structuredContent).toMatchObject({ ok: false, errorCode: "SOURCE_CALL_EXPIRED" }); expect(textCalls).toHaveLength(beforeExpiredText);
    for (const reason of ["cancel", "generation", "resident"] as const) {
      const key = `deferred-text-${reason}`, source = new AbortController();
      const failed = provider.callTool("text", { key, ...(reason === "resident" ? { resident: true } : {}) }, source.signal, { ...context }).then(() => false, () => true);
      await vi.waitFor(() => expect(delayedText.has(key)).toBe(true));
      const deferred = delayedText.get(key)!;
      if (reason === "generation") store.updateSession("task", { binding: { opaqueRef: "next-native", generation: context.generation + 1 } });
      else source.abort();
      if (reason === "cancel") expect(deferred.owner.signal.aborted).toBe(true);
      if (reason === "resident") { expect(deferred.owner.sourceSessionId).toBeUndefined(); expect(deferred.owner.signal.aborted).toBe(false); }
      else expect(() => deferred.owner.assertCurrent()).toThrow();
      deferred.release(); expect(await failed).toBe(true);
      if (reason === "generation") context.generation += 1;
      await vi.waitFor(async () => {
        const inspected = await provider.callTool("inspect", {}, undefined, context);
        expect(inspected.structuredContent).toMatchObject({ textOutcomes: { [key]: reason === "resident" ? { ok: true, text: key } : { ok: false, errorCode: reason === "cancel" ? "CANCELLED" : "SOURCE_CHANGED" } } });
      });
      expect(textEffects.includes(key)).toBe(reason === "resident");
    }
    expect(provider.tools.find(tool => tool.name === "network")?.requiresPermission).toBe(true);
    expect(provider.tools.find(tool => tool.name === "transfer")?.inputSchema).toMatchObject({ properties: { dir: { type: "string" }, save_dir: { type: "string" } } });
    await writeFile(join(root, "selected.txt"), "selected bytes");
    const transferred = await provider.callTool("transfer", { dir: join(root, "selected.txt"), save_dir: root }, undefined, context);
    expect(transferred.structuredContent).toMatchObject({ uploaded: { ok: true }, downloaded: { ok: true, file: { file_name: "result.zip", bytes: 3 } }, argumentKeys: ["dir_deposit", "save_deposit"] });
    expect(await readFile(join(root, "result.zip"))).toEqual(Buffer.from([0, 1, 2]));
    const response = await provider.callTool("network", {}, undefined, context);
    expect(response.structuredContent).toMatchObject({ ok: true, status: 200, body: '{"messages":1,"echo":"[REDACTED]"}' });
    const connectionResponse = await provider.callTool("network", { connection: true }, undefined, context);
    expect(connectionResponse.structuredContent).toMatchObject({ connections: { ok: true, connections: [{ id: "connection-one", host: "one.example.test", label: "One", default: true }] },
      response: { ok: true, status: 200, body: '{"messages":1,"echo":"[REDACTED]"}' } });
    expect(JSON.stringify(connectionResponse)).not.toContain("private-change-id");
    const connections = new ConnectionManager(store);
    const transport = createRouterTransport(router => router.service(ExtensionCardService, createExtensionCardConnectService(manager, connections)));
    const mail = createClient(ExtensionCardService, transport);
    const pair = (label: string) => {
      const challenge = connections.issuePairing(label);
      const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: label });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const owner = pair("Mail owner"), otherOwner = pair("Other mail device");
    const mailUrl = "https://mail.example.test/message/one";
    const mailRequest = { sessionId: "task", url: mailUrl, read: true, opened: true };
    expect(await mail.previewMail({ ...mailRequest, read: false, opened: false }, owner)).toMatchObject({ supported: true, messageJson: "" });
    expect(JSON.parse((await mail.previewMail(mailRequest, owner)).messageJson)).toMatchObject({ subject: "Opened", bodyText: "@sample/mail" });
    const first = await provider.callTool("card", {}, undefined, context).catch(error => { throw new Error(`${String(error)}; ${startupErrors.join("; ")}`); });
    expect(first).toMatchObject({ isError: false, structuredContent: { published: true, nodeVisible: false, agentVisible: true } });
    const cardId = first.structuredContent?.joko_card_id as string; expect(manager.get("task", cardId).card.html).toContain("Approved source");
    const verification = await mail.dispatch({ sessionId: "task", cardId, actionId: "verify" }, owner);
    expect(verification.accepted).toBe(true);
    expect(verification.clickId).toBeTruthy();
    await vi.waitFor(async () => expect((await mail.get({ sessionId: "task", cardId }, owner)).pending)
      .toMatchObject({ clickId: verification.clickId, actionId: "verify", phase: ExtensionCardPendingPhase.REJECTED, note: "Not ready" }));
    // This in-memory transport calls the service directly without the server's
    // authentication-error mapper. Verify refusal before discovery.
    const discovery = vi.spyOn(manager, "listTaskShortcuts");
    await expect(mail.listTaskShortcuts({ sessionId: "task" })).rejects.toThrow();
    expect(discovery).not.toHaveBeenCalled();
    discovery.mockRestore();
    await expect(mail.listTaskShortcuts({ sessionId: "" }, owner)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const shortcuts = await mail.listTaskShortcuts({ sessionId: "task" }, owner);
    expect(shortcuts.shortcuts).toMatchObject([{ cardId, icon: "panel", label: "Verify", actionId: "verify", pending: false }]);
    const shortcut = { sessionId: "task", cardId, actionId: "verify", revision: shortcuts.shortcuts[0]!.revision };
    expect((await mail.dispatchTaskShortcut(shortcut, otherOwner)).accepted).toBe(false);
    expect((await mail.dispatchTaskShortcut({ ...shortcut, actionId: "refresh" }, owner)).accepted).toBe(false);
    const clicked = await mail.dispatchTaskShortcut(shortcut, owner);
    expect(clicked.accepted).toBe(true);
    expect(clicked.clickId).not.toBe(verification.clickId);
    await vi.waitFor(async () => expect((await mail.get({ sessionId: "task", cardId }, owner)).pending)
      .toMatchObject({ clickId: clicked.clickId, actionId: "verify", phase: ExtensionCardPendingPhase.REJECTED, note: "Not ready" }));
    expect(clicked.previewToken).toBe("");
    const card = await mail.get({ sessionId: "task", cardId }, owner);
    expect(card.taskShortcut?.revision).toBe(shortcut.revision);
    const opened = await mail.dispatchTaskShortcut({ ...shortcut, supportsPreview: true }, owner);
    expect(opened.previewToken).toBeTruthy();
    const probe = { sessionId: "task", cardId, clickId: opened.clickId, previewToken: opened.previewToken };
    expect((await mail.pollShortcutPreview(probe, otherOwner)).active).toBe(false);
    await vi.waitFor(async () => expect((await mail.pollShortcutPreview(probe, owner)).html).toContain("this.textContent=2"));
    const preview = await mail.pollShortcutPreview(probe, owner);
    expect(preview).toMatchObject({ active: true, immersive: true, play: true, extensionName: "Fixture mail", resources: [{ path: "main.js" }] });
    const asset = { ...probe, revision: preview.revision, path: "main.js", sha256: preview.resources[0]!.sha256 };
    await expect(mail.readShortcutResource(asset, otherOwner)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(new TextDecoder().decode((await mail.readShortcutResource(asset, owner)).data)).toBe("document.title='ready'");
    expect(await mail.pollShortcutPreview({ ...probe, knownRevision: preview.revision }, owner)).toMatchObject({ active: true, html: "", resources: [] });
    expect((await mail.pollShortcutPreview({ ...probe, close: true }, owner)).active).toBe(false);
    await expect(mail.readShortcutResource(asset, owner)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await mail.pollShortcutPreview(probe, owner)).active).toBe(false);
    const selectedModel = { backendId: "pi", providerId: "work", modelId: "review", effort: "high", ultrafastMode: true };
    expect((await mail.dispatch({ sessionId: "task", cardId, actionId: "refresh", modelSelection: selectedModel }, owner)).accepted).toBe(false);
    expect((await mail.dispatch({ sessionId: "task", cardId, actionId: "pick", modelSelection: selectedModel }, owner)).accepted).toBe(true);
    expect((await mail.dispatch({ sessionId: "task", cardId, actionId: "pick", modelSelection: selectedModel, modelGroup: { groupId: "reviews", expectedRevision: 7n } }, owner)).accepted).toBe(true);
    expect((await mail.dispatch({ sessionId: "task", cardId, actionId: "inherit" }, owner)).accepted).toBe(true);
    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.modelActions).toEqual([
      { actionId: "pick", route: { backendId: "pi", providerId: "work", modelId: "review", effort: "high", fastMode: "ultrafast" } },
      { actionId: "pick", route: { backendId: "pi", providerId: "work", modelId: "review", effort: "high", fastMode: "ultrafast", modelGroup: "reviews" } }, { actionId: "inherit" }
    ]);
    const sourceViewer = connections.authenticate(owner.headers.authorization), otherViewer = connections.authenticate(otherOwner.headers.authorization);
    const originalOpens = vi.fn((_event: ExtensionTaskViewOpen) => true), otherOpens = vi.fn((_event: ExtensionTaskViewOpen) => true);
    const stopSource = taskViews.register({ connectionId: sourceViewer.id, focusedSessionId: "task", assertCurrent: () => { connections.fence(sourceViewer); }, send: originalOpens });
    const stopOther = taskViews.register({ connectionId: otherViewer.id, assertCurrent: () => { connections.fence(otherViewer); }, send: otherOpens });
    await new Promise(resolve => setTimeout(resolve, 1050));
    expect((await mail.dispatch({ sessionId: "task", cardId, actionId: "refresh" }, owner)).accepted).toBe(true);
    await vi.waitFor(() => expect(manager.get("task", cardId).card.html).toContain("Refreshed"));
    expect((await mail.listTaskShortcuts({ sessionId: "task" }, owner)).shortcuts).toEqual([]);
    expect((await mail.dispatchTaskShortcut(shortcut, owner)).accepted).toBe(false);
    await vi.waitFor(async () => expect((await provider.callTool("inspect", { taskViews: true }, undefined, context)).structuredContent).toMatchObject({
      taskViewActions: [{ ok: true, sessionId: "other-task", focusRequested: true }, { ok: false, errorCode: "PERMISSION_DENIED" }],
      peek: { ok: true, sessionId: "task" }, malformed: { ok: false, errorCode: "INVALID_REQUEST" }, unsolicitedFocus: { ok: false, errorCode: "PERMISSION_DENIED" }
    }));
    expect(originalOpens).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ extensionId: id, sessionId: "other-task", focus: true }));
    expect(otherOpens).not.toHaveBeenCalled();
    stopSource(); stopOther();
    const activeMail = { account: "account-one", draftId: "still-editing", callId: "extension-card:editing", state: "draft", fingerprint: "saved-edit" };
    const pendingMail = { account: "account-one", draftId: "awaiting-confirmation", callId: "extension-card:pending", state: "pending", fingerprint: "original-send" };
    const continueMail = { account: "account-one", draftId: "sent-continue", callId: "extension-card:continue", state: "sent", continuePending: true, receipt: { id: "sent-continue-1" }, updatedAt: 1 };
    const archive = Array.from({ length: 510 }, (_, updatedAt) => {
      const draftId = `archived-${updatedAt}`;
      return [draftId, {
        account: "account-one", draftId, callId: `extension-card:${draftId}`, updatedAt, fingerprint: "新".repeat(320),
        ...(updatedAt % 2 ? { state: "sent", continuePending: false } : { state: "deleted" }),
      }] as const;
    });
    const pluginSetting = vault.seal(JSON.stringify({ version: 1, data: { folder: "inbox" } }), id);
    store.setSetting("service", "extension-runtime-kv", id, pluginSetting);
    const records = { ...Object.fromEntries(archive), editing: activeMail, uncertain: pendingMail, awaitingContinue: continueMail };
    const seeded = JSON.stringify({ version: 1, records });
    expect(Object.keys(records).length).toBeGreaterThan(MAIL_RECORDS_SOFT_MAX_ENTRIES);
    expect(Buffer.byteLength(seeded)).toBeGreaterThan(MAIL_RECORDS_SOFT_MAX_BYTES);
    store.setSetting("service", MAIL_RECORDS_SETTING_OWNER, id, vault.seal(seeded, id));
    const readHostMailRecords = () => {
      const sealed = store.findSetting<EncryptedCredential>("service", MAIL_RECORDS_SETTING_OWNER, id)!.value;
      return JSON.parse(vault.open(sealed, id)) as MailDraftRecordDocument;
    };
    const shown = await provider.callTool("mail", {}, undefined, context);
    expect(shown.isError).toBe(false);
    expect(store.findSetting("service", "extension-runtime-kv", id)?.value).toEqual(pluginSetting);
    const stored = readHostMailRecords();
    expect(stored.version).toBe(1);
    expect(Object.keys(stored.records).length).toBeLessThanOrEqual(MAIL_RECORDS_SOFT_MAX_ENTRIES);
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(MAIL_RECORDS_SOFT_MAX_BYTES);
    expect(stored.records).not.toHaveProperty("archived-0");
    expect(stored.records).toMatchObject({
      editing: activeMail,
      uncertain: pendingMail,
      awaitingContinue: continueMail,
      "archived-509": { account: "account-one", draftId: "archived-509", state: "sent", updatedAt: 509 }
    });
    const mailId = shown.structuredContent?.joko_card_id as string;
    let draft = readMailCard(manager.get("task", mailId).card.html)!; expect(draft.state).toBe("draft");
    const fields = Object.fromEntries(draft.fields.map(field => [field.name, field.value]));
    fields.body = "Edited"; fields.bodyHtml = '<p style="color:red">Edited</p>';
    expect(await manager.dispatch({ sessionId: "task", cardId: mailId, actionId: `mail:change:${draft.key}`, prompt: "", formValues: fields, change: true }, () => {})).toBe(true);
    await vi.waitFor(async () => {
      const result = await provider.callTool("inspect", {}, undefined, context);
      expect(result.structuredContent).toMatchObject({ writes: 1, sends: 0, saved: { editor: { body: "Edited", bodyHtml: '<p style="color:red">Edited</p>' } } });
      // The provider increments writes before the host persists the read-back and
      // publishes the saved card. Send from that same confirmed draft.
      expect(readHostMailRecords().records[draft.key]).toMatchObject({
        account: "account-one", draftId: "draft-one", fingerprint: "revision-2", state: "draft"
      });
      const saved = readMailCard(manager.get("task", mailId).card.html)!;
      expect(saved).toMatchObject({ key: draft.key, state: "draft" });
      expect(Object.fromEntries(saved.fields.map(field => [field.name, field.value]))).toMatchObject({
        body: "Edited", bodyHtml: '<p style="color:red">Edited</p>'
      });
    }, { timeout: 6000 });
    draft = readMailCard(manager.get("task", mailId).card.html)!;
    const currentValues = () => Object.fromEntries(readMailCard(manager.get("task", mailId).card.html)!.fields.map(field => [field.name, field.value]));
    const action = (name: string) => manager.dispatch({ sessionId: "task", cardId: mailId, actionId: `mail:${name}:${draft.key}`, prompt: "", formValues: currentValues(), change: false }, () => {});
    expect(await action("send")).toBe(true); await vi.waitFor(() => expect(readMailCard(manager.get("task", mailId).card.html)?.state).toBe("sending"));
    expect(await action("cancel")).toBe(true); await vi.waitFor(() => expect(readMailCard(manager.get("task", mailId).card.html)?.state).toBe("draft"));
    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.sends).toBe(0);
    expect(await action("send")).toBe(true); await vi.waitFor(() => expect(readMailCard(manager.get("task", mailId).card.html)?.state).toBe("sending"));
    expect(await action("now")).toBe(true);
    await vi.waitFor(async () => {
      const current = readMailCard(manager.get("task", mailId).card.html);
      const stats = await provider.callTool("inspect", {}, undefined, context);
      expect(current?.state, JSON.stringify({ current, stats: stats.structuredContent, startupErrors })).toBe("sent");
    }, { timeout: 6000 });
    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.sends).toBe(1);
    expect(await action("send")).toBe(false);
    const project = extensionProjectForTarget(store.getTarget("target").descriptor);
    const pendingKey = "deferred-text-project-disabled";
    const pendingResult = provider.callTool("text", { key: pendingKey }, undefined, context).then(() => false, () => true);
    await vi.waitFor(() => expect(delayedText.has(pendingKey)).toBe(true));
    await expect(app.resource("ui://sample/review")).rejects.toThrow("Extension App task changed.");
    await app.close();
    const currentApp = new AppConnection(provider.appConfig!("task"));
    expect((await currentApp.resource("ui://sample/review")).result.contents[0]).toMatchObject({ text: expect.stringContaining("data:text/javascript;base64,") });
    projects.setEnabled(project.id, "connection", extension(), false, 0n);
    await expect(currentApp.resource("ui://sample/review")).rejects.toThrow("disabled for this project");
    expect(() => provider.appConfig!("task")).toThrow("disabled for this project");
    expect(provider.appConfig!("other-task").transport).toBe("plugin");
    await currentApp.close();
    expect(provider.includeForTarget?.("target")).toBe(false);
    expect(provider.includeForSession?.("task", "target")).toBe(false);
    expect(provider.includeForTarget?.("other-target")).toBe(true);
    expect(store.findSession("creating-task")).toBeUndefined();
    expect(provider.includeForSession?.("creating-task", "target")).toBe(false);
    expect(provider.includeForSession?.("creating-task", "other-target")).toBe(true);
    expect(provider.includeForSession?.("task", "other-target")).toBe(false);
    expect(manager.get("task", cardId).interactive).toBe(false);
    expect(() => delayedText.get(pendingKey)!.owner.assertCurrent()).toThrow("disabled");
    delayedText.get(pendingKey)!.release(); expect(await pendingResult).toBe(true);
    expect(textEffects).not.toContain(pendingKey);
    const usageBeforeDeniedCall = store.readExtensionUsage(subject);
    await expect(provider.callTool("card", {}, undefined, context)).rejects.toThrow("disabled");
    expect(store.readExtensionUsage(subject)).toEqual(usageBeforeDeniedCall);
    const other = await provider.callTool("card", {}, undefined, { sessionId: "other-task", targetId: "other-target", generation: 1 });
    expect(other.isError).toBe(false); expect(provider.available).toBe(true);
    projects.setEnabled(project.id, "connection", extension(), true, projects.state(project.id, "connection").revision);
    expect(provider.includeForSession?.("task", "target")).toBe(true);
    expect((await provider.callTool("card", {}, undefined, context)).isError).toBe(false);

    alternateEnabled = true; changed?.([alternateId]);
    await vi.waitFor(() => expect(providers.has(`${alternateId}-runtime`)).toBe(true));
    const alternateProvider = providers.get(`${alternateId}-runtime`)!;
    expect((await alternateProvider.callTool("sync", { prices: true }, undefined, context)).structuredContent)
      .toEqual({ source: "model-registry", overrides: false, usage: false, info: false, quotes: ["openai/gpt-5.5"] });
    expect(usageCalls).toHaveLength(3);
    const discover = await mail.previewMail(mailRequest, owner);
    expect(discover).toMatchObject({ supported: true, error: "MAIL_PROVIDER_AMBIGUOUS", messageJson: "" });
    expect(discover.readerChoices.map(choice => choice.displayName).sort()).toEqual(["Alternate mail", "Fixture mail"]);
    const readerSelectionId = discover.readerChoices.find(choice => choice.displayName === "Alternate mail")!.selectionId;
    const selected = { ...mailRequest, readerSelectionId };
    expect(await mail.previewMail(selected, otherOwner)).toMatchObject({ error: "MAIL_PROVIDER_CHANGED", messageJson: "" });
    expect(await mail.previewMail({ ...selected, url: `${mailUrl}-other` }, owner)).toMatchObject({ error: "MAIL_PROVIDER_CHANGED", messageJson: "" });
    expect(await mail.previewMail({ ...selected, sessionId: "other-task" }, owner)).toMatchObject({ error: "MAIL_PROVIDER_CHANGED", messageJson: "" });
    expect((await alternateProvider.callTool("inspect", {}, undefined, context)).structuredContent?.mailReads).toEqual([]);
    const chosen = await mail.previewMail(selected, owner);
    expect(chosen.extensionId).toBe(alternateId);
    expect(JSON.parse(chosen.messageJson)).toMatchObject({ subject: "Opened", bodyText: "@sample/alternate-mail" });
    expect((await alternateProvider.callTool("inspect", {}, undefined, context)).structuredContent?.mailReads).toEqual([{ url: mailUrl, markRead: true }]);

    const openedAuthority = surfaceOpen.mock.calls.find(([input]) => input.authority.extensionId === id)![0].authority;
    const authority = { ...openedAuthority, backendRevision: store.getBackend("runtime").revision };
    const updated = { parameter: "saved setting" };
    store.setSetting("service", "extension-runtime-kv", id, vault.seal(JSON.stringify({ version: 1, data: updated }), id));
    runtime.notifyRoutingChanged({ ...authority, resourceRevision: authority.resourceRevision + 1n }, () => {});
    expect(() => runtime!.notifyRoutingChanged(authority, () => { throw new Error("Settings owner retired."); })).toThrow("Settings owner retired.");
    runtime.notifyRoutingChanged(authority, () => {});
    await vi.waitFor(async () => expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.settingsNotices)
      .toEqual([{ event: { type: "settings-changed" }, data: updated }]));
    expect((await alternateProvider.callTool("inspect", {}, undefined, context)).structuredContent?.settingsNotices).toEqual([]);

    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.appContextResponse).toEqual({ ok: true, context: { locale: "en" } });
    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.context).toEqual({ locale: "en" });
    runtime.setDesktopHostLocale("zh-CN", 2n);
    runtime.setDesktopHostLocale("en", 1n);
    await vi.waitFor(async () => {
      const read = (await provider.callTool("inspect", {}, undefined, context)).structuredContent;
      expect(read?.appContextResponse).toEqual({ ok: true, context: { locale: "zh-CN" } });
      expect(read?.context).toEqual({ locale: "zh-CN" });
      expect(read?.localeNotices).toEqual([{
        event: { type: "host-context-changed", ok: true, context: { locale: "zh-CN" } },
        data: { ok: true, context: { locale: "zh-CN" } }
      }]);
    });
    const preference = async (capability: string) => (await provider.callTool("inspect", { preference: capability }, undefined, context)).structuredContent?.preference;
    await expect(preference("image.generate")).resolves.toEqual({ ok: true, capability: "image.generate", modelId: "image-model", providerId: "image-provider" });
    await expect(preference("image.edit")).resolves.toEqual({ ok: false, errorCode: "INVALID_REQUEST" });

    alternateEnabled = false; changed?.([alternateId]);
    expect(await mail.previewMail(selected, owner)).toMatchObject({ error: "MAIL_PROVIDER_CHANGED", messageJson: "", readerChoices: [{ displayName: "Fixture mail" }] });
    expect((await provider.callTool("inspect", {}, undefined, context)).structuredContent?.mailReads).toEqual([{ url: mailUrl, markRead: true }]);

    const formEvents: WatchDesktopExtensionFormsResponse[] = [];
    const stopForms = forms.watch({ documentId: "original-window", connectionId: "desktop", assertCurrent: () => {}, send: event => formEvents.push(event) });
    try {
      const editing = provider.callTool("edit_form", {}, undefined, context);
      await vi.waitFor(() => expect(formEvents[0]).toMatchObject({ extensionName: "Fixture mail", spec: { title: "Choose a label" } }));
      expect(forms.answer("desktop", create(AnswerDesktopExtensionFormRequestSchema, { documentId: "original-window", requestId: formEvents[0]!.requestId,
        outcome: "submit", values: encodeExtensionFormValues({ name: "value" }) }))).toBe(true);
      expect((await editing).structuredContent).toEqual({ ok: true, outcome: "submit", values: { name: "val" } });
    } finally { stopForms(); }
    const before = publicCards().length;
    connectionIdentity = "changed";
    await expect(provider.callTool("network", {}, undefined, context)).rejects.toThrow();
    expect(manager.get("task", mailId).interactive).toBe(false);
    await expect(provider.callTool("edit_form", {}, undefined, context)).rejects.toThrow();
    enabled = false; changed?.([id]); expect(provider.available).toBe(false);
    expect(syncInvalidated).toHaveBeenCalledWith(id);
    expect(manager.get("task", mailId).interactive).toBe(false);
    await expect(provider.callTool("card", {}, undefined, context)).rejects.toThrow(); expect(publicCards()).toHaveLength(before);

    const residentOpens = vi.fn((_event: ExtensionTaskViewOpen) => true);
    const stopResident = taskViews.register({ connectionId: sourceViewer.id, focusedSessionId: "task", assertCurrent: () => { connections.fence(sourceViewer); }, send: residentOpens });
    try {
      residentTaskViewOnly = true; alternateEnabled = true; changed?.([alternateId]);
      await vi.waitFor(() => expect(residentOpens).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ extensionId: alternateId, sessionId: "other-task", focus: false })), { timeout: 6_000 });
      expect(providers.has(`${alternateId}-runtime`)).toBe(false);
    } finally { stopResident(); }
  } finally { for (const task of [...delayedTasks.values(), ...delayedText.values()]) task.release(); await runtime.stop(); await manager.dispose(); await surfaces.close(); store.close(); await rm(root, { recursive: true, force: true }); }
}, 60_000);

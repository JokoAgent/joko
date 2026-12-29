import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ExtensionPackageAction, PermissionMode } from "@joko/contracts";
import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { RealPiSystemFixture, REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID } from "./real-pi-fixture.js";
import { makeTgz } from "./skill-market-system-fixture.js";

export async function verifyPackagedAttachment(connect: (host: RealPiSystemFixture) => Promise<Page>) {
  const pack = "mcp__joko_plugin_authoring__pack_extension_package";
  let next: { name: string; arguments: Record<string, unknown> } | undefined;
  const host = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, providerResponder: ({ request }) => {
    if (!next) return { kind: "text", text: "The original task files are ready." };
    const tool = next;
    const tools = (request.body["tools"] as readonly { function: { name: string; description: string; parameters: object } }[]).map(item => item.function);
    const messages = request.body["messages"] as readonly { role: string }[];
    if (tool.name === pack && messages.at(-1)?.role !== "tool") {
      expect(tools.find(item => item.name === "joko_load_tool")?.description).toContain(pack);
      expect(tools.some(item => item.name === pack)).toBe(false);
      return { kind: "tool", name: "joko_load_tool", arguments: { name: pack } };
    }
    const declaration = tools.find(item => item.name === tool.name);
    expect(declaration).toBeDefined();
    if (tool.name === pack) expect(declaration?.parameters).toMatchObject({ required: ["directory"] });
    next = undefined;
    return { kind: "tool", ...tool };
  } });
  try {
    const { store, piResources } = host.application, owner = await host.pair();
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Original package task",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const taskGeneration = () => BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const generation = taskGeneration();
    const run = async (name: string, args: Record<string, unknown>) => {
      next = { name, arguments: args };
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(sessionId, generation, "Provide the task files using " + name)));
      const finished = await waitFor(async () => store.getRun(runId).descriptor,
        row => row.state === "completed" || row.state === "failed", "the original Pi file turn", 30_000);
      expect(finished.state, finished.error?.message).toBe("completed");
      const events = store.listEvents({ sessionId }).filter(event => event.runId === runId);
      // The settled native timeline also replays these calls. Count only live results.
      const results = events.flatMap(event => event.payload.type === "tool_result" && !event.payload.nativeHistory ? [event.payload] : []);
      expect(results.map(item => item.name)).toEqual(name === pack ? ["joko_load_tool", pack] : [name]);
      if (name === pack) expect(results[0]!.isError, results[0]!.output).toBe(false);
      const result = results.at(-1)!;
      expect(result.isError, result.output).toBe(false);
      return name === "deliver_files" ? events.flatMap(event => event.payload.type === "artifact"
        && event.metadata?.namespace === "joko.file_delivery" ? [event.payload.artifact] : [])
        : result.parts?.flatMap(part => part.kind === "artifact" ? [part.blob] : []) ?? [];
    };
    const packageName = "reviewed-package";
    const manifest = (version: string) => JSON.stringify({ name: packageName, version,
      pi: { extensions: ["extensions/index.js"] }, scripts: { postinstall: "exit 1" } });
    const source = join(host.workspaceDirectory, "sample");
    await mkdir(join(source, "extensions"), { recursive: true });
    await writeFile(join(source, "package.json"), manifest("1.0.0"));
    await writeFile(join(source, "extensions", "index.js"), "export default function activate() {}\n");
    const packaged = await run(pack, { directory: "sample" });
    expect(packaged.map(item => item.fileName)).toEqual(["reviewed-package-1.0.0.tgz"]);
    await writeFile(join(host.workspaceDirectory, "notes.tgz"), makeTgz([
      { path: "package/package.json", content: Buffer.from(JSON.stringify({ name: "notes", version: "1.0.0" })) },
      { path: "package/readme.txt", content: Buffer.from("Plain document archive") }
    ]));
    await writeFile(join(host.workspaceDirectory, "replacement.tgz"), makeTgz([
      { path: "package/package.json", content: Buffer.from(manifest("2.0.0")) },
      { path: "package/extensions/index.js", content: Buffer.from("export default function replacement() {}\n") }
    ]));
    const files = await run("deliver_files", { files: [{ path: "notes.tgz" }, { path: "replacement.tgz" }] });
    expect(files.map(item => item.fileName)).toEqual(["notes.tgz", "replacement.tgz"]);
    const preview = async (id: string) => {
      const { blob, sessionId: original } = store.getArtifact(id);
      expect(original).toBe(sessionId);
      const { preview } = await owner.clients.extension.getExtensionPackagePreview({ backendId: "pi",
        attachment: { sessionId, artifactId: id, blobId: id, fileName: blob.fileName!, byteSize: BigInt(blob.byteLength) } });
      expect(preview).toMatchObject({ packageName, reviewedAttachment: { sha256Hex: blob.sha256, sessionGeneration: taskGeneration() } });
      return preview!;
    };
    const install = await preview(packaged[0]!.id);
    expect(install.action).toBe(ExtensionPackageAction.INSTALL);
    const page = await connect(host);
    await page.locator(`.sidebar button[data-session-id="${sessionId}"]`).click();
    const timeline = page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`);
    const actions = (row: Locator) => row.locator('summary[aria-label="File actions"]');
    const original = timeline.locator(".message-attachment", { hasText: packaged[0]!.fileName! });
    const delivered = (name: string) => timeline.locator(".artifact-block", { hasText: name });
    const review = async (row: Locator, fileName: string) => {
      await actions(row).click();
      const menu = row.getByRole("menuitem", { name: "Review " + packageName, exact: true });
      await menu.waitFor();
      expect(await row.getByRole("menuitem", { name: /^Open with/ }).count()).toBe(0);
      await menu.click();
      const dialog = page.getByRole("dialog", { name: "Review " + fileName, exact: true });
      await dialog.getByText("New extensions are installed disabled until you enable them.", { exact: true }).waitFor();
      expect(await dialog.locator(".extension-package-preview__identity").textContent()).toContain(packageName);
      expect(await dialog.textContent()).toContain("postinstall");
      return dialog;
    };
    const confirm = async (dialog: Locator, label: string) => {
      const before = taskGeneration();
      await dialog.getByRole("button", { name: label, exact: true }).click();
      await waitFor(async () => taskGeneration(), value => value > before, "the original Pi resource refresh", 30_000);
      await dialog.locator(".extension-package-result.is-success").waitFor();
      expect(await dialog.getByRole("button", { name: label, exact: true }).count()).toBe(0);
      await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
      await dialog.waitFor({ state: "hidden" });
    };
    await delivered("notes.tgz").waitFor();
    const tool = timeline.locator(".tool-block").filter({ hasText: packaged[0]!.fileName! });
    for (const group of await timeline.locator(".work-group__header").all()) {
      if (await tool.count()) break;
      if (await group.getAttribute("aria-expanded") === "false") await group.click();
    }
    await tool.locator(":scope > summary").click();
    const first = await review(original, packaged[0]!.fileName!);
    const installed = () => piResources!.list().filter(item => item.state === "installed" && item.id.startsWith("resource_attachment_"));
    expect(installed()).toHaveLength(0);
    await first.getByRole("button", { name: "Cancel", exact: true }).click();
    await first.waitFor({ state: "hidden" });
    expect(installed()).toHaveLength(0);
    await confirm(await review(original, packaged[0]!.fileName!), "Install");
    const active = { id: install.resourceId, state: "installed", enabled: false, discoveredRevision: install.reviewedAttachment!.packageContentRevision };
    expect(installed()).toMatchObject([active]);

    // Verify the ordinary system route without ever launching another application.
    const notes = delivered("notes.tgz");
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/GetExtensionPackagePreview"));
    await actions(notes).click();
    expect((await rejected).ok()).toBe(false);
    await notes.getByRole("menuitem", { name: /^Open with(?: default app)?$/ }).waitFor();
    expect(await notes.getByRole("menuitem", { name: /^Review / }).count()).toBe(0);
    await actions(notes).press("Escape");

    const replacement = await preview(files[1]!.id);
    expect(replacement).toMatchObject({ action: ExtensionPackageAction.REPLACE, sourceReplacement: true,
      currentResource: { resourceId: install.resourceId } });
    expect(replacement.reviewedAttachment!.sessionGeneration).toBeGreaterThan(install.reviewedAttachment!.sessionGeneration);
    const second = await review(delivered("replacement.tgz"), "replacement.tgz");
    expect(await second.getByRole("button", { name: "Replace", exact: true }).isDisabled()).toBe(true);
    expect(installed()).toMatchObject([active]);
    await second.getByText("I understand that this switches the package source.", { exact: true }).click();
    await confirm(second, "Replace");
    expect(installed()).toMatchObject([{ id: replacement.resourceId, enabled: false,
      discoveredRevision: replacement.reviewedAttachment!.packageContentRevision }]);
    expect(piResources!.get(install.resourceId).state).toBe("removed");
    expect(store.listRuns({ sessionId })).toHaveLength(2);
  } finally { await host.close(); }
}

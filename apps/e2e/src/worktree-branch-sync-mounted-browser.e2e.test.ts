import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { NewTaskCheckoutMode } from "@joko/contracts";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { closeCompactNavigationDrawer, InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, selectSystemTheme, setBrowserColorScheme } from "./fixture.js";

const execute = promisify(execFile), browserPath = process.env.JOKO_BROWSER_EXECUTABLE?.trim(), webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;
let fixture: OrchestratorE2eFixture | undefined, browser: Browser | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; await fixture?.close({ removeRoot: true }); fixture = undefined; });
const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd, windowsHide: true,
  env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } })).stdout.trim();

const retainedCheckout = (page: Page, message: string) => page.evaluate(text => new Promise<{ onDemand?: true; sparseProfile?: { id: string; revision: string } } | undefined>((resolve, reject) => {
  const opening = indexedDB.open("joko-ui");
  opening.onerror = () => reject(opening.error);
  opening.onsuccess = () => {
    const database = opening.result;
    const read = database.transaction("drafts").objectStore("drafts").getAll();
    read.onerror = () => { database.close(); reject(read.error); };
    read.onsuccess = () => {
      database.close();
      resolve(read.result.find(row => row?.text === text && row.worktree?.enabled)?.worktree);
    };
  };
}), message);

mountedIt("retains a sparse profile in the production editor and sends the first message into that exact Git checkout", { timeout: 120_000 }, async () => {
  const profileWithFiles = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "workspace.files", supported: true }] };
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profileWithFiles] });
  fixture = node;
  const { store, sessionHost } = node.application, repository = node.workspaceDirectory, targetId = node.targetId();
  await sessionHost.registerTarget({ ...store.getTarget(targetId).descriptor, managed: false }, { workspaceId: "workspace-main" });
  await git(repository, "init", "-b", "main");
  for (const dir of [".joko", "docs", "src"]) await mkdir(join(repository, dir), { recursive: true });
  // Keep the fixture byte-exact even when the runner checks out text with autocrlf.
  await writeFile(join(repository, ".gitattributes"), "*.txt text eol=lf\n");
  await writeFile(join(repository, "docs", "readme.txt"), "selected content\n");
  await writeFile(join(repository, "src", "main.txt"), "source content\n");
  await writeFile(join(repository, ".joko", "worktree-profiles.json"), JSON.stringify({ schema_version: 1, default_profile: "code",
    profiles: { code: { label: "Source", sparse_paths: ["src"] },
      docs: { label: "Documentation", summary: "Project guides and reference material", sparse_paths: ["docs"] } } }));
  await git(repository, "add", ".gitattributes", ".joko/worktree-profiles.json", "docs", "src");
  await git(repository, "-c", "user.name=Profile owner", "-c", "user.email=owner@example.test", "commit", "-m", "checkout scopes");
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${node.baseUrl}/#/tasks/new?target=${encodeURIComponent(targetId)}`, { waitUntil: "domcontentloaded" });
  await pairMountedNode(page, node, "Checkout scope Web");
  const pane = page.locator(".new-task-page"), picker = pane.locator(".new-task-worktree-capsule__trigger");
  await picker.waitFor();
  await selectSystemTheme(page);
  await picker.click();
  const toggle = page.getByRole("checkbox", { name: "Isolate in new worktree", exact: true });
  if (!await toggle.isChecked()) await toggle.click();
  await pane.locator('[data-worktree-mode="new"]').waitFor();
  if (await picker.getAttribute("aria-expanded") === "true") await page.keyboard.press("Escape");
  const profile = pane.getByRole("combobox", { name: "Checkout scope", exact: true });
  await expect.poll(() => profile.innerText()).toContain("Source (code)");
  await profile.click();
  await page.getByRole("option", { name: "Documentation (docs)", exact: true }).click();
  await pane.getByText(/Project guides and reference material/u).waitFor();
  await expect.poll(() => profile.isEnabled()).toBe(true);
  const message = "Work on the selected project guides";
  await pane.locator(".composer-rich-editor__content[contenteditable=true]").fill(message);
  const retained = async () => (await retainedCheckout(page, message))?.sparseProfile;
  await expect.poll(retained, { timeout: 15_000 }).toMatchObject({ id: "docs", revision: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  const selection = await retained();
  // Leave the editor and reopen the same draft through the application router.
  await selectSystemTheme(page);
  await expect.poll(() => profile.innerText()).toContain("Documentation (docs)");
  await expect.poll(() => pane.locator(".composer-rich-editor__content[contenteditable=true]").innerText()).toContain(message);
  const evidence = process.env.RUNNER_TEMP ? resolve(process.env.RUNNER_TEMP, "joko-ci-logs/worktree-profiles") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await closeCompactNavigationDrawer(page);
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      await profile.focus();
      expect(await profile.evaluate(control => {
        const bounds = control.getBoundingClientRect();
        return document.activeElement === control && bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth
          && bounds.top >= 0 && bounds.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
      }), `Visible checkout control in ${theme} at ${width}px`).toBe(true);
      if (evidence) await page.screenshot({ path: join(evidence, `${width}-${theme}.png`) });
    }
  }
  await pane.locator(".send-button").click();
  const sent = () => store.listSessions({ targetId }).filter(({ descriptor }) =>
    store.listQueueItems({ sessionId: descriptor.id }).some(item => item.body.text === message));
  await expect.poll(() => sent().length, { timeout: 25_000 }).toBe(1);
  const binding = store.findSessionWorktree(sent()[0]!.descriptor.id)!;
  expect(binding).toMatchObject({ state: "active", sparseProfile: selection });
  expect(await git(binding.path, "sparse-checkout", "list")).toBe("docs");
  expect(await git(binding.path, "check-attr", "eol", "--", "docs/readme.txt")).toBe("docs/readme.txt: eol: lf");
  expect(await readFile(join(binding.path, "docs", "readme.txt"), "utf8")).toBe("selected content\n");
  await expect(readFile(join(binding.path, "src", "main.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(repository, "src", "main.txt"), "utf8")).toBe("source content\n");
  await expect.poll(() => node.adapter().sendCalls.filter(input => input.text === message).length, { timeout: 25_000 }).toBe(1);
  for (const [width, theme] of [[390, "dark"], [1280, "light"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await setBrowserColorScheme(page, theme);
    if (width === 390) await closeCompactNavigationDrawer(page);
    const storage = page.getByRole("button", { name: "Worktree storage", exact: true });
    if (evidence) await page.screenshot({ path: join(evidence, `storage-header-${width}.png`) });
    await storage.click({ timeout: 15_000 });
    const dialog = page.getByRole("dialog", { name: "Worktree storage" });
    await dialog.getByText("Current task", { exact: true }).waitFor({ timeout: 15_000 }).catch(async cause => {
      if (evidence) await page.screenshot({ path: join(evidence, `storage-failure-${width}.png`) });
      throw cause;
    });
    expect(await dialog.getByText(/free on disk|Low disk space/u).count()).toBe(1);
    expect(await dialog.getByText(/^[~\d.]+ (?:B|KB|MB|GB) in use$/u).count()).toBe(1);
    const active = dialog.locator(".worktree-cleanup-candidate").filter({ hasText: "Current task" });
    expect(await active.getByRole("checkbox").count()).toBe(0);
    expect(await active.getByRole("button", { name: "Archive task" }).count()).toBe(1);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.getByText(/Interactive terminals are unavailable/u).count()).toBe(0);
    if (evidence) await page.screenshot({ path: join(evidence, `storage-${width}-${theme}.png`) });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  expect(node.adapter().sendCalls.filter(input => input.text === message)).toHaveLength(1);
  expect(store.findSessionWorktree(sent()[0]!.descriptor.id)).toMatchObject({ state: "active", path: binding.path });
  await writeFile(join(binding.path, "checkout-only.txt"), "Visible only in this isolated checkout\n");
  await writeFile(join(repository, "main-only.txt"), "Visible only in the registered project\n");
  await page.getByRole("button", { name: "Worktree storage", exact: true }).click();
  await page.getByRole("dialog", { name: "Worktree storage" }).getByRole("button", { name: "Archive task" }).click({ timeout: 15_000 });
  const warning = page.getByRole("dialog", { name: "Archive task" });
  await warning.getByRole("alert").filter({ hasText: "Workspaces with uncommitted changes: 1." }).waitFor({ timeout: 12_000 });
  if (evidence) await page.screenshot({ path: join(evidence, "storage-archive-warning.png") });
  await warning.getByRole("button", { name: "Cancel" }).click();
  expect(store.findSessionWorktree(sent()[0]!.descriptor.id)).toMatchObject({ state: "active", path: binding.path });
  await page.goto(`${node.baseUrl}/#/files/${encodeURIComponent(sent()[0]!.descriptor.id)}`);
  const row = (name: string) => page.locator(`[data-workspace-tree-row][data-relative-path="${name}"]`);
  await page.locator(".workspace-files-route__document").waitFor({ timeout: 12_000 });
  const openTree = page.getByRole("button", { name: "Open navigation", exact: true });
  if (await openTree.isVisible()) await openTree.click();
  await row("checkout-only.txt").click({ timeout: 12_000 });
  await page.locator(".workspace-files-route__document").getByText("Visible only in this isolated checkout", { exact: true }).waitFor({ timeout: 12_000 });
  expect(await row("main-only.txt").count()).toBe(0);
  expect(await row("src").count()).toBe(0);
  expect(await row("docs").count()).toBe(1);
  if (evidence) await page.screenshot({ path: join(evidence, "files-1280-light.png") });
  expect(errors).toEqual([]);
});

mountedIt("follows the global on-demand choice after a project override and sends into a pinned snapshot", { timeout: 120_000 }, async () => {
  class SnapshotAdapter extends InstrumentedFakeAdapter {
    override async describe() { return { ...await super.describe(), adapterKind: "pi" }; }
  }
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [], backendFactories: [{
    instanceId: PI_LIKE_PROFILE.id, displayName: PI_LIKE_PROFILE.displayName, adapterKind: "pi",
    create: () => new SnapshotAdapter(PI_LIKE_PROFILE)
  }] });
  fixture = node;
  const { store, sessionHost } = node.application, repository = node.workspaceDirectory, targetId = node.targetId();
  await sessionHost.registerTarget({ ...store.getTarget(targetId).descriptor, managed: false }, { workspaceId: "workspace-main" });
  await git(repository, "init", "-b", "main");
  await writeFile(join(repository, "original.txt"), "stays in the main project\n");
  await git(repository, "add", "original.txt");
  await git(repository, "-c", "user.name=Project owner", "-c", "user.email=owner@example.test", "commit", "-m", "original content");
  const sourceCommit = await git(repository, "rev-parse", "HEAD");
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${node.baseUrl}/#/tasks/new?target=${encodeURIComponent(targetId)}`, { waitUntil: "domcontentloaded" });
  await pairMountedNode(page, node, "Checkout timing Web");
  const pane = page.locator(".new-task-page"), picker = pane.locator(".new-task-worktree-capsule__trigger");
  await picker.waitFor();
  await selectSystemTheme(page);
  await picker.click();
  const choice = (scope: string, name: string) => page.getByRole("radiogroup", { name: scope, exact: true })
    .getByRole("radio", { name, exact: true });
  const global = choice("Default on this computer", "On demand"), timing = choice("Checkout timing", "On demand");
  const observer = (await node.pair("Other checkout settings reader")).clients.worktree;
  const probe = async () => (await observer.probeTargetWorktree({ targetId })).checkoutDefault;
  const initial = await probe();
  expect(initial).toMatchObject({ mode: NewTaskCheckoutMode.ON_DEMAND, atRepositoryRoot: true, sequence: 0n });
  await expect.poll(() => global.isChecked()).toBe(true);
  await observer.setNewTaskCheckoutDefault({ targetId, expectedRevision: initial!.revision, mode: NewTaskCheckoutMode.MAIN });
  await expect.poll(() => choice("Default on this computer", "Main workspace").isChecked()).toBe(true);
  await pane.locator('[data-worktree-mode="main"]').waitFor();
  await global.click();
  await expect.poll(probe).toMatchObject({ mode: NewTaskCheckoutMode.ON_DEMAND });
  await pane.locator('[data-worktree-mode="new"]').waitFor();
  await expect.poll(() => timing.isChecked()).toBe(true);
  await choice("Checkout timing", "Immediately").click();
  await expect.poll(() => timing.isChecked()).toBe(false);
  expect(await global.isChecked()).toBe(true);
  await page.getByRole("button", { name: "Use computer default", exact: true }).click();
  await page.getByText("Using computer default", { exact: true }).waitFor();
  await expect.poll(() => timing.isChecked()).toBe(true);
  await page.keyboard.press("Escape");
  const message = "Inspect the pinned project before starting work";
  await pane.locator(".composer-rich-editor__content[contenteditable=true]").fill(message);
  await expect.poll(() => retainedCheckout(page, message), { timeout: 15_000 }).toMatchObject({ onDemand: true });
  await selectSystemTheme(page);
  const evidence = process.env.RUNNER_TEMP ? resolve(process.env.RUNNER_TEMP, "joko-ci-logs/worktree-profiles") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await closeCompactNavigationDrawer(page);
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      if (await picker.getAttribute("aria-expanded") !== "true") await picker.click();
      await page.getByText("Using computer default", { exact: true }).waitFor();
      await expect.poll(() => timing.isChecked()).toBe(true);
      // Reopening first renders the saved selection while branch discovery
      // temporarily disables changes. Disabled buttons cannot receive focus.
      await expect.poll(() => timing.isEnabled(), { timeout: 10_000 }).toBe(true);
      await timing.scrollIntoViewIfNeeded();
      await choice("Checkout timing", "Immediately").focus();
      await page.keyboard.press("Shift+Tab");
      const state = await timing.evaluate(control => {
        const bounds = control.getBoundingClientRect();
        const style = getComputedStyle(control);
        return { focused: document.activeElement === control, enabled: !control.matches(":disabled"),
          keyboard: control.matches(":focus-visible"), outline: style.outlineStyle,
          thickness: style.outlineWidth, offset: style.outlineOffset,
          bounds: bounds.toJSON(), width: innerWidth, height: innerHeight,
          overflow: document.documentElement.scrollWidth - innerWidth };
      });
      if (evidence) await page.screenshot({ path: join(evidence, `demand-${width}-${theme}.png`) });
      expect(state, `Checkout timing in ${theme} at ${width}px`).toMatchObject({
        focused: true, enabled: true, keyboard: true, outline: "solid", thickness: "2px", offset: "1px"
      });
      expect(state.bounds.width).toBeGreaterThan(0);
      expect(state.bounds.height).toBeGreaterThan(0);
      expect(state.bounds.left).toBeGreaterThanOrEqual(0);
      expect(state.bounds.right).toBeLessThanOrEqual(state.width);
      expect(state.bounds.top).toBeGreaterThanOrEqual(0);
      expect(state.bounds.bottom).toBeLessThanOrEqual(state.height);
      expect(state.overflow).toBeLessThanOrEqual(0);
    }
  }
  await page.keyboard.press("Escape");
  await expect.poll(() => pane.locator(".composer-rich-editor__content[contenteditable=true]").innerText()).toContain(message);
  await pane.locator(".send-button").click();
  await expect.poll(() => node.adapter().sendCalls.filter(input => input.text === message).length, { timeout: 25_000 }).toBe(1);
  const sent = store.listSessions({ targetId }).filter(({ descriptor }) =>
    store.listQueueItems({ sessionId: descriptor.id }).some(item => item.body.text === message));
  expect(sent).toHaveLength(1);
  const binding = store.findSessionWorktree(sent[0]!.descriptor.id)!;
  expect(binding).toMatchObject({ state: "active", checkoutPending: true, sourceCommit });
  await expect(readFile(join(binding.path, "original.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(repository, "original.txt"), "utf8")).toBe("stays in the main project\n");
  await page.getByText(`Read-only snapshot · ${sourceCommit.slice(0, 10)}`, { exact: true }).waitFor();
  expect(errors).toEqual([]);
});

mountedIt("cleans only selected worktrees and reports a recoverable unpushed commit in the project picker", { timeout: 90_000 }, async () => {
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  fixture = node;
  const { store, sessionHost } = node.application, repository = node.workspaceDirectory, targetId = node.targetId();
  await sessionHost.registerTarget({ ...store.getTarget(targetId).descriptor, managed: false }, { workspaceId: "workspace-main" });
  await git(repository, "init", "-b", "main");
  await git(repository, "config", "user.name", "Cleanup owner");
  await git(repository, "config", "user.email", "cleanup@example.test");
  await writeFile(join(repository, "file.txt"), "shared content\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-m", "shared content");
  const base = await git(repository, "rev-parse", "HEAD");
  const parent = join(node.rootDirectory, "data", "worktrees", "repo-0123456789abcdef0123");
  await mkdir(parent, { recursive: true });
  const checkout = async (slot: string, branch: string) => {
    const directory = join(parent, `wt-${slot.repeat(24)}`);
    await git(repository, "worktree", "add", "-b", "joko/ephemeral/" + branch, directory, "main");
    return directory;
  };
  const merged = await checkout("1", "merged"), retained = await checkout("2", "retained"), local = await checkout("3", "local");
  const locked = await checkout("4", "locked");
  await git(repository, "worktree", "lock", locked);
  await writeFile(join(local, "file.txt"), "committed only here\n");
  await git(local, "commit", "-am", "retain this commit");
  const unpushed = await git(local, "rev-parse", "HEAD");
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const requests: string[] = [], errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (/\/(?:CleanupIdleWorktrees|SetWorktreeAutoCleanupPolicy)$/u.test(path)) requests.push(path);
  });
  await page.goto(`${node.baseUrl}/#/tasks/new?target=${encodeURIComponent(targetId)}`, { waitUntil: "domcontentloaded" });
  await pairMountedNode(page, node, "Cleanup Web");
  const picker = page.locator(".new-task-worktree-capsule__trigger");
  await picker.waitFor();
  await selectSystemTheme(page);
  await setBrowserColorScheme(page, "light");
  await page.setViewportSize({ width: 390, height: 900 });
  await closeCompactNavigationDrawer(page);
  await picker.click();
  await page.getByRole("button", { name: /Manage worktrees/u }).click();
  await page.getByRole("radio", { name: "Direct cleanup" }).click();
  const direct = page.locator(".new-task-branch-popover__cleanup-summary");
  const select = (name: string) => direct.getByRole("checkbox", { name: "Select joko/ephemeral/" + name, exact: true });
  expect(await select("merged").isChecked()).toBe(true);
  expect(await select("retained").isChecked()).toBe(true);
  expect(await select("local").isChecked()).toBe(false);
  const protectedItem = direct.locator(".worktree-cleanup-candidate").filter({ hasText: "joko/ephemeral/locked" });
  expect(await protectedItem.innerText()).toContain("LOCKED");
  expect(await protectedItem.innerText()).not.toContain("DIRTY");
  expect(await protectedItem.getByRole("checkbox").count()).toBe(0);
  await select("retained").click();
  await select("local").click();
  const clean = direct.getByRole("button", { name: "Clean selected (2)" });
  await clean.click();
  await direct.getByRole("button", { name: "Cancel", exact: true }).click();
  await clean.click();
  expect(requests).toEqual([]);
  expect(await git(local, "rev-parse", "HEAD")).toBe(unpushed);
  expect(await direct.getByRole("button", { name: "Cancel", exact: true })
    .evaluate(button => document.activeElement === button)).toBe(true);
  expect(await direct.getByRole("button", { name: "Confirm cleanup", exact: true }).evaluate(button => {
    const pane = button.closest('[role="dialog"]')!.getBoundingClientRect();
    const bounds = button.getBoundingClientRect();
    return bounds.top >= pane.top && bounds.bottom <= pane.bottom;
  })).toBe(true);
  const evidence = process.env.RUNNER_TEMP ? resolve(process.env.RUNNER_TEMP, "joko-web-evidence/worktree-branch-sync") : undefined;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: resolve(evidence, "branch-confirm-390.png"), fullPage: true });
  }
  await direct.getByRole("button", { name: "Confirm cleanup", exact: true }).click();
  const receipt = direct.getByRole("status");
  await receipt.getByText(/^refs\/joko\/worktree-recovery\/direct-cleanup\//u).waitFor();
  await page.locator(".new-task-branch-popover__cleanup-summary[aria-busy=false]").waitFor();
  expect(await receipt.innerText()).toContain("Cleaned 2 worktree(s)");
  expect(await direct.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const ref = await receipt.locator("code").innerText();
  // The recovery commit captures the tree and keeps the original unpushed commit as its parent.
  expect(await git(repository, "rev-parse", ref + "^1")).toBe(unpushed);
  expect(await git(repository, "rev-parse", ref + "^{tree}")).toBe(await git(repository, "rev-parse", unpushed + "^{tree}"));
  expect(await git(repository, "show", ref + ":file.txt")).toBe("committed only here");
  await expect(readFile(join(merged, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(local, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(repository, "branch", "--list", "joko/ephemeral/merged")).toBe("");
  expect(await git(repository, "rev-parse", "refs/heads/joko/ephemeral/local")).toBe(unpushed);
  expect(await git(retained, "rev-parse", "HEAD")).toBe(base);
  expect(await git(locked, "rev-parse", "HEAD")).toBe(base);
  expect(await git(repository, "rev-parse", "HEAD")).toBe(base);
  expect(await select("retained").isChecked()).toBe(true);
  expect(await select("local").count()).toBe(0);
  await page.getByText("Local branches 4 · Worktrees 2", { exact: true }).waitFor();
  await receipt.scrollIntoViewIfNeeded();
  expect(requests.map(path => path.split("/").at(-1))).toEqual(["CleanupIdleWorktrees", "CleanupIdleWorktrees"]);
  expect(node.adapter().sendCalls).toHaveLength(0);
  expect(errors).toEqual([]);
  if (evidence) await page.screenshot({ path: resolve(evidence, "branch-receipt-390.png"), fullPage: true });

  const recycle = await checkout("5", "recycle");
  await writeFile(join(recycle, "file.txt"), "settings recovery\n");
  await git(recycle, "commit", "-am", "second local decision");
  const second = await git(recycle, "rev-parse", "HEAD");
  await page.setViewportSize({ width: 1280, height: 900 });
  await setBrowserColorScheme(page, "dark");
  await page.goto(new URL("/#/settings/about/worktreeRecycle", page.url()).href);
  const settings = page.locator(".worktree-recycle");
  await settings.locator(".worktree-cleanup-repo__toggle").click();
  await settings.getByRole("checkbox", { name: "Include unpushed worktree joko/ephemeral/recycle with recovery snapshot" }).click();
  const choose = settings.getByRole("button", { name: "Clean selected unpushed (1)" });
  await choose.click();
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(requests).toHaveLength(2);
  expect(await git(recycle, "rev-parse", "HEAD")).toBe(second);
  await choose.click();
  await settings.getByRole("button", { name: "Confirm cleanup", exact: true }).click();
  const recovery = settings.locator(".worktree-cleanup-overview__result");
  const secondRef = await recovery.locator("code").innerText();
  expect(secondRef).not.toBe(ref);
  expect(await git(repository, "rev-parse", secondRef + "^1")).toBe(second);
  expect(await git(repository, "show", secondRef + ":file.txt")).toBe("settings recovery");
  expect(await git(repository, "rev-parse", ref + "^1")).toBe(unpushed);
  await expect(readFile(join(recycle, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect.poll(() => settings.getByRole("checkbox", { name: /Include unpushed worktree/u }).count()).toBe(0);
  expect(await git(locked, "rev-parse", "HEAD")).toBe(base);
  expect(await git(retained, "rev-parse", "HEAD")).toBe(base);
  expect(requests.map(path => path.split("/").at(-1))).toEqual(Array(3).fill("CleanupIdleWorktrees"));
  expect(node.adapter().sendCalls).toHaveLength(0);
  expect(errors).toEqual([]);
  await recovery.scrollIntoViewIfNeeded();
  expect(await recovery.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "settings-receipt-1280.png") });

  // The earlier overview was safe. A later edit must survive a cleanup from that very view.
  const cleanSafe = settings.getByRole("button", { name: "Clean all safe (1)", exact: true });
  await cleanSafe.waitFor();
  await writeFile(join(retained, "file.txt"), "edited after preview\n");
  await cleanSafe.click();
  await expect.poll(() => recovery.innerText(), { timeout: 15_000 }).toContain("The worktree has uncommitted changes.");
  expect(await recovery.innerText()).toContain("Cleaned 0 worktree(s)");
  await settings.getByText("DIRTY (1)", { exact: true }).waitFor();
  expect(await readFile(join(retained, "file.txt"), "utf8")).toBe("edited after preview\n");
  expect(await git(locked, "rev-parse", "HEAD")).toBe(base);
  expect(requests.map(path => path.split("/").at(-1))).toEqual(Array(4).fill("CleanupIdleWorktrees"));
  expect(node.adapter().sendCalls).toHaveLength(0);
  expect(errors).toEqual([]);
  if (evidence) await page.screenshot({ path: resolve(evidence, "settings-skipped-1280.png") });
});

mountedIt("updates the selected branch through the production page and recovers its lost admission ACK without a second update", { timeout: 90_000 }, async () => {
  fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const projectTarget = fixture.application.store.getTarget(fixture.targetId()).descriptor;
  await fixture.application.sessionHost.registerTarget({ ...projectTarget, managed: false }, { workspaceId: "workspace-main" });
  const repository = fixture.workspaceDirectory, remote = join(fixture.rootDirectory, "branch-remote.git"), publisher = join(fixture.rootDirectory, "branch-publisher");
  await git(repository, "init", "-b", "main"); await git(repository, "config", "user.name", "Branch owner"); await git(repository, "config", "user.email", "branch@example.test");
  await writeFile(join(repository, "tracked.txt"), "initial\n"); await writeFile(join(repository, "other.txt"), "initial local\n");
  await git(repository, "add", "."); await git(repository, "commit", "-m", "initial"); await git(fixture.rootDirectory, "init", "--bare", remote);
  await git(repository, "remote", "add", "origin", remote); await git(repository, "push", "-u", "origin", "main");
  const original = await git(repository, "rev-parse", "HEAD");
  await git(fixture.rootDirectory, "clone", "--branch", "main", remote, publisher); await git(publisher, "config", "user.name", "Publisher"); await git(publisher, "config", "user.email", "publisher@example.test");
  await writeFile(join(publisher, "tracked.txt"), "remote update\n"); await git(publisher, "add", "."); await git(publisher, "commit", "-m", "remote update"); await git(publisher, "push", "origin", "main");
  const next = await git(publisher, "rev-parse", "HEAD"); await writeFile(join(repository, "other.txt"), "preserve owner edits\n");
  const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Branch Web" });
  if (!challenge.challenge) throw new Error("No pairing challenge");
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
  const errors: string[] = []; let mutations = 0;
  page.on("pageerror", error => errors.push(error.message)); page.on("request", request => { if (new URL(request.url()).pathname.endsWith("/SyncTargetWorktreeBranch")) mutations++; });
  await page.goto(`${fixture.baseUrl}/#/tasks/new?target=${encodeURIComponent(fixture.targetId())}`, { waitUntil: "domcontentloaded" });
  await page.locator(".connection-tabs > button").nth(2).click(); await page.locator("details.device-authorization__manual > summary").click();
  await page.getByLabel("Joko node address").fill(fixture.baseUrl); await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
  await page.getByLabel("Device name").fill("Branch Web"); await page.locator("form.pair-form button[type=submit]").click();
  const branchPicker = page.locator(".new-task-worktree-capsule__trigger");
  const openBranchPicker = async () => {
    await branchPicker.waitFor();
    if (await branchPicker.getAttribute("aria-expanded") !== "true") await branchPicker.click();
  };
  await branchPicker.waitFor();
  await selectSystemTheme(page);
  await page.locator(".new-task-page [contenteditable=true]").first().fill("Continue independently while the source branch updates.");
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".new-task-page .send-button")?.disabled === false);
  expect(await git(repository, "rev-parse", "origin/main")).toBe(original); expect(mutations).toBe(0);
  const evidence = process.env.RUNNER_TEMP ? resolve(process.env.RUNNER_TEMP, "joko-web-evidence/worktree-branch-sync") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await closeCompactNavigationDrawer(page);
    await openBranchPicker();
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      const button = page.getByRole("button", { name: "Update selected branch", exact: true });
      await expect.poll(() => button.isEnabled(), { timeout: 10_000 }).toBe(true);
      await button.focus();
      expect(await button.evaluate(value => value === value.ownerDocument.activeElement), `${theme} button focus at ${width}px`).toBe(true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflow, `${theme} layout at ${width}px`).toBeLessThanOrEqual(0);
      if (evidence) await page.screenshot({ path: resolve(evidence, `branch-${theme}-${width}.png`), fullPage: true });
    }
  }
  await page.route("**/joko.v1.WorktreeService/SyncTargetWorktreeBranch", async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
  await page.getByRole("button", { name: "Update selected branch", exact: true }).click();
  await page.getByText("The original update is unconfirmed. Inspect the repository and its status before another update.", { exact: true }).waitFor({ state: "visible" });
  expect(await page.locator(".new-task-page .send-button").isEnabled()).toBe(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
  await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl })
    .getByRole("button", { name: "Connect", exact: true }).click();
  await closeCompactNavigationDrawer(page);
  await openBranchPicker();
  await page.getByText("Updated commits: 1.", { exact: true }).waitFor({ state: "visible" });
  expect(mutations).toBe(1); expect(await git(repository, "rev-parse", "HEAD")).toBe(next);
  expect(await readFile(join(repository, "other.txt"), "utf8")).toBe("preserve owner edits\n");
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("joko.worktree.branch-sync.v1:")).length)).toBe(0);
  await git(repository, "add", "other.txt"); await git(repository, "commit", "-m", "preserve local file");
  const own = await git(repository, "rev-parse", "HEAD");
  await writeFile(join(publisher, "tracked.txt"), "next upstream\n"); await git(publisher, "commit", "-am", "next upstream");
  await git(publisher, "push", "origin", "main"); await git(repository, "fetch", "origin");
  await page.getByRole("button", { name: "Refresh branch status", exact: true }).click();
  const rebase = page.getByRole("button", { name: "Rebase local commits", exact: true });
  await rebase.click();
  const dialog = page.getByRole("dialog", { name: "Rebase local commits" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await git(repository, "rev-parse", "HEAD")).toBe(own); expect(mutations).toBe(1);
  await rebase.click(); await dialog.getByRole("button", { name: "Rebase local commits" }).click();
  const upstream = await git(publisher, "rev-parse", "HEAD");
  await expect.poll(() => git(repository, "rev-parse", "HEAD^"), { timeout: 15_000 }).toBe(upstream);
  expect(mutations).toBe(2);
  expect(await git(repository, "rev-parse", "HEAD:other.txt")).toBe(await git(repository, "rev-parse", `${own}:other.txt`));
  expect(await git(repository, "diff", "--exit-code", "HEAD", "--", "other.txt")).toBe("");
  await writeFile(join(repository, "tracked.txt"), "local decision\n");
  await git(repository, "commit", "-am", "retain a local decision");
  const before = await git(repository, "rev-parse", "HEAD");
  await writeFile(join(publisher, "tracked.txt"), "upstream decision\n");
  await git(publisher, "commit", "-am", "publish a conflicting decision");
  await git(publisher, "push", "origin", "main");
  await git(repository, "fetch", "origin");
  await writeFile(join(repository, "other.txt"), "unfinished changes\n");
  await openBranchPicker();
  await page.getByRole("button", { name: "Refresh branch status", exact: true }).click();
  const ask = page.getByRole("button", { name: "Ask AI to resolve divergence", exact: true });
  await ask.waitFor({ timeout: 15_000 });
  expect(await rebase.count()).toBe(0);
  expect(await page.getByText("Updated commits: 1.", { exact: true }).count()).toBe(0);
  if (evidence) await page.screenshot({ path: resolve(evidence, "branch-conflict-390.png"), fullPage: true });
  await ask.click();
  await expect.poll(() => branchPicker.getAttribute("aria-expanded")).toBe("false");
  const draft = page.locator(".new-task-page .composer-rich-editor__content[contenteditable=true]");
  const prompt = await draft.innerText();
  for (const fragment of ["origin/main", "2 ahead", "1 behind", "tracked.txt", "One file has uncommitted changes", "Do not push"]) {
    expect(prompt).toContain(fragment);
  }
  const cleanups: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (/\/(?:CleanupIdleWorktrees|SetWorktreeAutoCleanupPolicy)$/u.test(path)) cleanups.push(path);
  });
  await openBranchPicker();
  await page.getByRole("button", { name: /Manage worktrees/u }).click();
  await page.getByRole("radio", { name: "Direct cleanup" }).click();
  const direct = page.locator(".new-task-branch-popover__cleanup-summary");
  await direct.getByText("Auto-clean idle worktrees", { exact: true }).first().waitFor();
  expect(await direct.getByRole("button", { name: "Clean selected (0)" }).isDisabled()).toBe(true);
  expect(await direct.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "branch-direct-390.png"), fullPage: true });
  await page.getByRole("radio", { name: "AI review", exact: true }).click();
  const scope = page.getByRole("group", { name: "AI review scope" });
  const review = scope.getByRole("button", { name: "Draft a cleanup review" });
  await review.scrollIntoViewIfNeeded();
  expect(await scope.getByRole("checkbox", { checked: true }).count()).toBe(2);
  expect(await scope.getByRole("checkbox", { name: "Unpushed work and stashes" }).isChecked()).toBe(false);
  expect(await scope.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "branch-cleanup-390.png"), fullPage: true });
  await review.click();
  await expect.poll(() => branchPicker.getAttribute("aria-expanded")).toBe("false");
  const cleanup = await draft.innerText();
  for (const fragment of ["merged local branches", "idle worktrees", ".worktree-keep", "wait for my confirmation"]) {
    expect(cleanup).toContain(fragment);
  }
  expect(cleanup).not.toContain("git stash");
  expect(cleanup).not.toContain("origin/main");
  expect(cleanups).toEqual([]);
  expect(await git(repository, "rev-parse", "HEAD")).toBe(before);
  expect(await readFile(join(repository, "other.txt"), "utf8")).toBe("unfinished changes\n");
  expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(publisher, "rev-parse", "HEAD"));
  expect(mutations).toBe(2);
  expect(fixture.adapter(PI_LIKE_PROFILE.id).sendCalls).toHaveLength(0);
  expect(errors).toEqual([]);
});

mountedIt("recovers a lost project switch in the production editor, undoes only that receipt and follows the original project source", { timeout: 120_000 }, async () => {
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  fixture = node;
  const { store, sessionHost } = node.application, repository = node.workspaceDirectory, targetId = node.targetId();
  await sessionHost.registerTarget({ ...store.getTarget(targetId).descriptor, managed: false }, { workspaceId: "workspace-main" });
  const owner = (await node.pair("Other project owner")).clients.worktree;
  const original = (...args: string[]) => git(repository, ...args);
  const remote = join(node.rootDirectory, "upstream.git"), publisher = join(node.rootDirectory, "publisher");
  await original("init", "-b", "main");
  await original("config", "user.name", "Project owner");
  await original("config", "user.email", "owner@example.test");
  await writeFile(join(repository, ".gitattributes"), "*.txt text eol=lf\n");
  const file = join(repository, "draft.txt"), untracked = join(repository, "new note.txt");
  await writeFile(file, "initial\n");
  await original("add", ".gitattributes", "README.md", "draft.txt");
  await original("commit", "-m", "starting branch");
  const base = await original("rev-parse", "HEAD");
  await original("branch", "topic");
  await git(node.rootDirectory, "init", "--bare", remote);
  await original("remote", "add", "origin", remote);
  await original("push", "origin", "topic");
  await git(node.rootDirectory, "clone", "--branch", "topic", remote, publisher);
  await writeFile(join(publisher, "published.txt"), "published\n");
  await git(publisher, "add", "published.txt");
  await git(publisher, "-c", "user.name=Publisher", "-c", "user.email=publisher@example.test", "commit", "-m", "published");
  await git(publisher, "push", "origin", "topic");
  const published = await git(publisher, "rev-parse", "HEAD");
  expect(published).not.toBe(base);
  await writeFile(file, "staged\n");
  await original("add", "draft.txt");
  const index = await original("rev-parse", ":draft.txt");
  await writeFile(file, "unstaged\n");
  await writeFile(untracked, "untracked\n");
  const checkDraft = async () => {
    expect(await original("branch", "--show-current")).toBe("main");
    expect(await original("rev-parse", "HEAD")).toBe(base);
    expect(await original("rev-parse", ":draft.txt")).toBe(index);
    expect(await readFile(file, "utf8")).toBe("unstaged\n");
    expect(await readFile(untracked, "utf8")).toBe("untracked\n");
    expect(await original("stash", "list")).toBe("");
  };
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  let mutations = 0, delivered = 0;
  const apply = "/joko.v1.WorktreeService/ApplyTargetBranchCheckout";
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (new URL(request.url()).pathname.endsWith(apply)) mutations++; });
  await page.goto(`${node.baseUrl}/#/tasks/new?target=${encodeURIComponent(targetId)}`, { waitUntil: "domcontentloaded" });
  await pairMountedNode(page, node, "Checkout Web");
  const pane = page.locator(".new-task-page"), picker = pane.locator(".new-task-worktree-capsule__trigger");
  const label = picker.locator(".new-task-worktree-capsule__branch");
  const popover = page.getByRole("dialog", { name: "Branch and worktree options" });
  const open = async () => {
    await picker.waitFor();
    if (await picker.getAttribute("aria-expanded") !== "true") await picker.click();
    await popover.waitFor();
  };
  const branch = (text: string) => popover.locator(".new-task-branch-popover__item").filter({ has: page.getByText(text, { exact: true }) });
  const selected = popover.locator(".new-task-branch-popover__item.is-selected strong");
  const toggle = popover.getByRole("checkbox", { name: "Isolate in new worktree", exact: true });
  const dirty = popover.getByRole("alertdialog", { name: "Uncommitted changes in main workspace" });
  const stash = dirty.getByRole("button", { name: "Stash & switch", exact: true });
  const refresh = popover.getByRole("button", { name: "Refresh", exact: true });
  const evidence = process.env.RUNNER_TEMP ? resolve(process.env.RUNNER_TEMP, "joko-ci-logs/worktree-profiles/checkout") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  const capture = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(await popover.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    if (evidence) await page.screenshot({ path: join(evidence, name + ".png") });
  };
  await picker.waitFor();
  await selectSystemTheme(page);
  await open();
  if (await toggle.isChecked()) await toggle.click();
  await pane.locator('[data-worktree-mode="main"]').waitFor();
  await expect.poll(() => selected.textContent()).toBe("main");
  const search = popover.getByPlaceholder("Filter branches and worktrees…");
  for (const width of [1280, 390]) {
    if (width === 390) {
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden" });
      await page.setViewportSize({ width, height: 900 });
      await closeCompactNavigationDrawer(page);
      await open();
    }
    await search.fill("origin/topic");
    expect(await branch("topic").count()).toBe(0);
    await branch("origin/topic").click();
    await search.fill("");
    await dirty.getByText(/draft\.txt/u).waitFor();
    await dirty.getByText(/new note\.txt/u).waitFor();
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      await stash.focus();
      expect(await stash.evaluate(button => button === document.activeElement)).toBe(true);
      await capture(`review-${width}-${theme}`);
    }
  }
  await checkDraft();
  expect(await original("rev-parse", "origin/topic")).toBe(base);
  expect(mutations).toBe(0);
  await page.route("**" + apply, async route => {
    delivered = (await route.fetch()).status();
    await route.abort("failed");
  }, { times: 1 });
  await stash.press("Enter");
  await refresh.waitFor();
  expect(delivered).toBe(200);
  expect(await original("branch", "--show-current")).toBe("topic");
  expect(await original("rev-parse", "HEAD")).toBe(published);
  expect(await original("status", "--porcelain")).toBe("");
  expect(await branch("main").isDisabled()).toBe(true);
  await refresh.click();
  const undo = popover.getByRole("button", { name: "Undo", exact: true });
  await undo.waitFor();
  await popover.getByText(/Switched from main.*Commits fetched 1/u).waitFor();
  await expect.poll(() => selected.textContent()).toBe("topic");
  expect(await label.textContent()).toBe("topic");
  expect(mutations).toBe(1);
  await capture("recovered-390-dark");
  await undo.click();
  await expect.poll(() => label.textContent(), { timeout: 15_000 }).toBe("main");
  await open();
  await expect.poll(() => selected.textContent()).toBe("main");
  expect(await undo.count()).toBe(0);
  expect(mutations).toBe(2);
  await checkDraft();
  expect(await original("rev-parse", "topic")).toBe(published);
  // This time the request never reaches the service. Only a fresh review
  // and explicit acknowledgement can release the original operation.
  await page.route("**" + apply, route => route.abort("failed"), { times: 1 });
  await branch("topic").click();
  await stash.click();
  await refresh.click();
  const notice = popover.getByRole("alert").filter({
    has: page.getByRole("button", { name: "I have checked the project", exact: true })
  });
  const acknowledge = notice.getByRole("button", { name: "I have checked the project", exact: true });
  await acknowledge.waitFor();
  expect(await notice.locator("p").textContent()).toContain(base.slice(0, 10));
  await notice.getByRole("listitem").filter({ hasText: "new note.txt" }).waitFor();
  expect(await branch("topic").isDisabled()).toBe(true);
  await capture("unknown-390-dark");
  await acknowledge.click();
  await expect.poll(() => branch("topic").isEnabled(), { timeout: 15_000 }).toBe(true);
  expect(await refresh.count()).toBe(0);
  await toggle.click();
  await pane.locator('[data-worktree-mode="new"]').waitFor();
  await page.keyboard.press("Escape");
  await expect.poll(() => picker.isEnabled()).toBe(true);
  const probe = await owner.probeTargetWorktree({ targetId });
  expect(probe.sourcePreference?.sourceRef).toBeUndefined();
  const saved = await owner.setTargetWorktreeSourcePreference({ targetId, expectedRevision: probe.sourcePreference!.revision, sourceRef: "refs/heads/topic" });
  await expect.poll(() => label.textContent(), { timeout: 15_000 }).toBe("topic");
  await pane.locator(".composer-rich-editor__content[contenteditable=true]").fill("Keep my reviewed branch");
  await owner.setTargetWorktreeSourcePreference({ targetId, expectedRevision: saved.preference!.revision, sourceRef: "refs/heads/main" });
  const useSaved = pane.getByRole("button", { name: "Use saved branch · refs/heads/main", exact: true });
  await useSaved.waitFor();
  expect(await label.textContent()).toBe("topic");
  await useSaved.click();
  await expect.poll(() => label.textContent()).toBe("main");
  expect(mutations).toBe(3);
  await checkDraft();
  expect(store.listSessions({ targetId })).toHaveLength(0);
  expect(errors).toEqual([]);
});

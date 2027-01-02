import { followGroupLink, publishGroupLink } from "./network-message-link-product.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { PI_LIKE_PROFILE } from "@joko/testkit";
import { create } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { type DesktopLocalAsrApi, VoiceInputState, VoiceInputTerminalOutcome } from "@joko/contracts";
import { buildMenubarView, capabilityNames, partnerPortraitSvg, portraitLooks, ConnectionService, CreateTargetMutationSchema, DEFAULT_MENUBAR_SETTINGS, MENU_BAR_MESSAGES, ModelInputModality,
  OperationMutationSchema, OperationService, RunState, SetWorkspaceTrustMutationSchema, TargetWorkspaceInputSchema, OperationState, ProviderApiCompatibility, ProviderKind,
  EntityKind, NewTaskCheckoutMode, PartnerDraftSchema, PermissionMode, TaskSharingService, WorkspaceKind, WorktreeEligibility } from "@joko/contracts";
import { WorkspaceTextFileWriteError } from "@joko/orchestrator";
import { _electron, type ElectronApplication, type Locator, type Page } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";

import { OrchestratorE2eFixture, PromptRecordingFakeAdapter, waitFor } from "./fixture.js";
import { withExternalHistoryProductFixture } from "./external-history-product-fixture.js";
import { verifyBundledPartner, verifyPartnerImport } from "./partner-import-product.js";
import { RealPiSystemFixture, REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, startLocalProvider, type CapturedProviderRequest } from "./real-pi-fixture.js";
import { archiveMutation, createSessionMutation, deleteMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { createPackagedDesktopStartupEvidence, readLaunchedWindowsDesktopProcess, type OwnedWindowsDesktopProcess } from "./packaged-desktop-startup.js";
import { observeNativeWorkspacePreview } from "./packaged-workspace-preview-native.js";
import { verifyPackagedCredentialNotification } from "./packaged-credential-notification.js";
import { createE2eClients } from "./connect-clients.js";
import { verifyPackagedPluginAppearance } from "./packaged-plugin-appearance.js";
import { verifyPackagedLocalApp } from "./extension-native-app-fixture.js";
import { verifyPackagedProviderSharing } from "./packaged-provider-sharing.js";
import { verifyPackagedAttachment } from "./packaged-attachment.js";
import { verifyRecordingAudio, withX11AudioLab } from "./x11-recording-audio-fixture.js";

const packagedIt = process.env.JOKO_PACKAGED_DESKTOP_EXECUTABLE?.trim() ? it : it.skip;
const windowsPackagedIt = process.platform === "win32" ? packagedIt : it.skip;
const macPackagedIt = process.platform === "darwin" ? packagedIt : it.skip;
const nativeSystemPackagedIt = process.platform === "win32" || process.platform === "darwin" ? packagedIt : it.skip;
const instructions = "Keep the packaged window evidence in the task.";
const revisedInstructions = "Use the latest instruction from the other window.";
const streaming = "Toggle streaming fade-in motion";
const navigation = "Toggle question navigation rail";
const webLinks = "Select external web link destination";
const localLinks = "Select local and Workspace HTML destination";

let fixture: OrchestratorE2eFixture | undefined;
let desktop: ElectronApplication | undefined;
let desktopIdentity: OwnedWindowsDesktopProcess | undefined;
let profileDirectory: string | undefined;
let openedRoomImage: string | undefined;
const workspaceRequests = new WeakMap<Page, string[]>();
const startupEvidence = createPackagedDesktopStartupEvidence();

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") {
    console.error("Packaged settings: failed window routes.", JSON.stringify(
      desktop?.windows().map((page) => ({ route: new URL(page.url()).hash, closed: page.isClosed() })) ?? []
    ));
    console.error("Packaged settings: startup state.", JSON.stringify(await startupEvidence.snapshot(desktop)));
  }
  startupEvidence.reset();
  const image = openedRoomImage;
  openedRoomImage = undefined;
  const started = Date.now();
  const trace = (phase: string) => {
    if (image && process.platform === "win32") console.info("Room image cleanup", phase, Date.now() - started);
  };
  try {
    try {
      if (process.platform === "win32" && image !== undefined) {
        trace("closing viewer");
        await closeOpenedWindowsImage(image);
        trace("viewer released");
      }
    } finally {
      trace("closing desktop");
      await closeDesktop(task.result?.state === "fail");
      trace("desktop exited");
    }
  } finally {
    await fixture?.close();
    fixture = undefined;
    if (profileDirectory !== undefined) {
      const target = resolve(profileDirectory);
      if (dirname(target) !== resolve(tmpdir()) || !target.split(/[\\/]/u).at(-1)?.startsWith("joko-settings-desktop-")) {
        throw new Error("Refusing to remove an unexpected settings Desktop profile.");
      }
      profileDirectory = undefined;
      trace("removing profile");
      if (process.platform === "win32" && image) await removeOpenedImageProfile(target, image);
      else await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      trace("profile removed");
    }
  }
}, 90_000);

packagedIt("suggests a distinct initial portrait and reopens the configured bundled partner in the original window", {
  timeout: 150_000
}, async () => {
  const host = await RealPiSystemFixture.start({ enableInternalServer: true });
  try {
    const manager = await host.pair("Desktop partner owner");
    const { room } = await manager.clients.partnerNetwork.createPartnerNetwork({
      operationId: crypto.randomUUID(), name: "Desktop project room", displayName: "Project owner"
    });
    expect(room?.id).toBeTruthy();
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    const store = host.application.store;
    const previousDevices = new Set(store.listDevices().map(device => device.id));
    await pairSettingsDesktop(page, host);
    const devices = store.listDevices().filter(device => !previousDevices.has(device.id));
    expect(devices).toHaveLength(1);
    const profiles = store.listConnections().filter(connection =>
      connection.deviceId === devices[0]!.id && connection.state === "active");
    expect(profiles).toHaveLength(1);
    await selectEnglish(page);
    const directory = async () => {
      await page.evaluate(() => { location.hash = "/partners"; });
      await page.locator(".partners-page .route-header").waitFor();
    };
    await directory();
    const heading = page.locator(".partners-page .route-header");
    const suggestion = async () => {
      await heading.getByRole("button", { name: "Invite partner", exact: true }).click();
      const invite = page.getByRole("dialog", { name: "Invite a partner", exact: true });
      const selected = invite.locator(".partner-avatar-picker button.is-selected img");
      await selected.waitFor({ state: "visible" });
      await selected.evaluate(image => (image as HTMLImageElement).decode());
      const avatar = await selected.getAttribute("src");
      await invite.getByRole("button", { name: "Customize avatar", exact: true }).click();
      const studio = page.getByRole("dialog", { name: "Avatar Studio", exact: true });
      const poses = studio.locator(".portrait-studio__pair img");
      await poses.nth(1).waitFor({ state: "visible" });
      const pair = await poses.evaluateAll(images => Promise.all(images.map(async element => {
        const image = element as HTMLImageElement;
        await image.decode();
        return image.getAttribute("src");
      })));
      expect(pair).toHaveLength(2);
      expect(pair[0]).toBe(avatar);
      expect(pair[1]).not.toBe(avatar);
      await studio.locator(".modal__actions").getByRole("button", { name: "Cancel", exact: true }).click();
      await invite.getByRole("button", { name: "Cancel", exact: true }).click();
      await invite.waitFor({ state: "hidden" });
      return pair.map(uri => decodeURIComponent(uri!.slice(uri!.indexOf(",") + 1)));
    };
    const first = await suggestion();
    expect((await manager.clients.partner.listPartners({})).partners).toHaveLength(0);
    await heading.getByRole("button", { name: "Discover partners", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Discover partners", exact: true });
    const cards = dialog.locator(".partner-discovery__list > article");
    await cards.nth(9).waitFor({ state: "visible" });
    expect(await cards.count()).toBe(10);
    const names = dialog.locator(".partner-discovery__name");
    const firstName = await names.first().innerText();
    await names.first().click();
    const { row } = await verifyBundledPartner(page, host, manager, firstName, async () => {
      await reloadPairedDesktop(page);
      await directory();
    });
    const task = encodeURIComponent(row.canonicalSessionId!);
    expect(new URL(page.url()).hash).toBe(`#/tasks/${task}?profile=${encodeURIComponent(profiles[0]!.id)}`);
    expect(host.providerRequests).toHaveLength(0);
    await directory();
    const next = await suggestion();
    const avatar = row.avatar?.value;
    if (avatar?.case !== "presetId") throw new Error("Missing the bundled partner portrait.");
    for (const [index, closeUp] of [false, true].entries()) {
      expect(first[index]).toBe(partnerPortraitSvg(portraitLooks[0]!.id, closeUp));
      expect(next[index]).not.toBe(partnerPortraitSvg(avatar.value, closeUp));
    }
    expect((await manager.clients.partner.listPartners({})).partners).toHaveLength(1);
    const originalRoute = page.url();
    const conversation = page.locator(`.sidebar-partners [data-sidebar-partner-id="${row.partnerId}"] .partner-group-directory-row`);
    await conversation.click({ button: "right" });
    const [separate] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      page.getByRole("menuitem", { name: "Open in new window", exact: true }).click({ noWaitAfter: true })
    ]);
    await separate.locator(`.timeline[data-timeline-session-id="${row.canonicalSessionId}"]`).waitFor({ state: "visible", timeout: 30_000 });
    const query = new URL(separate.url()).searchParams;
    expect(query.get("partnerWindow")).toBe("private");
    expect(query.get("bootPartner")).toBe(row.partnerId);
    expect(query.get("profile")).toBe(profiles[0]!.id);
    expect(query.get("server")).toBe(host.application.serverId);
    expect(page.url()).toBe(originalRoute);
    await separate.close();
    const group = page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: room!.name });
    const [groupWindow] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      group.click({ button: "middle", noWaitAfter: true })
    ]);
    await groupWindow.locator(".partner-network-main").getByRole("heading", { name: room!.name, exact: true }).waitFor();
    await groupWindow.locator(".partner-network-main textarea:enabled").waitFor();
    const roomQuery = new URL(groupWindow.url()).searchParams;
    expect(roomQuery.get("partnerWindow")).toBe("group");
    expect(roomQuery.get("bootPartner")).toBe("network:host:" + room!.id);
    expect(roomQuery.get("profile")).toBe(profiles[0]!.id);
    expect(roomQuery.get("server")).toBe(host.application.serverId);
    expect(page.url()).toBe(originalRoute);
    await groupWindow.close();
    await conversation.click();
    const privatePane = page.locator(`[data-session-split-pane="${row.canonicalSessionId}"]`);
    const editor = privatePane.locator(".composer[aria-busy=false] .composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Unsent private desktop draft");
    const privateRoute = page.url();
    // Unlike the post-install redirect, selecting the Partner row binds its identity too.
    expect(new URL(privateRoute).hash).toBe(`#/tasks/${task}?profile=${encodeURIComponent(profiles[0]!.id)}&partner=${encodeURIComponent(row.partnerId)}`);
    await group.dragTo(privatePane);
    const split = page.locator("[data-session-split-pane]").filter({
      has: page.locator(".partner-network-main").getByRole("heading", { name: room!.name, exact: true })
    });
    const input = split.locator(".partner-network-main textarea:enabled");
    await input.waitFor();
    expect(await input.inputValue()).toBe("");
    expect(page.url()).toBe(privateRoute);
    await split.locator(".session-split-pane__header .icon-button").click();
    await split.waitFor({ state: "detached" });
    await privatePane.locator(".timeline").waitFor();
    expect(await editor.innerText()).toContain("Unsent private desktop draft");
    expect(page.url()).toBe(privateRoute);
    expect(await page.locator("[data-session-split-pane]").count()).toBe(1);
    expect((await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: room!.id })).snapshot?.messages).toHaveLength(0);
    expect((await manager.clients.partner.getPartner({ partnerId: row.partnerId })).partner!.canonicalSessionId).toBe(row.canonicalSessionId);
    expect(host.providerRequests).toHaveLength(0);
  } finally { await host.close(); }
});

packagedIt("locates a linked room reply in its own window and on the source page", { timeout: 150_000 }, async () => {
  const host = await RealPiSystemFixture.start({ enableInternalServer: true });
  try {
    const data = await publishGroupLink(await host.pair("Group link owner"), host.application.serverId);
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    await pairSettingsDesktop(page, host);
    await selectEnglish(page);
    await page.evaluate(() => { location.hash = "/partners"; });
    await page.locator(".partners-page .route-header").waitFor();
    await followGroupLink(page, data, application);
    expect(host.providerRequests).toHaveLength(0);
  } finally { await host.close(); }
});

packagedIt("opens the original partner with the chosen portrait, a private review file and a paused routine", { timeout: 150_000 }, async () => {
  await verifyPartnerImport(undefined, async source => {
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    await pairSettingsDesktop(page, source);
    return page;
  });
});

packagedIt("imports original histories from the packaged Home and the current project's Settings entry", { timeout: 150_000 }, async () => {
  await withExternalHistoryProductFixture(undefined, async (source, verifyImports) => {
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    await pairSettingsDesktop(page, source);
    await verifyImports(page);
  });
});

type SpeechWindow = Window & { jokoDesktop: {
  localAsr: DesktopLocalAsrApi;
  credentials: { delete(profileId: string): Promise<void> };
  managedOrchestrator: {
    getConnection(): Promise<{ profileId: string } | undefined>;
    getStatus(): Promise<{ state: string; reason?: string }>;
  };
} };

async function connectManagedDesktop(page: Page, expectedProfileId: string): Promise<void> {
  // Cold restore renders the local button while the original profile is
  // already connecting. Only an idle chooser needs a manual connection.
  const connect = page.locator('.connection-card[aria-busy="false"] button[data-managed-local-connect]:enabled');
  const shell = page.locator(".app");
  const profile = () => page.evaluate(async () =>
    (await (window as unknown as SpeechWindow).jokoDesktop.managedOrchestrator.getConnection())?.profileId);
  expect(await profile()).toBe(expectedProfileId);
  await connect.or(shell).first().waitFor({ state: "visible", timeout: 30_000 });
  if (await connect.isVisible()) await connect.click();
  await shell.waitFor({ state: "visible", timeout: 30_000 });
  expect(await profile()).toBe(expectedProfileId);
}

async function managedOwner(page: Page) {
  const authority = await waitFor(() => page.evaluate(async () => {
    const api = (window as unknown as { jokoDesktop?: {
      managedOrchestrator: { getConnection(): Promise<{ origin: string; deviceId: string; profileId: string } | undefined> };
      credentials: { get(profileId: string): Promise<string | undefined> };
    } }).jokoDesktop;
    const connection = await api?.managedOrchestrator.getConnection();
    if (!connection) return undefined;
    const authKey = await api?.credentials.get(connection.profileId);
    return authKey ? { connection, authKey } : undefined;
  }), value => value !== undefined, "original local Desktop connection", 45_000);
  if (!authority) throw new Error("The packaged Desktop has no local connection.");
  const { connection, authKey } = authority;
  const transport = createConnectTransport({ baseUrl: connection.origin, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }] });
  const connectionId = (await createClient(ConnectionService, transport).listConnections({}))
    .connections.find(row => row.deviceId === connection.deviceId && row.connectionProfileId === connection.profileId)?.connectionId;
  if (!connectionId) throw new Error("The managed connection has no original owner.");
  return { connection, authKey, transport, connectionId };
}

async function openManagedPluginDesktop(profile: string, runtimeBrowser?: string) {
  const { application } = await launchSettingsDesktop(profile, undefined, true, undefined, runtimeBrowser);
  const page = await application.firstWindow();
  const { connection, authKey, connectionId } = await managedOwner(page);
  await connectManagedDesktop(page, connection.profileId);
  return { page, origin: connection.origin, owner: { authKey, connectionId, deviceId: connection.deviceId,
    clients: createE2eClients(connection.origin, authKey) } };
}

packagedIt("opens the installed local MCP App inside the original Desktop, runs its worker module and revokes the package",
  { timeout: 180_000 }, async () => {
    const profile = await mkdtemp(join(tmpdir(), "joko-settings-desktop-"));
    profileDirectory = profile;
    const { page, owner } = await openManagedPluginDesktop(profile, process.env.JOKO_PACKAGED_MCP_BROWSER);
    await selectEnglish(page);
    await verifyPackagedLocalApp(profile, page, owner);
  });

packagedIt("restores only the approved plugin wallpaper after cold launch and retires its file and hidden regions on disable",
  { timeout: 180_000 }, async () => {
    const profile = await mkdtemp(join(tmpdir(), "joko-settings-desktop-"));
    profileDirectory = profile;
    await verifyPackagedPluginAppearance(profile, () => openManagedPluginDesktop(profile), () => closeDesktop(false, "quit"));
  });

packagedIt("keeps local Provider notes separate and exports only the original managed roster after picker confirmation",
  { timeout: 170_000 }, async () => {
    const { application, profilePath } = await launchSettingsDesktop(undefined, undefined, true);
    const page = await application.firstWindow();
    const { connection, transport, connectionId } = await managedOwner(page);
    await connectManagedDesktop(page, connection.profileId);
    await verifyPackagedProviderSharing(application, page, profilePath, transport, connectionId);
  });

if (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.JOKO_TEST_NOTIFICATION_DAEMON) {
  packagedIt("opens the paired credential review from the original system notification without granting it",
    { timeout: 170_000 }, async () => {
      const { application } = await launchSettingsDesktop(undefined, undefined, true);
      const page = await application.firstWindow();
      const { connection, authKey, connectionId } = await managedOwner(page);
      await connectManagedDesktop(page, connection.profileId);
      await verifyPackagedCredentialNotification(application, page, { origin: connection.origin, authKey, connectionId });
    });
}

packagedIt("installs the offline model from Settings and transcribes the original recording through the packaged worker",
  { timeout: 600_000 }, async () => {
    const url = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/en.wav";
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000), credentials: "omit" });
    expect(response.status).toBe(200);
    const wav = Buffer.from(await response.arrayBuffer());
    expect(createHash("sha256").update(wav).digest("hex")).toBe("eb1eb008904465b74c304aad8342e8c7d3c6e61ffe9f66adcaca9cf0f76a93f4");
    expect([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34),
      wav.toString("ascii", 36, 40)]).toEqual([1, 1, 16_000, 16, "data"]);
    const { application } = await launchSettingsDesktop(undefined, undefined, true);
    expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
    const page = await application.firstWindow();
    if (process.platform === "linux") {
      expect(await application.evaluate(({ safeStorage }) => ({
        available: safeStorage.isEncryptionAvailable(), backend: safeStorage.getSelectedStorageBackend()
      }))).toEqual({ available: true, backend: "gnome_libsecret" });
    }
    const profile = await waitFor(() => page.evaluate(async () => {
      const managed = (window as unknown as SpeechWindow).jokoDesktop?.managedOrchestrator;
      if (!managed) return undefined;
      const { state, reason } = await managed.getStatus();
      if (state !== "starting" && state !== "ready") throw new Error("Desktop speech profile unavailable " + state + " " + reason);
      return (await managed.getConnection())?.profileId;
    }), Boolean, "the local Desktop speech profile", 45_000);
    if (!profile) throw new Error("Missing Desktop speech profile.");
    await connectManagedDesktop(page, profile);
    await page.evaluate(() => { location.hash = "/settings/voice"; });
    const enabled = page.getByRole("switch", { name: /^(Transcribe on this computer|在这台电脑上离线听写)$/u });
    const status = () => page.evaluate(() => (window as unknown as SpeechWindow).jokoDesktop.localAsr.status());
    await enabled.waitFor();
    expect(await status()).toMatchObject({ state: "missing", supported: true });
    expect(await enabled.isDisabled()).toBe(true);
    await page.bringToFront();
    await page.locator(".setting-row").filter({ hasText: /Offline speech model|离线语音模型/u })
      .getByRole("button", { name: /^(Download model|下载模型)$/u }).click();
    await expect.poll(status, { timeout: 420_000, interval: 1000 }).toMatchObject({ state: "ready", received: 239_549_735 });
    await enabled.click();
    await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("true");
    const id = await page.evaluate(async ({ profile, audio }) => {
      const api = (window as unknown as SpeechWindow).jokoDesktop.localAsr;
      const pcm = Uint8Array.from(atob(audio), byte => byte.charCodeAt(0));
      const session = await api.start(profile, crypto.randomUUID(), "en-US");
      const id = session.voiceInputId;
      let sequence = session.nextChunkSequence;
      if (!id || sequence !== 1n) throw new Error("Invalid offline session.");
      for (let offset = 0; offset < pcm.length; offset += 6400) {
        const chunk = pcm.slice(offset, offset + 6400);
        const next = await api.append(profile, id, sequence, chunk, Math.round(chunk.length / 32), true);
        sequence += 1n;
        if (next.voiceInputId !== id || next.nextChunkSequence !== sequence || next.acceptedAudioBytes !== BigInt(offset + chunk.length)) {
          throw new Error("Unexpected PCM receipt.");
        }
      }
      const stopped = await api.stop(profile, id, sequence);
      if (stopped.voiceInputId !== id) throw new Error("Wrong stopped session.");
      return id;
    }, { profile, audio: wav.subarray(44).toString("base64") });
    const final = await waitFor(() => page.evaluate(({ profile, id }) =>
      (window as unknown as SpeechWindow).jokoDesktop.localAsr.read(profile, id), { profile, id }),
    value => value.outcome !== VoiceInputTerminalOutcome.UNSPECIFIED, "offline transcription result", 30_000);
    expect(final).toMatchObject({ voiceInputId: id, state: VoiceInputState.DONE, outcome: VoiceInputTerminalOutcome.SUCCESS,
      acceptedAudioBytes: BigInt(wav.length - 44), result: { salvaged: false } });
    expect(final.result?.text.toLowerCase().replace(/[^a-z0-9 ]/gu, "").replace(/\s+/gu, " ").trim())
      .toMatch(/\bcalled for the boy\b.*\bpresented him with (?:50|fifty) pieces of gold\b/u);
    await expect(page.evaluate(id => (window as unknown as SpeechWindow).jokoDesktop.localAsr.read("other", id), id)).rejects.toThrow();
    await enabled.click();
    await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("false");
    // Delete only the fresh profile created by this packaged instance. The
    // same trusted document must lose access even to a completed transcript.
    const retired = await page.evaluate(async ({ profile, id }) => {
      const { credentials, localAsr } = (window as unknown as SpeechWindow).jokoDesktop;
      const before = await localAsr.read(profile, id);
      if (before.voiceInputId !== id || !before.result?.text) throw new Error("Missing the original transcript.");
      await credentials.delete(profile);
      const rejected = await localAsr.read(profile, id).then(() => false, () => true);
      return { rejected, model: (await localAsr.status()).state };
    }, { profile, id });
    expect(retired).toEqual({ rejected: true, model: "ready" });
  });

packagedIt("starts the packaged gamepad helper for preview, keeps its process across USB changes and retires it on leave",
  { timeout: 150_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start();
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    const owner = await application.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, exe: app.getPath("exe") }));
    expect(owner.packaged).toBe(true);
    const binary = process.platform === "win32" ? "joko-windows-gamepad-helper.exe"
      : process.platform === "darwin" ? "joko-macos-gamepad-helper" : "joko-linux-gamepad-helper";
    const helper = await realpath(resolve(dirname(owner.exe), process.platform === "darwin" ? "../Resources" : "resources",
      "native-gamepad", binary));
    const processes = () => gamepadChildProcesses(owner.pid, helper);
    await pairSettingsDesktop(page, fixture);
    const snapshot = () => page.evaluate(async () => {
      const desktop = (window as Window & { jokoDesktop?: { capabilities: string[];
        nativeGamepad: { getSnapshot(): Promise<{ status: string; revision: number }> } } }).jokoDesktop;
      if (!desktop?.capabilities.includes("hardware.nativeGamepad")) throw new Error("Missing packaged gamepad capability.");
      return desktop.nativeGamepad.getSnapshot();
    });
    expect((await snapshot()).status).toBe("idle");
    expect(await processes()).toEqual([]);
    await page.evaluate(() => { location.hash = "/settings/shortcuts"; });
    const preview = page.locator("[data-gamepad-preview]");
    await preview.waitFor();
    const enabled = preview.getByRole("switch", { name: /^(Enable gamepad input|启用手柄输入)$/u });
    const usb = preview.getByRole("switch", { name: /^(Nintendo Switch 2 over USB|Nintendo Switch 2 USB 手柄)$/u });
    expect(await enabled.getAttribute("aria-checked")).toBe("false");
    expect(await usb.getAttribute("aria-checked")).toBe("true");
    await expect.poll(async () => (await snapshot()).status, { timeout: 15_000 }).toMatch(/^(waiting|connected)$/u);
    const initial = await processes();
    expect(initial).toHaveLength(1);
    for (const value of ["false", "true"]) {
      await usb.click();
      await expect.poll(() => usb.getAttribute("aria-checked")).toBe(value);
      await preview.getByRole("button", { name: /^(Check again|重新检查)$/u, exact: true }).click();
      expect(await processes()).toEqual(initial);
      expect((await snapshot()).status).toMatch(/^(waiting|connected)$/u);
    }
    const last = await snapshot();
    await page.evaluate(() => { location.hash = "/settings/general"; });
    await preview.waitFor({ state: "detached" });
    await expect.poll(async () => (await snapshot()).status, { timeout: 15_000 }).toBe("idle");
    expect((await snapshot()).revision).toBeGreaterThan(last.revision);
    await expect.poll(processes, { timeout: 15_000 }).toEqual([]);
  });

// Only inspect direct children of the packaged process launched by this test.
// A waiting snapshot alone cannot establish that the native child stayed alive.
async function gamepadChildProcesses(parent: number, executable: string): Promise<number[]> {
  if (!Number.isSafeInteger(parent) || parent <= 0) throw new Error("Invalid packaged Desktop PID.");
  const run = promisify(execFile);
  if (process.platform === "win32") {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter 'ParentProcessId = " + parent
        + "' | Where-Object { $_.ExecutablePath -eq $env:JOKO_EXPECTED_GAMEPAD } | Select-Object -ExpandProperty ProcessId"],
    { windowsHide: true, timeout: 10_000, env: { ...process.env, JOKO_EXPECTED_GAMEPAD: executable } });
    return stdout.trim().split(/\s+/u).filter(Boolean).map(Number);
  }
  const { stdout } = await run("ps", ["-ax", "-o", "pid=,ppid="], { timeout: 10_000 });
  const children = stdout.trim().split("\n").map(line => line.trim().split(/\s+/u).map(Number))
    .filter(([, ppid]) => ppid === parent).map(([pid]) => pid!);
  if (!children.length) return [];
  if (process.platform === "darwin") {
    const files = await run("/usr/sbin/lsof", ["-nP", "-a", "-p", children.join(","), "-d", "txt", "-Fpn"], { timeout: 10_000 });
    return files.stdout.split(/^p/mu).filter(section => section.split("\n").includes("n" + executable))
      .map(section => Number(section.split("\n")[0]));
  }
  const paths = await Promise.all(children.map(async pid => {
    try {
      // Sandboxed renderers can deny access to /exe. Only inspect the helper's executable.
      const name = await readFile(`/proc/${pid}/comm`, "utf8");
      if (!name.startsWith("joko-linux-game")) return undefined;
      return await realpath(`/proc/${pid}/exe`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }));
  return children.filter((_, index) => paths[index] === executable);
}

// Only the workflow's private Xvfb screen and clipboard may be sampled.
const x11PackagedIt = process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"
  && process.env.JOKO_DESKTOP_CI_XVFB === "1" ? packagedIt : it.skip;

async function prepareX11CaptureClose(application: ElectronApplication, profilePath: string) {
  const escape = join(profilePath, "x11-capture-escape");
  await promisify(execFile)("cc", [fileURLToPath(new URL("./x11-capture-escape.c", import.meta.url)), "-lXtst", "-lX11", "-o", escape],
    { timeout: 15_000 });
  return async function closeX11Capture(page: Page) {
    const win = await application.browserWindow(page);
    const xid = await win.evaluate(window => window.getNativeWindowHandle().readUInt32LE(0));
    expect(xid).toBeGreaterThan(0);
    await promisify(execFile)("xdotool", ["windowfocus", "--sync", String(xid)], { timeout: 5000 });
    // X11 focus moves before Chromium has necessarily focused the capture document.
    await page.waitForFunction(() => document.hasFocus(), undefined, { timeout: 5000 });
    expect(await win.evaluate(window => window.isFocused() && window.webContents.isFocused())).toBe(true);
    // Observe the original window in the main process. Closing it during
    // keydown also retires its DevTools session.
    const receipt = await win.evaluateHandle(window => {
      const state = { presses: [] as { repeat: boolean; composing: boolean }[], closed: false };
      window.webContents.on("before-input-event", (_event: unknown, input: {
        type: string; key: string; isAutoRepeat: boolean; isComposing: boolean;
      }) => {
        if (input.type === "keyDown" && input.key === "Escape") {
          state.presses.push({ repeat: input.isAutoRepeat, composing: input.isComposing });
        }
      });
      window.once("closed", () => { state.closed = true; });
      return state;
    });
    try {
      await promisify(execFile)(escape, [String(xid)], { timeout: 5000 });
      await expect.poll(() => receipt.jsonValue()).toEqual({ presses: [{ repeat: false, composing: false }], closed: true });
      await expect.poll(() => page.isClosed()).toBe(true);
    } finally { await receipt.dispose(); }
  };
}

x11PackagedIt("captures the owned X11 display through Settings and reopens its saved translation target", { timeout: 150_000 }, async () => {
  expect(process.env.DISPLAY).toMatch(/^:\d{1,5}(?:\.\d{1,2})?$/u);
  expect(process.env.XDG_SESSION_TYPE).toBe("x11");
  fixture = await OrchestratorE2eFixture.start();
  const { application, profilePath } = await launchSettingsDesktop();
  const closeX11Capture = await prepareX11CaptureClose(application, profilePath);
  const main = await application.firstWindow();
  expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
  await pairSettingsDesktop(main, fixture);
  await main.evaluate(() => { location.hash = "/settings/shortcuts"; });
  const row = main.locator('[data-shortcut-id="capture-region"]');
  const open = async (fromTask = false) => {
    if (fromTask) {
      await main.evaluate(() => {
        const { jokoDesktop } = window as Window & { jokoDesktop?: { regionCapture?: { start(): Promise<void> } } };
        if (!jokoDesktop?.regionCapture) throw new Error("Missing packaged X11 capture capability");
        return jokoDesktop.regionCapture.start();
      });
    } else await row.getByRole("button", { name: /^(Capture now|开始截图)$/u }).click();
    const capture = await waitFor(async () => application.windows().find(page => !page.isClosed()
      && URL.canParse(page.url()) && new URL(page.url()).pathname === "/region-capture.html"),
    page => page !== undefined, "the native selection on the private X11 display", 20_000);
    if (!capture) throw new Error("Missing packaged capture window");
    await capture.locator("#full").click();
    await capture.locator("#capture-task-actions summary").click();
    await capture.locator("#translation-language").waitFor({ state: "visible" });
    return capture;
  };
  await application.evaluate(({ clipboard }) => clipboard.clear());
  const first = await open(), language = first.locator("#translation-language");
  expect(await language.inputValue()).toBe("ui");
  await language.selectOption("pt-PT");
  await expect.poll(async () => [await language.isEnabled(), await language.inputValue(), await first.locator("#status").textContent()])
    .toEqual([true, "pt-PT", ""]);
  await first.locator("#capture-task-actions summary").click();
  await first.locator("#copy").click({ noWaitAfter: true });
  await expect.poll(() => first.isClosed(), { timeout: 10_000 }).toBe(true);
  const copied = await application.evaluate(({ clipboard }) => {
    const image = clipboard.readImage();
    const bitmap = image.toBitmap();
    const colors = new Set<number>();
    for (let i = 0; i + 3 < bitmap.length && colors.size < 10; i += 4) colors.add(bitmap.readUInt32LE(i) & 0x00ffffff);
    return { ...image.getSize(), distinct: colors.size };
  });
  expect(copied).toEqual({ width: 1280, height: 1024, distinct: 10 });
  const reopened = await open();
  expect(await reopened.locator("#translation-language").inputValue()).toBe("pt-PT");
  await reopened.keyboard.press("Escape");
  expect(reopened.isClosed()).toBe(false);
  expect(await reopened.locator("#translation-language").isVisible()).toBe(false);
  expect(await reopened.locator("#edit-actions").isVisible()).toBe(true);
  await closeX11Capture(reopened);
  expect(await row.isVisible()).toBe(true);
  expect(new URL(main.url()).hash).toBe("#/settings/shortcuts");

  const owner = await fixture.pair("Packaged screenshot observer");
  const taskId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
    backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Original screenshot task",
    providerId: "vision", modelId: "multimodal"
  })));
  // The other connection's create receipt can precede this window's directory
  // event. A route to a task missing from that directory falls back to the list.
  await main.evaluate(() => { location.hash = "/tasks/"; });
  await main.locator(`.sidebar button[data-session-id="${taskId}"]`).waitFor();
  await main.evaluate(id => { location.hash = "/tasks/" + encodeURIComponent(id); }, taskId);
  await main.locator(`.timeline[data-timeline-session-id="${taskId}"]`).waitFor();
  const task = main.locator(`.session-pane[data-input-session-id="${taskId}"]`);
  const editor = task.locator('.ProseMirror[contenteditable="true"]');
  await editor.fill("Keep this text in the task");
  expect(new URL(main.url()).hash).toBe("#/tasks/" + encodeURIComponent(taskId));
  const incoming = await open(true);
  await incoming.locator("#capture-task-actions summary").click();
  await incoming.locator("#attach").click({ noWaitAfter: true });
  await expect.poll(() => incoming.isClosed(), { timeout: 10_000 }).toBe(true);
  const attached = task.locator(".attachment-chip");
  await attached.waitFor({ timeout: 15_000 });
  expect(await attached.textContent()).toContain(".png");
  expect(await editor.textContent()).toBe("Keep this text in the task");
  expect(new URL(main.url()).hash).toBe("#/tasks/" + encodeURIComponent(taskId));
  expect(fixture.adapter().sendCalls).toHaveLength(0);
});

async function openX11Capture(application: ElectronApplication, except?: Page) {
  const opened = await waitFor(async () => application.windows().find(page => page !== except && !page.isClosed()
    && URL.canParse(page.url()) && new URL(page.url()).pathname === "/region-capture.html"),
  page => page !== undefined, "private X11 screenshot window", 20_000);
  if (!opened) throw new Error("Missing packaged capture window");
  return opened;
}

async function launchShapedX11Window(profilePath: string) {
  const sample = join(profilePath, "x11-shaped-window");
  await promisify(execFile)("cc", [fileURLToPath(new URL("./x11-shaped-window.c", import.meta.url)), "-lxcb", "-lxcb-shape", "-o", sample],
    { timeout: 15_000 });
  const shaped = execFile(sample, { timeout: 75_000 });
  const ready = createInterface({ input: shaped.stdout! });
  const messages = ready[Symbol.asyncIterator]();
  try {
    expect((await messages.next()).value).toBe("ready");
    return { shaped, ready, messages };
  } catch (error) {
    shaped.stdin?.end();
    throw error;
  }
}

x11PackagedIt("moves a real pinned region, zooms under the pointer and copies the original pixels on X11", { timeout: 150_000 }, async () => {
  expect(process.env.DISPLAY).toMatch(/^:\d{1,5}(?:\.\d{1,2})?$/u);
  expect(process.env.XDG_SESSION_TYPE).toBe("x11");
  fixture = await OrchestratorE2eFixture.start();
  const { application, profilePath } = await launchSettingsDesktop();
  const closeX11Capture = await prepareX11CaptureClose(application, profilePath);
  const main = await application.firstWindow();
  await pairSettingsDesktop(main, fixture);
  await main.evaluate(() => { location.hash = "/settings/shortcuts"; });
  const button = main.locator('[data-shortcut-id="capture-region"]').getByRole("button", { name: /^(Capture now|开始截图)$/u });
  const getCapture = (except?: Page) => openX11Capture(application, except);
  await button.click();
  const selection = await getCapture();
  await selection.locator('[data-mode="screen"] #capture').waitFor();
  expect(await selection.locator("#last-region").isVisible()).toBe(false);
  await selection.mouse.move(362, 310);
  await expect.poll(() => selection.locator("#pixel-coordinates").textContent()).toBe("362, 310");
  const hex = await selection.locator("#pixel-value").textContent();
  expect(hex).toMatch(/^#[A-F0-9]{6}$/u);
  const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText());
  await selection.keyboard.press("c");
  await expect.poll(clipboard).toBe(hex);
  await selection.keyboard.press("Shift+c");
  const rgb = hex!.slice(1).match(/../gu)!.map(pair => Number.parseInt(pair, 16)).join(", ");
  await expect.poll(clipboard).toBe(rgb);
  expect(await selection.isClosed()).toBe(false);
  await selection.mouse.move(160, 256);
  await selection.mouse.down();
  await selection.mouse.move(640, 512, { steps: 4 });
  await selection.mouse.up();
  await selection.locator("#pin").click({ noWaitAfter: true });
  const pinned = await getCapture(selection);
  await pinned.locator('[data-mode="pin"] #capture').waitFor();
  await expect.poll(() => selection.isClosed()).toBe(true);
  const win = await application.browserWindow(pinned);
  const bounds = () => win.evaluate(window => window.getBounds());
  await expect.poll(bounds).toEqual({ x: 160, y: 256, width: 480, height: 256 });
  expect(await win.evaluate(window => window.isAlwaysOnTop())).toBe(true);
  const pointer = (...args: string[]) => promisify(execFile)("xdotool", args, { timeout: 5_000 });
  await pointer("mousemove", "280", "350");
  await pointer("mousedown", "1");
  try {
    await expect.poll(() => pinned.evaluate(() => document.getElementById("capture")!.hasPointerCapture(1))).toBe(true);
    await pointer("mousemove", "344", "382");
    await expect.poll(bounds).toEqual({ x: 224, y: 288, width: 480, height: 256 });
  } finally { await pointer("mouseup", "1"); }
  await pointer("click", "4");
  await expect.poll(bounds).toEqual({ x: 212, y: 278, width: 528, height: 282 });
  await application.evaluate(({ clipboard }) => clipboard.clear());
  await pinned.keyboard.press("Control+c");
  await expect.poll(() => application.evaluate(({ clipboard }) => clipboard.readImage().getSize()))
    .toEqual({ width: 480, height: 256 });
  await pinned.keyboard.press("0");
  await expect.poll(bounds).toMatchObject({ width: 480, height: 256 });
  await closeX11Capture(pinned);
  expect(await button.isVisible()).toBe(true);
  await main.bringToFront();
  await button.click();
  const next = await getCapture();
  await next.locator("#last-region").waitFor();
  await next.keyboard.press("r");
  await next.locator("#edit-actions").waitFor();
  expect(await next.locator("#capture").evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height])).toEqual([480, 256]);
  await closeX11Capture(next);

  // Keep the real foreground window smaller than the private display. The
  // stored drag rectangle and full-screen fallback must both differ from it.
  const foreground = await application.browserWindow(main);
  const target = { x: 64, y: 80, width: 1120, height: 800 };
  await foreground.evaluate((window, bounds) => {
    if (window.isMaximized()) window.unmaximize();
    window.setBounds(bounds, false);
    window.focus();
  }, target);
  await expect.poll(() => foreground.evaluate(window => window.getBounds())).toEqual(target);
  await button.click();
  const snap = await getCapture();
  await snap.locator('[data-mode="screen"] #capture').waitFor();
  await snap.mouse.click(target.x + 450, target.y + 320);
  await snap.locator("#edit-actions").waitFor();
  expect(await snap.locator("#capture").evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]))
    .toEqual([target.width, target.height]);
  await closeX11Capture(snap);

  const { shaped, ready } = await launchShapedX11Window(profilePath);
  try {
    const events: string[] = [];
    ready.on("line", value => events.push(value));
    // Both holes must reach the second window. The accepted area still snaps
    // to the full window, never to the partial shape or the prior selection.
    // A client with asymmetric shadow margins must snap to its visible area.
    // Malformed extents must leave the entire original rectangle selectable.
    for (const [x, y, size] of [
      [250, 300, [320, 240]], [470, 300, [400, 300]], [250, 470, [400, 300]],
      [700, 360, [228, 144]], [700, 530, [240, 160]]
    ] as const) {
      await button.click();
      const capture = await getCapture();
      await capture.locator('[data-mode="screen"] #capture').waitFor();
      await capture.mouse.click(x, y);
      await capture.locator("#edit-actions").waitFor();
      expect(await capture.locator("#capture").evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height])).toEqual(size);
      await closeX11Capture(capture);
    }
    await button.click();
    const scroll = await getCapture();
    await scroll.locator('[data-mode="screen"] #capture').waitFor();
    await scroll.mouse.move(240, 310);
    await scroll.mouse.down();
    await scroll.mouse.move(400, 400, { steps: 4 });
    await scroll.mouse.up();
    await scroll.locator("#scroll").click();
    await scroll.locator('#live-status').filter({ hasText: "90 px" }).waitFor();
    const panel = await application.browserWindow(scroll);
    const location = await panel.evaluate(window => window.getBounds());
    expect(location.x >= 400 || location.x + location.width <= 240
      || location.y >= 400 || location.y + location.height <= 310).toBe(true);
    await expect.poll(() => scroll.locator("#scroll-preview canvas").evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext("2d")!.getImageData(0, 0, 1, 1).data[3])).toBe(255);
    expect(events).toHaveLength(0);
    await scroll.locator("#auto-scroll").click();
    await expect.poll(() => events[0], { timeout: 10_000 }).toBe("front 5 320 355");
    // The test X client does not repaint. Eight unchanged frames must stop
    // scrolling, and all received presses must target the original center.
    await scroll.locator('#auto-scroll[aria-pressed="false"]').waitFor();
    expect(new Set(events)).toEqual(new Set(["front 5 320 355"]));
    await scroll.locator("#finish").click();
    await scroll.locator("[data-long-image] #viewport-actions").waitFor();
    const detached = await application.browserWindow(scroll);
    expect(await detached.evaluate(window => [window.isResizable(), window.isAlwaysOnTop()])).toEqual([true, false]);
    await closeX11Capture(scroll);
  } finally { shaped.stdin?.end(); }
});

x11PackagedIt("records the selected X11 pixels across a pause and copies the detached WebM preview", { timeout: 150_000 }, async () => {
  expect(process.env.DISPLAY).toMatch(/^:\d{1,5}(?:\.\d{1,2})?$/u);
  expect(process.env.XDG_SESSION_TYPE).toBe("x11");
  fixture = await OrchestratorE2eFixture.start();
  const { application, profilePath } = await launchSettingsDesktop();
  const closeX11Capture = await prepareX11CaptureClose(application, profilePath);
  const main = await application.firstWindow();
  expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
  await pairSettingsDesktop(main, fixture);
  await main.evaluate(() => { location.hash = "/settings/shortcuts"; });
  const { shaped, messages } = await launchShapedX11Window(profilePath);
  try {
    await main.locator('[data-shortcut-id="capture-region"]').getByRole("button", { name: /^(Capture now|开始截图)$/u }).click();
    const capture = await openX11Capture(application);
    await capture.locator('[data-mode="screen"] #capture').waitFor();
    await capture.mouse.move(200, 280);
    await capture.mouse.down();
    await capture.mouse.move(520, 520, { steps: 4 });
    await capture.mouse.up();
    await capture.locator("#edit-actions").waitFor();
    expect(await capture.locator("#microphone").isChecked()).toBe(false);
    expect(await capture.locator("#system-audio").isChecked()).toBe(false);
    await capture.locator("#video-format").selectOption("video");
    await capture.locator("#video").click();
    const status = capture.locator("#live-status"), pause = capture.locator("#pause");
    await status.filter({ hasText: /^(Starting in|即将录制) [1-3]$/u }).waitFor();
    expect(await pause.isDisabled()).toBe(true);
    expect(await capture.locator("#finish").isDisabled()).toBe(true);
    const original = await application.browserWindow(capture);
    const panel = await original.evaluate(window => window.getBounds());
    expect(panel.x >= 520 || panel.x + panel.width <= 200 || panel.y >= 520 || panel.y + panel.height <= 280).toBe(true);
    await status.filter({ hasText: / · [1-9]\d*s$/u }).waitFor();
    await capture.bringToFront();
    await pause.click();
    await pause.filter({ hasText: /^(Resume|继续)$/u }).waitFor();
    const frozen = await status.textContent();
    expect(frozen).toMatch(/ · [1-9]\d*s$/u);
    const elapsed = Number(frozen!.match(/(\d+)s$/u)![1]);
    shaped.stdin!.write("m");
    expect((await messages.next()).value).toBe("moved");
    // The elapsed label updates every second. It must remain frozen for
    // longer than a full tick, even as the underlying display changes.
    await capture.waitForFunction(start => performance.now() - start > 1000, await capture.evaluate(() => performance.now()));
    expect(await status.textContent()).toBe(frozen);
    await pause.click();
    await pause.filter({ hasText: /^(Pause|暂停)$/u }).waitFor();
    await capture.waitForFunction(before =>
      Number(document.getElementById("live-status")!.textContent?.match(/(\d+)s$/u)?.[1]) >= before + 2, elapsed);
    await capture.locator("#finish").click();

    const video = capture.locator("#playback");
    await video.waitFor({ state: "visible" });
    expect(await original.evaluate(window => [window.isResizable(), window.isAlwaysOnTop()])).toEqual([true, false]);
    await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => clip.readyState >= 2 && Number.isFinite(clip.duration)
      && clip.duration >= 3 && clip.videoWidth === 320 && clip.videoHeight === 240)).toBe(true);
    // Sample the original black foreground and white background well inside
    // the X11 boundaries. Moving the foreground swaps these same two pixels.
    const tones = () => video.evaluate((clip: HTMLVideoElement) => {
      const context = new OffscreenCanvas(320, 240).getContext("2d")!;
      context.drawImage(clip, 0, 0);
      return [50, 280].map(x => {
        const [r, g, b] = context.getImageData(x, 40, 1, 1).data;
        return Math.max(r!, g!, b!) < 24 ? "black" : Math.min(r!, g!, b!) > 231 ? "white" : "other";
      });
    });
    expect(await tones()).toEqual(["black", "white"]);
    await video.evaluate(async (clip: HTMLVideoElement) => { clip.muted = true; await clip.play(); });
    await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => clip.ended), { timeout: 20_000 }).toBe(true);
    expect(await tones()).toEqual(["white", "black"]);
    await application.evaluate(({ clipboard }) => clipboard.clear());
    await capture.locator("#copy-recording").click();
    await capture.locator("#status").filter({ hasText: /^(Copied|已复制)$/u }).waitFor();
    const uri = await application.evaluate(({ clipboard }) => clipboard.readBuffer("text/uri-list").toString("utf8").trim());
    const path = fileURLToPath(uri);
    expect(relative(join(await realpath(profilePath), "clipboard-files"), path)).toMatch(/^[a-f0-9-]{36}\/Screen recording \d+\.webm$/u);
    expect(await realpath(path)).toBe(path);
    const bytes = await readFile(path);
    expect(bytes.readUInt32BE(0)).toBe(0x1a45dfa3);
    await verifyRecordingAudio(path, false);
    expect(await capture.locator("#clip-info").textContent()).toBe("WebM · 320 × 240 · " + (bytes.length / 1024 / 1024).toFixed(2) + " MiB");
    await closeX11Capture(capture);
    expect(new URL(main.url()).hash).toBe("#/settings/shortcuts");
  } finally { shaped.stdin?.end(); }
});

x11PackagedIt("records two actual PipeWire signals on the selected X11 display with no monitor during pause",
  { timeout: 150_000 }, async () => withX11AudioLab(async lab => {
    expect(process.env.DISPLAY).toMatch(/^:\d{1,5}(?:\.\d{1,2})?$/u);
    expect(process.env.XDG_SESSION_TYPE).toBe("x11");
    fixture = await OrchestratorE2eFixture.start();
    const { application, profilePath } = await launchSettingsDesktop(undefined, undefined, false, lab.runtime);
    const closeX11Capture = await prepareX11CaptureClose(application, profilePath);
    const main = await application.firstWindow();
    expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
    await pairSettingsDesktop(main, fixture);
    await main.evaluate(() => { location.hash = "/settings/shortcuts"; });
    await lab.play(500);
    await main.locator('[data-shortcut-id="capture-region"]').getByRole("button", { name: /^(Capture now|开始截图)$/u }).click();
    const capture = await openX11Capture(application);
    await capture.locator('[data-mode="screen"] #capture').waitFor();
    await capture.mouse.move(200, 280);
    await capture.mouse.down();
    await capture.mouse.move(520, 520, { steps: 4 });
    await capture.mouse.up();
    await capture.locator("#edit-actions").waitFor();
    await capture.locator("#audio summary").click();
    expect(await capture.locator("#microphone").isChecked()).toBe(false);
    expect(await capture.locator("#system-audio").isChecked()).toBe(false);
    await capture.locator("#system-audio").check();
    await capture.locator("#audio summary").click();
    expect(await lab.monitors()).toEqual([]);
    await capture.locator("#video-format").selectOption("video");
    await capture.locator("#video").click();
    const status = capture.locator("#live-status"), pause = capture.locator("#pause");
    await status.filter({ hasText: /^(Starting in|即将录制) [1-3]$/u }).waitFor();
    const before = await lab.monitors();
    expect(before).toHaveLength(1);
    await status.filter({ hasText: / · [2-9]\d*s$/u }).waitFor();
    await capture.bringToFront();
    await pause.click();
    await pause.filter({ hasText: /^(Resume|继续)$/u }).waitFor();
    await expect.poll(lab.monitors).toEqual([]);
    const elapsed = Number((await status.textContent())!.match(/(\d+)s$/u)![1]);
    await lab.play(1000);
    expect(await lab.monitors()).toEqual([]);
    await pause.click();
    await pause.filter({ hasText: /^(Pause|暂停)$/u }).waitFor();
    const after = await lab.monitors();
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);
    await capture.waitForFunction(value =>
      Number(document.getElementById("live-status")!.textContent?.match(/(\d+)s$/u)?.[1]) >= value + 2, elapsed);
    await capture.locator("#finish").click();
    const video = capture.locator("#playback");
    await video.waitFor({ state: "visible" });
    await expect.poll(lab.monitors).toEqual([]);
    await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => clip.readyState >= 2 && Number.isFinite(clip.duration)
      && clip.duration >= 4 && clip.videoWidth === 320 && clip.videoHeight === 240)).toBe(true);
    await application.evaluate(({ clipboard }) => clipboard.clear());
    await capture.locator("#copy-recording").click();
    await capture.locator("#status").filter({ hasText: /^(Copied|已复制)$/u }).waitFor();
    const path = fileURLToPath(await application.evaluate(({ clipboard }) => clipboard.readBuffer("text/uri-list").toString("utf8").trim()));
    expect(relative(join(await realpath(profilePath), "clipboard-files"), path)).toMatch(/^[a-f0-9-]{36}\/Screen recording \d+\.webm$/u);
    expect(await realpath(path)).toBe(path);
    await verifyRecordingAudio(path, true);
    await closeX11Capture(capture);
    expect(await lab.monitors()).toEqual([]);
  }));

packagedIt("keeps Vim draft redo in the original packaged Desktop task", { timeout: 150_000 }, async () => {
  fixture = await OrchestratorE2eFixture.start();
  const owner = await fixture.pair("Packaged Vim observer");
  const original = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
    backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Packaged Vim original task"
  })));
  const { application } = await launchSettingsDesktop();
  const page = await application.firstWindow();
  expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
  await pairSettingsDesktop(page, fixture);
  await page.evaluate(() => { location.hash = "/settings/shortcuts"; });
  const enabled = page.getByRole("switch", { name: /^(?:Vim keyboard mode|Vim 键盘模式)$/u });
  expect(await enabled.getAttribute("aria-checked")).toBe("false");
  await enabled.click();
  await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("true");
  await page.evaluate(id => { location.hash = "/tasks/" + encodeURIComponent(id); }, original);
  await page.locator(`.timeline[data-timeline-session-id="${original}"]`).waitFor();
  const editor = page.locator('[data-vim-mode="insert"] .ProseMirror[contenteditable="true"]');
  await editor.fill("keep remove");
  await editor.press("Escape");
  const normal = page.locator('[data-vim-mode="normal"] .ProseMirror[contenteditable="true"]');
  await normal.press("0");
  await page.keyboard.type("dw");
  await expect.poll(() => normal.textContent()).toBe("remove");
  await normal.press("u");
  await expect.poll(() => normal.textContent()).toBe("keep remove");
  const renderedAt = await page.evaluate(() => performance.timeOrigin);
  await normal.press("Control+r");
  await expect.poll(() => normal.textContent()).toBe("remove");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(renderedAt);
  expect(new URL(page.url()).hash).toBe(`#/tasks/${encodeURIComponent(original)}`);
  expect(fixture.application.store.listRuns({})).toHaveLength(0);
});

packagedIt("reviews only verified task attachments and confirms each package source in the packaged window", {
  timeout: 150_000
}, async () => {
  await verifyPackagedAttachment(async host => {
    const { application } = await launchSettingsDesktop(), page = await application.firstWindow();
    await pairSettingsDesktop(page, host);
    return page;
  });
});

nativeSystemPackagedIt("opens an original paired room image in the default system application from the packaged preview", { timeout: 150_000 }, async () => {
  const receiver = await RealPiSystemFixture.start({ taskSharing: true, enableInternalServer: true });
  let foreign: RealPiSystemFixture | undefined;
  try {
    const home = await receiver.pair("Room reader observer");
    foreign = await RealPiSystemFixture.start({ taskSharing: true });
    const owner = (await foreign.pair("Original room owner")).clients.partnerNetwork;
    const name = "Packaged original room image";
    const room = (await owner.createPartnerNetwork({ operationId: crypto.randomUUID(), name, displayName: "Photo owner" })).room!;
    const fileName = `Original room image ${crypto.randomUUID()}.png`;
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const upload = await owner.mediaPartnerNetwork({ action: "begin", roomId: room.id, operationId: crypto.randomUUID(),
      name: fileName, mediaType: "image/png", sizeBytes: BigInt(bytes.length) });
    const written = await owner.mediaPartnerNetwork({ action: "write", roomId: room.id, mediaId: upload.attachment!.id, offset: 0n, data: bytes });
    expect(written).toMatchObject({ complete: true, offset: BigInt(bytes.length), attachment: upload.attachment });
    const message = (await owner.sendPartnerNetwork({ roomId: room.id, operationId: crypto.randomUUID(),
      text: "The original room photo", attachments: [written.attachment!] })).message!;
    const current = (await owner.getPartnerNetwork({ roomId: room.id })).snapshot!.room!;
    const { invitation } = await owner.invitePartnerNetwork({ roomId: room.id, expectedRevision: current.revision,
      operationId: crypto.randomUUID() });
    expect((await home.clients.partnerNetwork.previewPartnerNetwork({ invitation })).room)
      .toMatchObject({ id: room.id, name, hostServerId: room.hostServerId });

    const { application, profilePath } = await launchSettingsDesktop(), page = await application.firstWindow();
    await pairSettingsDesktop(page, receiver);
    await page.evaluate(() => { location.hash = "/partners"; });
    await page.locator(".partner-network-section").getByRole("button", { name: "Enter invitation link…", exact: true }).click();
    const joinRoom = page.getByRole("dialog", { name: "Enter invitation link…", exact: true });
    await joinRoom.getByLabel("Invitation link", { exact: true }).fill(invitation);
    await joinRoom.getByLabel("Your display name").fill("Packaged room reader");
    await joinRoom.getByRole("button", { name: "Read invitation", exact: true }).click();
    await joinRoom.getByText(name, { exact: false }).waitFor();
    await joinRoom.getByRole("button", { name: "Accept and join", exact: true }).click();
    const title = page.locator(".partner-group-header h1").filter({ hasText: name });
    await title.waitFor();
    expect(await title.textContent()).toBe(name);
    const joined = (await home.clients.partnerNetwork.listPartnerNetwork({})).rooms.find(value => value.id === room.id)!;
    expect(joined).toMatchObject({ id: room.id, hostServerId: room.hostServerId });
    expect(joined.joinId).toBeTruthy();
    expect(new URL(page.url()).hash).toBe(`#/partners/groups/${encodeURIComponent(`network:${joined.joinId}:${room.id}`)}`);
    const detail = (await home.clients.partnerNetwork.getPartnerNetwork({ roomId: joined.id, joinId: joined.joinId })).snapshot!;
    expect(detail.messages.find(row => row.id === message.id)?.attachments).toEqual([written.attachment]);

    const photo = page.locator(".partner-network-photo").filter({ has: page.getByRole("img", { name: fileName, exact: true }) });
    await photo.click();
    const preview = page.locator('.workspace-image-lightbox[role="dialog"]');
    await preview.waitFor();
    await preview.locator('summary[aria-label="File actions"]').click();
    const openWith = preview.getByRole("menuitem", { name: "Open with", exact: true });
    if (await openWith.isVisible()) await openWith.click();
    openedRoomImage = fileName;
    await preview.getByRole("menuitem", { name: "Open with default app", exact: true }).click();
    // The preview closes only on the real shell.openPath success reply. The main process may retain a file even on an unknown reply.
    await preview.waitFor({ state: "hidden", timeout: 25_000 });
    await expect.poll(() => photo.evaluate(element => document.activeElement === element)).toBe(true);
    const opened = join(profilePath, "opened-files");
    const manifest = JSON.parse(await readFile(join(opened, "files.json"), "utf8")) as {
      version: number; entries: { id: string; name: string; bytes: number; state: string }[];
    };
    expect(manifest.version).toBe(1);
    expect(manifest.entries).toEqual([expect.objectContaining({ name: fileName, bytes: bytes.length, state: "retained" })]);
    const original = manifest.entries[0]!;
    expect(original.id).toMatch(/^[a-f0-9-]{36}$/u);
    const materialized = await readFile(join(opened, original.id, original.name));
    expect(materialized).toEqual(bytes);
    console.info("Packaged room image opened", JSON.stringify({ platform: process.platform, byteCount: bytes.length,
      sha256: createHash("sha256").update(materialized).digest("hex") }));
  } finally { await Promise.all([foreign?.close({ removeRoot: true }), receiver.close({ removeRoot: true })]); }
});

async function removeOpenedImageProfile(target: string, image: string): Promise<void> {
  // Recursive rm retries at every directory level. Share a single deadline across
  // the owned profile, including a viewer which finished launching after app exit.
  const deadline = Date.now() + 40_000;
  let nextViewerCheck = 0;
  for (;;) {
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (error) {
      const { code, path } = error as NodeJS.ErrnoException;
      if (!code || !["EBUSY", "EACCES", "ENOTEMPTY", "EPERM", "EMFILE", "ENFILE"].includes(code) || Date.now() >= deadline) throw error;
      if (Date.now() >= nextViewerCheck) {
        console.info("Room image profile still in use", code, path && relative(target, path));
        await closeOpenedWindowsImage(image);
        nextViewerCheck = Date.now() + 2_000;
      }
      await new Promise(resolveRetry => setTimeout(resolveRetry, 300));
    }
  }
}

async function closeOpenedWindowsImage(fileName: string): Promise<void> {
  if (!/^Original room image [a-f0-9-]{36}\.png$/u.test(fileName)) throw new Error("Unexpected room image fixture name.");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$image = [IO.Path]::GetFileNameWithoutExtension($env:JOKO_E2E_OPENED_ROOM_IMAGE)",
    "$viewers = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.IndexOf($image, [StringComparison]::OrdinalIgnoreCase) -ge 0 })",
    "$deadline = [DateTime]::UtcNow.AddSeconds(6)",
    "foreach ($viewer in $viewers) {",
    "  [void]$viewer.CloseMainWindow()",
    "  while (-not $viewer.HasExited) {",
    "    $viewer.Refresh()",
    "    if ($viewer.MainWindowHandle -eq 0 -or $viewer.MainWindowTitle.IndexOf($image, [StringComparison]::OrdinalIgnoreCase) -lt 0) { break }",
    "    if ([DateTime]::UtcNow -ge $deadline) { throw 'The original image window remained open.' }",
    "    Start-Sleep -Milliseconds 100",
    "  }",
    "}"
  ].join("\n");
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    env: { ...process.env, JOKO_E2E_OPENED_ROOM_IMAGE: fileName }, windowsHide: true, timeout: 10_000
  });
}

nativeSystemPackagedIt("restores the original owner feed in the same packaged window after minimization and transport loss", { timeout: 110_000 }, async () => {
  fixture = await OrchestratorE2eFixture.start();
  const active = fixture, store = active.application.store;
  const manager = await active.pair("Packaged feed observer");
  const createTask = async (displayName: string) => sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId: active.adapter().id, targetId: active.targetId(), displayName })));
  const original = await createTask("Original task before minimizing Desktop");
  const { application } = await launchSettingsDesktop(), page = await application.firstWindow();
  const previousDevices = new Set(store.listDevices().map(device => device.id));
  await pairSettingsDesktop(page, active);
  const devices = store.listDevices().filter(device => !previousDevices.has(device.id));
  expect(devices).toHaveLength(1);
  const deviceId = devices[0]!.id;
  const connect = store.listConnections().filter(connection => connection.deviceId === deviceId && connection.state === "active");
  expect(connect).toHaveLength(1);
  const connectionId = connect[0]!.id;
  const row = (sessionId: string) => page.locator(`.sidebar button[data-session-id="${sessionId}"]`);
  await row(original).click();
  const pane = page.locator(`.session-pane[data-input-session-id="${original}"]`);
  await pane.waitFor();
  const documentOrigin = await page.evaluate(() => performance.timeOrigin);
  const window = await application.browserWindow(page);
  await window.evaluate(native => { native.minimize(); });
  await expect.poll(() => window.evaluate(native => native.isMinimized())).toBe(true);
  const resume = active.suspendPublicClientConnection(connectionId);
  try {
    const later = await createTask("Only task created while Desktop was disconnected");
    await window.evaluate(native => { native.restore(); native.focus(); });
    await expect.poll(() => window.evaluate(native => native.isMinimized())).toBe(false);
    await expect.poll(() => resume.blockedRequests, { timeout: 25_000 }).toBeGreaterThan(0);
    expect(await row(later).count()).toBe(0);
    resume();
    await row(later).waitFor({ timeout: 30_000 });
    expect(await row(later).count()).toBe(1);
    expect(await pane.isVisible()).toBe(true);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentOrigin);
    expect(store.listConnections().filter(connection => connection.deviceId === deviceId).map(connection => connection.id))
      .toEqual([connectionId]);
  } finally { resume(); }
});

nativeSystemPackagedIt("opens and retires the original system preview from the packaged workspace file list", { timeout: 150_000 }, async ({ onTestFinished }) => {
  const { application, profilePath } = await launchSettingsDesktop(undefined, undefined, true);
  const page = await application.firstWindow();
  const original = "Original native preview.txt", alternative = "Other native preview.txt";
  const directory = join(profilePath, "preview-project");
  await mkdir(directory);
  const projectPath = await realpath(directory);
  await Promise.all([original, alternative].map(name => writeFile(join(projectPath, name), `Packaged preview fixture for ${name}\n`)));
  const internetFile = "Downloaded native preview.txt";
  if (process.platform === "win32") {
    await writeFile(join(projectPath, internetFile), "Windows attachment without external resources.\n");
    await writeFile(join(projectPath, internetFile + ":Zone.Identifier"), "[ZoneTransfer]\r\nZoneId=3\r\n");
  }
  const { connection, transport, connectionId } = await managedOwner(page);
  const operations = createClient(OperationService, transport);
  const providerRequests: CapturedProviderRequest[] = [];
  const providerServer = await startLocalProvider(providerRequests);
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    providerServer.closeAllConnections();
    providerServer.close(error => error ? reject(error) : resolve());
  }));
  const providerId = "packaged-preview-pi", modelId = "preview-model", backendId = "pi";
  const configured = await submit(operations, connectionId, create(OperationMutationSchema, {
    payload: { case: "upsertProvider", value: { createOnly: true, provider: {
      providerId, displayName: "Packaged preview fixture", enabled: true, kind: ProviderKind.LOCAL_KEYLESS,
      version: { revision: { value: 0n } }, runtimes: [{
        backendId, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, keyless: true,
        endpoint: `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/v1`,
        models: [{ modelId, displayName: "Preview fixture model", inputModalities: [ModelInputModality.TEXT],
          contextWindowTokens: 16_384n, maximumOutputTokens: 1_024n }]
      }]
    } } }
  }));
  expect(configured.state, configured.error?.message).toBe(OperationState.SUCCEEDED);
  const project = await submit(operations, connectionId, create(OperationMutationSchema, {
    payload: { case: "createTarget", value: create(CreateTargetMutationSchema, {
      backendId, displayName: "Native preview project",
      workspace: create(TargetWorkspaceInputSchema, { kind: WorkspaceKind.USER_PROJECT, serverPath: projectPath })
    }) }
  }));
  if (project.result?.payload.case !== "target") throw new Error("The packaged preview project returned no Target.");
  const { targetId, workspaceId } = project.result.payload.value;
  const trust = await submit(operations, connectionId, create(OperationMutationSchema, {
    payload: { case: "setWorkspaceTrust", value: create(SetWorkspaceTrustMutationSchema, { workspaceId, trusted: true }) }
  }));
  expect(trust.state).toBe(OperationState.SUCCEEDED);
  const sessionId = sessionIdFrom(await submit(operations, connectionId,
    createSessionMutation({ backendId, providerId, modelId, targetId, displayName: "Native preview task" })));
  await connectManagedDesktop(page, connection.profileId);
  await page.evaluate(hash => { location.hash = hash; }, `#/files/${encodeURIComponent(sessionId)}?file=${encodeURIComponent(alternative)}`);
  const row = (name: string) => page.locator(`[role="treeitem"][data-relative-path="${name}"]`);
  const shortcut = process.platform === "win32" ? "Alt+P" : "Space";
  // The original row can be attached before either the editor or the watcher's
  // first post-RESYNC listing. Require all three before delivering a shortcut.
  const documentLine = page.locator(".workspace-files-route__document .cm-line")
    .filter({ hasText: `Packaged preview fixture for ${alternative}` });
  const readyRow = page.locator(`[role="treeitem"][aria-keyshortcuts="${shortcut}"]`);
  await Promise.all([
    documentLine.waitFor({ state: "visible" }),
    row(original).and(readyRow).waitFor({ state: "visible" }),
    row(alternative).and(readyRow).waitFor({ state: "visible" })
  ]);
  await expect.poll(async () => ({
    editor: await documentLine.isVisible(),
    selected: await row(alternative).getAttribute("aria-selected"),
    original: await row(original).getAttribute("aria-keyshortcuts"),
    alternative: await row(alternative).getAttribute("aria-keyshortcuts")
  })).toEqual({ editor: true, selected: "true", original: shortcut, alternative: shortcut });
  const nativeWindow = await application.browserWindow(page);
  await nativeWindow.evaluate(owner => { owner.show(); owner.focus(); });
  await expect.poll(() => nativeWindow.evaluate(owner => owner.isFocused())).toBe(true);
  const observe = await observeNativeWorkspacePreview(application, page, profilePath);
  const pressPreview = async (name: string) => {
    const item = row(name);
    await expect.poll(() => nativeWindow.evaluate(owner => owner.isFocused())).toBe(true);
    await item.focus();
    await expect.poll(() => item.evaluate(element => ({
      focused: element.ownerDocument.hasFocus() && element.ownerDocument.activeElement === element,
      shortcut: element.getAttribute("aria-keyshortcuts")
    }))).toEqual({ focused: true, shortcut });
    // Observe the real keyboard event on this row. An older preview error
    // or a focus change cannot stand in for delivery of a new shortcut.
    const delivery = await item.evaluateHandle(element => {
      const received: KeyboardEvent[] = [];
      const capture = (event: Event) => {
        if (event instanceof KeyboardEvent && (event.code === "KeyP" || event.code === "Space")) received.push(event);
      };
      element.addEventListener("keydown", capture);
      return () => {
        element.removeEventListener("keydown", capture);
        return received.map(event => ({ code: event.code, alt: event.altKey, handled: event.defaultPrevented, repeat: event.repeat }));
      };
    });
    try {
      await page.keyboard.press(shortcut);
      expect(await delivery.evaluate(read => read()), name).toEqual([{
        code: shortcut === "Space" ? "Space" : "KeyP", alt: shortcut !== "Space", handled: true, repeat: false
      }]);
    } finally { await delivery.dispose(); }
  };
  const expectPreview = async (name: string) => {
    try {
      await expect.poll(() => observe.opened(join(projectPath, name)), { timeout: 15_000 }).toBe(true);
    } catch (cause) {
      const state = {
        ownerFocused: await nativeWindow.evaluate(owner => owner.isFocused()),
        native: await observe.diagnostics?.(),
        rowFocused: await row(name).evaluateAll(items => items.some(item => item.ownerDocument.activeElement === item)),
        editorVisible: await documentLine.isVisible(),
        previewError: await page.getByText(/This file cannot be previewed in Joko\.|Joko 无法预览此文件。/u).isVisible()
      };
      throw new Error(`Missing native preview for ${name} ${JSON.stringify(state)}`, { cause });
    }
  };
  const expectClosed = async (stage: string) => {
    try {
      await expect.poll(observe.closed, { timeout: 10_000 }).toBe(true);
    } catch (cause) {
      const state = await observe.diagnostics?.();
      throw new Error(`Native preview did not retire on ${stage} ${JSON.stringify(state)}`, { cause });
    }
  };
  await pressPreview(original);
  await expectPreview(original);
  expect(await row(alternative).getAttribute("aria-selected")).toBe("true");
  await nativeWindow.evaluate(owner => { owner.show(); owner.focus(); });
  await row(alternative).focus();
  await expectClosed("file focus change");
  if (process.platform === "win32") {
    await pressPreview(internetFile);
    await page.getByText(/This file cannot be previewed in Joko\.|Joko 无法预览此文件。/u).waitFor({ state: "visible", timeout: 15_000 });
    expect(await observe.closed()).toBe(true);
  }
  await pressPreview(alternative);
  await expectPreview(alternative);
  if (process.platform === "win32") {
    // Each Alt+P starts a fresh hidden-console helper. Confirm the next
    // owned preview also becomes visible after retiring the previous one.
    await nativeWindow.evaluate(owner => { owner.show(); owner.focus(); });
    await row(original).focus();
    await expectClosed("original file refocus");
    await pressPreview(alternative);
    await expectPreview(alternative);
  }
  await nativeWindow.evaluate(owner => { setTimeout(() => owner.close(), 0); });
  await expectClosed("owner close");
  expect(providerRequests).toHaveLength(0);
});

macPackagedIt("returns a native completion to the original minimized private partner window", { timeout: 150_000 }, async () => {
  const host = await RealPiSystemFixture.start({ enableInternalServer: true, holdProviderResponses: true });
  try {
    const manager = await host.pair("Partner conversation owner");
    const partners = manager.clients.partner;
    const { directory } = await partners.getPartnerDirectory({});
    const { partner } = await partners.createPartner({
      requestId: "private-window-reviewer", expectedDirectoryRevision: directory!.revision,
      draft: create(PartnerDraftSchema, { displayName: "Private reviewer", templateId: "general", usesDirectoryDefaults: false,
        avatar: { value: { case: "presetId", value: "mint-crane" } }, identitySource: "You review changes in this home.",
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
          permissionMode: PermissionMode.AUTO, planMode: false } })
    });
    const sessionId = partner!.canonicalSessionId!;
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    await pairSettingsDesktop(page, host);
    await selectEnglish(page);
    await page.evaluate(() => { location.hash = "/partners"; });
    const conversation = page.locator(`.sidebar-partners [data-sidebar-partner-id="${partner!.partnerId}"] .partner-group-directory-row`);
    await conversation.click({ button: "right" });
    const [separate] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      page.getByRole("menuitem", { name: "Open in new window", exact: true }).click({ noWaitAfter: true })
    ]);
    const timeline = separate.locator(`.timeline[data-timeline-session-id="${sessionId}"]`);
    await timeline.waitFor({ state: "visible", timeout: 30_000 });
    const address = separate.url(), query = new URL(address).searchParams;
    expect(query.get("partnerWindow")).toBe("private");
    expect(query.get("bootPartner")).toBe(partner!.partnerId);
    expect(query.get("server")).toBe(host.application.serverId);
    const editor = separate.locator(".composer[aria-busy=false] .composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Unsent note for the private reviewer");
    const child = await application.browserWindow(separate);
    await child.evaluate(window => { window.minimize(); });
    await expect.poll(() => child.evaluate(window => window.isMinimized())).toBe(true);
    await page.bringToFront();
    await page.evaluate(() => { location.hash = "/settings/taskStatus"; });
    const enabled = page.getByRole("switch", { name: "Show native task status", exact: true });
    await enabled.waitFor();
    expect(await enabled.getAttribute("aria-checked")).toBe("false");
    const [panel] = await Promise.all([application.waitForEvent("window", { timeout: 30_000 }), enabled.click()]);
    await panel.locator(".compact-row--idle").waitFor();
    const settings = page.url(), count = application.windows().length;
    const generation = BigInt(host.application.store.getSession(sessionId).descriptor.binding.generation);
    const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, generation, "Report the review result.")));
    await panel.locator(".compact-row .phase-mark--running").waitFor({ timeout: 30_000 });
    host.releaseProviderResponses();
    await waitFor(() => manager.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "the private reply", 45_000);
    const open = panel.locator(".task-row--completed").getByRole("link", { name: "Open", exact: true });
    await open.waitFor({ timeout: 20_000 });
    const action = new URL((await open.getAttribute("href"))!);
    expect(action.searchParams.get("token")).toBeTruthy();
    const key = JSON.parse(action.searchParams.get("sessionId")!);
    expect([key[0], key[1], key[4]]).toEqual([query.get("profile"), host.application.serverId, sessionId]);
    expect(await child.evaluate(window => window.isMinimized())).toBe(true);
    await open.click({ noWaitAfter: true });
    await expect.poll(() => child.evaluate(window => window.isFocused() && !window.isMinimized())).toBe(true);
    await timeline.waitFor({ state: "visible" });
    expect(await editor.innerText()).toContain("Unsent note for the private reviewer");
    expect(separate.url()).toBe(address);
    expect(page.url()).toBe(settings);
    expect(application.windows()).toHaveLength(count);
    await panel.locator(".compact-row--idle").waitFor({ timeout: 20_000 });
    expect(host.providerRequests).toHaveLength(1);
  } finally { await host.close(); }
});

macPackagedIt("opens the selected unread group reply from the packaged native status window", { timeout: 150_000 }, async () => {
  const host = await RealPiSystemFixture.start({ taskSharing: true, enableInternalServer: true });
  let guest: RealPiSystemFixture | undefined;
  try {
    guest = await RealPiSystemFixture.start({ taskSharing: true });
    const owner = (await host.pair("Group status observer")).clients.partnerNetwork;
    const visitor = (await guest.pair("Group status author")).clients.partnerNetwork;
    const name = "Release decisions";
    const room = (await owner.createPartnerNetwork({ operationId: crypto.randomUUID(), name, displayName: "Owner" })).room!;
    const { invitation } = await owner.invitePartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, expectedRevision: room.revision });
    const joined = (await visitor.joinPartnerNetwork({ operationId: crypto.randomUUID(), invitation, displayName: "Visiting editor" })).room!;
    const root = (await owner.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, text: "Which date?" })).message!;
    const send = async (text: string, threadRootId = "") => (await visitor.sendPartnerNetwork({
      roomId: room.id, joinId: joined.joinId, operationId: crypto.randomUUID(), text, threadRootId, mentions: threadRootId ? [room.selfId] : []
    })).message!;
    await send("Reviewing the calendar.");
    const { application } = await launchSettingsDesktop();
    const page = await application.firstWindow();
    await pairSettingsDesktop(page, host);
    await selectEnglish(page);
    await page.evaluate(() => { location.hash = "/settings/taskStatus"; });
    const enabled = page.getByRole("switch", { name: "Show native task status", exact: true });
    await enabled.waitFor();
    expect(await enabled.getAttribute("aria-checked")).toBe("false");
    const [panel] = await Promise.all([application.waitForEvent("window", { timeout: 30_000 }), enabled.click()]);
    await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("true");
    const compact = panel.locator(".compact-row .task-main").filter({ hasText: name });
    await compact.waitFor({ timeout: 30_000 });
    expect(panel.url()).toMatch(/^joko-task-status-document:\/\/panel\//u);
    expect(await compact.innerText()).toContain("Group chat");
    const reply = await send("Confirm the second Friday.", root.id);
    const ordinary = await send("Newer ordinary message.");
    const current = async () => (await owner.getPartnerNetwork({ roomId: room.id })).snapshot!.room!;
    expect((await current()).notifications?.attention).toMatchObject({
      messageId: reply.id, sequence: reply.sequence, threadRootId: root.id, mentioned: true
    });
    const row = panel.locator(".task-row").filter({ hasText: reply.text });
    await row.waitFor({ timeout: 20_000 });
    expect(await row.innerText()).toContain("Mentioned you");
    expect(await row.locator("a[href*='//completion']").count()).toBe(0);
    await row.getByRole("link", { name: "Open", exact: true }).click({ noWaitAfter: true });
    const target = page.locator(".partner-network-thread .partner-network-mention-target");
    await target.waitFor();
    expect(await target.getAttribute("data-rendered-share-message-id")).toBe(reply.id);
    expect(await target.innerText()).toContain(reply.text);
    await page.locator(".partner-network-main").getByRole("heading", { name, exact: true }).waitFor();
    expect(new URL(page.url()).hash).toBe("#/partners/groups/" + encodeURIComponent("network:host:" + room.id));
    const mainTail = page.locator(".partner-network-main article").filter({ hasText: ordinary.text });
    await expect.poll(async () => {
      const observed = await current();
      return {
        main: observed.readSequence, attention: observed.notifications?.attention,
        visible: await mainTail.evaluateAll(rows => rows.some(node => {
          const timeline = node.closest(".partner-group-timeline");
          if (!timeline || !node.ownerDocument.hasFocus()) return false;
          const bounds = timeline.getBoundingClientRect(), row = node.getBoundingClientRect();
          return row.width > 0 && row.height > 0 && row.bottom > bounds.top && row.top < bounds.bottom;
        }))
      };
    }, { timeout: 20_000 }).toEqual({ main: ordinary.sequence, attention: undefined, visible: true });
    await panel.locator(".compact-row--idle").waitFor({ timeout: 20_000 });

    const [separate] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: name }).click({ button: "middle", noWaitAfter: true })
    ]);
    const editor = separate.locator(".partner-network-main textarea:enabled");
    await editor.fill("Unsent note for the whole room");
    const address = separate.url();
    expect(new URL(address).searchParams.get("bootPartner")).toBe("network:host:" + room.id);
    const child = await application.browserWindow(separate);
    await child.evaluate(window => { window.minimize(); });
    await expect.poll(() => child.evaluate(window => window.isMinimized())).toBe(true);
    await page.bringToFront();
    await page.evaluate(() => { location.hash = "/settings/taskStatus"; });
    await enabled.waitFor();
    const settings = page.url(), count = application.windows().length;
    const later = await send("Thursday is the last alternative.", root.id);
    const laterRow = panel.locator(".task-row").filter({ hasText: later.text });
    await laterRow.waitFor({ timeout: 20_000 });
    expect((await current()).notifications?.attention).toMatchObject({
      messageId: later.id, sequence: later.sequence, threadRootId: root.id, mentioned: true
    });
    await laterRow.getByRole("link", { name: "Open", exact: true }).click({ noWaitAfter: true });
    const reopened = separate.locator(".partner-network-thread .partner-network-mention-target");
    await reopened.waitFor();
    expect(await reopened.getAttribute("data-rendered-share-message-id")).toBe(later.id);
    expect(await reopened.innerText()).toContain(later.text);
    await expect.poll(() => child.evaluate(window => window.isFocused() && !window.isMinimized())).toBe(true);
    expect(await editor.inputValue()).toBe("Unsent note for the whole room");
    expect(separate.url()).toBe(address);
    expect(page.url()).toBe(settings);
    expect(application.windows()).toHaveLength(count);
    await expect.poll(async () => (await current()).notifications?.attention, { timeout: 20_000 }).toBeUndefined();
    await panel.locator(".compact-row--idle").waitFor({ timeout: 20_000 });

    // A final ordinary message occupies less than a viewport. Open its
    // exact notification in a fresh pane, without a scroll or a second tap.
    await separate.close();
    await page.bringToFront();
    await enabled.waitFor();
    const last = await send("The date is confirmed.");
    expect((await current()).notifications?.attention).toMatchObject({
      messageId: last.id, sequence: last.sequence, threadRootId: "", mentioned: false
    });
    const alert = panel.locator(".task-row").filter({ hasText: last.text }).getByRole("link", { name: "Open", exact: true });
    await alert.or(compact).click({ timeout: 20_000, noWaitAfter: true });
    const selected = page.locator(".partner-network-main .partner-network-mention-target");
    await selected.waitFor({ timeout: 20_000 });
    expect(await selected.getAttribute("data-rendered-share-message-id")).toBe(last.id);
    expect(await selected.evaluate(node => {
      const timeline = node.closest(".partner-group-timeline");
      if (!timeline || !node.ownerDocument.hasFocus()) return false;
      const bounds = timeline.getBoundingClientRect(), row = node.getBoundingClientRect();
      return timeline.scrollHeight === timeline.clientHeight && row.height > 0 && row.top >= bounds.top && row.bottom <= bounds.bottom;
    })).toBe(true);
    await expect.poll(async () => {
      const observed = await current();
      return [observed.readSequence, observed.notifications?.attention];
    }, { timeout: 20_000 }).toEqual([last.sequence, undefined]);
    await panel.locator(".compact-row--idle").waitFor({ timeout: 20_000 });
    expect(host.providerRequests).toHaveLength(0);
    expect(guest.providerRequests).toHaveLength(0);
  } finally { await guest?.close(); await host.close(); }
});

macPackagedIt("navigates and sends from the packaged macOS main window at its narrow split size", { timeout: 120_000 }, async () => {
  fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE] });
  const active = fixture, owner = await active.pair("Narrow window task owner");
  const title = "Original narrow-window task";
  const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
    backendId: PI_LIKE_PROFILE.id, targetId: active.targetId(), displayName: title, providerId: "vision", modelId: "multimodal"
  })));
  const { application } = await launchSettingsDesktop(), page = await application.firstWindow();
  // Open the conversation from an already compact window so the Inspector mounts in its overlay layout.
  await page.evaluate(() => { location.hash = "/tasks/new"; });
  await pairSettingsDesktop(page, active);
  await page.locator(".new-task-composer").waitFor();
  const native = await application.browserWindow(page);
  const nativeId = await native.evaluate(window => window.id);
  const observeGeometry = () => application.evaluate(({ BrowserWindow, screen }, id) => {
    const window = BrowserWindow.fromId(id);
    if (window === null) return;
    const bounds = window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    return { bounds, normal: window.getNormalBounds(), content: window.getContentBounds(), workArea: display.workArea,
      scaleFactor: display.scaleFactor, visible: window.isVisible(), focused: window.isFocused(), maximized: window.isMaximized(),
      minimized: window.isMinimized(), fullscreen: window.isFullScreen(), simpleFullscreen: window.isSimpleFullScreen() };
  }, nativeId);
  const initial = await observeGeometry();
  const resize = await native.evaluate(window => {
    const minimumSize = window.getMinimumSize();
    window.setSize(360, 660);
    return { minimumSize, bounds: window.getBounds() };
  });
  const narrowWidths = async () => ({ nativeWidth: await native.evaluate(window => window.getSize()[0]),
    viewportWidth: await page.evaluate(() => window.innerWidth) });
  const geometry: Record<string, Awaited<ReturnType<typeof observeGeometry>>> = {};
  const sidebar = page.locator(".sidebar");
  const pane = page.getByRole("main", { name: title, exact: true });
  const inspector = page.locator('.inspector-dock-group[data-edge="right"]');
  try {
    expect(resize.minimumSize).toEqual([360, 600]);
    await expect.poll(narrowWidths).toEqual({ nativeWidth: 360, viewportWidth: 360 });
    if (!await sidebar.evaluate(element => element.classList.contains("is-open"))) {
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    }
    await sidebar.locator(`button[data-session-id="${sessionId}"]`).click();
    await expect.poll(() => pane.getAttribute("data-input-session-id")).toBe(sessionId);
    if (await sidebar.evaluate(element => element.classList.contains("is-open"))) await page.keyboard.press("Escape");
    await expect.poll(() => sidebar.evaluate(element => element.classList.contains("is-open"))).toBe(false);
    await inspector.waitFor({ state: "visible" });
    expect(await inspector.evaluate(element => getComputedStyle(element).position)).toBe("fixed");
    await expect.poll(narrowWidths).toEqual({ nativeWidth: 360, viewportWidth: 360 });
    geometry["beforeMinimize"] = await observeGeometry();
    await native.evaluate(window => { window.minimize(); });
    await expect.poll(() => native.evaluate(window => window.isMinimized())).toBe(true);
    geometry["minimized"] = await observeGeometry();
    await native.evaluate(window => { window.restore(); window.focus(); });
    await expect.poll(() => native.evaluate(window => window.isMinimized())).toBe(false);
    await expect.poll(narrowWidths).toEqual({ nativeWidth: 360, viewportWidth: 360 });
  } catch (error) {
    console.info("Packaged narrow window native geometry", JSON.stringify({ initial, resize, ...geometry, failed: await observeGeometry() }));
    throw error;
  }
  await inspector.getByRole("button", { name: "Close details", exact: true }).click();
  await inspector.waitFor({ state: "detached" });
  await expect.poll(narrowWidths).toEqual({ nativeWidth: 360, viewportWidth: 360 });
  await expect.poll(() => page.locator(".app__main").evaluate(element => ({
    platform: document.documentElement.dataset.desktopPlatform,
    viewportWidth: window.innerWidth,
    drag: getComputedStyle(element, "::before").getPropertyValue("-webkit-app-region"),
    inset: getComputedStyle(element).paddingTop,
    editor: getComputedStyle(element.querySelector('[contenteditable="true"]')!).getPropertyValue("-webkit-app-region"),
    overflow: Math.max(document.documentElement.scrollWidth, element.scrollWidth) - window.innerWidth
  }))).toEqual({ platform: "darwin", viewportWidth: 360, drag: "drag", inset: "46px", editor: "no-drag", overflow: 0 });
  const text = "Send from the narrow macOS task";
  await pane.locator('.composer-rich-editor__content[contenteditable="true"]').fill(text);
  await pane.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => active.application.store.listQueueItems({ sessionId }).map(item => item.body.text), { timeout: 30_000 }).toEqual([text]);
});

macPackagedIt("displays the duration-selected quota in the packaged native system menu bar", { timeout: 45_000 }, async () => {
  const executable = await realpath(process.env.JOKO_PACKAGED_DESKTOP_EXECUTABLE!);
  const bundledHelper = resolve(dirname(executable), "../Resources/native-menu-bar/joko-macos-menu-bar-helper");
  expect(await realpath(bundledHelper)).toBe(bundledHelper);
  const directory = await mkdtemp(join(tmpdir(), "joko-menu-bar-status-"));
  try {
    const now = Date.UTC(2026, 11, 12, 12);
    const emptyScope = { daily: [], models: { 7: [], 30: [], 90: [] }, devices: [] };
    const fixture = join(directory, "quota.json");
    for (const [windowMinutes, selected] of [[360, "82%"], [361, "7%"]] as const) {
      const view = buildMenubarView({ nowMs: now, updatedAtMs: now, locale: "en", moneySymbol: "$",
        settings: { ...DEFAULT_MENUBAR_SETTINGS, statusText: "lowest", privacy: true },
        uiStrings: MENU_BAR_MESSAGES.en, t: (key, vars = {}) => (MENU_BAR_MESSAGES.en[key] ?? key)
          .replace(/\{\{(\w+)\}\}/gu, (_match, field: string) => String(vars[field] ?? "")),
        harnessLogos: { first: "", second: "", other: "" }, tasks: [], usage: { days: [], scopes: { local: emptyScope, all: emptyScope } },
        sources: [{ kind: "subscription", id: "fixture-account", providerId: "fixture-provider", family: "generic", brand: "Quota fixture",
          logoSvg: "", account: "fixture-private@example.invalid", plan: "Fixture", credits: null, creditsUnlimited: false, prepaidUsd: null,
          updatedAtMs: now, device: { id: "fixture-device", name: "Fixture device" }, windows: [
            { kind: "custom", label: "Burst", usedPercent: 93, resetsAtMs: now + 3_600_000, windowMinutes },
            { kind: "custom", label: "Cycle", usedPercent: 18, resetsAtMs: now + 3 * 86_400_000, windowMinutes: 10_080 }
          ] }] });
      expect(view.statusTextByMode.lowest).toBe(selected);
      await writeFile(fixture, JSON.stringify(view), { mode: 0o600 });
      const { stdout } = await promisify(execFile)(bundledHelper, ["--preview", fixture, "--inspect-system-status"], { timeout: 15_000 });
      const receipt = stdout.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
      expect(receipt).toEqual([{ type: "previewSystemStatus", windowNumber: expect.any(Number), title: ` ${selected}`,
        accessibilityLabel: `Joko, ${selected}` }]);
      expect(Number(receipt[0]?.["windowNumber"])).toBeGreaterThan(0);
      console.info("Native system menu bar quota", JSON.stringify({ windowMinutes, title: selected, visibility: "system menu bar" }));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

windowsPackagedIt("opens an invitation from another node in the packaged guest task and sends its first attributed input", { timeout: 150_000 }, async () => {
  fixture = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "packaged-guest-home" });
  const foreign = await RealPiSystemFixture.start({ taskSharing: true });
  try {
    const owner = await foreign.pair("Shared task owner"), sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName: "Shared owner task" })));
    const shares = createClient(TaskSharingService, createConnectTransport({ baseUrl: foreign.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", `Bearer ${owner.authKey}`); return next(request); }] }));
    const share = (await shares.createTaskShare({ operationId: crypto.randomUUID(), sessionId })).share!;
    const invitation = (await shares.createTaskShareInvitation({ operationId: crypto.randomUUID(), shareId: share.shareId })).invitation;
    const { application } = await launchSettingsDesktop(), page = await application.firstWindow();
    await pairSettingsDesktop(page, fixture);
    await application.evaluate(({ app }, link) => { Reflect.apply(app.emit, app, ["second-instance", {}, [process.execPath, link], process.cwd(), {}]); }, invitation);
    await page.locator("[data-task-sharing-name]").fill("Packaged guest");
    await page.locator("[data-task-sharing-preview]").click();
    await page.locator("[data-task-sharing-join]").click();
    const guest = page.locator("[data-task-sharing-session]");
    const state = await waitFor(() => page.evaluate(() => document.querySelector("[data-task-sharing-session]")?.getAttribute("data-state")
      ?? (document.querySelector("[data-task-sharing-management] [role=alert]") ? "admission-error" : "")),
    value => value === "ready" || value?.endsWith("error") === true, "the original shared task");
    const message = (await page.locator("[data-task-sharing-session] .error-banner > span, [data-task-sharing-management] [role=alert]").allTextContents()).join(" ");
    const diagnostic = /joko:|bearer\s|token[=:]|[A-Za-z\d_-]{40}/iu.test(message) ? "The guest task could not open." : message.slice(0, 240);
    expect(state, diagnostic).toBe("ready");
    expect(await guest.getAttribute("data-session-id")).toBe(sessionId);
    expect(await guest.locator("[data-task-sharing-manage]").count()).toBe(0);
    const text = "A first message from the invited computer.";
    await guest.locator(".composer-rich-editor__content[contenteditable=true]").fill(text);
    await guest.locator(".composer__send .send-button:not(.send-button--stop)").click();
    const sent = await waitFor(async () => {
      if (await guest.getAttribute("data-state") === "error") return "error";
      return await guest.locator(".message-user[aria-label='Packaged guest']").filter({ hasText: text }).count() ? "sent" : "";
    }, outcome => Boolean(outcome), "the guest input or its original error");
    const sendMessage = (await guest.locator(".error-banner > span").allTextContents()).join(" ");
    expect(sent, /joko:|bearer\s|token[=:]|[A-Za-z\d_-]{40}/iu.test(sendMessage) ? "The guest input could not be sent." : sendMessage.slice(0, 240)).toBe("sent");
    await expect(guest.locator(".message-assistant").first().waitFor({ state: "visible", timeout: 25_000 })).resolves.toBeUndefined();
    expect(foreign.application.store.listRuns({ sessionId })).toMatchObject([{ descriptor: { sessionId } }]);
  } finally { await foreign.close({ removeRoot: true }); }
});

packagedIt("keeps the native window controls clickable and restores project registration marks after turning off a wallpaper", {
  timeout: 150_000
}, async () => {
  fixture = await OrchestratorE2eFixture.start();
  const { application, profilePath } = await launchSettingsDesktop(undefined, "http://127.0.0.1:9");
  const main = await application.firstWindow({ timeout: 60_000 });
  main.setDefaultTimeout(30_000);
  expect(await application.evaluate(({ app }) => app.isPackaged)).toBe(true);
  await main.waitForURL(url => url.protocol === "joko:" && url.hostname === "app");
  const captureDirectory = process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, "joko-web-evidence", "packaged-desktop", "appearance");
  await pairSettingsDesktop(main, fixture);
  const card = main.locator(".projects-page .project-card").first();
  const openProjects = async () => {
    await main.evaluate(() => { location.hash = "/projects"; });
    await card.waitFor({ state: "visible", timeout: 30_000 });
  };
  const readMarks = () => card.evaluate(element => {
    const marks = getComputedStyle(element, "::after");
    return { content: marks.content, pointerEvents: marks.pointerEvents,
      strokes: marks.backgroundImage.match(/linear-gradient\(/gu)?.length ?? 0,
      sizes: marks.backgroundSize.split(",").map(size => size.trim()) };
  });
  await openProjects();
  const paperMarks = await readMarks();
  expect(paperMarks).toEqual({ content: '""', pointerEvents: "none", strokes: 8,
    sizes: Array.from({ length: 4 }, () => ["9px 1px", "1px 9px"]).flat() });
  await card.getByRole("button").first().click({ trial: true });

  const nativeWindow = await application.browserWindow(main);
  const frame = await nativeWindow.evaluate(window => ({
    id: window.id,
    buttonPosition: process.platform === "darwin" ? window.getWindowButtonPosition() : null
  }));
  await nativeWindow.dispose();
  expect(await main.locator(".projects-page > .route-header").evaluate(header =>
    getComputedStyle(header).getPropertyValue("-webkit-app-region"))).toBe("drag");
  await main.keyboard.press("Tab");
  const skipLink = main.locator(".skip-link");
  await skipLink.focus();
  expect(await skipLink.evaluate(link => {
    const { x, y, width, height } = link.getBoundingClientRect();
    return link.matches(":focus-visible") && getComputedStyle(link).outlineStyle === "solid"
      && link.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  const controls = main.locator(".desktop-window-controls > button:nth-last-child(-n + 3)");
  if (process.platform === "darwin") {
    expect(await controls.count()).toBe(0);
    expect(frame.buttonPosition).toEqual({ x: 12, y: 16 });
    const overlapping = await main.locator('button, a[href], summary, input, select, textarea, [role="button"], [role="separator"], [contenteditable="true"]').evaluateAll(elements =>
      elements.filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < 78 && rect.top < 46
          && getComputedStyle(element).visibility === "visible";
      }).map(element => element.getAttribute("aria-label") ?? element.tagName));
    expect(overlapping).toEqual([]);
  } else {
    expect(await controls.count()).toBe(3);
    for (const control of await controls.all()) {
      expect(await control.evaluate(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return { width, height, radius: style.borderRadius, region: style.getPropertyValue("-webkit-app-region"),
          receivesHit: button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
      })).toEqual({ width: 28, height: 28, radius: "0px", region: "no-drag", receivesHit: true });
      await control.click({ trial: true });
    }
  }

  if (captureDirectory) {
    await mkdir(captureDirectory, { recursive: true });
    await main.screenshot({ path: join(captureDirectory, "projects-keyboard-focus.png"), animations: "disabled" });
  }
  const selectedFile = join(profilePath, "project-icon.png");
  const png = await card.locator(".project-card__icon").screenshot({ path: selectedFile });
  await main.evaluate(() => { location.hash = "/settings/appearance"; });
  const wallpaper = main.locator(".wallpaper-settings");
  const none = wallpaper.getByRole("radio", { name: /^(?:None|无)/u });
  const custom = wallpaper.getByRole("radio", { name: /^(?:Custom wallpaper|自选壁纸)$/u });
  const choose = wallpaper.getByRole("button", { name: /^(?:Choose image or video|选择图片或视频)$/u });
  await choose.waitFor({ state: "visible" });
  expect(await none.getAttribute("aria-checked")).toBe("true");
  const replacePicker = (selectedFile: string | string[]) => application.evaluateHandle(({ BrowserWindow, dialog }, { windowId, selectedFile }) => {
    const owner = BrowserWindow.fromId(windowId);
    if (!owner) throw new Error("The wallpaper settings window closed before import.");
    const original = dialog.showOpenDialog;
    const restore = () => { dialog.showOpenDialog = original; };
    dialog.showOpenDialog = async (actualOwner: unknown) => {
      restore();
      if (actualOwner !== owner || owner.isDestroyed()) throw new Error("The wallpaper picker opened for another window.");
      return { canceled: false, filePaths: Array.isArray(selectedFile) ? selectedFile : [selectedFile] };
    };
    return restore;
  }, { windowId: frame.id, selectedFile });
  const picker = await replacePicker(selectedFile);
  try {
    await choose.click();
    await main.locator('.app[data-wallpaper-active="true"]').waitFor({ state: "visible", timeout: 30_000 });
    expect(await custom.getAttribute("aria-checked")).toBe("true");
    const dimensions = await custom.locator(".wallpaper-settings__preview").evaluate(async preview => {
      const url = /^url\("(joko-wallpaper:\/\/image\/[a-f0-9]{64}\.webp)"\)$/u.exec(getComputedStyle(preview).backgroundImage)?.[1];
      if (!url) throw new Error("The wallpaper preview has no imported image URL.");
      const image = new Image();
      image.src = url;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    });
    expect(dimensions).toEqual([png.readUInt32BE(16), png.readUInt32BE(20)]);
    const themes = main.locator(".theme-picker"), originalTheme = await themes.getByRole("radio", { checked: true }).innerText();
    const veil = () => main.locator('.app[data-wallpaper-active="true"]').evaluate(app => {
      const probe = document.createElement("span");
      probe.style.opacity = "var(--app-wallpaper-veil)";
      app.append(probe);
      try { return Number(getComputedStyle(probe).opacity); }
      finally { probe.remove(); }
    });
    try {
      await themes.getByRole("radio", { name: /system|跟随系统/iu }).click();
      await main.locator('html[data-theme="system"]').waitFor({ state: "attached" });
      await main.emulateMedia({ colorScheme: "light" });
      const light = await veil();
      await main.emulateMedia({ colorScheme: "dark" });
      const systemDark = await veil();
      expect(systemDark).toBeGreaterThan(light);
      await themes.getByRole("radio", { name: /^(?:Dark|深色)$/iu }).click();
      await main.locator('html[data-theme="dark"]').waitFor({ state: "attached" });
      expect(await veil()).toBe(systemDark);
      const visibility = wallpaper.getByRole("slider", { name: /Wallpaper visibility|壁纸可见度/iu });
      const blur = wallpaper.getByRole("slider", { name: /Wallpaper blur|壁纸模糊/iu });
      const filter = () => main.locator('.app[data-wallpaper-active="true"]').evaluate(app => getComputedStyle(app, "::before").filter);
      const confirmed = async () => main.locator('.wallpaper-settings[aria-busy="false"]').waitFor({ state: "visible" });
      await visibility.press("Home");
      await confirmed();
      expect(await veil()).toBe(1);
      await blur.press("End");
      await confirmed();
      expect(await filter()).toBe("blur(20px)");
      await visibility.press("End");
      await confirmed();
      expect(await veil()).toBe(0);
      await themes.getByRole("radio", { name: /^(?:Light|浅色)$/iu }).click();
      await main.locator('html[data-theme="light"]').waitFor({ state: "attached" });
      expect(await veil()).toBe(0);
      await wallpaper.getByRole("button", { name: /Use the theme and background veil|跟随主题和背景遮罩/iu }).click();
      await confirmed();
      expect(await veil()).toBe(light);
      await blur.press("Home");
      await confirmed();
      expect(await filter()).toBe("none");
      expect(await custom.getAttribute("aria-checked")).toBe("true");
    } finally {
      await themes.getByRole("radio", { name: originalTheme.trim(), exact: true }).click();
      await main.emulateMedia({ colorScheme: null });
    }
  } finally {
    await picker.evaluate(restore => restore());
    await picker.dispose();
  }
  await openProjects();
  expect((await readMarks()).content).toBe("none");
  if (captureDirectory) await main.screenshot({ path: join(captureDirectory, "projects-wallpaper.png"), animations: "disabled" });
  await main.evaluate(() => { location.hash = "/settings/appearance"; });
  await none.click();
  await main.locator('.app:not([data-wallpaper-active="true"]) .wallpaper-settings[aria-busy="false"]').waitFor({ state: "visible" });
  expect(await none.getAttribute("aria-checked")).toBe("true");
  await openProjects();
  expect(await readMarks()).toEqual(paperMarks);

  const videoFile = join(profilePath, "wallpaper-motion.mp4");
  const movie = await main.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext("2d")!;
    const stream = canvas.captureStream(12);
    try {
      const mimeType = ["video/mp4;codecs=vp9", "video/mp4;codecs=avc1.42001f", "video/mp4"].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error("The packaged renderer cannot record MP4.");
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks: Blob[] = [];
      const finished = new Promise<void>((resolve, reject) => {
        recorder.ondataavailable = event => chunks.push(event.data);
        recorder.onstop = () => resolve();
        recorder.onerror = () => reject(new Error("Recording the wallpaper sample failed."));
      });
      recorder.start();
      for (let frame = 0; frame < 14; frame++) {
        ctx.fillStyle = frame % 2 === 0 ? "#145340" : "#593320";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await new Promise(resolve => setTimeout(resolve, 85));
      }
      recorder.stop();
      await finished;
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    } finally { stream.getTracks().forEach(track => track.stop()); }
  });
  await writeFile(videoFile, Uint8Array.from(movie));
  await main.evaluate(() => { location.hash = "/settings/appearance"; });
  const videoPicker = await replacePicker(videoFile);
  try {
    await main.emulateMedia({ reducedMotion: "no-preference" });
    await wallpaper.getByRole("button", { name: /^(?:Replace image|替换图片)$/u }).click();
    const movieLayer = main.locator(".app-wallpaper-video");
    await movieLayer.waitFor({ state: "attached" });
    const playback = wallpaper.getByRole("checkbox", { name: /Play video wallpaper|播放视频壁纸/u });
    await waitFor(() => movieLayer.evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight, v.readyState, v.error?.message]),
      ([width, height, ready]) => width === 160 && height === 90 && Number(ready) >= 2, "the native MP4 wallpaper's first frame");
    expect(await movieLayer.evaluate((v: HTMLVideoElement) => [v.paused, v.muted, v.loop])).toEqual([true, true, true]);
    await playback.check();
    await waitFor(() => movieLayer.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0),
      playing => playing, "muted motion after opt-in");
    await main.emulateMedia({ reducedMotion: "reduce" });
    await waitFor(() => movieLayer.evaluate((v: HTMLVideoElement) => v.paused), paused => paused, "motion suspension");
    await playback.uncheck();
    const savedMovie = await movieLayer.getAttribute("src");
    const playlist = wallpaper.locator(".wallpaper-playlist");
    const multiple = await replacePicker([selectedFile, videoFile, selectedFile]);
    try {
      await playlist.getByRole("button", { name: /Add photos or videos|添加图片或视频/u }).click();
      await playlist.getByText("project-icon.png", { exact: true }).waitFor({ state: "visible" });
      expect(await playlist.locator("li").count()).toBe(2);
      expect(await movieLayer.getAttribute("src")).toBe(savedMovie);
      await playlist.locator("select").filter({ has: main.locator('option[value="sequence"]') }).selectOption("sequence");
      const next = playlist.getByRole("button", { name: /Next wallpaper|下一张壁纸/u });
      await next.click();
      await playlist.locator('li[aria-current="true"]').getByText("project-icon.png", { exact: true }).waitFor({ state: "visible" });
      await movieLayer.waitFor({ state: "detached" });
      expect(await custom.getAttribute("aria-checked")).toBe("false");
      const rotated = await main.locator(".app").evaluate(async element => {
        const url = getComputedStyle(element).getPropertyValue("--app-wallpaper-image").trim().match(/joko-wallpaper:\/\/image\/[a-f0-9]{64}\.webp/u)?.[0];
        if (!url) throw new Error("Missing active playlist image.");
        const image = new Image();
        image.src = url;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      });
      expect(rotated).toEqual([png.readUInt32BE(16), png.readUInt32BE(20)]);
      await next.click();
      await movieLayer.waitFor({ state: "attached" });
      expect(await movieLayer.getAttribute("src")).toBe(savedMovie);
      await playlist.locator('li[aria-current="true"] button').click();
      await movieLayer.waitFor({ state: "detached" });
      await playlist.getByRole("button", { name: /Stop and restore|停止轮播/u }).click();
      await movieLayer.waitFor({ state: "attached" });
      expect(await movieLayer.getAttribute("src")).toBe(savedMovie);
      expect(await custom.getAttribute("aria-checked")).toBe("true");
      await playlist.locator("li button").click();
      await playlist.locator("li").waitFor({ state: "detached" });
    } finally {
      await multiple.evaluate(restore => restore());
      await multiple.dispose();
    }
    await wallpaper.getByRole("button", { name: /^(?:Remove video|移除视频)$/u }).click();
    await movieLayer.waitFor({ state: "detached" });
    await choose.waitFor({ state: "visible" });
    expect(await none.getAttribute("aria-checked")).toBe("true");
    await main.emulateMedia({ reducedMotion: "no-preference" });
    await wallpaper.getByRole("radio", { name: /^(?:Aurora|极光)$/u }).click();
    const preset = main.locator('.app[data-wallpaper-preset="aurora"]');
    const animation = () => preset.evaluate(element => getComputedStyle(element, "::before").animationName);
    expect(await preset.evaluate(element => getComputedStyle(element, "::before").backgroundImage)).toContain("radial-gradient");
    expect(await animation()).toBe("none");
    const animate = wallpaper.getByRole("checkbox", { name: /Animate this wallpaper|播放壁纸动效/u });
    await animate.check();
    await waitFor(animation, name => name === "wallpaper-drift", "the animated built-in wallpaper");
    await main.emulateMedia({ reducedMotion: "reduce" });
    await waitFor(animation, name => name === "none", "the static version of the same wallpaper");
    await animate.uncheck();
    await none.click();
    await preset.waitFor({ state: "detached" });
    // The renderer previews both edits immediately. Wait for the native revision
    // before starting a separate, revision-checked write through the preload.
    await waitFor(() => wallpaper.getAttribute("aria-busy"), value => value === "false", "the static wallpaper and removal receipts");
    expect(await wallpaper.getByRole("alert").count()).toBe(0);
    expect(await none.getAttribute("aria-checked")).toBe("true");
  } finally {
    await videoPicker.evaluate(restore => restore());
    await videoPicker.dispose();
    await main.emulateMedia({ reducedMotion: null });
  }

  // Send the recorded clip and screenshot through the isolated preload, not a file picker.
  const media = await main.evaluate(async ({ movie, png }) => {
    type Settings = { revision: number; mode: string; motion?: string; customImage: { video?: boolean } | null;
      plugin?: { source: string; posterId?: string } };
    const api = (window as unknown as { jokoDesktop: { wallpaper: {
      get(): Promise<Settings>;
      set(input: { expectedRevision: number; mode?: string;
        pluginMedia: { source: string; bytes: Uint8Array; poster: Uint8Array } | null }): Promise<Settings>;
    } } }).jokoDesktop.wallpaper;
    const source = "e".repeat(64);
    const before = await api.get();
    if (before.mode !== "none" || before.motion === "dynamic" || before.plugin || before.customImage !== null) {
      throw new Error("The native desktop did not confirm wallpaper removal before the plugin request.");
    }
    const saved = await api.set({ expectedRevision: before.revision, mode: "custom",
      pluginMedia: { source, bytes: Uint8Array.from(movie), poster: Uint8Array.from(png) } });
    const still = new Image();
    still.src = `joko-wallpaper://image/${saved.plugin?.posterId}.webp`;
    await still.decode();
    const removed = await api.set({ expectedRevision: saved.revision, pluginMedia: null });
    return { source: saved.plugin?.source, video: saved.customImage?.video, size: [still.naturalWidth, still.naturalHeight],
      mode: removed.mode, image: removed.customImage, released: !removed.plugin, revisions: removed.revision - before.revision };
  }, { movie, png: [...png] });
  expect(media).toEqual({ source: "e".repeat(64), video: true, size: [png.readUInt32BE(16), png.readUInt32BE(20)],
    mode: "none", image: null, released: true, revisions: 2 });

  const pluginVisibility = (command: { visible?: boolean; windowControls?: boolean }) =>
    main.evaluate(cmd => (window as unknown as {
      jokoDesktop: { window: { pluginVisibility(input: typeof cmd): Promise<boolean> } }
    }).jokoDesktop.window.pluginVisibility(cmd), command);
  const nativeVisibility = () =>
    application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.isVisible(), frame.id);
  expect(await pluginVisibility({})).toBe(true);
  try {
    expect(await pluginVisibility({ visible: false, windowControls: false })).toBe(false);
    expect(await nativeVisibility()).toBe(false);
  } finally {
    expect(await pluginVisibility({ visible: true, windowControls: true })).toBe(true);
  }
  expect(await nativeVisibility()).toBe(true);
});

windowsPackagedIt("restores the saved dark backing and maximization when the Windows application starts cold", { timeout: 180_000 }, async () => {
  const first = await launchSettingsDesktop();
  const main = await first.application.firstWindow({ timeout: 60_000 });
  const chooseTheme = async (theme: "light" | "dark") => {
    const label = theme === "light" ? /^(?:Theme: Light|主题: 浅色)$/u : /^(?:Theme: Dark|主题: 深色)$/u;
    await main.getByRole("button", { name: label }).click({ timeout: 30_000 });
    try {
      await waitFor(() => readFile(join(first.profilePath, "window-appearance.txt"), "utf8").catch(() => ""),
        value => value.trim() === theme, `the saved ${theme} Desktop theme mirror`);
    } catch (error) {
      const renderer = await main.evaluate(() => {
        const toggle = document.querySelector<HTMLButtonElement>(".connection-theme-toggle");
        return { mode: document.documentElement.dataset.theme, label: toggle?.getAttribute("aria-label"), disabled: toggle?.disabled };
      }).catch(() => undefined);
      console.error("Packaged settings: theme selection not mirrored.", JSON.stringify({ requested: theme, renderer }));
      throw error;
    }
  };
  await chooseTheme("light");
  await chooseTheme("dark");
  const mainWindow = await first.application.browserWindow(main);
  await mainWindow.evaluate(window => { window.maximize(); });
  await waitFor(() => mainWindow.evaluate(window => window.isMaximized()), Boolean, "the original Windows maximization");
  const missingDisplayX = await first.application.evaluate(({ screen }) =>
    Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)) + 1_000);
  await closeDesktop();
  const statePath = join(first.profilePath, "window-state.json");
  const saved = JSON.parse(await readFile(statePath, "utf8")) as {
    readonly x: number; readonly y: number; readonly width: number; readonly height: number;
    readonly displayBounds: { readonly width: number; readonly height: number };
    readonly isMaximized: boolean; readonly isFullScreen: boolean;
  };
  expect(saved).toMatchObject({ isMaximized: true, isFullScreen: false });
  expect(saved.width).toBeGreaterThan(0);
  expect(saved.height).toBeGreaterThan(0);
  const unavailableDisplay = { ...saved.displayBounds, x: missingDisplayX, y: 0 };
  await writeFile(statePath, JSON.stringify({ ...saved, x: missingDisplayX, y: 0, displayBounds: unavailableDisplay }));
  const reopened = await launchSettingsDesktop(first.profilePath);
  const receipt = await waitFor(async () => {
    try { return JSON.parse(await readFile(reopened.startupReceipt, "utf8")) as { readonly backgroundColor?: string }; }
    catch { return undefined; }
  }, value => value?.backgroundColor !== undefined, "the cold Windows window creation receipt");
  expect(receipt?.backgroundColor?.toLowerCase()).toBe("#0d0d0d");
  const page = await reopened.application.firstWindow({ timeout: 60_000 });
  const reopenedWindow = await reopened.application.browserWindow(page);
  const placement = await waitFor(() => reopenedWindow.evaluate(window => ({
    maximized: window.isMaximized(), fullscreen: window.isFullScreen(), bounds: window.getBounds()
  })), state => state.maximized, "the original Windows window maximized on the available display");
  expect(placement.fullscreen).toBe(false);
  expect(placement.bounds.x).toBeLessThan(missingDisplayX);
  expect(await page.evaluate(() => {
    const desktopWindow = (window as Window & { jokoDesktop?: { window?: { startupTheme?: string } } }).jokoDesktop?.window;
    return { theme: document.documentElement.dataset.theme, startup: desktopWindow?.startupTheme };
  })).toEqual({ theme: "dark", startup: "dark" });

  const nativeWindowId = await reopenedWindow.evaluate(window => window.id);
  if (desktopIdentity === undefined) throw new Error("The reopened Windows process has no ownership evidence.");
  await restoreNativeWindowDuringDisplayChange(reopened.application, nativeWindowId, desktopIdentity.pid);
  const recovery = () => reopenedWindow.evaluate(window => ({
    maximized: window.isMaximized(),
    events: (window as typeof window & { displayRecoveryEvents?: readonly string[] }).displayRecoveryEvents ?? []
  }));
  try {
    await waitFor(recovery, value => value.maximized && value.events.join(",") === "display-change,unmaximize,maximize",
      "same Windows window maximized after display metrics change");
  } catch (error) {
    console.error("Packaged settings: Windows display recovery events.", JSON.stringify(await recovery().catch(() => undefined)));
    throw error;
  }

  const restore = page.getByRole("button", { name: /^(?:Maximize or restore|最大化或还原)$/u });
  await restore.waitFor({ state: "visible" });
  await reopened.application.evaluate(({ screen }) => { screen.emit("display-metrics-changed", {}, screen.getPrimaryDisplay(), ["bounds"]); });
  await restore.click({ timeout: 2_000 });
  await waitFor(() => reopenedWindow.evaluate(window => window.isMaximized()), maximized => !maximized, "user restored the Windows window");
  const stayedRestored = await reopenedWindow.evaluate(async window => {
    await new Promise(resolve => setTimeout(resolve, 700));
    return !window.isMaximized();
  });
  expect(stayedRestored).toBe(true);
});

async function restoreNativeWindowDuringDisplayChange(application: ElectronApplication, windowId: number, expectedPid: number): Promise<void> {
  const owner = await application.evaluate(({ BrowserWindow }, id) => {
    const window = BrowserWindow.fromId(id);
    if (window === null || !window.isVisible() || !window.isMaximized()) throw new Error("The original Windows window is unavailable.");
    const handle = window.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE().toString();
    return { hwnd, pid: process.pid };
  }, windowId);
  if (owner.pid !== expectedPid || !/^[1-9][0-9]*$/u.test(owner.hwnd)) throw new Error("The Windows window owner changed.");
  // Electron's unmaximize issues SC_RESTORE, which is the user-intent signal
  // this regression needs to distinguish from a display-induced state change.
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class JokoDisplayTestWindow {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int show);
}
'@
$nativeWindow = [IntPtr]::new([int64]$env:JOKO_E2E_WINDOW_HANDLE)
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
if ([Console]::ReadLine() -ne 'restore') { throw 'Expected the owned display transition.' }
[uint32]$windowOwner = 0
if ([JokoDisplayTestWindow]::GetWindowThreadProcessId($nativeWindow, [ref]$windowOwner) -eq 0 -or
    $windowOwner -ne [uint32]$env:JOKO_E2E_WINDOW_OWNER -or -not [JokoDisplayTestWindow]::IsZoomed($nativeWindow)) {
  throw 'The maximized window no longer belongs to the original Desktop.'
}
if (-not [JokoDisplayTestWindow]::ShowWindowAsync($nativeWindow, 9)) { throw 'The native restore request was rejected.' }
`;
  let finish!: (result: { readonly error: Error | null; readonly diagnostic: string }) => void;
  const exited = new Promise<{ readonly error: Error | null; readonly diagnostic: string }>(resolve => { finish = resolve; });
  const helper = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 15_000,
    env: { ...process.env, JOKO_E2E_WINDOW_HANDLE: owner.hwnd, JOKO_E2E_WINDOW_OWNER: String(owner.pid) }
  }, (error, _stdout, stderr) => finish({ error, diagnostic: stderr.trim() }));
  if (helper.stdout === null || helper.stdin === null) {
    helper.kill();
    throw new Error("The Windows restore fixture has no standard streams.");
  }
  const lines = createInterface({ input: helper.stdout });
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => lines.once("line", line => {
        if (line === "ready") resolve();
        else reject(new Error("Unexpected Windows restore readiness receipt."));
      })),
      exited.then(result => { throw new Error(result.diagnostic || "Windows restore exited before readiness.", { cause: result.error }); })
    ]);
    await application.evaluate(({ BrowserWindow, screen }, id) => {
      const window = BrowserWindow.fromId(id);
      if (window === null || !window.isVisible() || !window.isMaximized()) throw new Error("The original Windows window changed.");
      const events: string[] = ["display-change"];
      (window as typeof window & { displayRecoveryEvents: string[] }).displayRecoveryEvents = events;
      window.once("unmaximize", () => events.push("unmaximize"));
      window.once("maximize", () => events.push("maximize"));
      screen.emit("display-metrics-changed", {}, screen.getPrimaryDisplay(), ["scaleFactor"]);
    }, windowId);
    helper.stdin.on("error", () => undefined);
    helper.stdin.end("restore\n");
    const result = await exited;
    if (result.error !== null) throw new Error(result.diagnostic || "Windows native restore failed.", { cause: result.error });
  } finally {
    lines.close();
    if (helper.exitCode === null && helper.signalCode === null) helper.kill();
  }
}

packagedIt("recovers a reviewed branch switch after a cold Desktop launch and undoes it on the original project", {
  timeout: 180_000
}, async () => {
  const host = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE], initialWorkspaceKind: "project" });
  fixture = host;
  const root = host.workspaceDirectory, targetId = host.targetId();
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "desktop@example.test"]);
  await git(root, ["config", "user.name", "Desktop owner"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "original project"]);
  await git(root, ["branch", "desktop-topic"]);
  const draft = join(root, "unpublished.txt");
  await writeFile(draft, "preserve this Desktop draft\n");
  const owner = (await host.pair("Desktop checkout observer")).clients.worktree;
  const probe = () => owner.probeTargetWorktree({ targetId });
  const original = await probe();
  expect(original).toMatchObject({ currentBranch: "main", eligibility: WorktreeEligibility.ELIGIBLE });
  const folder = process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, "joko-packaged-evidence", "project-checkout");
  if (folder) await mkdir(folder, { recursive: true });
  const observe = (page: Page) => {
    const calls: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/ApplyTargetBranchCheckout")) calls.push(request.method());
    });
    return calls;
  };
  const branchLabel = (page: Page) => page.locator(".new-task-worktree-capsule__branch");
  const first = await launchSettingsDesktop();
  const page = await first.application.firstWindow({ timeout: 60_000 });
  await pairSettingsDesktop(page, host);
  await selectEnglish(page);
  const initialCalls = observe(page);
  const isolation = await newTaskIsolation(page, targetId);
  if (await isolation.isChecked()) await isolation.click();
  await page.locator('[data-worktree-mode="main"]').waitFor();
  await page.locator(".new-task-branch-popover__item").filter({ hasText: "desktop-topic" }).click();
  const review = page.getByRole("alertdialog", { name: "Uncommitted changes in main workspace" });
  await review.getByText(/unpublished\.txt/u).waitFor();
  expect(await probe()).toMatchObject({ currentBranch: "main", headCommit: original.headCommit });
  expect(initialCalls).toEqual([]);
  if (folder) await page.screenshot({ path: join(folder, "review.png") });
  await review.getByRole("button", { name: "Stash & switch", exact: true }).click();
  await selected(branchLabel(page), "desktop-topic");
  await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
  expect(await probe()).toMatchObject({ currentBranch: "desktop-topic", headCommit: original.headCommit });
  await expect(readFile(draft)).rejects.toMatchObject({ code: "ENOENT" });
  expect(initialCalls).toEqual(["POST"]);
  await closeDesktop(false, "quit");

  const next = await launchSettingsDesktop(first.profilePath);
  const reopened = await next.application.firstWindow({ timeout: 60_000 });
  const resumedCalls = observe(reopened);
  await connectSavedDesktop(reopened);
  const mode = await newTaskIsolation(reopened, targetId);
  expect(await mode.isChecked()).toBe(false);
  await selected(branchLabel(reopened), "desktop-topic");
  const receipt = reopened.locator(".new-task-branch-popover__undo").filter({ hasText: "Switched from main" });
  const undo = receipt.getByRole("button", { name: "Undo", exact: true });
  await undo.waitFor();
  expect(resumedCalls).toEqual([]);
  if (folder) await reopened.screenshot({ path: join(folder, "recovered.png") });
  await undo.click();
  await selected(branchLabel(reopened), "main");
  expect(await probe()).toMatchObject({ currentBranch: "main", headCommit: original.headCommit });
  expect(await readFile(draft, "utf8")).toBe("preserve this Desktop draft\n");
  expect(resumedCalls).toEqual(["POST"]);
  await reopened.keyboard.press("Escape");
  await git(root, ["switch", "-c", "external"]);
  await reopened.locator(".new-task-worktree-capsule__trigger").click();
  await selected(branchLabel(reopened), "external");
  await selected(reopened.locator(".new-task-branch-popover__item.is-selected strong"), "external");
  expect(await reopened.locator(".new-task-branch-popover__undo button").count()).toBe(0);
  expect(resumedCalls).toEqual(["POST"]);
  expect(host.application.store.listSessions({ targetId })).toHaveLength(0);
  if (folder) await reopened.screenshot({ path: join(folder, "external.png") });
});

windowsPackagedIt("converges conversation settings across real application windows and consumes fresh creation preferences", {
  timeout: 240_000
}, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [
    ...PI_LIKE_PROFILE.capabilities,
    { key: capabilityNames.workspaceFiles, supported: true as const }
  ] };
  fixture = await OrchestratorE2eFixture.start({ profiles: [profile], createAdapter: input => new PromptRecordingFakeAdapter(input) });
  const activeFixture = fixture;
  const projectDirectory = join(activeFixture.rootDirectory, "settings-project");
  await mkdir(projectDirectory);
  await writeFile(join(projectDirectory, "README.md"), "# Settings worktree fixture\n");
  await git(projectDirectory, ["init"]);
  await git(projectDirectory, ["config", "user.email", "e2e@joko.invalid"]);
  await git(projectDirectory, ["config", "user.name", "Joko E2E"]);
  await git(projectDirectory, ["add", "README.md"]);
  await git(projectDirectory, ["commit", "-m", "fixture baseline"]);
  const manager = await activeFixture.pair("Settings Desktop manager");
  const project = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
    payload: { case: "createTarget", value: create(CreateTargetMutationSchema, {
      backendId: PI_LIKE_PROFILE.id, displayName: "Settings project",
      workspace: create(TargetWorkspaceInputSchema, {
        kind: WorkspaceKind.USER_PROJECT, serverPath: projectDirectory, createIfMissing: false
      })
    }) }
  }));
  if (project.result?.payload.case !== "target") throw new Error("Settings project creation returned no Target.");
  const { targetId, workspaceId, version } = project.result.payload.value;
  // CreateTarget registers an untrusted folder. Exercise the Owner's explicit
  // grant before reading the computer default or exposing an isolated root.
  expect(activeFixture.application.store.getTarget(targetId).descriptor.trusted).toBe(false);
  expect((await manager.clients.worktree.probeTargetWorktree({ targetId })).checkoutDefault).toBeUndefined();
  const trust = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
    preconditions: [{ entity: { kind: EntityKind.TARGET, id: targetId }, expectedRevision: version!.revision! }],
    payload: { case: "setWorkspaceTrust", value: create(SetWorkspaceTrustMutationSchema, { workspaceId, trusted: true }) }
  }));
  expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
  expect(activeFixture.application.store.getTarget(targetId).descriptor.trusted).toBe(true);
  const projectProbe = await manager.clients.worktree.probeTargetWorktree({ targetId });
  expect(projectProbe).toMatchObject({ targetId, eligibility: WorktreeEligibility.ELIGIBLE,
    checkoutDefault: { mode: NewTaskCheckoutMode.ON_DEMAND, atRepositoryRoot: true, sequence: 0n } });
  const chosen = await manager.clients.worktree.setNewTaskCheckoutDefault({
    targetId, expectedRevision: projectProbe.checkoutDefault!.revision, mode: NewTaskCheckoutMode.MAIN
  });
  expect(chosen.checkoutDefault).toMatchObject({ mode: NewTaskCheckoutMode.MAIN, targetId });
  const sessionIds: string[] = [];
  for (const displayName of ["Settings window A", "Settings window B"]) {
    sessionIds.push(sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId, displayName }))));
  }
  console.info("Packaged settings: fixture and both tasks ready.");
  const { application, profilePath } = await launchSettingsDesktop();
  const main = await application.firstWindow({ timeout: 60_000 });
  const pageErrors: string[] = [];
  const observe = (page: Page): void => {
    page.setDefaultTimeout(30_000);
    const requests: string[] = [];
    workspaceRequests.set(page, requests);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (path.includes("TargetService") || path.includes("WorktreeService")) requests.push(path + ":" + response.status());
    });
  };
  observe(main);
  await main.locator(".connection-screen").waitFor({ state: "visible", timeout: 30_000 });
  console.info("Packaged settings: connection page visible.");
  let profileTimer: ReturnType<typeof setTimeout> | undefined;
  const userDataPath = await Promise.race([
    application.evaluate(({ app }) => app.getPath("userData")),
    new Promise<never>((_resolveProfile, rejectProfile) => {
      profileTimer = setTimeout(() => rejectProfile(new Error("Settings Desktop main-process profile query timed out.")), 30_000);
    })
  ]).finally(() => { if (profileTimer !== undefined) clearTimeout(profileTimer); });
  const profileRelative = relative(profilePath, userDataPath);
  if (profileRelative.startsWith("..") || isAbsolute(profileRelative)) {
    throw new Error("Settings Desktop did not use its isolated profile.");
  }
  console.info("Packaged settings: isolated profile confirmed.");
  await pairSettingsDesktop(main, activeFixture);
  console.info("Packaged settings: authenticated application visible.");
  await selectEnglish(main);
  console.info("Packaged settings: formal connection ready.");

  const [firstTask, secondTask] = sessionIds as [string, string];
  const nextTask = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId, displayName: "Settings window C" })));
  const showTask = (id: string) => main.locator(`.timeline[data-timeline-session-id="${id}"]`).waitFor({ state: "visible", timeout: 30_000 });
  const openTask = async (id: string) => {
    await main.evaluate(value => { location.hash = "/tasks/" + encodeURIComponent(value); }, id);
    await showTask(id);
  };
  const back = main.getByRole("button", { name: "Previous visited task", exact: true });
  const forward = main.getByRole("button", { name: "Next visited task", exact: true });
  await openTask(firstTask);
  await main.evaluate(() => { location.hash = "/schedules"; });
  await main.locator(".scheduler-page").waitFor({ state: "visible" });
  await openTask(secondTask);
  await back.click();
  await showTask(firstTask);
  await forward.focus();
  await main.keyboard.press("Control+BracketRight");
  await showTask(secondTask);
  await back.click();
  await showTask(firstTask);
  await openTask(nextTask);
  await expect.poll(() => forward.isEnabled()).toBe(false);

  await main.evaluate(() => { location.hash = "/settings/shortcuts"; });
  const editBack = main.getByRole("button", { name: "Edit shortcut for Previous visited task", exact: true });
  await editBack.click();
  await expect.poll(async () => {
    if (await editBack.isVisible()) return true;
    await main.keyboard.press("Alt+J");
    return false;
  }).toBe(true);
  await back.focus();
  await main.keyboard.press("Alt+J");
  await showTask(nextTask);
  await back.focus();
  await main.keyboard.press("Alt+J");
  await showTask(firstTask);

  await main.evaluate(() => { location.hash = "/settings/appearance"; });
  await main.getByRole("radiogroup", { name: "Theme", exact: true }).getByRole("radio", { name: "Light", exact: true }).click();
  await waitFor(() => readFile(join(profilePath, "window-appearance.txt"), "utf8").catch(() => ""),
    value => value.trim() === "light", "the saved light appearance before creating task windows");
  await main.context().addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.body === null && document.documentElement?.dataset.theme === "light") {
        (window as Window & { jokoObservedThemeBeforeBody?: string }).jokoObservedThemeBeforeBody = "light";
        observer.disconnect();
      }
    });
    observer.observe(document, { attributes: true, attributeFilter: ["data-theme"], subtree: true });
  });

  const taskPages: Page[] = [];
  for (const sessionId of sessionIds) {
    await main.evaluate((id) => { location.hash = "/tasks/" + encodeURIComponent(id); }, sessionId);
    await main.locator('.timeline[data-timeline-session-id="' + sessionId + '"]')
      .waitFor({ state: "visible", timeout: 30_000 });
    await main.locator('.sidebar [data-session-id="' + sessionId + '"]').first().click({ button: "right" });
    // Electron opens a separate window over IPC. Its mounted Task is the readiness check below.
    const [page] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      main.getByRole("menuitem", { name: "Open in new window", exact: true }).click({ noWaitAfter: true })
    ]);
    observe(page);
    await page.locator('.timeline[data-timeline-session-id="' + sessionId + '"]')
      .waitFor({ state: "visible", timeout: 30_000 });
    const nativeColor = await (await application.browserWindow(page)).evaluate(window => window.getBackgroundColor());
    expect(nativeColor.toLowerCase()).toBe("#f2f2f2");
    expect(await page.evaluate(() => (window as Window & { jokoObservedThemeBeforeBody?: string }).jokoObservedThemeBeforeBody)).toBe("light");
    taskPages.push(page);
  }
  const [first, second] = taskPages;
  if (first === undefined || second === undefined) throw new Error("Settings Desktop did not open both Task windows.");
  const secondWindowOwner = () => second.evaluate(() => {
    const bridge = (window as Window & { jokoDesktop?: { sessionWindows?: {
      getOwner(): Promise<{ profileId: string; sessionId: string; draftSlot: number }> } } }).jokoDesktop?.sessionWindows;
    if (!bridge) throw new Error("The packaged task window has no native owner bridge.");
    return bridge.getOwner();
  });
  const originalOwner = await secondWindowOwner();
  expect(originalOwner.sessionId).toBe(new URL(second.url()).searchParams.get("bootSession"));
  expect(new Set(await Promise.all([main, first, second].map(async (page) =>
    (await application.browserWindow(page)).evaluate((window) => window.id)))).size).toBe(3);
  const origins = await Promise.all([main, first, second].map((page) => page.evaluate(() => location.origin)));
  expect(new Set(origins).size).toBe(1);
  console.info("Packaged settings: three application windows ready.");

  // Mounted consumers receive real BroadcastChannel invalidations after IndexedDB commits.
  for (const page of [main, first, second]) await settings(page, "general");
  await main.getByRole("combobox", { name: "Send shortcut", exact: true }).click();
  await main.getByRole("option", { name: "Smart", exact: true }).click();
  for (const page of [main, first, second]) await selected(page.getByRole("combobox", { name: "Send shortcut", exact: true }), "Smart");
  await main.getByRole("combobox", { name: "Send shortcut", exact: true }).click();
  await main.getByRole("option", { name: "Ctrl/Command+Enter sends", exact: true }).click();
  for (const page of [main, first, second]) await selected(page.getByRole("combobox", { name: "Send shortcut", exact: true }), "Ctrl/Command+Enter sends");
  for (const page of [main, first, second]) await settings(page, "personalization");
  await main.getByLabel("Custom instructions", { exact: true }).fill(instructions);
  await main.locator('[aria-labelledby="personalization-prompt-heading"]')
    .getByRole("button", { name: "Save", exact: true }).click();
  await main.getByLabel(streaming, { exact: true }).uncheck();
  await main.getByLabel(navigation, { exact: true }).uncheck();
  await main.getByRole("radiogroup", { name: webLinks, exact: true })
    .getByRole("radio", { name: "Sidebar Browser", exact: true }).click();
  await main.getByRole("radiogroup", { name: localLinks, exact: true })
    .getByRole("radio", { name: "External Browser", exact: true }).click();
  for (const page of [main, first, second]) await personalized(page, instructions, false, false, "Sidebar Browser", "External Browser");
  console.info("Packaged settings: mounted preference consumers converged.");
  await first.getByLabel("Custom instructions", { exact: true }).fill(revisedInstructions);
  await first.locator('[aria-labelledby="personalization-prompt-heading"]')
    .getByRole("button", { name: "Save", exact: true }).click();
  for (const page of [main, first, second]) await value(page.getByLabel("Custom instructions", { exact: true }), revisedInstructions);

  // The seventh field reaches an already mounted creation page, then the actual service.
  const mainIsolation = await newTaskIsolation(main, targetId);
  const secondIsolation = await newTaskIsolation(second, targetId);
  for (const isolation of [mainIsolation, secondIsolation]) await checked(isolation, false);
  // Both blank forms must follow the other Owner's committed default without
  // navigating or touching either local project preference.
  const immediate = await manager.clients.worktree.setNewTaskCheckoutDefault({
    targetId, expectedRevision: chosen.checkoutDefault!.revision, mode: NewTaskCheckoutMode.IMMEDIATE
  });
  expect(immediate.checkoutDefault).toMatchObject({ mode: NewTaskCheckoutMode.IMMEDIATE, targetId });
  for (const isolation of [mainIsolation, secondIsolation]) await checked(isolation, true);
  const restored = await manager.clients.worktree.setNewTaskCheckoutDefault({
    targetId, expectedRevision: immediate.checkoutDefault!.revision, mode: NewTaskCheckoutMode.MAIN
  });
  expect(restored.checkoutDefault).toMatchObject({ mode: NewTaskCheckoutMode.MAIN, targetId });
  expect(restored.checkoutDefault!.sequence).toBeGreaterThan(immediate.checkoutDefault!.sequence);
  for (const isolation of [mainIsolation, secondIsolation]) await checked(isolation, false);
  console.info("Packaged settings: both open forms followed the other Owner's checkout changes.");
  await mainIsolation.check();
  for (const isolation of [mainIsolation, secondIsolation]) await checked(isolation, true);
  await second.keyboard.press("Escape");
  const store = activeFixture.application.store;
  const existing = new Set(store.listSessions().map(row => row.descriptor.id));
  expect(existing).toEqual(new Set([...sessionIds, nextTask]));
  const freshSessions = () => store.listSessions().filter(row => !existing.has(row.descriptor.id));
  const prompt = "Create from the other window with its confirmed preferences.";
  await second.locator(".new-task-page [data-composer-editor='true'] .composer-rich-editor__content").fill(prompt);
  await second.getByRole("button", { name: "Send", exact: true }).click();
  try {
    await waitFor(async () => activeFixture.adapter().sendCalls, (calls) => calls.length === 1,
      "packaged fresh creation dispatched", 30_000);
  } catch (cause) {
    const created = freshSessions();
    const attempts = created.map(({ descriptor }) => ({
      sessionId: descriptor.id, worktree: descriptor.worktree?.state,
      queue: store.listQueueItems({ sessionId: descriptor.id }).map(item => ({ state: item.state, disposition: item.disposition, error: item.error?.code }))
    }));
    const controls = await second.locator('[role="alert"],.new-task-warning,.error-banner').allTextContents();
    throw new Error(`Packaged fresh task did not dispatch. ${JSON.stringify({ attempts, controls, pageErrors, requests: workspaceRequests.get(second) })}`, { cause });
  }
  const sent = activeFixture.adapter().sendCalls[0];
  expect(sent?.text).toBe(prompt);
  const createdSessions = freshSessions();
  expect(createdSessions).toHaveLength(1);
  const [created] = createdSessions;
  if (created === undefined) throw new Error("Packaged fresh creation did not persist its Session.");
  expect(created.descriptor.appendSystemPrompt).toBe(revisedInstructions);
  expect(created.descriptor.worktree?.state).toBe("active");
  expect(created.descriptor.worktree?.path).not.toBe(projectDirectory);
  await second.locator('.timeline[data-timeline-session-id="' + created.descriptor.id + '"]')
    .waitFor({ state: "visible", timeout: 30_000 });
  expect(await secondWindowOwner()).toEqual(originalOwner);
  expect(created.descriptor.id).not.toBe(originalOwner.sessionId);
  expect(activeFixture.application.store.listQueueItems({ sessionId: created.descriptor.id })).toHaveLength(1);
  console.info("Packaged settings: fresh task consumed the instruction and real worktree.");

  const checkout = activeFixture.application.store.findSessionWorktree(created.descriptor.id);
  if (!checkout?.path || checkout.state !== "active" || checkout.path !== created.descriptor.worktree?.path
    || await realpath(checkout.path) === await realpath(projectDirectory)) throw new Error("Missing independent task checkout.");
  const registered = await waitFor(async () => {
    const { snapshot } = await manager.clients.event.getSnapshot({ scope: { kind: { case: "session", value: { sessionId: created.descriptor.id } } } });
    return snapshot?.workspaces.find(candidate => candidate.workspaceId === checkout.workspaceId);
  }, value => value !== undefined, "the fresh task's original checkout to appear in the Owner snapshot");
  expect(registered).toMatchObject({ trusted: true, targetId, serverPathDisplay: checkout.path });
  expect(registered?.workspaceId).not.toBe(workspaceId);
  const name = "same-name.txt";
  await writeFile(join(projectDirectory, name), "Registered project bytes\n", { flag: "wx" });
  await writeFile(join(projectDirectory, "main-only.txt"), "Project only\n", { flag: "wx" });
  await writeFile(join(checkout.path, name), "Desktop task checkout bytes\n", { flag: "wx" });
  await writeFile(join(checkout.path, "checkout-only.txt"), "Checkout only\n", { flag: "wx" });
  await second.evaluate(id => { location.hash = "/files/" + encodeURIComponent(id); }, created.descriptor.id);
  const fileDocument = second.locator(".workspace-files-route__document");
  try {
    await fileDocument.waitFor({ timeout: 30_000 });
  } catch (cause) {
    const route = new URL(second.url()).hash;
    const owner = await secondWindowOwner();
    const alerts = await second.locator('[role="alert"],.error-banner').allTextContents();
    throw new Error("Packaged task Files did not mount. " + JSON.stringify({
      route, owner, taskId: created.descriptor.id, workspaceId: registered?.workspaceId,
      requests: workspaceRequests.get(second), pageErrors, alerts
    }), { cause });
  }
  const tree = (path: string) => second.locator(`[data-workspace-tree-row][data-relative-path="${path}"]`);
  const fileNavigation = second.getByRole("button", { name: "Open navigation", exact: true });
  if (await fileNavigation.isVisible()) await fileNavigation.click();
  await tree("checkout-only.txt").waitFor();
  expect(await tree("main-only.txt").count()).toBe(0);
  await tree(name).click();
  await fileDocument.getByText("Desktop task checkout bytes", { exact: true }).waitFor();
  expect(await fileDocument.textContent()).not.toContain("Registered project bytes");
  expect(await secondWindowOwner()).toEqual(originalOwner);
  expect(activeFixture.application.store.findSessionWorktree(created.descriptor.id)).toMatchObject({ state: "active", path: checkout.path });
  expect(await readFile(join(projectDirectory, name), "utf8")).toBe("Registered project bytes\n");
  if (process.env.RUNNER_TEMP) {
    const folder = join(process.env.RUNNER_TEMP, "joko-packaged-evidence", "project-checkout");
    await mkdir(folder, { recursive: true });
    await second.screenshot({ path: join(folder, "task-files.png") });
  }
  console.info("Packaged Files read the isolated task copy in the original window.");

  await settings(main, "personalization");
  await reloadPairedDesktop(main);
  await settings(main, "personalization");
  await personalized(main, revisedInstructions, false, false, "Sidebar Browser", "External Browser");
  expect(activeFixture.adapter().sendCalls).toHaveLength(1);

  // Reverse commits and default restores remove overrides rather than a stale whole-record write.
  for (const page of [main, first, second]) await settings(page, "general");
  const shortcutRow = first.getByLabel("Send shortcut", { exact: true }).locator("xpath=ancestor::div[contains(@class,'setting-row')][1]");
  await shortcutRow.getByRole("button", { name: "Restore default", exact: true }).click();
  for (const page of [main, first, second]) await selected(page.getByRole("combobox", { name: "Send shortcut", exact: true }), "Enter sends");
  for (const page of [main, first, second]) await settings(page, "personalization");
  for (const scope of [
    '[aria-labelledby="personalization-prompt-heading"]',
    ".personalization-stream-card",
    ".personalization-tip-row",
    ".personalization-link-row"
  ]) {
    const buttons = first.locator(scope).getByRole("button", { name: "Restore default", exact: true });
    while (await buttons.count() > 0) {
      const count = await buttons.count();
      await buttons.first().click();
      await waitFor(() => buttons.count(), (remaining) => remaining < count, "packaged default override removed", 30_000);
    }
  }
  for (const page of [main, first, second]) await personalized(page, "", true, true, "System browser", "Sidebar Browser");
  const mainRestoredIsolation = await newTaskIsolation(main, targetId);
  const secondRestoredIsolation = await newTaskIsolation(second, targetId);
  for (const isolation of [mainRestoredIsolation, secondRestoredIsolation]) await checked(isolation, true);
  await secondRestoredIsolation.uncheck();
  for (const isolation of [mainRestoredIsolation, secondRestoredIsolation]) await checked(isolation, false);
  const { persisted, ownerPin } = await main.evaluate(async profileId => {
    const opened = indexedDB.open("joko-ui");
    const database = await new Promise<IDBDatabase>((resolveDatabase, reject) => {
      opened.onsuccess = () => resolveDatabase(opened.result);
      opened.onerror = () => reject(opened.error);
    });
    try {
      const read = (store: string, key: string) => new Promise<Record<string, unknown>>((resolveValue, reject) => {
        const request = database.transaction(store, "readonly").objectStore(store).get(key);
        request.onsuccess = () => resolveValue(request.result as Record<string, unknown>);
        request.onerror = () => reject(request.error);
      });
      const [persisted, owner] = await Promise.all([read("preferences", "ui"), read("profiles", profileId)]);
      if (owner?.id !== profileId) throw new Error("Missing Desktop profile for the original task window.");
      const ownerPin = JSON.stringify({ id: owner.id, deviceId: owner.deviceId, serverId: owner.serverId, origin: owner.origin,
        transportKind: owner.transportKind ?? "https", endpointPublicKey: owner.endpointPublicKey, entryId: owner.entryId });
      return { persisted, ownerPin };
    } finally { database.close(); }
  }, originalOwner.profileId);
  for (const key of ["composerSendShortcut", "messageNavRailEnabled", "streamFadeEnabled",
    "webLinkOpenPreference", "localLinkOpenPreference", "checkoutDefault"]) {
    expect(persisted).not.toHaveProperty(key);
  }
  expect(persisted["personalizationPrompts"]).toBeUndefined();
  const directory = projectProbe.repositoryRootDisplay.replace(/\\/gu, "/").replace(/^[A-Z]:/u, drive => drive.toLowerCase());
  const projectKey = createHash("sha256").update(JSON.stringify([ownerPin, directory])).digest("hex");
  expect(persisted["worktreeModeByProject"]).toEqual({ [projectKey]: "main" });
  expect((await manager.clients.worktree.probeTargetWorktree({ targetId })).checkoutDefault).toEqual(restored.checkoutDefault);
  expect(activeFixture.adapter().sendCalls).toHaveLength(1);
  expect(pageErrors).toEqual([]);
  console.info("Packaged settings: reload and default restores verified.");

  const openedTask = sessionIds[0]!;
  const survivor = sessionIds[1]!;
  const generation = BigInt(activeFixture.application.store.getSession(openedTask).descriptor.binding.generation);
  const loadedMessage = "The other Owner will delete this already visible task.";
  const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId, sendInputMutation(openedTask, generation, loadedMessage)));
  await waitFor(() => manager.clients.run.getRun({ runId }), receipt => receipt.run?.state === RunState.SUCCEEDED, "the deletion control message to finish");
  // Use the user-facing task-window action after the independent settings windows
  // have completed their checks. Keep this exact reader mounted during both mutations.
  await first.close();
  const previousWindows = new Set(application.windows());
  await main.locator(`.sidebar [data-session-id="${openedTask}"]`).first().click({ button: "right" });
  await main.getByRole("menuitem", { name: "Open in new window", exact: true }).click({ noWaitAfter: true });
  const reader = await waitFor(async () => application.windows().find(page => !previousWindows.has(page)
    && URL.canParse(page.url()) && new URL(page.url()).searchParams.get("bootSession") === openedTask),
  page => page !== undefined, "the original task in a separate Desktop reader", 30_000);
  if (reader === undefined) throw new Error("The owned reader window did not open the selected task.");
  observe(reader);
  const loadedTimeline = reader.locator(`.timeline[data-timeline-session-id="${openedTask}"]`);
  await loadedTimeline.getByText(loadedMessage, { exact: true }).waitFor({ state: "visible" });
  const cachedTasks = () => reader.evaluate(async () => {
    const open = indexedDB.open("joko-ui");
    const database = await new Promise<IDBDatabase>((resolveDatabase, reject) => {
      open.onsuccess = () => resolveDatabase(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const request = database.transaction("machine-caches", "readonly").objectStore("machine-caches").getAll();
      return await new Promise<{ id: string; archived: boolean }[]>((resolveTasks, reject) => {
        request.onsuccess = () => resolveTasks(request.result.flatMap(cache => cache.sessions));
        request.onerror = () => reject(request.error);
      });
    } finally { database.close(); }
  });
  expect((await submit(manager.clients.operation, manager.connectionId, archiveMutation(openedTask, true))).state).toBe(OperationState.SUCCEEDED);
  await waitFor(cachedTasks, tasks => tasks.some(task => task.id === openedTask && task.archived), "the remote archive to enter the machine cache");
  // The main window can publish the shared IndexedDB cache before this reader
  // has rendered the archive. Check the original window's own task actions too.
  const readerActions = reader.locator(".session-header-menu");
  await readerActions.locator("summary").click();
  await readerActions.getByRole("menuitem", { name: "Unarchive task", exact: true }).waitFor({ state: "visible" });
  await readerActions.locator("summary").click();
  await loadedTimeline.getByText(loadedMessage, { exact: true }).waitFor({ state: "visible" });
  expect(new URL(reader.url()).searchParams.get("bootSession")).toBe(openedTask);
  expect(await loadedTimeline.getByText(loadedMessage, { exact: true }).isVisible()).toBe(true);
  expect((await submit(manager.clients.operation, manager.connectionId, deleteMutation(openedTask))).state).toBe(OperationState.SUCCEEDED);
  await loadedTimeline.waitFor({ state: "detached" });
  await waitFor(() => reader.evaluate(() => location.hash), hash => !hash.includes(openedTask), "the other Owner's task window to leave the deleted task");
  await waitFor(cachedTasks, tasks => tasks.some(task => task.id === survivor) && !tasks.some(task => task.id === openedTask),
    "the shared machine cache to remove only the deleted task");
  expect(pageErrors).toEqual([]);
  await closeDesktop();
});

windowsPackagedIt("uses the original native CONNECT host after a real file draft blocks complete exit", { timeout: 150_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [
    ...PI_LIKE_PROFILE.capabilities,
    { key: capabilityNames.workspaceFiles, supported: true as const },
    { key: capabilityNames.workspaceFilesWrite, supported: true as const }
  ] };
  const direct = await OrchestratorE2eFixture.start({ profiles: [profile] });
  fixture = direct;
  const proxy = await OrchestratorE2eFixture.start({ httpConnect: true });
  const writeReceipts: { at: number; state: "pending" | "fulfilled" | "rejected"; fileSystemErrorCode?: string }[] = [];
  const originalWrite = direct.application.workspaces.writeTextFile;
  const observeWrite = vi.spyOn(direct.application.workspaces, "writeTextFile").mockImplementation((...args) => {
    const receipt: (typeof writeReceipts)[number] = { at: Date.now(), state: "pending" };
    if (writeReceipts.length < 12) writeReceipts.push(receipt);
    const pending = originalWrite.apply(direct.application.workspaces, args);
    void pending.then(() => { receipt.state = "fulfilled"; }, (error: unknown) => {
      receipt.state = "rejected";
      if (error instanceof WorkspaceTextFileWriteError) receipt.fileSystemErrorCode = error.fileSystemErrorCode;
    });
    return pending;
  });
  try {
    const locator = proxy.httpConnectTransport;
    if (locator === undefined) throw new Error("The separate native CONNECT fixture did not start.");
    const fileName = "quit-draft.txt";
    const file = join(direct.workspaceDirectory, fileName);
    await writeFile(file, "Original text");
    const owner = await direct.pair("Draft fixture owner");
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: profile.id, targetId: direct.targetId(), displayName: "Draft fixture task" })));
    const { application } = await launchSettingsDesktop();
    const main = await application.firstWindow({ timeout: 60_000 });
    main.setDefaultTimeout(30_000);
    await pairSettingsDesktop(main, direct);
    const windowId = await (await application.browserWindow(main)).evaluate(window => window.id);
    const connect = () => main.evaluate(async address => {
      type Request = (kind: "http-connect", input: { method: "connect" | "close"; streamId: string; args?: typeof address }) => Promise<{ success: boolean }>;
      const { linkspan } = (window as unknown as { jokoDesktop: { linkspan: { request: Request } } }).jokoDesktop;
      const streamId = crypto.randomUUID().replaceAll("-", "");
      const result = await linkspan.request("http-connect", { method: "connect", streamId, args: address });
      if (result.success) await linkspan.request("http-connect", { method: "close", streamId });
      return result;
    }, { proxyOrigin: locator.proxyOrigin, authority: locator.authority });
    expect(await connect()).toMatchObject({ success: true });
    const beforeQuit = proxy.httpConnectRequests;
    expect(beforeQuit).toBe(1);

    await main.evaluate(hash => { location.hash = hash; }, `#/files/${encodeURIComponent(sessionId)}?file=${fileName}`);
    const pane = main.locator(".workspace-file-editor-pane");
    const editor = pane.locator(".cm-content");
    const saveRequests: { phase: string; at: number; status?: number }[] = [];
    const isFileWrite = (url: string): boolean => new URL(url).pathname === "/joko.v1.WorkspaceService/WriteWorkspaceTextFile";
    main.on("request", request => { if (isFileWrite(request.url()) && saveRequests.length < 12) saveRequests.push({ phase: "request", at: Date.now() }); });
    main.on("response", response => { if (isFileWrite(response.url()) && saveRequests.length < 12) saveRequests.push({ phase: "response", at: Date.now(), status: response.status() }); });
    main.on("requestfailed", request => { if (isFileWrite(request.url()) && saveRequests.length < 12) saveRequests.push({ phase: "requestfailed", at: Date.now() }); });
    await main.evaluate(() => {
      const probe = { unloads: 0, keys: [] as { key: string; ctrl: boolean; meta: boolean; target: string; prevented: boolean }[] };
      Object.assign(window, { __jokoQuitDraftProbe: probe });
      window.addEventListener("beforeunload", () => { probe.unloads += 1; }, { capture: true });
      document.addEventListener("keydown", event => {
        if (event.key.toLowerCase() !== "s" || !event.ctrlKey && !event.metaKey || probe.keys.length >= 8) return;
        const key = { key: event.key, ctrl: event.ctrlKey, meta: event.metaKey,
          target: event.target instanceof Element ? event.target.tagName : "", prevented: event.defaultPrevented };
        probe.keys.push(key);
        setTimeout(() => { key.prevented = event.defaultPrevented; }, 0);
      }, { capture: true });
    });
    await editor.click();
    await editor.press("Control+a");
    await editor.pressSequentially("Draft survived quit");
    await pane.locator(".is-dirty").waitFor({ state: "visible" });

    const unexpectedDialogs: string[] = [];
    main.on("dialog", observed => {
      // Electron owns the beforeunload decision below. A second response from
      // Playwright can reach Chromium after Electron has already resolved it.
      if (observed.type() !== "beforeunload") unexpectedDialogs.push(observed.type());
    });
    const vetoed = await application.evaluate(({ app, BrowserWindow, dialog }, id) => {
      const contents = BrowserWindow.fromId(id)?.webContents;
      if (contents === undefined) return false;
      return new Promise<boolean>(resolve => {
        let veto = false;
        const observeVeto = () => { veto = true; };
        const showMessageBox = dialog.showMessageBox;
        const finish = (result: boolean) => {
          clearTimeout(timeout);
          contents.removeListener("will-prevent-unload", observeVeto);
          dialog.showMessageBox = showMessageBox;
          resolve(result);
        };
        // Keep the real renderer veto and recovery. Dismiss only the final
        // informational dialog so the same window can save its draft.
        dialog.showMessageBox = (...args: unknown[]) => {
          if (veto && (args.at(-1) as { title?: string } | undefined)?.title === "Joko could not quit") {
            finish(true);
            return Promise.resolve({ response: 0, checkboxChecked: false });
          }
          return Reflect.apply(showMessageBox, dialog, args);
        };
        const timeout = setTimeout(() => finish(false), 20_000);
        contents.once("will-prevent-unload", observeVeto);
        try { app.quit(); } catch { finish(false); }
      });
    }, windowId);
    expect(vetoed).toBe(true);
    expect(await readFile(file, "utf8")).toBe("Original text");
    expect(await pane.getAttribute("data-dirty")).toBe("true");
    await editor.press("Control+s");
    try {
      await waitFor(() => readFile(file, "utf8"), text => text === "Draft survived quit", "the vetoed window's file save");
    } catch (cause) {
      const projection = await main.evaluate(() => {
        const pane = document.querySelector(".workspace-file-editor-pane");
        const editor = pane?.querySelector(".cm-content");
        return {
          probe: (window as unknown as { __jokoQuitDraftProbe?: unknown }).__jokoQuitDraftProbe,
          visibility: document.visibilityState, focused: document.hasFocus(), activeTag: document.activeElement?.tagName,
          editorFocused: editor?.contains(document.activeElement), editorConnected: editor?.isConnected,
          draftLength: editor?.textContent?.length, dirty: pane?.getAttribute("data-dirty"),
          status: pane?.querySelector(".workspace-file-editor-pane__status")?.textContent,
          alert: pane?.querySelector('[role="alert"]')?.textContent?.slice(0, 2048)
        };
      }).catch(() => ({ unavailable: true }));
      console.error("Packaged settings: original vetoed save state.", JSON.stringify({ projection, saveRequests, writeReceipts,
        nativeConnectRequests: proxy.httpConnectRequests,
        operations: direct.application.store.listOperations({ limit: 8 }).map(operation => ({ id: operation.id, kind: operation.kind, status: operation.status })) }));
      throw cause;
    }
    await main.locator(".workspace-file-editor-pane[data-dirty=false]").waitFor({ state: "visible" });
    expect(await connect()).toMatchObject({ success: true });
    expect(proxy.httpConnectRequests).toBe(beforeQuit + 1);
    expect(await (await application.browserWindow(main)).evaluate(window => window.id)).toBe(windowId);
    await closeDesktop();
    expect(unexpectedDialogs).toEqual([]);
  } finally {
    observeWrite.mockRestore();
    await proxy.close();
  }
});

async function launchSettingsDesktop(existingProfile?: string, developmentUrl?: string, managedOrchestrator = false,
  audioRuntime?: string, runtimeBrowser?: string):
  Promise<{ readonly application: ElectronApplication; readonly profilePath: string; readonly startupReceipt: string }> {
  const executablePath = resolve(process.env.JOKO_PACKAGED_DESKTOP_EXECUTABLE!);
  const profilePath = existingProfile ?? await mkdtemp(join(tmpdir(), "joko-settings-desktop-"));
  profileDirectory = profilePath;
  const startupEnvironment = startupEvidence.environment(profilePath);
  desktop = await _electron.launch({
    executablePath,
    args: process.platform === "linux" && process.env.JOKO_DESKTOP_SMOKE_NO_SANDBOX === "1" ? ["--no-sandbox"] : [],
    env: {
      ...process.env,
      ...(developmentUrl === undefined ? {} : { JOKO_WEB_DEV_URL: developmentUrl }),
      ...(audioRuntime && { PIPEWIRE_RUNTIME_DIR: audioRuntime, PIPEWIRE_REMOTE: "pipewire-0" }),
      ...(runtimeBrowser && { JOKO_BROWSER_EXECUTABLE: runtimeBrowser }),
      JOKO_DESKTOP_MANAGED_ORCHESTRATOR: managedOrchestrator ? "1" : "0",
      JOKO_DESKTOP_PACKAGED_SMOKE: "1",
      JOKO_DESKTOP_SMOKE_SCOPE: "external",
      ...startupEnvironment,
      JOKO_DESKTOP_SMOKE_USER_DATA: profilePath
    },
    timeout: 60_000
  });
  console.info("Packaged settings: Desktop launch returned.");
  const launcherPid = desktop.process().pid;
  if (launcherPid === undefined) throw new Error("Settings Desktop returned no spawned process ID.");
  if (process.platform === "win32") {
    desktopIdentity = await readLaunchedWindowsDesktopProcess(launcherPid, executablePath);
    if (desktopIdentity === undefined || resolve(desktopIdentity.executablePath).toLowerCase() !== executablePath.toLowerCase()) {
      throw new Error("Settings Desktop launched an unexpected executable.");
    }
  } else {
    const owner = await desktop.evaluate(({ app }) => ({ pid: process.pid, executablePath: app.getPath("exe") }));
    if (owner.pid !== launcherPid || await realpath(owner.executablePath) !== await realpath(executablePath)) {
      throw new Error("Settings Desktop launched an unexpected executable.");
    }
  }
  console.info("Packaged settings: owned process confirmed.");
  return { application: desktop, profilePath, startupReceipt: `${startupEnvironment.JOKO_DESKTOP_SMOKE_RESULT}.startup.json` };
}

async function pairSettingsDesktop(main: Page, activeFixture: Pick<OrchestratorE2eFixture, "anonymous" | "baseUrl" | "pairingCode">): Promise<void> {
  const challenge = await activeFixture.anonymous.connection.beginPairing({ deviceDisplayName: "Settings Desktop" });
  if (challenge.challenge === undefined) throw new Error("Settings Desktop pairing returned no challenge.");
  await main.locator(".connection-screen").waitFor({ state: "visible", timeout: 30_000 });
  const pairingTabBounds = await main.locator(".connection-tabs > button").nth(2).boundingBox();
  if (pairingTabBounds === null) throw new Error("Settings Desktop pairing tab has no visible bounds.");
  await main.mouse.click(pairingTabBounds.x + pairingTabBounds.width / 2,
    pairingTabBounds.y + pairingTabBounds.height / 2);
  await main.locator('details.device-authorization__manual > summary').click();
  await main.locator("form.pair-form").waitFor({ state: "visible", timeout: 30_000 });
  await main.locator('form.pair-form input[type="url"]').fill(activeFixture.baseUrl);
  await main.locator('form.pair-form input[autocomplete="one-time-code"]')
    .fill(activeFixture.pairingCode(challenge.challenge.challengeId));
  await main.locator('form.pair-form input[autocomplete="off"]').fill("Settings Desktop");
  await main.locator("form.pair-form button[type=submit]").click();
  await main.locator(".app").waitFor({ state: "visible", timeout: 30_000 });
}

async function selectEnglish(page: Page): Promise<void> {
  await page.evaluate(() => { location.hash = "/settings/general"; });
  await page.locator(".settings-page").waitFor({ state: "visible", timeout: 30_000 });
  console.info("Packaged settings: general settings visible.");
  await page.getByRole("combobox", { name: /^(?:Language|语言)$/u }).click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await selected(page.getByRole("combobox", { name: "Language", exact: true }), "English");
}

async function reloadPairedDesktop(page: Page): Promise<void> {
  await page.reload({ waitUntil: "domcontentloaded" });
  await connectSavedDesktop(page);
}

async function connectSavedDesktop(page: Page): Promise<void> {
  const shell = page.locator(".app");
  const connect = page.locator(".connection-screen").getByRole("button", { name: "Connect", exact: true });
  await shell.or(connect).first().waitFor({ state: "visible", timeout: 30_000 });
  if (await connect.isVisible()) await connect.click();
  await shell.waitFor({ state: "visible", timeout: 30_000 });
}

async function settings(page: Page, section: "general" | "personalization"): Promise<void> {
  await page.evaluate((next) => { location.hash = "/settings/" + next; }, section);
  await page.locator(".settings-page").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByLabel(section === "general" ? "Send shortcut" : "Custom instructions", { exact: true })
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function newTaskIsolation(page: Page, targetId: string): Promise<Locator> {
  await page.evaluate((target) => { location.hash = "/tasks/new?target=" + encodeURIComponent(target); }, targetId);
  await page.locator(".new-task-page").waitFor({ state: "visible", timeout: 30_000 });
  const isolation = page.getByRole("dialog", { name: "Branch and worktree options", exact: true })
    .getByRole("checkbox", { name: "Isolate in new worktree", exact: true });
  try {
    await page.locator(".new-task-worktree-capsule__trigger").click();
    await isolation.waitFor({ state: "visible", timeout: 30_000 });
  } catch (cause) {
    const projection = await page.locator(".new-task-page").evaluate((root) => ({
      route: location.hash,
      worktreeMode: root.querySelector(".new-task-worktree-bar")?.getAttribute("data-worktree-mode"),
      warnings: [...root.querySelectorAll(".new-task-warning")].map((element) => element.textContent),
      checkboxes: [...root.querySelectorAll('[role="checkbox"]')].map((element) => ({
        label: element.getAttribute("aria-label"), associated: element.closest("label")?.textContent
      })),
      context: root.querySelector(".new-task-context")?.textContent
    }));
    throw new Error("Packaged worktree control did not become available: " + JSON.stringify({
      ...projection, requests: workspaceRequests.get(page)
    }), { cause });
  }
  await waitFor(() => isolation.isEnabled(), (enabled) => enabled, "packaged worktree eligibility", 30_000);
  return isolation;
}

async function value(locator: Locator, expected: string): Promise<void> {
  await waitFor(() => locator.inputValue(), (actual) => actual === expected, "packaged setting value", 30_000);
}

async function selected(locator: Locator, expected: string): Promise<void> {
  await waitFor(() => locator.innerText(), (actual) => actual.trim() === expected, "packaged selected option", 30_000);
}

async function checked(locator: Locator, expected: boolean): Promise<void> {
  await waitFor(() => locator.isChecked(), (actual) => actual === expected, "packaged setting checked", 30_000);
}

async function personalized(page: Page, prompt: string, fade: boolean, rail: boolean, web: string, local: string): Promise<void> {
  await value(page.getByLabel("Custom instructions", { exact: true }), prompt);
  await checked(page.getByLabel(streaming, { exact: true }), fade);
  await checked(page.getByLabel(navigation, { exact: true }), rail);
  for (const [group, destination] of [[webLinks, web], [localLinks, local]] as const) {
    await waitFor(() => page.getByRole("radiogroup", { name: group, exact: true })
      .getByRole("radio", { name: destination, exact: true }).getAttribute("aria-checked"),
    (actual) => actual === "true", "packaged link destination", 30_000);
  }
}

async function closeDesktop(afterFailure = false, shutdown: "exit" | "quit" = "exit"): Promise<void> {
  if (process.platform !== "win32" && desktop !== undefined) {
    const child = desktop.process();
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.all([
        desktop.waitForEvent("close", { timeout: 30_000 }),
        desktop.evaluate(({ app }, { launchedPid, shutdown }) => {
          if (process.pid !== launchedPid) throw new Error("Settings Desktop cleanup refused a different process.");
          setTimeout(() => { if (shutdown === "quit") app.quit(); else app.exit(0); }, 50);
        }, { launchedPid: child.pid, shutdown })
      ]);
    }
    desktop = undefined;
    return;
  }
  if (desktopIdentity === undefined) return;
  const original = desktopIdentity;
  const current = await readProcess(original.pid);
  if (current !== undefined && (current.executablePath.toLowerCase() !== original.executablePath.toLowerCase()
    || current.startedAt !== original.startedAt)) {
    throw new Error("Settings Desktop cleanup refused a changed process identity.");
  }
  if (current !== undefined) {
    if (afterFailure) {
      await new Promise<void>((resolveKill, rejectKill) => {
        execFile("taskkill.exe", ["/PID", String(original.pid), "/T", "/F"],
          { windowsHide: true, timeout: 10_000 }, (error) => error ? rejectKill(error) : resolveKill());
      });
    } else {
      // Playwright's acknowledgement may be lost as Electron closes its pipe.
      // The fenced process exit below is the required receipt in either case.
      void desktop?.evaluate(({ app }, pid) => {
        if (process.pid !== pid) throw new Error("Settings Desktop quit refused a different process.");
        setTimeout(() => app.quit(), 50);
      }, original.pid).catch(() => undefined);
    }
    await waitFor(() => readProcess(original.pid), (candidate) => candidate === undefined,
      "Settings Desktop complete exit", 30_000);
  }
  desktopIdentity = undefined;
  desktop = undefined;
}

async function readProcess(pid: number): Promise<OwnedWindowsDesktopProcess | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid Settings Desktop PID.");
  const script = "$candidate = Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid
    + "'; if ($null -ne $candidate) { [pscustomobject]@{ pid = $candidate.ProcessId; executablePath = $candidate.ExecutablePath; startedAt = $candidate.CreationDate.ToUniversalTime().ToString('O') } | ConvertTo-Json -Compress }";
  const output = await new Promise<string>((resolveOutput, rejectOutput) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 10_000 }, (error, stdout) => error ? rejectOutput(error) : resolveOutput(stdout));
  });
  return output.trim() ? JSON.parse(output) as OwnedWindowsDesktopProcess : undefined;
}

async function git(cwd: string, args: readonly string[]): Promise<void> {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of ["GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete environment[key];
  await new Promise<void>((resolveGit, rejectGit) => {
    execFile("git", [...args], { cwd, env: environment, windowsHide: true, timeout: 15_000 },
      (error) => error ? rejectGit(error) : resolveGit());
  });
}

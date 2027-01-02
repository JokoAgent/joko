import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

import { equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, decodeModelSpeed, DeviceKind, ModelSelectionSchema, RunState, type PairedComposerDraft } from "@joko/contracts";

import { InstrumentedFakeAdapter, OrchestratorE2eFixture, waitFor } from "./fixture.js";
import { firstNativePairedDraft, nativeMobileDraftFixture, secondNativePairedDraft } from "./native-mobile-draft-fixture.js";
import { nativeHandoffProfiles, nativeHandoffReceiverId, provisionNativeHandoff } from "./native-mobile-handoff-fixture.js";
import { provisionNativeGroupHtml } from "./native-mobile-group-html-fixture.js";
import { nativeLocalGroupName, nativeNetworkGroupName, observeNativeGroupPhoto, provisionNativeGroupPhotos } from "./native-mobile-group-photo-fixture.js";
import { nativeMobileImportFixture } from "./native-mobile-import-fixture.js";
import { mobileLoginQrWindow, privateVerificationFailure, provisionMobileVerification } from "./native-mobile-input-handoff-fixture.js";
import { assertMobileUsageComparison, interruptMobileCatalog, provisionMobileComputer } from "./native-mobile-computer-fixture.js";
import { provisionNativeMobileDeviceTerminal } from "./native-mobile-device-terminal-fixture.js";
import { mobileFavoriteModel, nativeMobileModelProfile, provisionMobileModelFavorites } from "./native-mobile-model-fixture.js";
import { nativeWorkspacePdf } from "./native-mobile-pdf-fixture.js";
import { provisionWorkspaceGuide } from "./native-mobile-workspace-html-fixture.js";
import { nativeWallpaperPrompt } from "./native-mobile-wallpaper-fixture.js";
import { iosOfflineCreation } from "./ios-offline-creation-fixture.js";
import { PdfTaskAdapter } from "./ios-workspace-pdf-adapter.js";
import { createSessionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

async function observePdfTask(): Promise<void> {
  if (!process.send || !process.connected) throw new Error("The iOS PDF fixture requires its owned supervisor.");
  const disconnected = once(process, "disconnect");
  const setupStep = (step: string): void => {
    if (process.connected) process.send?.({ kind: "setupStep", step });
  };
  setupStep("child-started");
  const profile = nativeMobileModelProfile([{ key: capabilityNames.workspaceFiles, supported: true }]);
  const externalImport = nativeMobileImportFixture();
  const login = await mobileLoginQrWindow();
  let openedForSimulator = false;
  const fixture = await OrchestratorE2eFixture.start({ ...externalImport.fixtureOptions, profiles: nativeHandoffProfiles(profile),
    distinctBackendWorkspaceIds: true, partnerGroups: true, taskSharing: true, deviceTerminals: true, inputHandoff: login.source,
    serverId: "ios-workspace-pdf", webRtc: true, collaborationGoals: true,
    observeDeviceTerminal(method, status) {
      if (openedForSimulator && process.connected) process.send?.({ kind: "simulatorDeviceTerminal", method, status });
    },
    createAdapter: entry => entry.id === nativeHandoffReceiverId ? new InstrumentedFakeAdapter(entry) : new PdfTaskAdapter(entry),
    observeIdentityTransport: (effect, status) => {
      if (openedForSimulator && process.connected) process.send?.({ kind: "simulatorIdentityTransport", effect, status });
    }
  });
  let observePairing: ReturnType<typeof setInterval> | undefined;
  let removePairingListener: (() => void) | undefined;
  let observeModelPicker: ((message: unknown) => void) | undefined;
  let observeExternalImport: ((message: unknown) => void) | undefined;
  let observePairedDraft: ((message: unknown) => void) | undefined;
  let observePrivateInput: ((message: unknown) => void) | undefined;
  const verificationScope = new AbortController();
  let observeWallpaper: ((message: unknown) => void) | undefined;
  let observeRuntimeHandoff: ((message: unknown) => void) | undefined;
  let observeGroup: ((message: unknown) => void) | undefined;
  let pixelRequests = 0;
  const pixels = createServer((_request, response) => { ++pixelRequests; response.writeHead(204).end(); });
  let visits = 0, privateHeaders = 0;
  const site = createServer((request, response) => {
    if (request.headers.authorization !== undefined || request.headers.cookie !== undefined || request.headers.referer !== undefined) ++privateHeaders;
    if (request.method !== "GET" || request.url !== "/viewer") { response.writeHead(404).end(); return; }
    ++visits;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(
      '<meta name="viewport" content="width=device-width"><h1>Isolated website fixture</h1>');
  });
  let observeProtectedPdf: ((message: unknown) => void) | undefined;
  let checkOriginalUsage: (() => Promise<void>) | undefined;
  let computer: ReturnType<typeof provisionMobileComputer> | undefined;
  let catalogOutage: ReturnType<typeof interruptMobileCatalog> | undefined;
  let offline: ReturnType<typeof iosOfflineCreation> | undefined;
  const observeComputer = (message: unknown) => {
    if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
      || !("kind" in message) || message.kind !== "computer-read" || !("phase" in message)) return;
    const { phase } = message;
    const read = async () => {
      if (phase === "prepare") {
        if (!checkOriginalUsage) throw new Error("Missing original computer observer.");
        await checkOriginalUsage();
        computer ??= provisionMobileComputer("ios");
        const { inputs } = await computer;
        if (inputs.origin === fixture.baseUrl || inputs.publicKey === fixture.application.linkspanIdentity?.publicKey) {
          throw new Error("The additional computer must have an independent identity.");
        }
        return { ...inputs, original: fixture.baseUrl };
      }
      if (!computer) throw new Error("Missing the additional computer.");
      const current = await computer;
      if (typeof phase === "string" && phase.startsWith("offline-")) {
        if (!offline) throw new Error("Missing the paired offline phone.");
        return { ...await offline.observe(phase), other: current.inputs.origin };
      }
      if (phase === "pair") return { code: await current.pairingCode() };
      if (phase === "catalog-interrupt") {
        if (catalogOutage) throw new Error("The catalog interruption is already active.");
        catalogOutage = interruptMobileCatalog(fixture, "ios");
      } else if (phase === "catalog-restore" || phase === "catalog-recovered") {
        if (!catalogOutage) throw new Error("Missing the catalog interruption.");
        if (phase === "catalog-restore") catalogOutage.restore();
        else {
          await catalogOutage.verify();
          catalogOutage.close();
          catalogOutage = undefined;
        }
      } else if (phase === "catalog-browsed") await current.verifyMarket();
      else if (phase === "view") await current.arm();
      else if (phase === "prompt") await current.verifyPrompt();
      else if (phase === "request") await current.verifyRequest();
      else if (phase === "record") await current.verifyRecording();
      else if (phase === "share") return { digest: await current.verifyShare() };
      else if (phase === "screen-occupied") await current.verifyScreen("occupied");
      else if (phase === "screen-released") await current.verifyScreen("released");
      else if (phase === "shortcut-ready") current.verifyShortcut("ready");
      else if (phase === "shortcut-closed") current.verifyShortcut("closed");
      else if (phase === "favorite-prepare") current.prepareGroupFavorite();
      else if (phase === "favorite-cancelled") current.verifyGroupFavorite("cancelled");
      else if (phase === "favorite-saved") current.verifyGroupFavorite("saved");
      else if (phase === "favorite-removed") current.verifyGroupFavorite("removed");
      else if (phase === "worker-configured") current.verifyWorkerPreferences("configured");
      else if (phase === "worker-remembered") current.verifyWorkerPreferences("remembered");
      else if (phase === "branch-prepare") await current.checkWorktree("prepare");
      else if (phase === "branch-switched") await current.checkWorktree("switched");
      else if (phase === "branch-restored") await current.checkWorktree("restored");
      else if (phase === "branch-child-default") await current.checkWorktree("child-default");
      else if (phase === "branch-root-default") await current.checkWorktree("root-default");
      else if (phase === "branch-child-override") await current.checkWorktree("child-override");
      else if (phase === "branch-source") await current.checkWorktree("source");
      else if (phase === "branch-synced") await current.checkWorktree("synced");
      else if (phase === "branch-reset") await current.checkWorktree("reset");
      else if (phase === "checkout-prepare") await current.checkTaskFiles("prepare");
      else if (phase === "checkout-read") await current.checkTaskFiles("read");
      else if (phase === "automation-prepare") return current.prepareAutomationSwitch(fixture);
      else if (phase === "automation-paired") current.verifyAutomationSwitch("paired");
      else if (phase === "automation-original") current.verifyAutomationSwitch("original");
      else if (phase === "automation-returned") current.verifyAutomationSwitch("returned");
      else if (phase === "automation-discarded") current.verifyAutomationSwitch("discarded");
      else if (phase === "invitations") return await current.prepareInvitations();
      else if (phase === "withdrawn") await current.verifyInvitations();
      else if (phase === "member-note") return await current.addNotedMember();
      else throw new Error("Unknown computer observation.");
      return {};
    };
    void read().then(value => {
      if (process.connected) process.send?.({ kind: "computer-receipt", phase, verified: "true", ...value });
    }, error => {
      console.error("Computer observation failed", phase, error instanceof Error ? error.name : "unknown");
      if (process.connected) process.send?.({ kind: "computer-receipt", phase, verified: "false" });
    });
  };
  const openForSimulator = (message: unknown): void => {
    if (openedForSimulator || !process.connected || !message || typeof message !== "object"
      || !("kind" in message) || message.kind !== "openSimulatorPairingWindow") return;
    openedForSimulator = true;
    const previouslyOpen = fixture.application.connections.pairingEnabled;
    fixture.application.connections.openPairingWindow();
    process.send?.({ kind: "simulatorPairingWindow", previouslyOpen, open: fixture.application.connections.pairingEnabled });
  };
  try {
    if (!process.connected) return;
    setupStep("node-started");
    const { application } = fixture;
    const nativeTerminal = await provisionNativeMobileDeviceTerminal(fixture);
    const publicKey = application.linkspanIdentity?.publicKey;
    if (!publicKey) throw new Error("The owned PDF node did not publish a Linkspan public key.");
    const targetId = fixture.targetId(profile.id);
    const workspace = application.store.getTarget(targetId).descriptor.workspaceRoot;
    const docs = join(workspace, "docs");
    const manual = join(docs, "manual.pdf");
    const bytes = nativeWorkspacePdf("original");
    const diagram = join(workspace, "zoom.mmd");
    const mermaid = Buffer.from("flowchart LR\nA[Plan] --> B[Zoom] --> C[Plan]\nstyle B fill:#176bcc,stroke:#176bcc,color:#fff\n");
    await writeFile(diagram, mermaid);
    const protectedName = "protected-reading.pdf";
    const encryptedPdf = await readFile(new URL(`../../mobile/fixtures/${protectedName}`, import.meta.url));
    await mkdir(docs);
    await writeFile(manual, bytes);
    await writeFile(join(workspace, protectedName), encryptedPdf);
    const manager = await fixture.pair("PDF fixture manager", DeviceKind.WEB);
    checkOriginalUsage = () => assertMobileUsageComparison(manager);
    let runtimeHandoff: ReturnType<typeof provisionNativeHandoff> | undefined;
    observeRuntimeHandoff = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "runtime-handoff-prepare") return;
      runtimeHandoff ??= provisionNativeHandoff(fixture, manager, profile.id);
      void runtimeHandoff.then(receipt => {
        if (process.connected) process.send?.({ kind: "runtime-handoff-receipt", verified: true, ...receipt });
      }, error => {
        console.error(error);
        if (process.connected) process.send?.({ kind: "runtime-handoff-receipt", verified: false });
      });
    };
    let photoGroups: ReturnType<typeof provisionNativeGroupPhotos> | undefined;
    let html: Awaited<ReturnType<typeof provisionNativeGroupHtml>> | undefined;
    let runsBeforePhotos: readonly string[] | undefined;
    const savedPhotos = new Map<string, string>();
    const runIds = () => application.store.listRuns({}).map(run => run.descriptor.id).sort();
    observeGroup = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "group-read" || !("phase" in message)) return;
      const { phase } = message;
      if (typeof phase !== "string") return;
      const verify = async () => {
        if (phase === "prepare") {
          photoGroups ??= provisionNativeGroupPhotos(manager, profile.id);
          const { local, network, memberIds } = await photoGroups;
          const [asterId, berylId] = memberIds;
          if (!asterId || !berylId || asterId === berylId) throw new Error("Expected two distinct wallpaper owners.");
          runsBeforePhotos ??= runIds();
          return { local: nativeLocalGroupName, network: nativeNetworkGroupName, localId: local.id, networkId: network.id, asterId, berylId };
        }
        if (phase === "html-prepare" || phase === "html-closed") {
          if (!photoGroups || !runsBeforePhotos) throw new Error("Missing the original paired group.");
          const { local } = await photoGroups;
          if (phase === "html-prepare") {
            pixels.listen(0, "127.0.0.1");
            await once(pixels, "listening");
            const address = pixels.address();
            if (!address || typeof address === "string") throw new Error("Missing the group image observer.");
            html = await provisionNativeGroupHtml(fixture.baseUrl, manager, local, address.port);
          } else {
            if (!html || !pixels.listening) throw new Error("Missing the original group attachments.");
            await html.verify();
            await new Promise<void>((resolve, reject) => pixels.close(error => error ? reject(error) : resolve()));
          }
          if (html.inline.size >= 1024 * 1024 || html.paged.size <= 2 * 1024 * 1024 || pixelRequests !== 0
            || JSON.stringify(runIds()) !== JSON.stringify(runsBeforePhotos)) throw new Error("The group HTML read was not isolated.");
          return { groupId: local.id, inline: html.inline.sha256Hex, paged: html.paged.sha256Hex,
            inlineBytes: String(html.inline.size), pagedBytes: String(html.paged.size), pixelRequests: String(pixelRequests) };
        }
        const [kind, action] = phase.split("-");
        if (!photoGroups || (kind !== "local" && kind !== "network") || (action !== "set" && action !== "reset")) throw new Error("Unexpected group photo phase.");
        const group = (await photoGroups)[kind];
        if (action === "set") {
          const digest = await observeNativeGroupPhoto(group);
          savedPhotos.set(kind, digest);
          return { digest };
        }
        const digest = savedPhotos.get(kind);
        const summary = await group.summary();
        if (!digest || !summary || summary.avatarSha256 !== undefined || JSON.stringify(runIds()) !== JSON.stringify(runsBeforePhotos)) {
          throw new Error("The original photo reset or no-extra-run assertion failed.");
        }
        try { await group.photo(digest); }
        catch (error) {
          if (error instanceof ConnectError && error.code === Code.NotFound) return {};
          throw error;
        }
        throw new Error("The reset avatar is still readable.");
      };
      void verify().then(result => {
        if (process.connected) process.send?.({ kind: "group-receipt", phase, verified: true, ...result });
      }, error => {
        console.error(error);
        if (process.connected) process.send?.({ kind: "group-receipt", phase, verified: false });
      });
    };
    setupStep("manager-paired");
    const index = await manager.clients.workspace.listWorkspaceFiles({ workspaceId: targetId });
    if (!index.relativePaths.includes("docs/manual.pdf") || !index.relativePaths.includes(protectedName)) {
      throw new Error("The paired Workspace index did not include both original PDFs.");
    }
    setupStep("workspace-index-ready");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: profile.id, targetId, displayName: "Original workspace PDF task",
        ...mobileFavoriteModel, effortId: "off", fastMode: false })));
    await provisionMobileModelFavorites(manager, profile.id);
    const generation = BigInt(application.store.getSession(sessionId).descriptor.binding.generation);
    await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, generation, "Show the original Workspace PDF."));
    await waitFor(async () => {
      const runs = application.store.listRuns({ sessionId });
      return runs.length === 1
        && (await manager.clients.run.getRun({ runId: runs[0]!.descriptor.id })).run?.state === RunState.SUCCEEDED;
    }, (succeeded) => succeeded, "the original PDF task's completed message");

    const originalRuns = runIds();
    let verification: Awaited<ReturnType<typeof provisionMobileVerification>> | undefined;
    let finishLogin: (() => void) | undefined;
    let requestId: string | undefined;
    observePrivateInput = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "private-input-read" || !("phase" in message)) return;
      const { phase } = message;
      if (phase !== "start" && phase !== "checked" && phase !== "cancelled" && phase !== "login" && phase !== "returned") return;
      const unchanged = () => JSON.stringify(runIds()) === JSON.stringify(originalRuns);
      const reply = (failure?: string) => {
        if (process.connected) process.send?.({ kind: "private-input-receipt", phase, verified: !failure,
          ...(failure ? { failure } : phase === "login" ? { digest: login.sha256 } : {}) });
      };
      void (async () => {
        if (phase === "start") {
          if (verification) return "invalid-order";
          verification = await provisionMobileVerification(fixture, sessionId, verificationScope.signal);
        }
        const card = verification;
        if (!card) return "invalid-order";
        if (!unchanged()) return "runs-changed";
        if (phase === "login") {
          if (finishLogin || card.ends !== 1 || card.checks !== 1) return "invalid-order";
          finishLogin = await login.open(fixture, sessionId);
          const { tasks } = await manager.clients.inputHandoff.listInputHandoffTasks({});
          return tasks.length === 1 && tasks[0]?.requestId !== requestId
            && tasks[0]?.sessionId === sessionId && tasks[0].generation === generation ? undefined : "login-mismatch";
        }
        if (phase === "returned") {
          if (!finishLogin) return "invalid-order";
          finishLogin();
          return (await manager.clients.inputHandoff.listInputHandoffTasks({})).tasks.length === 0 ? undefined : "task-count";
        }
        if (phase !== "start") {
          const checking = phase === "checked";
          const observed = await waitFor(async () => checking ? card.checks : card.ends,
            value => value === 1, "one private decision").catch(() => undefined);
          if (observed === undefined) return checking ? card.checks > 1 ? "unexpected-check" : "check-timeout"
            : card.ends > 1 ? "unexpected-end" : "end-timeout";
        }
        const { tasks } = await manager.clients.inputHandoff.listInputHandoffTasks({});
        if (phase === "start") requestId = tasks[0]?.requestId;
        return privateVerificationFailure(phase, card, tasks, { sessionId, generation, requestId });
      })().then(failure => reply(unchanged() ? failure : "runs-changed"), () => reply("fixture-error"));
    };

    let runsBeforeProtectedPdf: readonly string[] | undefined;
    let guide: Awaited<ReturnType<typeof provisionWorkspaceGuide>> | undefined;
    let guidePhase = "guide-prepare";
    observeProtectedPdf = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "protected-pdf-read" || !("phase" in message)) return;
      const { phase } = message;
      if (typeof phase !== "string" || !["before", "after", "revise", "reopened", "diagram",
        "guide-prepare", "guide-revise", "guide-website", "guide-closed"].includes(phase)) return;
      const ids = application.store.listRuns({ sessionId }).map(run => run.descriptor.id).sort();
      if (phase === "before") runsBeforeProtectedPdf ??= ids;
      const verified = !!runsBeforeProtectedPdf?.length && ids.length === runsBeforeProtectedPdf.length
        && ids.every((id, index) => id === runsBeforeProtectedPdf?.[index]);
      if (verified && phase.startsWith("guide-")) {
        const observe = async () => {
          if (phase !== guidePhase) throw new Error("Unexpected guide observation.");
          if (phase === "guide-prepare") {
            guide = await provisionWorkspaceGuide(workspace);
            guidePhase = "guide-revise";
          }
          if (!guide) throw new Error("Missing original workspace guide.");
          const files = phase === "guide-revise" ? await guide.revise() : await guide.verify();
          if (phase === "guide-revise") guidePhase = "guide-website";
          if (phase === "guide-website") {
            site.listen(0, "127.0.0.1");
            await once(site, "listening");
            guidePhase = "guide-closed";
          }
          const address = site.address();
          if (phase === "guide-closed") {
            await new Promise<void>((resolve, reject) => {
              site.close(error => error ? reject(error) : resolve());
              site.closeAllConnections();
            });
            guidePhase = "done";
          }
          if (privateHeaders !== 0 || (phase === "guide-closed" ? visits < 1 : visits !== 0)) throw new Error("Unexpected website access.");
          return { ...files, visits: String(visits), privateHeaders: String(privateHeaders),
            ...(address && typeof address !== "string" ? { port: String(address.port) } : {}) };
        };
        void observe().then(result => {
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified, ...result });
        }, () => {
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified: false });
        });
        return;
      }
      if (verified && phase === "diagram") {
        void readFile(diagram).then(saved => {
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified: saved.equals(mermaid),
            digest: createHash("sha256").update(saved).digest("hex") });
        }, () => {
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified: false });
        });
        return;
      }
      if (verified && phase === "revise") {
        const revise = async () => {
          if (!(await readFile(manual)).equals(bytes)) throw new Error("Missing the original task-linked PDF.");
          const revised = nativeWorkspacePdf("changed");
          if (bytes.length !== revised.length || bytes.equals(revised)) throw new Error("Expected distinct equal-sized PDFs.");
          await writeFile(manual, revised);
          const saved = await readFile(manual);
          if (!saved.equals(revised)) throw new Error("The new PDF revision did not reach the original workspace path.");
          return createHash("sha256").update(saved).digest("hex");
        };
        void revise().then(digest => {
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified, digest });
        }, error => {
          console.error(error);
          if (process.connected) process.send?.({ kind: "protected-pdf-receipt", phase, verified: false });
        });
        return;
      }
      process.send?.({ kind: "protected-pdf-receipt", phase, verified });
    };

    const pairedDraft = nativeMobileDraftFixture(fixture, manager, sessionId);
    let draftRevision: bigint | undefined;
    let replyRevision: bigint | undefined;
    let routeDraft: PairedComposerDraft | undefined;
    observePairedDraft = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "paired-draft-read" || !("phase" in message)) return;
      const { phase } = message;
      if (phase !== "first" && phase !== "second" && phase !== "routes" && phase !== "clear" && phase !== "reply"
        && phase !== "clear-reply") return;
      const reply = (verified: boolean, text = ""): void => {
        if (process.connected) process.send?.({ kind: "paired-draft-receipt", phase, verified, text });
      };
      void (async () => {
        if (phase === "first") draftRevision = await pairedDraft.waitForMobileText("Quartz");
        if (draftRevision === undefined) throw new Error("The original native draft was not committed.");
        if (phase === "reply") {
          replyRevision = await pairedDraft.waitForMobileText("Quartz", draftRevision);
          return "Quartz";
        }
        if (phase === "clear-reply") {
          // Compare and clear only the Quartz revision read back from this phone.
          if (replyRevision === undefined) throw new Error("Missing the mobile editor's exact reply.");
          draftRevision = await pairedDraft.write(replyRevision);
          replyRevision = undefined;
          if (await pairedDraft.waitForEmpty() !== draftRevision) throw new Error("The paired reply changed before the wallpaper test.");
          return;
        }
        if (phase === "routes") {
          const routes = await pairedDraft.writeRoutes(draftRevision, "docs");
          routeDraft = routes.draft;
          draftRevision = routes.revision;
          return;
        }
        if (phase === "clear") {
          if (!routeDraft) throw new Error("The structured draft was not published.");
          draftRevision = await pairedDraft.waitForMobileRouteEdit(routeDraft, draftRevision);
        }
        const text = phase === "first" ? firstNativePairedDraft : phase === "second" ? secondNativePairedDraft : undefined;
        draftRevision = await pairedDraft.write(draftRevision, text);
        return text;
      })().then(text => reply(true, text), () => reply(false));
    };

    observeWallpaper = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "wallpaper-sample-read") return;
      const read = async () => {
        const { store } = application;
        const row = await waitFor(async () => store.listQueueItems({ sessionId }).find(item => item.body.text === nativeWallpaperPrompt),
          Boolean, "the iOS wallpaper prompt on the original PDF task", 25_000);
        if (!row) return false;
        await waitFor(() => manager.clients.run.getRun({ runId: row.runId }), result => result.run?.state === RunState.SUCCEEDED,
          "the original wallpaper reply", 25_000);
        const phones = store.listDevices().filter(device => device.kind === "mobile" && device.platform === "ios" && device.state === "active");
        const connections = store.listConnections().filter(connection => connection.deviceId === phones[0]?.id && connection.state === "active");
        const rows = store.listQueueItems({ sessionId });
        return phones.length === 1 && connections.length === 1 && store.getOperation(row.operationId).connectionId === connections[0]!.id
          && !row.body.files?.length && rows.length === 2 && rows.filter(item => item.body.text === nativeWallpaperPrompt).length === 1
          && store.listRuns({ sessionId }).length === 2;
      };
      const reply = (verified: boolean) => { if (process.connected) process.send?.({ kind: "wallpaper-sample-receipt", verified }); };
      void read().then(reply, () => reply(false));
    };

    const headerAccess = await manager.clients.collaboration.listCollaborationGoals({ sessionId, includeArchived: true });
    if (headerAccess.access.length !== 0) throw new Error("The original PDF task must have ordinary task header access.");
    const baseline = (await manager.clients.session.getSession({ sessionId })).session?.model;
    if (baseline?.model?.providerId !== mobileFavoriteModel.providerId || baseline.model.modelId !== mobileFavoriteModel.modelId
      || baseline.effortId !== "off" || decodeModelSpeed(baseline) !== false) throw new Error("The iOS model picker fixture requires the original standard-speed route.");
    observeModelPicker = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object" || !("kind" in message)
        || message.kind !== "model-picker-read" || !("phase" in message)) return;
      const { phase } = message;
      if (phase !== "staged" && phase !== "applied" && phase !== "new-task") return;
      void (async () => {
        const session = (await manager.clients.session.getSession({ sessionId })).session;
        const model = session?.model;
        const modelMatches = phase === "staged" ? model !== undefined && equals(ModelSelectionSchema, baseline, model)
          : model?.model?.providerId === mobileFavoriteModel.providerId && model.model.modelId === mobileFavoriteModel.modelId
            && model.effortId === "medium" && decodeModelSpeed(model) === true;
        const sessions = (await manager.clients.session.listSessions({ targetId })).sessions;
        const onlyOriginalTask = sessions.length === 1 && sessions[0]?.sessionId === sessionId;
        const singleRun = application.store.listRuns({ sessionId }).length === 1;
        if (process.connected) process.send?.({ kind: "model-picker-receipt", phase, modelMatches, onlyOriginalTask, singleRun });
      })().catch(() => {
        if (process.connected) process.send?.({ kind: "model-picker-receipt", phase, modelMatches: false, onlyOriginalTask: false, singleRun: false });
      });
    };
    let importRequestId: string | undefined;
    observeExternalImport = message => {
      if (!openedForSimulator || !process.connected || !message || typeof message !== "object"
        || !("kind" in message) || message.kind !== "external-import-read" || !("phase" in message)) return;
      const { phase } = message;
      if (phase !== "staged" && phase !== "running" && phase !== "completed") return;
      const reply = (verified: boolean): void => {
        if (process.connected) process.send?.({ kind: "external-import-receipt", phase, verified });
      };
      void (async () => {
        const { job } = await manager.clients.externalSessionImport.getExternalSessionImportJob({ requestId: importRequestId });
        if (phase === "staged") {
          const { sessions } = await manager.clients.session.listSessions({});
          return job === undefined && sessions.length === 1 && sessions[0]?.sessionId === sessionId;
        }
        if (phase === "running") {
          if (!job || job.status !== "running" || !job.requestId || job.items.length !== 2
            || !job.items.some(item => item.source === "pi" && item.status === "running")
            || !job.items.some(item => item.source === "codex")) return false;
          importRequestId = job.requestId;
          externalImport.release();
          return true;
        }
        if (importRequestId === undefined || job?.requestId !== importRequestId || job.status !== "done"
          || job.items.length !== 2 || !job.items.every(item => item.status === "ready")) return false;
        await externalImport.verify(fixture, manager, sessionId);
        return application.store.listRuns({ sessionId }).length === 1;
      })().then(reply, () => reply(false));
    };
    if (!process.connected) return;
    setupStep("original-task-completed");
    setupStep("original-task-header-access-ready");
    removePairingListener = application.connections.onPairingIssued(({ code }) => {
      if (process.connected) process.send?.({ kind: "pairingCode", code });
    });
    observePairing = setInterval(() => {
      const ios = application.store.listDevices().filter((device) => device.kind === "mobile" && device.platform.toLowerCase() === "ios");
      if (ios.length !== 1 || !process.connected) return;
      const pairings = application.store.listConnections().filter(connection => connection.deviceId === ios[0]!.id
        && connection.state === "active");
      if (pairings.length !== 1) return;
      offline = iosOfflineCreation(fixture, profile, pairings[0]!.id);
      clearInterval(observePairing);
      process.send?.({ kind: "paired" });
    }, 150);
    process.on("message", openForSimulator);
    process.on("message", observeModelPicker);
    process.on("message", observeExternalImport);
    process.on("message", observePairedDraft);
    process.on("message", observePrivateInput);
    process.on("message", observeWallpaper);
    process.on("message", observeRuntimeHandoff);
    process.on("message", observeGroup);
    process.on("message", observeProtectedPdf);
    process.on("message", observeComputer);
    process.send({ kind: "ready", origin: fixture.baseUrl, publicKey, pdfSha256: createHash("sha256").update(bytes).digest("hex"),
      protectedPdfSha256: createHash("sha256").update(encryptedPdf).digest("hex"),
      terminalComputer: nativeTerminal.name, terminalCommand: nativeTerminal.command, terminalOutput: nativeTerminal.output });
    await disconnected;
  } finally {
    verificationScope.abort();
    clearInterval(observePairing);
    process.off("message", openForSimulator);
    if (observeModelPicker) process.off("message", observeModelPicker);
    if (observeExternalImport) process.off("message", observeExternalImport);
    if (observePairedDraft) process.off("message", observePairedDraft);
    if (observePrivateInput) process.off("message", observePrivateInput);
    if (observeWallpaper) process.off("message", observeWallpaper);
    if (observeRuntimeHandoff) process.off("message", observeRuntimeHandoff);
    if (observeGroup) process.off("message", observeGroup);
    if (pixels.listening) pixels.close();
    if (site.listening) { site.close(); site.closeAllConnections(); }
    if (observeProtectedPdf) process.off("message", observeProtectedPdf);
    process.off("message", observeComputer);
    removePairingListener?.();
    externalImport.release();
    catalogOutage?.close();
    offline?.close();
    fixture.dropPublicConnections();
    await Promise.all([fixture.close(), computer?.then(value => value.close())]);
  }
}

await observePdfTask().catch((error: unknown) => {
  console.error("The owned iOS PDF fixture failed:", error instanceof Error ? error.message : String(error));
  if (process.connected) process.disconnect?.();
  process.exitCode = 1;
});

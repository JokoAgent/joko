import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { CompletePairingResponseSchema, OperationMutationSchema, OperationState, ResourceScope, SkillMarketSort, SkillPublicationPublisher,
  SkillPublicationState, SkillPublicationVisibility, SubmitOperationRequestSchema,
  type SkillDescriptor, type SkillMarketEntry, type SubmitOperationRequest } from "@joko/contracts";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { pairMountedNode, routeFixtureDiscovery, waitFor, waitForMountedConnection } from "./fixture.js";
import { submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { MARKET_SLUG, writeSkillMarketSource } from "./skill-market-system-fixture.js";
import { installLocalSkill } from "./skill-system-fixture.js";

type Payload = NonNullable<MessageInitShape<typeof OperationMutationSchema>["payload"]>;
async function change(owner: PairedClient, payload: Payload) {
  const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
  expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED); return operation;
}
async function addMarket(node: RealPiSystemFixture, owner: PairedClient, version: string, text: string) {
  const serverPath = await writeSkillMarketSource(node, version, text);
  await change(owner, { case: "addSkillMarketSource", value: { expectedCatalogRevision: { value: 0n },
    source: { kind: { case: "local", value: { serverPath } } } } });
  return (await owner.clients.skill.listSkillMarketCatalog({ sort: SkillMarketSort.UPDATED })).entries[0]!;
}
async function install(owner: PairedClient, entry: SkillMarketEntry, targetId?: string) {
  const target = { scope: targetId ? ResourceScope.PROJECT : ResourceScope.GLOBAL, backendId: "pi", targetId };
  const plan = (await owner.clients.skill.createSkillMarketInstallPlan({ identity: entry.identity, target })).plan!;
  const op = await change(owner, { case: "installSkillMarketPlan", value: { planId: plan.planId,
    expectedCandidateRevision: plan.preview!.candidateRevision } });
  if (op.result?.payload.case !== "skill" || !op.result.payload.value.skill) throw new Error("Missing installed Skill receipt.");
  return op.result.payload.value.skill;
}
const setEnabled = (owner: PairedClient, skill: SkillDescriptor, enabled: boolean) => change(owner, {
  case: "setSkillEnabled", value: { skillId: skill.skillId, expectedResourceRevision: skill.entityVersion!.revision, enabled }
});
const globalSkills = async (owner: PairedClient) => (await owner.clients.skill.listSkills({ setupGlobalOnly: true, page: { pageSize: 500 } })).skills;
async function manifest(owner: PairedClient, skill: SkillDescriptor) {
  const opened = (await owner.clients.skill.openSkill({ skillId: skill.skillId, expectedResourceRevision: skill.entityVersion!.revision })).skill!;
  try { return (await owner.clients.skill.readSkillFile({ sessionId: opened.sessionId, key: "SKILL.md" })).file!.content; }
  finally { await owner.clients.skill.closeSkill({ sessionId: opened.sessionId }); }
}

it("projects completed publications using the released tree including legacy receipts and retains the original market identity after source removal", {
  timeout: 150_000
}, async () => {
  let node = await RealPiSystemFixture.start();
  try {
    let owner = await node.pair("Skill publisher");
    const entry = await addMarket(node, owner, "1.0.0", "Canonical registry archive");
    const adopted = await install(owner, entry);
    const local = (await installLocalSkill(node, owner, "local-draft")).skill;
    const first = (await owner.clients.skill.listSkills({ setupGlobalOnly: true, page: { pageSize: 1 } })).page!;
    expect(first.nextPageToken).not.toBe("");
    const slug = "released-checklist", version = "2.0.0";
    const draft = (await owner.clients.skill.getSkillPublicationPreview({ resourceId: local.skillId, expectedResourceRevision: local.entityVersion!.revision,
      sourceId: entry.identity!.sourceId, expectedSourceRevision: entry.identity!.sourceRevision, slug })).preview!;
    const authority = draft.authority!;
    await change(owner, { case: "startSkillPublication", value: { resourceId: authority.resourceId, expectedResourceRevision: authority.resourceRevision,
      expectedObservedRevision: authority.observedRevision, sourceId: authority.sourceId, expectedSourceRevision: authority.sourceRevision,
      expectedSourceContentRevision: authority.sourceContentRevision, expectedCollaborationRevision: draft.collaborationRevision, metadata: {
        slug, name: "Released checklist", description: "Published checklist", version, author: "Fixture", tags: ["checklist"] },
      publisher: SkillPublicationPublisher.PERSONAL, visibility: SkillPublicationVisibility.PUBLIC } });
    const jobs = await waitFor(() => owner.clients.skill.listSkillPublicationJobs({ resourceId: local.skillId }), result =>
      result.jobs.some(job => job.state === SkillPublicationState.PUBLISHED), "original completed Skill publication", 30_000);
    const published = jobs.jobs[0]!.result!;
    await expect(owner.clients.skill.listSkills({ setupGlobalOnly: true, page: { pageSize: 1, pageToken: first.nextPageToken } }))
      .rejects.toMatchObject({ code: Code.Aborted });
    const archive = (await owner.clients.skill.openSkillMarketPreview({ identity: { sourceId: published.sourceId, sourceRevision: published.sourceRevision,
      entryId: published.entryId, entryRevision: published.entryRevision, contentRevision: published.entryContentRevision } })).preview!;
    await owner.clients.skill.closeSkillMarketPreview({ previewId: archive.previewId });
    expect(archive.snapshotRevision).not.toBe(authority.observedRevision);
    const narrow = async () => (await globalSkills(owner)).find(skill => skill.skillId === local.skillId);
    const expected = { name: slug, scope: ResourceScope.GLOBAL, setupMarketOrigin: { sourceName: "production-market", installedVersion: version,
      installedContentRevision: archive.snapshotRevision, slug } };
    expect(await narrow()).toMatchObject(expected);
    // Drop only the new optional publication field to reproduce the durable v1 record on disk.
    const key = "skill_publications", catalog = node.application.store.findSetting<{
      format: 1; records: { id: string; publishedTreeRevision?: string }[] }>("service", "orchestrator", key)!.value;
    expect(catalog.records[0]?.publishedTreeRevision).toBe(archive.snapshotRevision);
    delete catalog.records[0]!.publishedTreeRevision;
    node.application.store.setSetting("service", "orchestrator", key, catalog);
    const rootDirectory = node.rootDirectory; await node.close({ removeRoot: false });
    node = await RealPiSystemFixture.start({ rootDirectory }); owner = { ...owner, clients: node.clients(owner.authKey) };
    expect(await narrow()).toMatchObject(expected);
    const source = (await owner.clients.skill.listSkillMarketSources({})).sources[0]!;
    await change(owner, { case: "removeSkillMarketSource", value: { sourceId: source.sourceId, expectedRevision: source.revision } });
    const after = await globalSkills(owner);
    expect(after.find(skill => skill.skillId === adopted.skillId)?.setupMarketOrigin).toMatchObject({
      sourceName: "production-market", slug: MARKET_SLUG, installedContentRevision: adopted.approvedRevision });
    expect(after.find(skill => skill.skillId === local.skillId)?.setupMarketOrigin).toBeUndefined();
  } finally { await node.close({ removeRoot: true }); }
});

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;
mounted("reviews global Skills on two paired services, installs the receiving catalog version and recovers the original toggle after the receiving service and page restart", {
  timeout: 240_000
}, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  let source: RealPiSystemFixture | undefined, browser: Browser | undefined;
  try {
    source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl], workspaceTrusted: true });
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const [from, to] = await Promise.all([source.pair("Source settings administrator"), destination.pair("Receiving settings administrator")]);
    const [fromEntry, toEntry] = await Promise.all([addMarket(source, from, "1.0.0", "Only in the source archive"),
      addMarket(destination, to, "1.1.0", "This is the receiving archive")]);
    expect(fromEntry.identity!.sourceId).not.toBe(toEntry.identity!.sourceId);
    const global = await install(from, fromEntry);
    await setEnabled(from, global, true);
    const project = (await from.clients.target.listTargets({ backendId: "pi" })).targets[0]!;
    const projectSkill = await install(from, fromEntry, project.targetId);
    const localName = "local-workflow";
    const localSource = await installLocalSkill(source, from, localName, "Only in the source directory");
    await setEnabled(from, localSource.skill, false);
    await installLocalSkill(source, from, "manual-guide");
    const localTarget = await installLocalSkill(destination, to, localName, "Keep this receiving directory");
    await expect(source.anonymous.skill.listSkills({ setupGlobalOnly: true })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const narrow = await from.clients.skill.listSkills({ setupGlobalOnly: true, page: { pageSize: 500 } });
    expect(narrow.setupGlobalOnly).toBe(true);
    expect(narrow.skills.find(skill => skill.skillId === global.skillId)).toMatchObject({ name: MARKET_SLUG, sourceLabel: MARKET_SLUG,
      enabled: true, setupMarketOrigin: { sourceName: "production-market", slug: MARKET_SLUG, installedVersion: "1.0.0",
        installedContentRevision: global.approvedRevision } });
    expect(narrow.skills.find(skill => skill.skillId === localSource.skill.skillId)?.setupMarketOrigin).toBeUndefined();
    expect(narrow.skills.some(skill => skill.skillId === projectSkill.skillId)).toBe(false);
    const ordinary = await from.clients.skill.listSkills({ page: { pageSize: 500 } });
    expect(ordinary.skills.some(skill => skill.skillId === projectSkill.skillId)).toBe(true);
    expect(ordinary.skills.every(skill => !skill.setupMarketOrigin)).toBe(true);
    expect(JSON.stringify(narrow.skills, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(fromEntry.identity!.sourceId);
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    context.setDefaultTimeout(20_000);
    await routeFixtureDiscovery(context, destination.baseUrl);
    const page = await context.newPage();
    await page.goto(destination.baseUrl + "/#/tasks"); await pairMountedNode(page, source, "Source for global Skills");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
      && reply.request().method() === "POST");
    await pairMountedNode(page, destination, "Receiving global Skills");
    const browserPair = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
    const requests: SubmitOperationRequest[] = [];
    page.on("request", req => {
      if (req.url() !== destination.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = req.postDataBuffer(); if (!body) return;
      const op = fromBinary(SubmitOperationRequestSchema, body), kind = op.mutation?.payload.case;
      if (kind === "installSkillMarketPlan" || kind === "setSkillEnabled") requests.push(op);
    });
    await page.goto(destination.baseUrl + "/#/settings/general");
    const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
    const preview = async () => { await settings.getByRole("combobox").selectOption({ index: 1 });
      await settings.getByRole("button", { name: "Preview source settings" }).click(); };
    await preview();
    const skills = settings.getByRole("region", { name: "Global Skills" });
    await expect.poll(() => settings.innerText(), { timeout: 20_000 }).toContain("This local Skill needs to be installed manually.");
    const market = skills.locator("article").filter({ has: page.getByText(MARKET_SLUG, { exact: true }) });
    await market.getByText("Receiving market production-market · v1.1.0").waitFor();
    await market.getByRole("button", { name: "Review Skill" }).click();
    await skills.getByRole("heading", { name: MARKET_SLUG + " · v1.1.0" }).waitFor();
    expect(requests).toEqual([]);
    await skills.getByRole("button", { name: "Install", exact: true }).click();
    await skills.getByText("The receiving node confirmed the requested setting.", { exact: false }).waitFor();
    expect(requests.map(req => req.mutation?.payload.case)).toEqual(["installSkillMarketPlan", "setSkillEnabled"]);
    const receiver = (await globalSkills(to)).find(skill => skill.name === MARKET_SLUG)!;
    expect(receiver).toMatchObject({ enabled: true, setupMarketOrigin: { installedVersion: "1.1.0", sourceName: "production-market" } });
    expect(await manifest(to, receiver)).toContain("This is the receiving archive");
    for (const original of requests) {
      const op = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: original.operationId })).operation!;
      expect(op).toMatchObject({ connectionId: browserPair.connection!.connectionId, state: OperationState.SUCCEEDED, mutation: original.mutation });
    }
    const local = skills.locator("article").filter({ has: page.getByText(localName, { exact: true }) });
    await local.getByRole("button", { name: "Review Skill" }).click();
    const submitEndpoint = destination.baseUrl + "/joko.v1.OperationService/SubmitOperation";
    const readEndpoint = destination.baseUrl + "/joko.v1.OperationService/GetOperation";
    await page.route(submitEndpoint, async route => { if (route.request().method() !== "POST") return route.continue();
      await route.fetch(); await route.abort("failed"); });
    await page.route(readEndpoint, route => route.abort("failed"));
    await skills.getByRole("button", { name: "Apply Skill setting" }).click();
    await skills.getByRole("button", { name: "Check original receipt" }).waitFor();
    expect(requests).toHaveLength(3);
    const original = requests[2]!, stored = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: original.operationId })).operation!;
    expect(stored).toMatchObject({ state: OperationState.SUCCEEDED, mutation: original.mutation });
    const disabled = (await globalSkills(to)).find(skill => skill.skillId === localTarget.skill.skillId)!;
    expect(disabled.enabled).toBe(false); expect(await manifest(to, disabled)).toContain("Keep this receiving directory");
    await setEnabled(to, disabled, true);
    await page.unroute(submitEndpoint); await page.unroute(readEndpoint);
    const connected = page.getByRole("button", { name: "Disconnect", exact: true });
    await connected.click();
    await page.locator(".connection-card").waitFor();
    await page.goto("about:blank");
    const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory });
    const restored = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: original.operationId })).operation!;
    expect(restored.result?.payload).toMatchObject({ case: "skill", value: { skill: { skillId: disabled.skillId, enabled: false,
      entityVersion: { revision: disabled.entityVersion!.revision } } } });
    await page.goto(destination.baseUrl + "/#/settings/general");
    const savedNodes = page.getByRole("button", { name: "Saved nodes", exact: true });
    await savedNodes.or(connected).first().waitFor();
    if (await savedNodes.isVisible()) {
      await savedNodes.click();
      await page.locator(".connection-card .profile-card").filter({ hasText: destination.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
      await waitForMountedConnection(page);
    }
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await expect.poll(() => settings.innerText(), { timeout: 15_000 }).toContain("Check original receipt");
    await skills.getByRole("button", { name: "Check original receipt" }).click();
    await expect.poll(() => settings.innerText(), { timeout: 15_000 }).toContain(localName + " · The receiving node confirmed the requested setting.");
    const reopened = { ...to, clients: destination.clients(to.authKey) };
    expect((await globalSkills(reopened)).find(skill => skill.skillId === disabled.skillId)?.enabled).toBe(true);
    expect(restored.requestSha256Hex).toBe(stored.requestSha256Hex);
    expect(requests).toHaveLength(3);
  } finally {
    const results = await Promise.allSettled([browser?.close(), source?.close(), destination.close({ removeRoot: true })]);
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Unable to close the Skill migration fixtures.");
  }
});

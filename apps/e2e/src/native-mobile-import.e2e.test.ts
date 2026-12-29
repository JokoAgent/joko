import { randomUUID } from "node:crypto";
import { capabilityNames, DeviceKind } from "@joko/contracts";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, waitFor } from "./fixture.js";
import { nativeHandoffProfiles } from "./native-mobile-handoff-fixture.js";
import { mobileImportCodexKey, mobileImportPiTitle, nativeMobileImportFixture } from "./native-mobile-import-fixture.js";
import { mobileFavoriteModel, nativeMobileModelProfile } from "./native-mobile-model-fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

it.each(["project", "managed"] as const)("checks native mobile history import into an existing %s root and an untrusted project", { timeout: 60_000 }, async kind => {
  const sources = nativeMobileImportFixture();
  const profile = nativeMobileModelProfile([{ key: capabilityNames.workspaceFiles, supported: true }]);
  const fixture = await OrchestratorE2eFixture.start({
    ...sources.fixtureOptions, profiles: nativeHandoffProfiles(profile), distinctBackendWorkspaceIds: true,
    ...(kind === "managed" && { initialWorkspaceKind: kind })
  });
  try {
    const owner = await fixture.pair("Import fixture manager", DeviceKind.WEB);
    const targetId = fixture.targetId(profile.id);
    const original = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: profile.id, targetId, displayName: "Original workspace PDF task", ...mobileFavoriteModel })));
    const imports = owner.clients.externalSessionImport;
    const pi = (await imports.scanExternalSessions({ source: "pi", force: true })).candidates;
    const codex = (await imports.scanExternalSessions({ source: "codex", force: true })).candidates;
    expect(pi).toMatchObject([{ title: mobileImportPiTitle }]);
    expect(codex).toMatchObject([{ key: mobileImportCodexKey }]);
    expect(pi[0]!.sizeBytes + codex[0]!.sizeBytes).toBeGreaterThan(1_073_741_824n);
    const requestId = randomUUID();
    await imports.startExternalSessionImport({ requestId, keys: [pi[0]!.key, mobileImportCodexKey] });
    const read = () => imports.getExternalSessionImportJob({ requestId });
    await waitFor(read, ({ job }) => job?.status === "running" && job.items.some(row => row.source === "pi" && row.status === "running"),
      "the native client's pending Pi source");
    sources.release();
    const { job } = await waitFor(read, value => value.job?.status === "done", "both original source receipts", 35_000);
    const results = job?.items.map(item => [item.source, item.status, item.issue]);
    if (kind === "managed") {
      expect(results).toEqual([["pi", "failed", "read-failed"], ["codex", "ready", undefined]]);
      expect(job?.items[0]?.sessionId).toBeUndefined();
      expect((await owner.clients.session.listSessions({})).sessions).toHaveLength(2);
      expect(fixture.application.store.getTarget(targetId).descriptor.managed).toBe(true);
      return;
    }
    expect(results).toEqual([["pi", "ready", undefined], ["codex", "ready", undefined]]);
    await sources.verify(fixture, owner, original);
  } finally { sources.release(); await fixture.close(); }
});

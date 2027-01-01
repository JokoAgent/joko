import { expect, it, vi } from "vitest";
import type { ConnectionsDetail, ConnectionsDraft, MemoryPreferencesDetail, PartnerConnectionsApi, PartnerMemoryApi } from "@joko/contracts";
import type { OperationApi, PartnerProfileView } from "./model.js";
import { applyTransferCapabilities, readTransferCapabilities, reviewTransferCapabilities } from "./partner-capability-transfer.js";

const signal = new AbortController().signal;
const profile = { id: "same", revision: 3n, homeTargetId: "destination", canonicalSessionId: "session", usesDirectoryDefaults: true,
  capabilities: { modelChain: [], planMode: true, permissionMode: "acceptEdits", inputHandoff: true } } as unknown as PartnerProfileView;
const source = { ...profile, homeTargetId: "original", capabilities: { ...profile.capabilities, inputHandoff: false } };
const choice = (...ids: string[]) => ({ mode: "allowlist" as const, ids });
const inherit = { mode: "inherit" as const, ids: [] };
const fixture = (row: PartnerProfileView) => {
  const origin = row === source;
  const owner = { partnerId: row.id, homeTargetId: row.homeTargetId, canonicalSessionId: row.canonicalSessionId!, revision: row.revision, readOnly: false };
  const prefs: MemoryPreferencesDetail = { owner: { ...owner, memoryEnabled: origin }, revision: 4n,
    enabled: origin, userContext: origin ? "never transfer this" : "private destination" };
  const connections: ConnectionsDetail = { owner, revision: 1n, catalogRevision: "catalog",
    mcp: origin ? choice("available", "missing", "offline") : choice("offline"),
    toolsets: origin ? inherit : choice(), skills: origin ? choice("private", "shared") : choice(),
    entries: [
      { kind: "skills", id: "private", personal: true, name: "Local", description: "private text", inherited: false, available: true },
      { kind: "skills", id: "shared", name: "Shared", inherited: false, available: true },
      { kind: "mcp", id: "available", name: "Web", inherited: true, available: true },
      { kind: "mcp", id: "offline", name: "Old", inherited: false, available: false },
      { kind: "mcp", id: origin ? "missing" : "different", name: "Studio", inherited: true, available: true }
    ] };
  const read = vi.fn(async () => connections);
  const preferences = vi.fn(async () => prefs);
  const save = vi.fn(async (base: ConnectionsDetail, draft: ConnectionsDraft) => ({ ...base, ...draft, revision: 2n }));
  const savePreferences = vi.fn(async () => ({ ...prefs, enabled: true, revision: 5n }));
  const updatePartner = vi.fn(async () => ({ partner: { ...row, revision: 4n, usesDirectoryDefaults: false,
    capabilities: { ...row.capabilities, inputHandoff: false } } }));
  const api = { partnerConnectionsApi: (): PartnerConnectionsApi => ({ read, save, ownerKey: "here" }),
    partnerMemoryApi: (): PartnerMemoryApi => ({ preferences, savePreferences, ownerKey: "here",
      read: vi.fn(), list: vi.fn(), save: vi.fn(), remove: vi.fn() }), updatePartner } as unknown as OperationApi;
  return { api, connections, read, prefs, preferences, save, savePreferences, updatePartner,
    inspect: () => readTransferCapabilities(api, row, "here", signal) };
};
it("copies a reviewed scheduler follow preference without leaving inherited model or permission settings", async () => {
  const a = fixture({ ...profile, homeTargetId: "original", allowSchedulerFollow: true }), b = fixture(profile);
  const review = reviewTransferCapabilities(await a.inspect(), await b.inspect());
  expect(review).toMatchObject({ follow: true, handoff: false, memory: false, changes: [] });
  b.updatePartner.mockResolvedValueOnce({ partner: { ...profile, revision: 4n, allowSchedulerFollow: true,
    capabilities: { ...profile.capabilities, inputHandoff: true } } });
  const result = await applyTransferCapabilities(b.api, profile, "here", review, a.inspect, signal, vi.fn());
  expect(result?.partner.usesDirectoryDefaults).toBe(true);
  expect(b.updatePartner).toHaveBeenCalledExactlyOnceWith(profile.id, 3n, { allowSchedulerFollow: true }, signal);
  expect(b.save).not.toHaveBeenCalled();
  expect(b.savePreferences).not.toHaveBeenCalled();
  await expect(applyTransferCapabilities(b.api, profile, "here", review,
    async () => ({ ...await a.inspect(), allowSchedulerFollow: false }), signal, vi.fn())).rejects.toThrow("reviewed settings changed");
  expect(b.updatePartner).toHaveBeenCalledTimes(1);
});

it("copies only destination references by kind and id and never forwards memory text, credentials, models or permissions", async () => {
  const a = fixture(source), b = fixture(profile);
  const original = await a.inspect();
  expect(original.memory).toEqual({ enabled: true, revision: 4n });
  expect(original.connections.entries.some(item => item.personal || item.description)).toBe(false);
  const review = reviewTransferCapabilities(original, await b.inspect());
  expect(review.missing.map(item => item.name)).toEqual(["private", "Studio", "Old"]);
  const guard = vi.fn();
  await applyTransferCapabilities(b.api, profile, "here", review, a.inspect, signal, guard);
  expect(guard).toHaveBeenCalledTimes(3);
  expect(b.save).toHaveBeenCalledExactlyOnceWith(review.target.connections, {
    skills: choice("shared"), mcp: choice("available", "offline"), toolsets: inherit }, signal);
  expect(b.savePreferences).toHaveBeenCalledExactlyOnceWith(b.prefs, { enabled: true }, signal);
  expect(b.updatePartner).toHaveBeenCalledExactlyOnceWith(profile.id, 3n, { usesDirectoryDefaults: false, inputHandoff: false }, signal);
  expect(a.save).not.toHaveBeenCalled();
  expect(a.savePreferences).not.toHaveBeenCalled();
});
it.each(["original", "target", "catalog", "memory", "disconnected", "confirmation"])("rejects a changed %s and stops later writes", async mode => {
  const a = fixture(source), b = fixture(profile);
  const review = reviewTransferCapabilities(await a.inspect(), await b.inspect());
  if (mode === "original") a.read.mockResolvedValueOnce({ ...a.connections, revision: 6n });
  if (mode === "target") b.read.mockResolvedValueOnce({ ...b.connections, owner: a.connections.owner });
  if (mode === "catalog") b.read.mockResolvedValueOnce({ ...b.connections, catalogRevision: "second" });
  if (mode === "memory") b.preferences.mockResolvedValueOnce({ ...b.prefs, revision: 9n });
  if (mode === "confirmation") b.save.mockResolvedValueOnce({ ...b.connections, revision: 2n });
  let writes = 0;
  await expect(applyTransferCapabilities(b.api, profile, "here", review, a.inspect, signal, () => {
    if (++writes === 2 && mode === "disconnected") throw new Error("switched");
  })).rejects.toThrow();
  expect(b.save).toHaveBeenCalledTimes(mode === "disconnected" || mode === "confirmation" ? 1 : 0);
  expect(b.savePreferences).not.toHaveBeenCalled();
  expect(b.updatePartner).not.toHaveBeenCalled();
});

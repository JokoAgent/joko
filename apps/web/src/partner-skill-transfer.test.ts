import { expect, it, vi } from "vitest";
import type { PartnerSkillsApi, PersonalSkillDetail, PersonalSkillsOwner } from "@joko/contracts";
import { applyTransferSkills, readTransferSkills, reviewTransferSkills } from "./partner-skill-transfer.js";

const signal = new AbortController().signal;
const source = { partnerId: "same", revision: 1n, homeTargetId: "a", canonicalSessionId: "first", readOnly: false };
const target = { ...source, homeTargetId: "b", canonicalSessionId: "second" };
function skill(owner: PersonalSkillsOwner, slug: string, enabled = true): PersonalSkillDetail {
  const name = "Name " + slug, description = "Review", body = "报告";
  return { owner, summary: { id: owner.homeTargetId + slug, slug, name, description, enabled, updatedAt: "",
    revision: 1n, contentRevision: "digest" }, name, description, body, bodyBytes: 6n, readOnly: false };
}
function machine(owner: PersonalSkillsOwner, items: PersonalSkillDetail[], incomplete = false) {
  const api = { ownerKey: owner.homeTargetId,
    list: vi.fn(async (_query: string, offset: number) => ({ owner, total: items.length, incomplete,
      skills: items.slice(offset, offset + 1).map(item => item.summary),
      ...(offset + 1 < items.length && { nextOffset: offset + 1 }) })),
    read: vi.fn(async id => items.find(entry => entry.summary.id === id)), save: vi.fn(),
    importSkill: vi.fn(), remove: vi.fn() } satisfies PartnerSkillsApi;
  const read = () => readTransferSkills(api, { id: owner.partnerId, ...owner }, signal);
  return { api, read };
}
async function setup(extra = skill(target, "only-here")) {
  const a = machine(source, [skill(source, "same"), skill(source, "new", false), skill(source, "updated")]);
  const b = machine(target, [extra, skill(target, "updated", false), skill(target, "same")]);
  const review = reviewTransferSkills(await a.read(), await b.read());
  return { a, b, review };
}
it.each([true, false])("reviews all pages, keeps identical entries and deletes only when selected (%s)", async prune => {
  const { a, b, review } = await setup();
  const confirm = vi.fn();
  await applyTransferSkills(review, b.api, a.read, b.read, prune, signal, confirm, vi.fn());
  expect(a.api.list.mock.calls.slice(0, 3).map(([, offset]) => offset)).toEqual([0, 1, 2]);
  expect(b.api.importSkill.mock.calls).toEqual([[target, skill(source, "new", false), undefined, signal],
    [target, skill(source, "updated"), skill(target, "updated", false).summary, signal]]);
  expect(b.api.remove.mock.calls).toEqual(prune ? [[skill(target, "only-here"), signal]] : []);
  expect(confirm.mock.calls.flat()).toEqual(prune ? ["new", "updated", "only-here"] : ["new", "updated"]);
  expect(a.api.remove).not.toHaveBeenCalled();
});
it.each(["omitted", "truncated", "missing", "locked", "target locked"])("blocks pruning if a skill was %s", async mode => {
  const a = machine(source, [skill(source, "new"), { ...skill(source, "shared"),
    readOnly: mode === "locked", bodyBytes: mode === "truncated" ? 9n : 6n }], mode === "omitted");
  if (mode === "missing") a.api.read.mockImplementation(async id => id === "ashared" ? undefined : skill(source, "new"));
  const b = machine(target, [skill(target, "private"), { ...skill(target, "shared", false), readOnly: mode === "target locked" }]);
  const review = reviewTransferSkills(await a.read(), await b.read());
  expect(review.incomplete).toBe(true);
  expect(review.removable).toEqual([]);
  await applyTransferSkills(review, b.api, a.read, b.read, true, signal, vi.fn(), vi.fn());
  expect(b.api.remove).not.toHaveBeenCalled();
  expect(b.api.importSkill.mock.calls.map(([, detail]) => detail.summary.slug)).toEqual(mode === "omitted" ? ["new", "shared"] : ["new"]);
});
it("rejects duplicated slugs, broken pagination, changed ownership and stale details", async () => {
  const x = skill(source, "x"), y = skill(source, "y");
  await expect(machine(source, [x, x]).read()).rejects.toThrow("Duplicate");
  const a = machine(source, [x, y]);
  a.api.list.mockResolvedValueOnce({ owner: source, total: 2, incomplete: false, skills: [x.summary] });
  await expect(a.read()).rejects.toThrow("catalog");
  a.api.read.mockResolvedValueOnce({ ...x, owner: target });
  await expect(a.read()).rejects.toThrow("owner");
  a.api.read.mockResolvedValueOnce({ ...x, summary: { ...x.summary, revision: 2n } });
  await expect(a.read()).rejects.toThrow("changed");
});
it.each(["source", "target", "revoked", "aborted", "second write", "before removal"])("stops a transfer after drift or failure (%s)", async mode => {
  const { a, b, review } = await setup(), confirm = vi.fn();
  const abort = new AbortController();
  if (mode === "source") a.api.read.mockResolvedValueOnce(undefined);
  if (mode === "target") b.api.read.mockResolvedValueOnce(undefined);
  if (mode === "revoked") a.api.read.mockRejectedValueOnce(new Error("Revoked"));
  if (mode === "aborted") abort.abort();
  if (mode === "second write") b.api.importSkill.mockResolvedValueOnce(skill(target, "new", false)).mockRejectedValueOnce(new Error("Lost"));
  if (mode === "before removal") b.api.importSkill.mockImplementationOnce(async () => { a.api.read.mockResolvedValueOnce(undefined); });
  await expect(applyTransferSkills(review, b.api, a.read, b.read, true, abort.signal, confirm, vi.fn())).rejects.toThrow();
  expect(confirm.mock.calls.flat()).toEqual(mode === "second write" ? ["new"] : mode === "before removal" ? ["new", "updated"] : []);
  expect(b.api.remove).not.toHaveBeenCalled();
  if (mode !== "second write" && mode !== "before removal") expect(b.api.importSkill).not.toHaveBeenCalled();
});

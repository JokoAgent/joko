import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { OperationalStore } from "./operational-store.js";
import { ProviderSharingStore, PROVIDER_SHARING_LINK_TTL, PROVIDER_SHARING_REQUEST_TTL } from "./provider-sharing-store.js";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function setup() {
  const database = new OperationalStore(":memory:"); let now = 1_000_000;
  const store = new ProviderSharingStore(database, () => now), person = { name: "Owner", avatarUrl: null };
  const issue = (key: string) => store.issue({ shareId: `share-${key}`, backendId: "native", providerId: "provider", providerName: "Provider", owner: person, linkDigest: hash(key) });
  const apply = (key: string, home = "recipient-home", credentialDigest = hash(`member-${key}`)) => store.apply({ id: `request-${key}`, linkDigest: hash(key), homeServerId: home, deviceId: "recipient-device",
    person: { name: "Recipient", avatarUrl: null }, requestDigest: hash(`request-${key}`), credentialDigest, pairingCode: "0123" }, "issuer-home");
  return { database, store, issue, apply, advance: (ms: number) => { now += ms; } };
}

it("preserves member token limits across restarts, unrelated access edits and pauses, and retires them with the member", () => {
  const s = setup();
  try {
    const { share } = s.issue("total"), request = s.apply("total");
    const current = s.store.get(s.store.decide(request.id, "approve", "member").shareId);
    const member = current.members[0]!;
    const save = (limit: number | null) => s.store.setMemberTokenLimit(share.id, member.id, current.revision, member.generation, limit);
    for (const limit of [0, -1, 0.1, 1_000_000_000_001, Number.NaN]) expect(() => save(limit)).toThrow();
    const maximum = 1_000_000_000_000;
    const saved = save(maximum);
    expect(() => save(null)).toThrow();
    const restarted = new ProviderSharingStore(s.database);
    const revision = saved.revision, generation = saved.members[0]!.generation;
    expect(generation).toBe(member.generation + 1);
    expect(restarted.setMemberTokenLimit(share.id, member.id, revision, generation, maximum)).toEqual(saved);
    const edited = restarted.setModelAccess(share.id, member.id, revision, generation, ["model"]);
    expect(edited.members[0]?.tokenLimit).toBe(maximum);
    const paused = restarted.setMember(share.id, member.id, edited.members[0]!.generation, "paused");
    expect(paused.members[0]?.tokenLimit).toBe(maximum);
    const removed = restarted.setMember(share.id, member.id, paused.members[0]!.generation, "removed");
    expect(removed.members[0]?.tokenLimit).toBeUndefined();
    expect(() => restarted.setMemberTokenLimit(share.id, member.id, removed.revision, removed.members[0]!.generation, 1)).toThrow();
    s.database.setSetting("service", "provider-sharing.host.v1", `share:${share.id}`, { ...saved, members: [{ ...member, tokenLimit: "1" }] });
    expect(() => restarted.get(share.id)).toThrow();
  } finally { s.database.close(); }
});

it("saves member limits atomically with model access, fences stale writers and preserves drafts for older clients", () => {
  const s = setup();
  try {
    const { share } = s.issue("limits"), request = s.apply("limits");
    const before = s.store.decide(request.id, "approve", "member");
    const current = s.store.get(before.shareId), member = current.members[0]!;
    const policy = { basis: "member-input-output-7d", enabled: false, recommendedModel: "small",
      rules: [{ id: "original", modelId: "model", maxPercent: 50 }] } as const;
    const saved = s.store.setModelAccess(share.id, member.id, current.revision, member.generation, ["model"], policy);
    const changed = saved.members[0]!;
    expect(changed.generation).toBe(member.generation + 1);
    expect(() => s.store.setModelAccess(share.id, member.id, current.revision, member.generation, [], policy)).toThrow();
    expect(s.store.setModelAccess(share.id, member.id, saved.revision, changed.generation, ["model"], policy)).toEqual(saved);
    const inherited = new ProviderSharingStore(s.database).setModelAccess(share.id, member.id, saved.revision, changed.generation, undefined);
    expect(inherited.members[0]?.budget).toEqual(policy);
    const paused = s.store.setMember(share.id, member.id, inherited.members[0]!.generation, "paused");
    expect(paused.members[0]?.budget).toEqual(policy);
    const removed = s.store.setMember(share.id, member.id, paused.members[0]!.generation, "removed");
    expect(removed.members[0]?.budget).toBeUndefined();
    s.database.setSetting("service", "provider-sharing.host.v1", `share:${share.id}`,
      { ...saved, members: [{ ...changed, budget: { ...policy, rules: [policy.rules[0], policy.rules[0]] } }] });
    expect(() => s.store.get(share.id)).toThrow();
  } finally { s.database.close(); }
});

it("keeps a private Provider member note through pause and reload, discards it on departure and never carries it to a new membership", () => {
  const s = setup();
  try {
    const { share } = s.issue("one");
    s.store.decide(s.apply("one").id, "approve", "original");
    const before = s.store.get(share.id);
    const saved = s.store.setMemberNote(share.id, "original", 1, 0, "Design");
    expect(saved.revision).toBe(before.revision);
    expect(saved.members[0]).toMatchObject({ generation: 1, ownerNote: { text: "Design", revision: 1 } });
    const again = new ProviderSharingStore(s.database, () => 1_000_000);
    expect(again.get(share.id)).toEqual(saved);
    expect(() => again.setMemberNote(share.id, "original", 1, 0, "stale")).toThrow();
    for (const bad of ["a".repeat(81), "bad\nnote", " not trimmed"]) {
      expect(() => again.setMemberNote(share.id, "original", 1, 1, bad)).toThrow();
    }
    const paused = again.setMember(share.id, "original", 1, "paused");
    expect(paused.members[0]!.ownerNote).toEqual({ text: "Design", revision: 1 });
    expect(() => again.setMemberNote(share.id, "original", 1, 1, "stale")).toThrow();
    const cleared = again.setMemberNote(share.id, "original", 2, 1, "");
    expect(cleared.members[0]!.ownerNote).toEqual({ text: "", revision: 2 });
    expect(() => again.setMemberNote(share.id, "original", 2, 0, "stale")).toThrow();
    again.setMemberNote(share.id, "original", 2, 2, "Design");
    again.setMember(share.id, "original", 2, "removed");
    expect(again.get(share.id).members[0]!.ownerNote).toBeUndefined();
    expect(() => again.setMemberNote(share.id, "original", 3, 0, "removed")).toThrow();
    s.issue("two");
    again.decide(s.apply("two").id, "approve", "new-member");
    expect(again.get(share.id).members[1]!.ownerNote).toBeUndefined();
  } finally { s.database.close(); }
});

it("withdraws only the original unused Provider invitation and preserves a racing application", () => {
  const s = setup();
  try {
    const { share, link } = s.issue("first");
    const other = s.issue("second").link;
    expect(() => s.store.revokeLink("another-share", link.digest)).toThrow();
    expect(s.store.invitations(share.id)).toHaveLength(2);
    s.store.revokeLink(share.id, link.digest);
    expect(() => s.apply("first")).toThrow();
    expect(s.store.invitations(share.id)).toEqual([other]);
    const pending = s.apply("second");
    expect(() => s.store.revokeLink(share.id, other.digest)).toThrow();
    expect(s.store.request(pending.id).status).toBe("pending");
    const late = s.issue("late").link;
    s.advance(PROVIDER_SHARING_LINK_TTL);
    expect(s.store.invitations(share.id)).toEqual([]);
    expect(() => s.store.revokeLink(share.id, late.digest)).toThrow();
  } finally { s.database.close(); }
});

it("keeps credential and member indexes pinned through another approval and retirement", () => {
  const s = setup();
  try {
    const { share } = s.issue("first"), original = s.apply("first");
    s.store.decide(original.id, "approve", "member-first");
    s.issue("next");
    const next = s.apply("next", "second-home");
    expect(() => s.store.decide(next.id, "approve", "member-first")).toThrow();
    expect(s.store.request(next.id).status).toBe("pending");
    s.issue("same-credential");
    const repeated = s.apply("same-credential", "third-home", original.credentialDigest);
    expect(() => s.store.decide(repeated.id, "approve", "member-third")).toThrow();
    expect(s.store.lookupCredential(original.credentialDigest).member.id).toBe("member-first");
    s.store.setMember(share.id, "member-first", 1, "removed");
    expect(s.database.findSetting("service", "provider-sharing.host.v1", `member-index:${original.credentialDigest}`)).toBeUndefined();
    expect(() => s.store.decide(repeated.id, "approve", "member-third")).toThrow();
    expect(s.store.decide(next.id, "approve", "member-second").status).toBe("approved");
  } finally { s.database.close(); }
});
it("persists member model selections without widening empty or malformed grants", () => {
  const s = setup(); try {
    const { share } = s.issue("models"), request = s.apply("models"); s.store.decide(request.id, "approve", "member");
    const before = s.store.get(share.id), member = before.members[0]!;
    const proof = { shareId: share.id, memberId: member.id, generation: member.generation, credentialDigest: member.credentialDigest };
    const denied = s.store.setModelAccess(share.id, member.id, before.revision, member.generation, []);
    expect(denied.members[0]!.modelIds).toEqual([]); expect(() => s.store.authorize(proof)).toThrow();
    expect(() => s.store.setModelAccess(share.id, member.id, before.revision, member.generation, ["model"])).toThrow();
    const selected = s.store.setModelAccess(share.id, member.id, denied.revision, denied.members[0]!.generation, ["model", "temporarily-missing"]);
    expect(new ProviderSharingStore(s.database).get(share.id).members[0]!.modelIds).toEqual(["model", "temporarily-missing"]);
    expect(() => s.store.setModelAccess(share.id, member.id, selected.revision, selected.members[0]!.generation, ["model", "model"])).toThrow();
    const inherited = s.store.setModelAccess(share.id, member.id, selected.revision, selected.members[0]!.generation, undefined);
    expect(inherited.members[0]!.modelIds).toBeUndefined(); expect(() => s.store.authorize(proof)).toThrow();
    const bad = { ...inherited, members: [{ ...inherited.members[0]!, modelIds: "all" }] };
    s.database.setSetting("service", "provider-sharing.host.v1", `share:${share.id}`, bad);
    expect(() => s.store.get(share.id)).toThrow();
  } finally { s.database.close(); }
});
it("retires member proofs, pending requests and unused links together during trusted node recovery", () => {
  const s = setup(); try {
    const first = s.issue("approved"), applied = s.apply("approved"); s.store.decide(applied.id, "approve", "member");
    s.issue("pending"); const pending = s.apply("pending", "second-home"); s.issue("unused");
    const member = s.store.lookupCredential(applied.credentialDigest).member;
    const proof = { shareId: first.share.id, memberId: member.id, generation: member.generation, credentialDigest: member.credentialDigest };
    expect(s.store.authorize(proof).member.status).toBe("active");
    s.store.revokeAllAccess();
    expect(() => s.store.authorize(proof)).toThrow(); expect(() => s.store.lookupCredential(member.credentialDigest, true)).toThrow();
    expect(s.store.request(pending.id).status).toBe("rejected"); expect(() => s.store.decide(pending.id, "approve", "late-member")).toThrow();
    expect(() => s.apply("unused", "third-home")).toThrow();
    expect(s.store.get(first.share.id)).toMatchObject({ backendId: "native", providerId: "provider", members: [{ id: "member", status: "removed" }] });
    expect(s.store.revokeAllAccess()).toEqual({ members: 0, requests: 0, invitations: 0 });
  } finally { s.database.close(); }
});
it("atomically locks only the first submitted applicant and keeps the original four digit receipt", () => {
  const s = setup(); try {
    s.issue("first"); const original = s.apply("first");
    const retry = s.store.apply({ id: original.id, linkDigest: original.linkDigest, homeServerId: original.homeServerId, deviceId: original.deviceId,
      person: original.person, requestDigest: original.requestDigest, credentialDigest: original.credentialDigest, pairingCode: "9999" }, "issuer-home");
    expect(retry.pairingCode).toBe("0123");
    expect(() => s.store.apply({ ...original, id: "second-request", homeServerId: "other-home" }, "issuer-home")).toThrow();
    s.store.withdraw(original.id, original.requestDigest);
    expect(s.store.link(original.linkDigest).state).toBe("withdrawn"); expect(() => s.apply("first", "other-home")).toThrow();
    expect(s.store.list()[0]!.members).toEqual([]);
  } finally { s.database.close(); }
});
it("expires each unused invitation after 24 hours and starts a fresh 24 hours at the first application", () => {
  const s = setup();
  try {
    const { link, share } = s.issue("unused");
    s.issue("pending");
    expect(PROVIDER_SHARING_LINK_TTL).toBe(86_400_000);
    expect(link.expiresAt - link.createdAt).toBe(86_400_000);
    s.advance(PROVIDER_SHARING_LINK_TTL - 1);
    expect(s.store.invitations(share.id)).toHaveLength(2);
    const pending = s.apply("pending");
    expect(pending.expiresAt - pending.createdAt).toBe(86_400_000);
    s.advance(1); s.store.expire();
    expect(s.store.invitations(share.id)).toEqual([]);
    expect(() => s.apply("unused")).toThrow();
    expect(s.store.request(pending.id).status).toBe("pending");
    s.advance(PROVIDER_SHARING_REQUEST_TTL - 2); s.store.expire();
    expect(s.store.request(pending.id).status).toBe("pending");
    s.advance(1); s.store.expire();
    expect(s.store.request(pending.id).status).toBe("expired");
    expect(() => s.store.decide(pending.id, "approve", "member")).toThrow();
    expect(s.store.link(pending.linkDigest).state).toBe("expired");
  } finally { s.database.close(); }
});

it("does not extend an existing short invitation on restart", () => {
  const s = setup();
  try {
    const { share, link } = s.issue("legacy");
    s.database.setSetting("service", "provider-sharing.host.v1", "link:" + link.digest, {
      ...link, expiresAt: link.createdAt + 300_000
    });
    let time = link.createdAt + 299_999;
    const reopened = new ProviderSharingStore(s.database, () => time);
    expect(reopened.invitations(share.id)).toHaveLength(1);
    time++;
    reopened.expire();
    expect(reopened.link(link.digest).state).toBe("expired");
  } finally { s.database.close(); }
});
it("keeps a continuous reshare but rejects a delayed decision after the same recipient is withdrawn and proposed again", () => {
  const s = setup();
  try {
    const { share } = s.issue("first"), request = s.apply("first");
    s.store.decide(request.id, "approve", "member");
    const { member } = s.store.lookupCredential(request.credentialDigest);
    const proof = { shareId: share.id, memberId: member.id, generation: member.generation, credentialDigest: member.credentialDigest };
    const device = "group-computer", entry = { key: "recipient_person_key_1", person: { name: "Third person", avatarUrl: null } };
    const original = s.store.syncReshares(proof, device, [entry])[0]!;
    expect(s.store.syncReshares(proof, device, [entry])).toEqual([original]);
    expect(s.store.syncReshares(proof, device, [])).toEqual([]);
    const replacement = s.store.syncReshares(proof, device, [entry])[0]!;
    expect(() => s.store.decideReshare(original.id, "approved")).toThrow();
    expect(replacement.id).not.toBe(original.id);
    expect(s.store.reshares()).toEqual([{ ...replacement, state: "pending" }]);
    expect(() => s.store.assertReshare(proof, device, entry.key)).toThrow();
    s.store.decideReshare(replacement.id, "approved");
    s.store.assertReshare(proof, device, entry.key);
  } finally { s.database.close(); }
});
it("fences every grant generation, retains pause consent, and never resurrects consent on readmission", () => {
  const s = setup(); try {
    const { share } = s.issue("first"), request = s.apply("first"); s.store.decide(request.id, "approve", "member");
    let { member } = s.store.lookupCredential(request.credentialDigest), proof = { shareId: share.id, memberId: member.id, generation: member.generation, credentialDigest: member.credentialDigest };
    s.store.syncReshares(proof, "group-computer", [{ key: "recipient_person_key_1", person: { name: "Third person", avatarUrl: null } }]);
    const consent = s.store.reshares()[0]!; s.store.decideReshare(consent.id, "approved"); s.store.assertReshare(proof, "group-computer", consent.key);
    s.store.setMember(share.id, member.id, member.generation, "paused"); expect(() => s.store.authorize(proof)).toThrow(); expect(s.store.reshares()[0]!.state).toBe("approved");
    member = s.store.lookupCredential(request.credentialDigest, true).member; s.store.setMember(share.id, member.id, member.generation, "active");
    member = s.store.lookupCredential(request.credentialDigest).member; proof = { ...proof, generation: member.generation }; s.store.assertReshare(proof, "group-computer", consent.key);
    s.store.setMember(share.id, member.id, member.generation, "removed"); expect(s.store.reshares()).toEqual([]); expect(() => s.store.lookupCredential(member.credentialDigest)).toThrow();
    s.issue("again"); const next = s.apply("again"); s.store.decide(next.id, "approve", "ignored-new-member-id"); const replacement = s.store.lookupCredential(next.credentialDigest).member;
    expect(replacement.id).not.toBe(member.id); expect(replacement.incarnation).toBe(member.incarnation + 1); expect(() => s.store.authorize(proof)).toThrow();
    const nextProof = { ...proof, memberId: replacement.id, generation: replacement.generation, credentialDigest: replacement.credentialDigest };
    s.store.syncReshares(nextProof, "group-computer", [{ key: consent.key, person: consent.person }]); expect(s.store.reshares()[0]!.state).toBe("pending");
    s.store.syncReshares(nextProof, "group-computer", []); expect(s.store.reshares()).toEqual([]);
    const privateRows = JSON.stringify(s.database.listSettings("service", "provider-sharing.host.v1").map(row => row.value));
    expect(privateRows).not.toContain('"connectionId"'); expect(privateRows).not.toContain('"authKey"');
  } finally { s.database.close(); }
});

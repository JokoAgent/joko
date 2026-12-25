import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import { PartnerGroupViewController, GetPartnerGroupResponseSchema, ListPartnerGroupsResponseSchema,
  insertPartnerGroupMention, retainPartnerGroupTrackedMentions, resolvePartnerGroupMentions } from "../dist/index.js";

test("keeps a pick on its own occurrence as identical tokens move, are replaced or are deleted", () => {
  const members = [{ partnerId: "person", name: "all" }];
  const resolve = (text, tracked) => resolvePartnerGroupMentions(text, { members, allLabels: ["all"], tracked });
  const first = insertPartnerGroupMention("@", { start: 0, end: 1 }, "all", [], "person");
  const text = "@all @all ";
  assert.deepEqual(resolve(text, first.tracked), { all: true, partnerIds: ["person"] });
  const erasedFirst = retainPartnerGroupTrackedMentions(text, first.text, first.tracked, { start: 0, end: 5 });
  assert.deepEqual(resolve(first.text, erasedFirst), { all: true, partnerIds: [] });
  const shifted = retainPartnerGroupTrackedMentions(first.text, text, first.tracked, { start: 0, end: 0 });
  assert.equal(shifted[0].start, 5);
  const repicked = insertPartnerGroupMention(text, { start: 5, end: 9 }, "all", shifted);
  assert.deepEqual(resolve(repicked.text, repicked.tracked), { all: true, partnerIds: [] });
});

test("retains a picked broadcast name while recognizing separate typed broadcast aliases", () => {
  const pick = insertPartnerGroupMention("@", { start: 0, end: 1 }, "ALL", [], "person");
  const input = { members: [{ partnerId: "person", name: "Writer" }], tracked: pick.tracked };
  assert.deepEqual(resolvePartnerGroupMentions(pick.text, input), { all: false, partnerIds: ["person"] });
  for (const label of ["ALL", "Everyone", "所有伙伴", "全員", "모두"]) {
    assert.deepEqual(resolvePartnerGroupMentions(pick.text + "@" + label, input), { all: true, partnerIds: ["person"] });
  }
});

const group = { id: "group-one", revision: { value: 1n }, name: "Project", members: [{ partnerId: "first", name: "First" }, { partnerId: "second", name: "Second" }] };
function api() {
  const reads = []; let before = [];
  return { reads, setBefore: value => { before = value; }, ownerKey: "node-one",
    list: async () => create(ListPartnerGroupsResponseSchema, { revision: { value: 1n }, groups: [group], changeSequence: 1n }),
    get: async (_id, cursor) => create(GetPartnerGroupResponseSchema, { detail: { group, hasMoreBefore: cursor === undefined,
      messages: (cursor === undefined ? [4n, 5n] : before).map(sequence => ({ id: `message-${sequence}`, sequence, content: `Reply ${sequence}` })) } }),
    changes: async function* (_after, signal) { if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); },
    markRead: async (id, sequence) => { reads.push([id, sequence]); } };
}
async function ready(view) { for (let i = 0; i < 50; i++) { if (view.state.status === "ready" && view.state.detail) return; await new Promise(resolve => setImmediate(resolve)); } throw Error("view did not become ready"); }
test("loading and pagination never acknowledge unseen messages and preserve the latest timeline", async () => {
  const source = api(), view = new PartnerGroupViewController(source); source.setBefore([2n, 3n]); view.select(group.id); view.setActive(true); await ready(view);
  assert.deepEqual(source.reads, []); await view.older(); assert.deepEqual(view.state.detail.detail.messages.map(item => item.sequence), [2n, 3n, 4n, 5n]);
  await view.refresh(); assert.deepEqual(view.state.detail.detail.messages.map(item => item.sequence), [2n, 3n, 4n, 5n]); assert.deepEqual(source.reads, []);
  view.markVisible(4n); view.markVisible(3n); view.markVisible(5n); view.markVisible(99n);
  assert.deepEqual(source.reads, [[group.id, 4n], [group.id, 5n]]); view.dispose();
});
test("background retirement rejects late effects and the same current view can reactivate", async () => {
  const view = new PartnerGroupViewController(api()); view.select(group.id); view.setActive(true); await ready(view); let finish;
  const action = view.action(() => new Promise(resolve => { finish = resolve; }), false, true); assert.equal(view.state.busy, true); view.setActive(false); finish(true);
  await assert.rejects(action, /owner changed/); assert.equal(view.state.busy, false); view.setActive(true); await ready(view); assert.equal(await view.action(async () => true), true); view.dispose();
});

async function settle() { for (let index = 0; index < 20; index++) await Promise.resolve(); }
test("reconnects the original group to fresh reads and actions without accepting a different authority", async () => {
  const first = api(), next = api(), view = new PartnerGroupViewController(first);
  const connection = new AbortController();
  first.connectionSignal = connection.signal;
  try {
    view.select(group.id); view.setActive(true); await ready(view);
    view.setActive(false);
    connection.abort();
    view.setActive(true);
    assert.equal(view.state.status, "offline");
    assert.throws(() => view.setActive(true, { ...next, ownerKey: "node-two" }), /owner changed/);
    assert.equal(view.api, first);
    let finish;
    const original = next.get;
    next.get = (...args) => new Promise(resolve => { finish = () => resolve(original(...args)); });
    view.setActive(true, next);
    await settle();
    assert.equal(view.state.selectedId, group.id);
    assert.equal(view.state.refreshing, true);
    finish(); await settle();
    assert.equal(view.state.refreshing, false);
    view.markVisible(5n);
    assert.deepEqual(next.reads, [[group.id, 5n]]);
    assert.deepEqual(first.reads, []);
    assert.equal(await view.action(async () => view.api, false, true), next);
  } finally { view.dispose(); }
});
test("retries a visible cursor on the new connection even when its old acknowledgement settles late", async () => {
  const first = api(), next = api(), view = new PartnerGroupViewController(first);
  let fail;
  first.markRead = () => new Promise((_, reject) => { fail = reject; });
  try {
    view.select(group.id); view.setActive(true); await ready(view);
    view.markVisible(5n); view.setActive(false);
    view.setActive(true, next); await settle();
    assert.deepEqual(next.reads, []);
    view.markVisible(5n);
    assert.deepEqual(next.reads, [[group.id, 5n]]);
    fail(new Error("Connection retired")); await settle();
    view.markVisible(5n);
    assert.deepEqual(next.reads, [[group.id, 5n]]);
  } finally { view.dispose(); }
});
for (const code of [7, 12, 16]) test(`stops polling and retires group content on Connect code ${code} until reactivated`, async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = api(), view = new PartnerGroupViewController(first);
  try {
    view.select(group.id); view.setActive(true); await settle();
    assert.equal(view.group().id, group.id);
    let attempts = 0;
    first.list = async () => { attempts++; throw Object.assign(new Error("Group access changed."), { code }); };
    await view.refresh();
    assert.equal(view.state.status, "error");
    assert.equal(view.state.unsupported, code === 12);
    assert.equal(view.state.catalog, undefined);
    assert.equal(view.state.detail, undefined);
    assert.equal(view.state.refreshing, false);
    view.markVisible(5n);
    context.mock.timers.tick(2_000); await settle();
    assert.equal(attempts, 1);
    assert.deepEqual(first.reads, []);
    const restored = api();
    view.setActive(true, restored); await settle();
    assert.notEqual(view.state.unsupported, true);
    assert.equal(view.group().id, group.id);
    assert.equal(view.state.error, undefined);
  } finally { view.dispose(); }
});
test("retires visible history after a denied older page and lets the directory refresh explicitly", async () => {
  const source = api(), view = new PartnerGroupViewController(source);
  try {
    view.select(group.id); view.setActive(true); await ready(view);
    const get = source.get;
    source.get = async (id, cursor) => {
      if (cursor) throw Object.assign(new Error("Group access changed."), { code: 7 });
      return get(id, cursor);
    };
    await view.older();
    assert.equal(view.state.status, "error");
    assert.equal(view.state.catalog, undefined);
    assert.equal(view.state.detail, undefined);
    assert.equal(view.state.busy, false);
    view.markVisible(5n);
    assert.deepEqual(source.reads, []);
    view.select(undefined);
    assert.equal(view.state.error, "Group access changed.");
    await view.refresh(); await settle();
    assert.equal(view.state.status, "ready");
    assert.equal(view.state.catalog.groups[0].id, group.id);
    assert.equal(view.state.error, undefined);
    assert.equal(view.state.detail, undefined);
  } finally { view.dispose(); }
});
test("ignores a denied detail for a group the user already left", async () => {
  const source = api(), view = new PartnerGroupViewController(source);
  const next = { ...group, id: "group-two" };
  source.list = async () => create(ListPartnerGroupsResponseSchema, { groups: [group, next], changeSequence: 1n });
  let deny;
  source.get = async id => {
    if (id === group.id) await new Promise((_, reject) => { deny = reject; });
    return create(GetPartnerGroupResponseSchema, { detail: { group: next } });
  };
  try {
    view.select(group.id); view.setActive(true); await settle();
    view.select(next.id); deny(Object.assign(new Error("Group access changed."), { code: 7 }));
    await settle();
    assert.equal(view.state.status, "ready");
    assert.equal(view.group().id, next.id);
    assert.equal(view.state.error, undefined);
  } finally { view.dispose(); }
});
test("reopening a group can load its new detail before the original read rejects", async () => {
  const source = api(), view = new PartnerGroupViewController(source), get = source.get;
  let deny, original;
  source.get = async (id, cursor, signal) => {
    if (!original) {
      original = signal;
      await new Promise((_, reject) => { deny = reject; });
    }
    return get(id, cursor);
  };
  try {
    view.select(group.id); view.setActive(true); await settle();
    view.select(undefined); view.select(group.id); await settle();
    assert.equal(original.aborted, true);
    assert.equal(view.group()?.id, group.id);
    deny(Object.assign(new Error("Previous access expired."), { code: 7 })); await settle();
    assert.equal(view.state.status, "ready");
    assert.equal(view.group()?.id, group.id);
    assert.equal(view.state.error, undefined);
  } finally { view.dispose(); }
});
for (const outcome of ["messages", "denial"]) {
  test(`reopening the same group retires a previous visit's older page and late ${outcome}`, async () => {
    const source = api(), view = new PartnerGroupViewController(source);
    try {
      view.select(group.id); view.setActive(true); await ready(view);
      const get = source.get;
      source.setBefore([2n, 3n]);
      let finish, original;
      source.get = async (id, cursor, signal) => {
        if (cursor !== undefined) {
          original = signal;
          await new Promise(resolve => { finish = resolve; });
          if (outcome === "denial") throw Object.assign(new Error("Previous access expired."), { code: 7 });
        }
        return get(id, cursor);
      };
      const page = view.older();
      view.select(undefined); view.select(group.id); await ready(view);
      finish(); await page; await settle();
      assert.equal(view.state.status, "ready");
      assert.equal(view.state.error, undefined);
      assert.deepEqual(view.state.detail.detail.messages.map(row => row.sequence), [4n, 5n]);
      assert.equal(view.state.busy, false);
      assert.deepEqual(source.reads, []);
      assert.equal(original.aborted, true);
    } finally { view.dispose(); }
  });
}
test("a directory removal retires the older page without waiting for the old server or hiding the list", async () => {
  const source = api(), view = new PartnerGroupViewController(source);
  try {
    view.select(group.id); view.setActive(true); await ready(view);
    let original;
    source.get = async (_id, _cursor, signal) => {
      original = signal;
      return new Promise(() => {});
    };
    const page = view.older();
    source.list = async () => create(ListPartnerGroupsResponseSchema, { groups: [], changeSequence: 2n });
    await view.refresh();
    assert.equal(original.aborted, true);
    await page;
    assert.equal(view.state.status, "ready");
    assert.deepEqual(view.state.catalog.groups, []);
    assert.equal(view.state.selectedId, undefined);
    assert.equal(view.state.detail, undefined);
    assert.equal(view.state.busy, false);
  } finally { view.dispose(); }
});
test("refreshes a changed group projection at a stable cursor and never orders digests as revisions", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = api(), view = new PartnerGroupViewController(source);
  let name = "First", digest = "f", sequence = 8n, detailSequence = 8n, reads = 0;
  const projected = () => ({ ...group, name, projectionDigest: digest.repeat(64) });
  source.list = async () => create(ListPartnerGroupsResponseSchema, { revision: { value: 1n }, groups: [projected()], changeSequence: sequence });
  source.get = async () => { reads++; return create(GetPartnerGroupResponseSchema, { detail: { group: projected() }, changeSequence: detailSequence }); };
  view.select(group.id); view.setActive(true); await settle();
  assert.equal(view.group().name, "First");
  name = "Renamed"; digest = "a";
  context.mock.timers.tick(1000); await settle();
  assert.equal(view.group().name, "Renamed"); assert.equal(reads, 2);
  context.mock.timers.tick(1000); await settle(); assert.equal(reads, 2);
  sequence = 7n; name = "Old"; digest = "e"; context.mock.timers.tick(1000); await settle();
  assert.equal(view.state.catalog.groups[0].name, "Renamed"); assert.equal(reads, 2);
  sequence = 9n; detailSequence = 7n; context.mock.timers.tick(1000); await settle();
  assert.equal(view.group().name, "Renamed");
  name = "Current"; detailSequence = 9n; context.mock.timers.tick(1000); await settle();
  assert.equal(view.group().name, "Current"); view.dispose();
});
test("finite observation discovers a later group from an empty directory without opening a change stream", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = api(); let groups = [], sequence = 0n, lists = 0, streams = 0;
  source.list = async () => { lists++; return create(ListPartnerGroupsResponseSchema, { revision: { value: sequence + 1n }, groups, changeSequence: sequence }); };
  source.changes = async function* () { streams++; };
  const view = new PartnerGroupViewController(source); view.setActive(true); await settle();
  assert.equal(view.state.status, "ready"); assert.deepEqual(view.state.catalog.groups, []); assert.equal(lists, 1); assert.equal(streams, 0);
  groups = [group]; sequence = 1n;
  context.mock.timers.tick(999); await settle(); assert.equal(lists, 1);
  context.mock.timers.tick(1); await settle(); assert.equal(lists, 2); assert.equal(view.state.catalog.groups[0].id, group.id);
  view.setActive(false); context.mock.timers.tick(10_000); await settle(); assert.equal(lists, 2); view.dispose();
});
test("one finite refresh observes member, message and interaction changes and coalesces confirmed action reads", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = api(); let sequence = 1n, gets = 0, lists = 0, finishList, confirmed = false;
  source.list = async () => { lists++; const captured = sequence; if (lists === 3) await new Promise(resolve => { finishList = resolve; });
    return create(ListPartnerGroupsResponseSchema, { revision: { value: captured }, groups: [{ ...group, name: `Project ${captured}` }], changeSequence: captured }); };
  source.get = async () => { gets++; return create(GetPartnerGroupResponseSchema, { detail: { group: { ...group, name: `Project ${sequence}` },
    messages: [{ id: `message-${sequence}`, sequence, content: `Reply ${sequence}` }] }, interactions: sequence > 1n ? [{ partnerId: "first", sessionId: "lane-one", generation: sequence }] : [] }); };
  const view = new PartnerGroupViewController(source); view.select(group.id); view.setActive(true); await settle();
  assert.equal(gets, 1);
  context.mock.timers.tick(1_000); await settle(); assert.equal(lists, 2); assert.equal(gets, 1);
  context.mock.timers.tick(1_000); await settle(); assert.equal(lists, 3);
  const catalogs = []; view.subscribe(() => { if (confirmed) catalogs.push(view.state.catalog.changeSequence); });
  const action = view.action(async () => { sequence = 2n; confirmed = true; return "confirmed"; }); await settle();
  assert.equal(lists, 3); finishList(); await action; await settle();
  assert.equal(lists, 4); assert.equal(view.state.detail.detail.group.name, "Project 2");
  assert.equal(view.state.detail.detail.messages.at(-1).content, "Reply 2"); assert.equal(view.state.detail.interactions[0].generation, 2n);
  assert.ok(catalogs.length > 0); assert.ok(catalogs.every(value => value === 2n));
  view.dispose();
});
test("read deadlines abort the exact request and retry only after it settles while rejecting retired answers", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = api(), reads = [];
  source.list = signal => new Promise(resolve => reads.push({ signal, resolve }));
  const view = new PartnerGroupViewController(source); view.setActive(true); await settle(); assert.equal(reads.length, 1);
  context.mock.timers.tick(4_999); await settle(); assert.equal(reads.length, 1); assert.equal(reads[0].signal.aborted, false);
  context.mock.timers.tick(1); await settle(); assert.equal(reads[0].signal.aborted, true); assert.equal(view.state.status, "error");
  context.mock.timers.tick(999); await settle(); assert.equal(reads.length, 1);
  context.mock.timers.tick(1); await settle(); assert.equal(reads.length, 2);
  reads[0].resolve(create(ListPartnerGroupsResponseSchema, { revision: { value: 99n }, groups: [{ ...group, name: "Expired" }], changeSequence: 99n }));
  await settle(); assert.equal(view.state.catalog, undefined);
  view.setActive(false); assert.equal(reads[1].signal.aborted, true);
  reads[1].resolve(create(ListPartnerGroupsResponseSchema, { revision: { value: 2n }, groups: [group], changeSequence: 2n }));
  await settle(); assert.equal(view.state.status, "offline"); assert.equal(view.state.catalog, undefined);
  context.mock.timers.tick(10_000); await settle(); assert.equal(reads.length, 2); view.dispose();
});

test("selecting another group retires an in-flight detail and reads the current selection without another directory request", async () => {
  const source = api(), next = { ...group, id: "group-two", name: "Second" }; let lists = 0, finishOld;
  source.list = async () => { lists++; return create(ListPartnerGroupsResponseSchema, { revision: { value: 1n }, groups: [group, next], changeSequence: 1n }); };
  source.get = async id => {
    if (id === group.id) await new Promise(resolve => { finishOld = resolve; });
    return create(GetPartnerGroupResponseSchema, { detail: { group: id === group.id ? group : next } });
  };
  const view = new PartnerGroupViewController(source); view.select(group.id); view.setActive(true); await settle();
  view.select(next.id); finishOld(); await settle();
  assert.equal(lists, 1); assert.equal(view.state.selectedId, next.id); assert.equal(view.state.detail.detail.group.id, next.id); view.dispose();
});

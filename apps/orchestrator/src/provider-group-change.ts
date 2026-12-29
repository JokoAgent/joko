import { ProviderGroupStrategy, type ProviderGroupChange } from "@joko/contracts";
import { assertProviderGroupConfig, type ProviderGroupConfig, type ProviderGroupMember } from "@joko/store";
import { providerGroupDefaultMember, type ProviderGroupDirectorySource } from "./provider-group-directory.js";

function invalid(): never { throw new Error("Review the current Provider group and its available candidates."); }

export function groupCandidateAllowed(source: ProviderGroupDirectorySource): boolean {
  return source.available && (source.kind === "local" || source.remotelyEnabled);
}

function distinct(keys: readonly string[]) {
  if (keys.length > 512 || keys.some(key => !/^[a-zA-Z0-9._:-]{1,300}$/u.test(key)) || new Set(keys).size !== keys.length) invalid();
}

function devices(members: readonly ProviderGroupMember[]) {
  const buckets = new Map<string, ProviderGroupMember[]>();
  for (const member of members) {
    const group = buckets.get(member.nodeId);
    if (group) group.push(member);
    else buckets.set(member.nodeId, [member]);
  }
  return buckets;
}

/** Resolve references only in the owning directory. The caller never supplies
 * a route, identity, quota, account label or sharing grant. */
export function applyGroupChange(anchor: ProviderGroupDirectorySource, current: ProviderGroupConfig | undefined,
  candidates: readonly ProviderGroupDirectorySource[], change: ProviderGroupChange): ProviderGroupConfig {
  const { add, remove, update, order, strategy: pick, autoSwitch, allowFast } = change;
  for (const keys of [add, remove, update.map(item => item.key), order]) distinct(keys);
  if (!current && !add.length || !add.length && !remove.length && !order.length && !update.length
    && autoSwitch === undefined && allowFast === undefined && pick === undefined) invalid();
  const strategy = pick === undefined ? current?.strategy ?? "least_busy"
    : pick === ProviderGroupStrategy.ORDERED ? "ordered" : pick === ProviderGroupStrategy.LEAST_BUSY ? "least_busy" : invalid();
  const members = new Map((current?.members ?? [providerGroupDefaultMember(anchor)]).map(member => [member.key, member]));
  for (const key of add) {
    const matches = candidates.filter(row => row.key === key);
    const source = matches[0];
    if (members.has(key) || remove.includes(key) || matches.length !== 1 || !source || !groupCandidateAllowed(source)) invalid();
    source.assertCurrent();
    members.set(key, providerGroupDefaultMember(source));
  }
  for (const key of remove) {
    if (members.get(key)?.kind === "local" || !members.delete(key)) invalid();
  }
  if (!members.size) invalid();
  for (const { key, paused, capacity, weight } of update) {
    const member = members.get(key);
    if (!member || paused === undefined && !capacity.case && weight === undefined
      || weight !== undefined && strategy !== "weighted" || capacity.case === "unlimited" && !capacity.value) invalid();
    members.set(key, { ...member, paused: paused ?? member.paused, weight: weight ?? member.weight,
      ...(capacity.case === "limit" ? { capacity: capacity.value, unlimitedCapacity: false }
        : capacity.case === "unlimited" ? { capacity: 4, unlimitedCapacity: true } : {}) });
  }
  let rows = [...members.values()];
  if (order.length) {
    if (order.length !== members.size) invalid();
    const before = devices(rows), after = devices(order.map(key => members.get(key) ?? invalid()));
    if ([...before.keys()].indexOf(anchor.nodeId) !== [...after.keys()].indexOf(anchor.nodeId)) invalid();
    rows = [...after.values()].flat();
  }
  const config = { ...current, strategy, autoSwitch: autoSwitch ?? current?.autoSwitch ?? true, members: rows,
    ...(allowFast !== undefined && { allowFast }) };
  assertProviderGroupConfig(config);
  return config;
}

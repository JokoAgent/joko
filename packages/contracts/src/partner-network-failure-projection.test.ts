import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { PartnerNetworkExecutionSchema, PartnerNetworkFailurePointerSchema, PartnerNetworkRoomSchema, type PartnerNetworkExecution } from "./gen/joko/v1/partner_network_pb.js";
import { networkFailureSourceBatches, PartnerFailureReads, PartnerNetworkFailureProjection } from "./partner-network-failure-projection.js";

it("isolates pending reads by original view, lease, source and thread and releases only the completed set", () => {
  const reads = new PartnerFailureReads();
  const row = create(PartnerNetworkFailurePointerSchema, { executionId: "job", lease: 1n, sourceMessageId: "source" });
  const distinct = [{ ...row, lease: 2n }, { ...row, sourceMessageId: "other" }, { ...row, threadRootId: "thread" }];
  const first = reads.begin([row, { ...row }]);
  expect(first.seenFailures).toEqual([row]);
  const second = reads.begin([row, ...distinct]);
  expect(second.seenFailures).toEqual(distinct);
  expect(new PartnerFailureReads().begin([row]).seenFailures).toEqual([row]);
  first.release();
  expect(reads.begin([row, ...distinct]).seenFailures).toEqual([row]);
  first.release();
  second.release();
  expect(reads.begin([row, ...distinct]).seenFailures).toEqual(distinct);
});

it("rejects older active polls after an acknowledgement without hiding revocation or a newer lease", () => {
  const reads = new PartnerFailureReads();
  const room = create(PartnerNetworkRoomSchema, { revision: 3n, availability: "available", state: "active",
    selfId: "owner", members: [{ id: "owner", state: "joined" }] });
  reads.confirm(4n);
  reads.confirm(2n);
  expect(reads.supersedes(room)).toBe(true);
  expect(new PartnerFailureReads().supersedes(room)).toBe(false);
  for (const change of [{ revision: 4n }, { revision: 5n }, { availability: "denied" }, { members: [] }, { state: "archived" }]) {
    expect(reads.supersedes({ ...room, ...change })).toBe(false);
  }
});

it("queries every loaded source in bounded deduplicated batches without creating history messages", async () => {
  const messages = Array.from({ length: 247 }, (_, index) => ({ id: String(index) })), projection = new PartnerNetworkFailureProjection(), requested: readonly string[][] = networkFailureSourceBatches([...messages, messages[0]!, { id: "deleted", deleted: true }]);
  expect(requested.map(batch => batch.length)).toEqual([100, 100, 47]);
  await projection.refresh(messages, async ids => ids.includes("0") ? [create(PartnerNetworkExecutionSchema, { id: "failed", sourceMessageId: "0", status: "failed", failureCode: "network" })] : [], new AbortController().signal);
  expect(projection.rows).toHaveLength(1); expect(messages).toHaveLength(247);
  await projection.refresh(messages, async () => [], new AbortController().signal); expect(projection.rows).toEqual([]);
});
it("does not revive an old epoch after a newer refresh, source removal or permission rejection", async () => {
  const projection = new PartnerNetworkFailureProjection(); let release!: (rows: readonly PartnerNetworkExecution[]) => void;
  const old = projection.refresh([{ id: "source" }], () => new Promise(resolve => { release = resolve; }), new AbortController().signal);
  await projection.refresh([{ id: "source" }, { id: "new-page" }], async () => [], new AbortController().signal);
  release([create(PartnerNetworkExecutionSchema, { id: "old", sourceMessageId: "source", status: "failed" })]); expect(await old).toBe(false); expect(projection.rows).toEqual([]);
  const aborted = new AbortController(); const late = projection.refresh([{ id: "source" }], async () => [create(PartnerNetworkExecutionSchema, { id: "old", sourceMessageId: "source", status: "failed" })], aborted.signal); projection.clear(); aborted.abort(); await late; expect(projection.rows).toEqual([]);
});

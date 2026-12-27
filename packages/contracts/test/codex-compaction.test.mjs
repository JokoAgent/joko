import assert from "node:assert/strict";
import test from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { OperationMutationSchema, SettingsSnapshotSchema } from "../dist/index.js";

test("Codex compaction preserves omitted support, zero revisions, explicit false and restore across the v1 wire", () => {
  const roundTrip = (type, fields) => fromBinary(type, toBinary(type, create(type, fields)));
  assert.equal(roundTrip(SettingsSnapshotSchema, {}).codexCompactionPreference, undefined);
  const scope = { backendId: "local", backendInstanceGeneration: 9_007_199_254_740_993n };
  const preference = { ...scope, enabled: false, customized: true, revision: 0n };
  assert.deepEqual(roundTrip(SettingsSnapshotSchema, { codexCompactionPreference: preference }).codexCompactionPreference,
    create(SettingsSnapshotSchema, { codexCompactionPreference: preference }).codexCompactionPreference);
  const change = value => roundTrip(OperationMutationSchema, { payload: { case: "setCodexCompactionPreference", value } }).payload;
  assert.equal(change({ ...scope }).value.expectedRevision, undefined);
  for (const choice of [{ case: "enabled", value: false }, { case: "enabled", value: true }, { case: "restoreDefault", value: true }]) {
    const received = change({ ...scope, expectedRevision: 0n, choice });
    assert.equal(received.case, "setCodexCompactionPreference");
    assert.equal(received.value.expectedRevision, 0n);
    assert.deepEqual(received.value.choice, choice);
    assert.equal(received.value.backendId, scope.backendId);
    assert.equal(received.value.backendInstanceGeneration, scope.backendInstanceGeneration);
  }
});

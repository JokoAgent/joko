import assert from "node:assert/strict";
import test from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { auxiliaryTextRouteKey, fromAuxiliaryTextRef, ModelRouteRefSchema, toAuxiliaryTextRef } from "../dist/index.js";

const direct = { backendId: "codex", providerId: "openai", modelId: "gpt-5.4-mini" };
const empty = { backendId: "", providerId: "", modelId: "" };
const revision = "owner:2";
const account = { ...direct, nativeAccount: true, sourceRuntimeRevision: revision };
const group = { ...empty, taskModelGroupId: "short texts", sourceRuntimeRevision: revision };

test("auxiliary sources retain their billing identity across the v1 wire without a direct fallback", () => {
  const keys = new Set();
  for (const route of [direct, account, group]) {
    const received = fromBinary(ModelRouteRefSchema, toBinary(ModelRouteRefSchema, toAuxiliaryTextRef(route)));
    if (route === direct) assert.equal(received.auxiliarySource, undefined);
    else {
      assert.deepEqual([received.backendId, received.providerId, received.modelId], ["", "", ""]);
      assert.throws(() => fromAuxiliaryTextRef(received, "owner:3"));
      assert.throws(() => fromAuxiliaryTextRef({ ...received, ...direct }, revision));
      assert.throws(() => fromAuxiliaryTextRef(create(ModelRouteRefSchema, empty), revision));
    }
    const result = fromAuxiliaryTextRef(received, revision);
    assert.deepEqual(result, route);
    keys.add(auxiliaryTextRouteKey(result));
  }
  assert.equal(keys.size, 3);
  assert.throws(() => toAuxiliaryTextRef({ ...group, ...direct }));
  assert.throws(() => toAuxiliaryTextRef({ ...group, taskModelGroupId: " wrong " }));
  assert.throws(() => toAuxiliaryTextRef({ ...account, sourceRuntimeRevision: undefined }));
  assert.throws(() => fromAuxiliaryTextRef(create(ModelRouteRefSchema, { auxiliarySource: { runtimeRevision: revision } }), revision));
});

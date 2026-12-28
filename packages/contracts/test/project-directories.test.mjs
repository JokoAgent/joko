import assert from "node:assert/strict";
import { test } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { TargetService, ListProjectDirectoriesResponseSchema, ListReviewedSshProjectDirectoriesResponseSchema } from "../dist/index.js";

test("the reviewed SSH RPC uses its own response while preserving original wire fields and optional key presence", () => {
  const local = ListProjectDirectoriesResponseSchema;
  const ssh = ListReviewedSshProjectDirectoriesResponseSchema;
  assert.equal(TargetService.method.listProjectDirectories.output, local);
  assert.equal(TargetService.method.listReviewedSshProjectDirectories.output, ssh);
  assert.notEqual(ssh, local);
  for (const sshReviewKey of [undefined, "", "sha256:" + "a".repeat(64)]) {
    const input = { path: "/srv", parentPath: "/", truncated: true,
      directories: [{ name: "work", path: "/srv/work" }], sshReviewKey };
    for (const [source, destination] of [[local, ssh], [ssh, local]]) {
      const decoded = fromBinary(destination, toBinary(source, create(source, input)));
      assert.deepEqual(decoded, create(destination, input));
      assert.equal(decoded.sshReviewKey, sshReviewKey);
    }
  }
});

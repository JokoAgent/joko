import assert from "node:assert/strict";
import { test } from "node:test";
import { announcementDeadline } from "../src/screen-reader.ts";

test("keeps the original speech deadline until all terms and three voiced frames arrive", () => {
  const deadline = announcementDeadline(1_000);
  assert.equal(deadline(20_000, ["north"], 50), 46_000);
  assert.equal(deadline(25_000, [], 2), 46_000);
  assert.equal(deadline(25_000, [], 3), 70_000);
});

test("a later Orca fragment cannot withdraw playback time already earned by the same keystroke", () => {
  const deadline = announcementDeadline(0);
  assert.equal(deadline(18_079, [], 485), 63_079);
  assert.equal(deadline(46_074, [], 0), 63_079);
  assert.equal(deadline(46_074, [], 2), 63_079);
  assert.equal(deadline(46_074, [], 3), 90_000);
  assert.equal(deadline(85_000, [], 100), 90_000);
  assert.equal(announcementDeadline(100_000)(105_000, [], 2), 145_000);
});

import type { AndroidUiNode } from "@joko/tool-android";
import { expect, it } from "vitest";
import { qrChooserAction } from "./android-qr-chooser.js";

const resolver = "com.android.intentresolver";
const base = { packageName: resolver, enabled: true, clickable: false };
const panel: AndroidUiNode = { ...base, index: 2, resourceId: "android:id/contentPanel", scrollable: true,
  bounds: { x1: 0, y1: 0, x2: 1080, y2: 1920 } };
const list: AndroidUiNode = { ...base, index: 17, resourceId: "android:id/resolver_list",
  bounds: { x1: 0, y1: 1276, x2: 1080, y2: 1920 } };
const item: AndroidUiNode = { ...base, index: 22, resourceId: resolver + ":id/item", clickable: true,
  bounds: { x1: 0, y1: 1564, x2: 216, y2: 1857 } };
const label: AndroidUiNode = { ...base, index: 24, resourceId: "android:id/text1", text: "Joko QR test",
  bounds: { x1: 11, y1: 1750, x2: 205, y2: 1793 } };

it("scrolls past suggested apps when the image preview leaves only a sliver of the next row", () => {
  const action = qrChooserAction([panel, list, item, { ...label, text: "Quick Share" },
    { ...item, index: 39, bounds: { x1: 0, y1: 1904, x2: 216, y2: 1920 } }]);
  expect(action).toEqual({ swipe: { x: 540, from: 1740, to: 780 } });
  expect(qrChooserAction([panel, list, item, label])).toEqual({ receiver: label });
});

it("never chooses a partial name, foreign app, disabled target, or a duplicate receiver", () => {
  const visible = [panel, list, item, label];
  for (const nodes of [
    visible.map(node => ({ ...node, packageName: "unrelated" })),
    [panel, list, item, { ...label, text: "Joko QR test 2" }],
    [panel, list, { ...item, enabled: false }, label],
    [panel, list, item, { ...label, enabled: false }],
    [panel, list, item, { ...label, bounds: { ...label.bounds, x1: 230, x2: 410 } }],
    [panel, list, item, { ...label, resourceId: "android:id/text2" }]
  ]) expect(qrChooserAction(nodes) ?? {}).not.toHaveProperty("receiver");
  expect(() => qrChooserAction([...visible, { ...label, index: 40 }])).toThrow("Ambiguous");
});

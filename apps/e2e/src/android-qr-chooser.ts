import type { AndroidUiNode } from "@joko/tool-android";

type Choice = { receiver: AndroidUiNode } | { swipe: { x: number; from: number; to: number } };

// The preview and the suggested apps can fill the sheet. Reveal the installed
// apps by scrolling inside the resolver, never by tapping a predicted position.
export function qrChooserAction(hierarchy: readonly AndroidUiNode[]): Choice | undefined {
  const lists = hierarchy.filter(node => (node.packageName === "com.android.intentresolver"
    || node.packageName === "com.google.android.intentresolver") && node.resourceId === "android:id/resolver_list" && node.enabled);
  if (lists.length !== 1) return;
  const { packageName, bounds: list } = lists[0]!;
  const rows = hierarchy.filter(node => node.packageName === packageName && node.enabled);
  const matches = rows.filter(node => node.resourceId === "android:id/text1" && node.text === "Joko QR test");
  if (matches.length > 1) throw new Error("Ambiguous test QR receivers in the Android chooser.");
  if (matches[0]) {
    const { x1, x2, y1, y2 } = matches[0].bounds;
    const owners = rows.filter(node => node.clickable && node.resourceId === packageName + ":id/item"
      && node.bounds.x1 <= x1 && node.bounds.x2 >= x2 && node.bounds.y1 <= y1 && node.bounds.y2 >= y2);
    if (owners.length !== 1 || x1 < list.x1 || x2 > list.x2 || x2 <= x1 || y1 < list.y1 || y2 <= y1) return;
    if (y2 < list.y2) return { receiver: matches[0] };
  }
  const panel = rows.find(node => node.resourceId === "android:id/contentPanel");
  if (!panel || !(panel.scrollable || lists[0]!.scrollable)) return;
  const { x1, x2, y1, y2 } = list;
  const bottom = Math.min(y2, panel.bounds.y2), height = bottom - y1;
  if (height <= 0 || x2 <= x1) return;
  const from = Math.round(bottom - height * 0.28);
  const to = Math.round(Math.max(panel.bounds.y1, from - (bottom - panel.bounds.y1) * 0.5));
  if (to < from) return { swipe: { x: Math.round((x1 + x2) / 2), from, to } };
}

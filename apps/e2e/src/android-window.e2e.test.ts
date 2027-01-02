import { expect, it } from "vitest";
import { checkMobileHome, groupChoiceFrame, notificationListenerControl, parseAndroidHierarchy, readMobileWindow, visibleGroupChoice, visiblePairingRequest, visibleWorktreeText } from "./android-window.js";

const start = '<hierarchy><node package="app.joko.mobile" bounds="[5,8][123,92]" clickable="true" ';
const first = 'content-desc="Open menu" resource-id="open" class="android.widget.Button"/>';
const second = '<node package="app.joko.mobile" bounds="[560,8][662,92]" clickable="true" content-desc="Create Partner or group"/>';
const home = start + first + second + "</hierarchy>";

it("selects only the Joko listener in the system notification shade and rejects ambiguous stop actions", () => {
  const system = '<node package="com.android.systemui" enabled="true" ';
  const title = system + 'text="Joko is listening for notifications" bounds="[179,1028][715,1094]"/>';
  const expand = system + 'clickable="true" resource-id="android:id/expand_button" bounds="[918,1010][1010,1106]"/>';
  const other = system + 'clickable="true" content-desc="Expand" bounds="[918,1152][1010,1280]"/>';
  const stop = system + 'clickable="true" text="STOP LISTENING" bounds="[82,1190][518,1310]"/>';
  const control = (xml: string) => notificationListenerControl(parseAndroidHierarchy("<hierarchy>" + xml + "</hierarchy>"));
  expect(control(other + title + expand)).toMatchObject({ action: "expand", button: { bounds: { y1: 1010 } } });
  expect(control(title + stop + other)).toMatchObject({ action: "stop", button: { bounds: { y1: 1190 } } });
  for (const xml of [title + other, title + expand + expand, title + title + stop, stop, title + stop + stop,
    title + stop.replace("com.android.systemui", "app.joko.mobile"), title + stop.replace("1190", "950"),
    title + stop.replace('clickable="true"', 'clickable="false"')]) expect(control(xml)).toBeUndefined();
});

it("targets only a single enabled pairing button inside the node form after identity inspection", () => {
  const form = '<node package="app.joko.mobile" class="android.webkit.WebView" scrollable="true" bounds="[0,68][1080,1800]"/>';
  const button = '<node package="app.joko.mobile" class="android.widget.Button" clickable="true" text="Request pairing" bounds="[32,1280][1048,1388]"/>';
  const label = '<node package="app.joko.mobile" text="Request pairing" bounds="[103,1302][800,1350]"/>';
  const choose = (xml: string) => visiblePairingRequest(readMobileWindow(report("<hierarchy>" + xml + "</hierarchy>")));
  expect(choose(form + label + button)?.bounds).toEqual({ x1: 32, y1: 1280, x2: 1048, y2: 1388 });
  expect(choose(form + button.replace("text=", "content-desc="))?.clickable).toBe(true);
  for (const xml of [form + label, form + button + button, form + button.replace("clickable", 'enabled="false" clickable'),
    form + button.replace("1388", "1800"), form + button.replace("1280", "68"),
    form + button.replace("Request pairing", "Pair this device")]) expect(choose(xml)).toBeUndefined();
});

it("keeps scrolling when the worktree explanation or sync status is clipped at the form edge", () => {
  const form = '<node package="app.joko.mobile" resource-id="newTask.form" scrollable="true" bounds="[31,63][1049,1857]"/>';
  for (const text of ["Start from a fixed commit. The task can request a working directory when it needs one.",
    "Ahead 0 · Behind 0 · Changed files 0"]) {
    const row = '<node package="app.joko.mobile" text="' + text + '" bounds="[95,1517][985,1621]"/>';
    const visible = (xml: string) => visibleWorktreeText(readMobileWindow(report("<hierarchy>" + xml + "</hierarchy>")), text);
    expect(visible(form + row)?.text).toBe(text);
    for (const xml of [row, form + form + row, form + row + row, form + row.replace(text, text.slice(0, -1)),
      form + row.replace("1517", "63"), form + row.replace("1517", "1802").replace("1621", "1857"),
      form + row.replace("1517", "1621"), form + row.replace("985", "1050")]) expect(visible(xml)).toBeUndefined();
  }
});

it("reacquires the full original group and selected specific model together after a native alert", () => {
  const form = '<node package="app.joko.mobile" resource-id="newTask.form" scrollable="true" bounds="[0,63][1080,1800]"/>';
  const exact = '<node package="app.joko.mobile" content-desc="Use a specific model" selected="true" clickable="true" bounds="[52,300][998,440]"/>';
  const row = '<node package="app.joko.mobile" content-desc="Phone review" clickable="true" bounds="[52,465][780,606]"/>';
  const choose = (xml: string) => visibleGroupChoice(readMobileWindow(report("<hierarchy>" + xml + "</hierarchy>")), "Phone review");
  expect(choose(form + exact + row)?.bounds).toEqual({ x1: 52, y1: 465, x2: 780, y2: 606 });
  const disabled = (exact + row).replaceAll('clickable="true"', 'clickable="false" enabled="false"');
  const pending = readMobileWindow(report("<hierarchy>" + form + disabled + "</hierarchy>"));
  expect(groupChoiceFrame(pending, "Phone review")?.row).toBe(pending[2]);
  expect(visibleGroupChoice(pending, "Phone review")).toBeUndefined();
  for (const xml of [form + form + disabled, form + disabled + row, form + disabled.replace("606", "1800"),
    form + disabled.replace("300", "63"), form + disabled.replace("780", "52")]) {
    expect(groupChoiceFrame(readMobileWindow(report("<hierarchy>" + xml + "</hierarchy>")), "Phone review")).toBeUndefined();
  }
  for (const xml of [form, form + row, exact + row, form + exact + row + row,
    form + exact.replace("true", "false") + row, form + exact + row.replace("606", "1800"),
    form + exact.replace("300", "63") + row, form + exact + row.replace("clickable", 'selected="true" clickable')]) {
    expect(choose(xml)).toBeUndefined();
  }
});

function report(xml: string, split = 32): string {
  const bytes = Buffer.from(xml);
  const parts = [bytes.subarray(0, split), bytes.subarray(split)].filter(part => part.byteLength > 0);
  return parts.map((part, index) => "INSTRUMENTATION_STATUS: mobileWindow=" + index + "," + part.toString("base64")
    + "\r\nINSTRUMENTATION_STATUS_CODE: 1\r\n").join("") + "INSTRUMENTATION_RESULT: windowBytes="
    + bytes.length + "," + parts.length + "\r\nINSTRUMENTATION_CODE: -1\r\n";
}

it("checks app window controls against the system dump before using their coordinates", () => {
  const reference = parseAndroidHierarchy(home);
  expect(reference).toHaveLength(2);
  const current = readMobileWindow(report(home));
  expect(current).toEqual(reference);
  checkMobileHome(reference, current);
  for (const edited of [home.replace(first, ""), home.replace(second, second + second), home.replace("560", "570"),
    home.replace('id="open"', 'id="other"'), home.replace('clickable="true"', 'clickable="false"'),
    home.replace("Button", "View"), home.replace("Open menu", "Close menu")]) {
    expect(() => checkMobileHome(reference, readMobileWindow(report(edited)))).toThrow(/disagrees/u);
  }
});

it("preserves visible labels split within Unicode, selected controls and password redaction", () => {
  const xml = start + "text='\"中文\" &amp; a' selected=\"true\" checked=\"true\" scrollable=\"true\"/>"
    + '<node package="app.joko.mobile" bounds="[0,0][10,10]" password="true" clickable="true" text="fixture-secret"/></hierarchy>';
  const result = readMobileWindow(report(xml, Buffer.byteLength(xml.slice(0, xml.indexOf("中"))) + 1));
  expect(result[0]).toMatchObject({ text: '"中文" & a', selected: true, checked: true, scrollable: true });
  expect(result[1]?.password).toBe(true);
  expect(JSON.stringify(result)).not.toContain("fixture-secret");
  expect(readMobileWindow(report("<hierarchy />"))).toEqual([]);
});

it("rejects a failed, cross-app, oversize or incomplete observation without reporting its contents", () => {
  const original = report(home);
  for (const invalid of [original.replace("-1", "0"), original.replace("0,", "1,"), original.replace("1,", "0,"),
    original.replace(/windowBytes=\d+/u, "windowBytes=2"), original.replace(/mobileWindow=0,.+/u, ""),
    report(home.replace("app.joko.mobile", "app.other")), report(home.slice(0, -4)), report(home.replace(second, second.repeat(200)))]) {
    expect(() => readMobileWindow(invalid)).toThrow(/observation|node budget/u);
  }
});

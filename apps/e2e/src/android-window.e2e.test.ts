import { expect, it } from "vitest";
import { checkMobileHome, parseAndroidHierarchy, readMobileWindow } from "./android-window.js";

const start = '<hierarchy><node package="app.joko.mobile" bounds="[5,8][123,92]" clickable="true" ';
const first = 'content-desc="Open menu" resource-id="open" class="android.widget.Button"/>';
const second = '<node package="app.joko.mobile" bounds="[560,8][662,92]" clickable="true" content-desc="Create Partner or group"/>';
const home = start + first + second + "</hierarchy>";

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

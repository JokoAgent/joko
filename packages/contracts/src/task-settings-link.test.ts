import { expect, it } from "vitest";
import { TASK_SETTINGS_PAGES, buildTaskSettingsLink, parseTaskSettingsLink } from "./task-settings-link.js";

it("round-trips only canonical settings pages on the original node, including Markdown punctuation", () => {
  for (const page of TASK_SETTINGS_PAGES) {
    const target = { page, deviceId: "node:abc-3", query: "主题 ()[]&/=?# + settings" };
    const link = buildTaskSettingsLink(target);
    expect(link).not.toMatch(/[()\s]/u);
    expect(parseTaskSettingsLink(link)).toEqual(target);
    expect(parseTaskSettingsLink(buildTaskSettingsLink({ page, deviceId: "one" }))).toEqual({ page, deviceId: "one" });
  }
  const link = "joko://settings-link/general?device=node";
  for (const extra of ["&device=other", "&query=%00", "&query=", "&query=x&query=y", "&query=%zz", "&query=%FF",
    "#/settings", "&action=reset", "&profile=other", "&query=" + "a".repeat(201)]) expect(parseTaskSettingsLink(link + extra)).toBeUndefined();
  for (const malformed of ["joko://user@settings-link/general?device=node", "joko://app#/settings/general?device=node",
    "joko://settings-link/privacy?device=node", "joko://settings-link/general?device=%2Fnode", "joko://settings-link/general?query=x",
    "joko://settings-link/general/../general?device=node", link + "\n", null, []]) expect(parseTaskSettingsLink(malformed)).toBeUndefined();
});

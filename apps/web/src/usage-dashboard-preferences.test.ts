// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";

import { homeUsageDashboardEnabled, setUsageDashboardCollapsed, usageDashboardCollapsed } from "./usage-dashboard-preferences.js";

beforeEach(() => localStorage.clear());

describe("usage dashboard preferences", () => {
  it("defaults enabled and expanded while isolating every owner", () => {
    expect(homeUsageDashboardEnabled({}, "owner-a")).toBe(true);
    expect(usageDashboardCollapsed("owner-a")).toBe(false);

    setUsageDashboardCollapsed("owner-a", true);
    const enabled = { "owner-a": false };
    expect(homeUsageDashboardEnabled(enabled, "owner-a")).toBe(false);
    expect(usageDashboardCollapsed("owner-a")).toBe(true);
    expect(homeUsageDashboardEnabled(enabled, "owner-b")).toBe(true);
    expect(usageDashboardCollapsed("owner-b")).toBe(false);
    expect(homeUsageDashboardEnabled(enabled, "constructor")).toBe(true);
  });

  it("stores only the collapse choice and reads changes from another window", () => {
    setUsageDashboardCollapsed("owner-a", true);
    const key = "joko:usage-dashboard:collapsed:owner-a";
    expect(localStorage.getItem(key)).toBe("true");
    expect(usageDashboardCollapsed(undefined)).toBe(false);
    localStorage.setItem(key, "false");
    expect(usageDashboardCollapsed("owner-a")).toBe(false);
    localStorage.setItem(key, "malformed");
    expect(usageDashboardCollapsed("owner-a")).toBe(false);
  });
});

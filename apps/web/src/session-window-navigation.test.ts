import { describe, expect, it } from "vitest";
import { projectLinkForClipboard } from "./project-link-navigation.js";
import { buildPublicTaskLink } from "@joko/contracts";
import { isSessionApplicationWindow, sessionTaskLink, validSessionWindowId } from "./session-window-navigation.js";

describe("session window navigation", () => {
  it("copies only the current entry and safe task hash", () => {
    expect(sessionTaskLink({ href: "https://app.example/client?auth=secret#/settings" } as Location, "task / one"))
      .toBe("https://app.example/client#/tasks/task%20%2F%20one");
  });

  it("exports a clean Web project entry or a node-bound Desktop address with no bootstrap query", () => {
    const target = { projectId: "work / one", serverId: "node-A" };
    const entry = { href: "joko://app/index.html?authKey=k&profile=profile#/tasks/private" };
    const web = { href: "https://user:pass@app.example/client?authKey=k#/tasks/private" };
    expect(projectLinkForClipboard(web, target, undefined)).toBe("https://app.example/client#/projects/work%20%2F%20one");
    expect(projectLinkForClipboard(entry, target, { capabilities: ["navigation.deepLinks"] }))
      .toBe("joko://project/work%20%2F%20one?server=node-A");
    expect(() => projectLinkForClipboard(entry, target, undefined)).toThrow();
    expect(() => projectLinkForClipboard(web, target, { capabilities: [] })).toThrow();
  });

  it("builds a Joko-owned Desktop task handoff without the app resource origin", () => {
    expect(buildPublicTaskLink({ sessionId: "task / one", serverId: "machine / one" }))
      .toBe("joko://task/task%20%2F%20one?server=machine%20%2F%20one");
  });

  it("bounds identities before native or browser window dispatch", () => {
    expect(validSessionWindowId("task-1")).toBe(true);
    expect(validSessionWindowId(" task-1")).toBe(false);
    expect(validSessionWindowId("x".repeat(257))).toBe(false);
    expect(validSessionWindowId("task\n1")).toBe(false);
  });

  it("recognizes only the exact secondary-window bootstrap query", () => {
    expect(isSessionApplicationWindow({ search: "?sessionWindow=1&bootSession=task-1" } as Location)).toBe(true);
    expect(isSessionApplicationWindow({ search: "?sessionWindow=1&bootSession=task-1&auth=secret" } as Location)).toBe(false);
    expect(isSessionApplicationWindow({ search: "?sessionWindow=1&bootSession=task-1&bootSession=task-2" } as Location)).toBe(false);
  });
});

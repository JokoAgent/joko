import { describe, expect, it } from "vitest";

import { appRouteHash, newSessionDraftScope, routeFromHash } from "./controller.js";
import { sessionMessageDeepLink } from "./components/Timeline.js";

describe("public route contract", () => {
  it("round-trips route identities and canonical optional focus", () => {
    const routes = [
      { route: { kind: "projects", projectId: "project/one" } as const, hash: "#/projects/project%2Fone" },
      { route: { kind: "partners", partnerId: "partner/one" } as const, hash: "#/partners/partner%2Fone" },
      { route: { kind: "partners", groupId: "group-one", groupSettings: true } as const, hash: "#/partners/groups/group-one?settings=1" },
      { route: { kind: "partners", groupId: "network:join:group", groupSettings: true } as const, hash: "#/partners/groups/network%3Ajoin%3Agroup?settings=1" },
      { route: { kind: "partners" } as const, hash: "#/partners" },
      { route: { kind: "schedules", scheduleId: "schedule/one" } as const, hash: "#/schedules?focus=schedule%2Fone" },
      { route: { kind: "schedules", scheduleId: "schedule/one", profileId: "connection/one", serverId: "node-one" } as const, hash: "#/schedules?focus=schedule%2Fone&profile=connection%2Fone&server=node-one" },
      { route: { kind: "schedules" } as const, hash: "#/schedules" },
      { route: { kind: "tools", extensionId: "extension_0123456789abcdef0123456789abcdef" } as const, hash: "#/tools?extension=extension_0123456789abcdef0123456789abcdef" },
      { route: { kind: "tools", tab: "skills" } as const, hash: "#/tools?tab=skills" },
      { route: { kind: "tools", tab: "extensions" } as const, hash: "#/tools?tab=extensions" },
      { route: { kind: "tools", tab: "skills", profileId: "node/one" } as const, hash: "#/tools?tab=skills&profile=node%2Fone" },
      { route: { kind: "tools", extensionId: "extension_0123456789abcdef0123456789abcdef", profileId: "node/one" } as const, hash: "#/tools?extension=extension_0123456789abcdef0123456789abcdef&profile=node%2Fone" },
      { route: { kind: "extensionMainView", extensionId: "extension_0123456789abcdef0123456789abcdef" } as const, hash: "#/extensions/extension_0123456789abcdef0123456789abcdef" },
      { route: { kind: "extensionMainView", extensionId: "extension_0123456789abcdef0123456789abcdef", profileId: "connection/one", serverId: "node-one" } as const, hash: "#/extensions/extension_0123456789abcdef0123456789abcdef?profile=connection%2Fone&server=node-one" },
      { route: { kind: "newSession" } as const, hash: "#/tasks/new" },
      { route: { kind: "newSession", targetId: "project/one" } as const, hash: "#/tasks/new?target=project%2Fone" },
      { route: { kind: "newSession", dialogueBackendId: "agent/one" } as const, hash: "#/tasks/new?dialogue=agent%2Fone" }
    ];
    for (const { route, hash } of routes) {
      expect(appRouteHash(route)).toBe(hash);
      expect(routeFromHash(hash)).toEqual(route);
    }
    expect(routeFromHash("#/schedules?focus=%20")).toEqual({ kind: "schedules" });
    expect(routeFromHash("#/schedules?focus=same&profile=connection-one")).toEqual({ kind: "session" });
    expect(routeFromHash("#/schedules?focus=same&profile=connection-one&server=node-one&server=node-two")).toEqual({ kind: "session" });
    expect(routeFromHash("#/tools?extension=not-an-extension")).toEqual({ kind: "tools" });
    expect(routeFromHash("#/tools?tab=unknown")).toEqual({ kind: "tools" });
    expect(routeFromHash("#/tools?tab=browser")).toEqual({ kind: "tools" });
    expect(routeFromHash("#/tools?tab=skills&profile=%20foreign%20")).toEqual({ kind: "tools", tab: "skills" });
    expect(routeFromHash("#/tools?profile=%00foreign")).toEqual({ kind: "tools" });
    expect(routeFromHash("#/tools?extension=extension_0123456789abcdef0123456789abcdef&tab=skills")).toEqual({ kind: "tools", extensionId: "extension_0123456789abcdef0123456789abcdef" });
    expect(routeFromHash("#/extensions/not-an-extension")).toEqual({ kind: "session" });
    expect(routeFromHash("#/extensions/extension_0123456789abcdef0123456789abcdef?profile=another")).toEqual({ kind: "session" });
    expect(routeFromHash("#/tasks/new?target=project&dialogue=agent")).toEqual({ kind: "newSession", targetId: "project" });
    expect(routeFromHash("#/tasks/session-1")).toEqual({ kind: "session", sessionId: "session-1" });
  });

  it("carries only one bounded recommendation nonce on its two continuation routes", () => {
    const nonce = "12345678-abcd-4abc-8abc-123456789abc";
    for (const route of [
      { kind: "newSession", targetId: "target", recommendationNonce: nonce } as const,
      { kind: "tools", extensionId: "extension_0123456789abcdef0123456789abcdef", recommendationNonce: nonce } as const
    ]) expect(routeFromHash(appRouteHash(route))).toEqual(route);
    for (const value of ["bad", ` ${nonce}`, `${nonce}&recommendation=${nonce}`]) {
      expect(routeFromHash(`#/tasks/new?recommendation=${value}`)).toEqual({ kind: "newSession" });
    }
    expect(routeFromHash(`#/tools?recommendation=${nonce}`)).toEqual({ kind: "tools" });
  });

  it("keeps message focus scoped to a task and strips stale URL state when sharing", () => {
    expect(routeFromHash("#/tasks/task%2Fone?event=event%2F9&message=entry%3A42")).toEqual({
      kind: "session",
      sessionId: "task/one",
      messageEventId: "event/9",
      messageId: "entry:42"
    });
    expect(routeFromHash("#/settings/providers?message=ignored")).toEqual({ kind: "settings" });
    expect(sessionMessageDeepLink(
      "task/one",
      "entry:42",
      "event/9",
      "https://joko.test/app?profile=local#/tasks/old"
    )).toBe("https://joko.test/app?profile=local#/tasks/task%2Fone?event=event%2F9&message=entry%3A42");
  });

  it("partitions delayed-create drafts by owner and connection", () => {
    const base = {
      id: "connection-a",
      deviceId: "device-a",
      name: "Desktop",
      origin: "https://node.example",
      serverId: "owner-a"
    };
    expect(newSessionDraftScope(base)).not.toBe(newSessionDraftScope({ ...base, id: "connection-b" }));
    expect(newSessionDraftScope(base)).not.toBe(newSessionDraftScope({ ...base, serverId: "owner-b" }));
    expect(newSessionDraftScope({ ...base, origin: "HTTPS://NODE.EXAMPLE/" })).toBe("owner-a\u0000connection-a");
  });
});

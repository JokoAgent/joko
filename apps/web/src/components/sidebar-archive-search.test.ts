import { describe, expect, it } from "vitest";
import type { SessionView } from "../model.js";
import { sessionsForArchiveView, sessionsForSidebarStatus } from "./Sidebar.js";

describe("sidebar archive search scope", () => {
  it("keeps active and archived sessions in mutually exclusive views", () => {
    const active = session("active", false);
    const archived = session("archived", true);
    expect(sessionsForArchiveView([active, archived], false).map((item) => item.id)).toEqual(["active"]);
    expect(sessionsForArchiveView([active, archived], true).map((item) => item.id)).toEqual(["archived"]);
  });

  it("keeps both active and archived sessions in the all status", () => {
    const active = session("active", false);
    const archived = session("archived", true);
    expect(sessionsForSidebarStatus([active, archived], "all").map((item) => item.id)).toEqual(["active", "archived"]);
  });

  it("shows released paired Worker history only during all-status search", () => {
    const active = { ...session("incoming", false), collaborationWorker: true,
      pairedWorkerOrigin: { deviceName: "Lead node", leadTitle: "Assignment", released: false } };
    const released = { ...active, id: "released", pairedWorkerOrigin: { ...active.pairedWorkerOrigin, released: true } };
    for (const status of ["active", "archived", "all"] as const) {
      expect(sessionsForSidebarStatus([active, released], status)).toEqual([]);
      expect(sessionsForSidebarStatus([active, released], status, "search")).toEqual(status === "all" ? [released] : []);
    }
  });

  it("keeps an archived collaboration Worker in search only and never offers the active Worker", () => {
    const worker = { ...session("worker", false), collaborationWorker: true };
    const archived = { ...worker, id: "history", archived: true };
    const ordinary = session("ordinary", true);
    for (const status of ["all", "archived"] as const) {
      expect(sessionsForSidebarStatus([worker, archived, ordinary], status)).toEqual([ordinary]);
      expect(sessionsForSidebarStatus([worker, archived, ordinary], status, "search")).toEqual([archived, ordinary]);
    }
    expect(sessionsForSidebarStatus([worker, archived], "active", "search")).toEqual([]);
  });
});

function session(id: string, archived: boolean): SessionView {
  return {
    id,
    backendId: "pi",
    targetId: "target",
    name: id,
    state: "idle",
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    pinned: false,
    archived,
    generation: 0n,
    updatedAt: 1
  };
}

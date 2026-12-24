// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import {
  ExternalSessionImportCandidateSchema,
  ExternalSessionImportHiddenCountsSchema,
  ExternalSessionImportItemSchema,
  ExternalSessionImportJobSchema,
  ExternalSessionImportSourceSummarySchema,
  ScanExternalSessionsResponseSchema
} from "@joko/contracts";
import type { ExternalSessionImportClient } from "@joko/connection-transport";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ExternalSessionImportPanel } from "./ExternalSessionImportPanel.js";
import { HomeEmptyImportCard } from "./HomeEmptyImportCard.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe("ExternalSessionImportPanel", () => {
  it("does not mistake an older same-key batch for a lost Home response or dismiss the retry", async () => {
    const ownerId = "home-receipt";
    const dismissal = "joko.homeEmptyImport.dismissed." + ownerId;
    localStorage.removeItem(dismissal);
    const key = "pi:home";
    const getJob = vi.fn(async () => create(ExternalSessionImportJobSchema, {
      requestId: "other", status: "done", items: [{ key }]
    }));
    const start = vi.fn(async () => create(ExternalSessionImportJobSchema, { requestId: "original", status: "running" }))
      .mockRejectedValueOnce(new Error("Missing receipt"));
    const client: ExternalSessionImportClient = {
      scan: async () => create(ScanExternalSessionsResponseSchema, { candidates: [
        { key, title: "Original" }, { key: "pi:unknown", directoryUnconfirmed: true }, { key: "pi:missing", missingDir: true }
      ] }), start, getJob, cancel: vi.fn(), relocate: vi.fn(), async *watch() {}
    };
    const container = document.createElement("div"), root = createRoot(container);
    roots.push(root);
    const open = vi.fn();
    await act(async () => root.render(<HomeEmptyImportCard ownerId={ownerId} locale="en" hasTasks={false}
      getClient={() => client} onOpenImport={open} />));
    const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent === "Import 1 recent task")!;
    await act(async () => button.click());
    expect(start).toHaveBeenCalledExactlyOnceWith([key]);
    expect(getJob).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(localStorage.getItem(dismissal)).toBeNull();
    await act(async () => button.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("original");
    expect(localStorage.getItem(dismissal)).toBe("1");
    localStorage.removeItem(dismissal);
  });

  it("offers a verified folder selection without treating an unconfirmed folder as missing", async () => {
    const scan = async () => create(ScanExternalSessionsResponseSchema, {
      candidates: [
        { key: "claude:ok", title: "Available" },
        { key: "claude:slow", title: "Slow", directoryUnconfirmed: true },
        { key: "claude:gone", title: "Gone", missingDir: true }
      ]
    });
    const start = vi.fn(async () => create(ExternalSessionImportJobSchema, { requestId: "batch", status: "done" }));
    const client: ExternalSessionImportClient = { scan, start, getJob: async () => undefined, cancel: vi.fn(), relocate: vi.fn(), async *watch() {} };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ExternalSessionImportPanel getClient={() => client} locale="en" onOpenSession={() => undefined} />));
    expect(container.textContent).toContain("Folder not verified");
    expect(container.textContent?.match(/Folder missing/gu)).toHaveLength(1);
    const click = async (label: string) => act(async () => {
      Array.from(container.querySelectorAll("button")).find(item => item.textContent === label)!.click();
    });
    await click("Select tasks with verified folders");
    await click("Import selected (1)");
    expect(start).toHaveBeenCalledWith(["claude:ok"]);
  });

  it("keeps the project scan and quick selection tied to its visible 7- and 30-day history", async () => {
    const scannedAt = BigInt(Date.UTC(2026, 11, 12));
    const candidates = [["Recent task", 7], ["Month task", 30], ["Older task", 31]] as const;
    const projectDirectory = "/repos/Alpha";
    const scan = vi.fn(async () => create(ScanExternalSessionsResponseSchema, {
      candidates: candidates.map(([title, days]) => create(ExternalSessionImportCandidateSchema, {
        key: `claude:${days}`, source: "claude", title, cwd: projectDirectory, updatedAtMs: scannedAt - BigInt(days) * 86_400_000n
      })), scannedAtMs: scannedAt
    }));
    const start = vi.fn(async () => create(ExternalSessionImportJobSchema, { requestId: "project-batch", status: "done" }));
    const getJob = vi.fn(async () => create(ExternalSessionImportJobSchema, { requestId: "another-batch", status: "running",
      items: [{ key: "claude:7" }, { key: "claude:unrelated", title: "Other project import" }] }));
    const client: ExternalSessionImportClient = { scan, start, getJob, cancel: vi.fn(), relocate: vi.fn(), async *watch() {} };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const click = async (label: string) => {
      const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    await act(async () => root.render(<ExternalSessionImportPanel projectDirectory={projectDirectory} getClient={() => client} locale="en" onOpenSession={() => undefined} />));
    expect(scan).toHaveBeenCalledWith({ projectDir: projectDirectory, force: false, includeHidden: false });
    expect(container.textContent).not.toContain("Other project import");
    expect(container.textContent).toContain("Older task");
    await click("Last 30 days");
    expect(container.textContent).toContain("Month task");
    expect(container.textContent).not.toContain("Older task");
    await click("Last 7 days");
    expect(container.textContent).not.toContain("Month task");
    await click("Select tasks from the last 7 days");
    await click("Import selected (1)");
    expect(start).toHaveBeenCalledWith(["claude:7"]);
  });

  it("scans 21-source candidates, imports selected batches, watches progress, opens ready tasks, and relocates missing folders", async () => {
    const scanResponse = create(ScanExternalSessionsResponseSchema, {
      candidates: [
        create(ExternalSessionImportCandidateSchema, {
          key: "claude:c1",
          source: "claude",
          sourceLabel: "Claude Code",
          sourceSessionId: "c1",
          title: "Fix race condition",
          cwd: "/repo/a",
          groupKey: "/repo/a",
          groupLabel: "a",
          groupName: "a",
          groupPath: "/repo/a",
          dialogue: false,
          createdAtMs: 1000n,
          updatedAtMs: 2000n,
          archived: false,
          sizeBytes: 4096n,
          estimatedMessages: 4,
          native: true,
          missingDir: false
        }),
        create(ExternalSessionImportCandidateSchema, {
          key: "cursor:u1",
          source: "cursor",
          sourceLabel: "Cursor",
          sourceSessionId: "u1",
          title: "Old repo chat",
          cwd: "/deleted/b",
          groupKey: "/deleted/b",
          groupLabel: "b",
          groupName: "b",
          groupPath: "/deleted/b",
          dialogue: false,
          createdAtMs: 1000n,
          updatedAtMs: 2100n,
          archived: false,
          sizeBytes: 2048n,
          estimatedMessages: 2,
          native: false,
          missingDir: true
        })
      ],
      hiddenCounts: create(ExternalSessionImportHiddenCountsSchema, { imported: 1, joko: 0, temp: 0, internal: 0 }),
      sources: [
        create(ExternalSessionImportSourceSummarySchema, { id: "claude", label: "Claude Code", count: 1 }),
        create(ExternalSessionImportSourceSummarySchema, { id: "cursor", label: "Cursor", count: 1 })
      ],
      scannedAtMs: 3000n
    });
    const runningJob = create(ExternalSessionImportJobSchema, {
      requestId: "job-1",
      status: "running",
      startedAtMs: 3000n,
      items: [
        create(ExternalSessionImportItemSchema, { key: "claude:c1", source: "claude", title: "Fix race condition", status: "running", messagesWritten: 1 }),
        create(ExternalSessionImportItemSchema, { key: "cursor:u1", source: "cursor", title: "Old repo chat", status: "queued" })
      ]
    });
    const finishedJob = create(ExternalSessionImportJobSchema, {
      requestId: "job-1",
      status: "done",
      startedAtMs: 3000n,
      finishedAtMs: 3500n,
      items: [
        create(ExternalSessionImportItemSchema, { key: "claude:c1", source: "claude", title: "Fix race condition", status: "ready", mode: "native", harness: "claude", harnessLabel: "Claude Code", sessionId: "imp-c1", messagesWritten: 4 }),
        create(ExternalSessionImportItemSchema, { key: "cursor:u1", source: "cursor", title: "Old repo chat", status: "action", mode: "handoff", harness: "pi", harnessLabel: "Pi", issue: "missing-dir", sessionId: "imp-u1", messagesWritten: 2 })
      ]
    });
    const relocatedJob = create(ExternalSessionImportJobSchema, {
      ...finishedJob,
      items: [
        finishedJob.items[0]!,
        create(ExternalSessionImportItemSchema, { ...finishedJob.items[1]!, status: "ready", issue: undefined })
      ]
    });

    const scan = vi.fn(async () => scanResponse);
    const start = vi.fn(async () => runningJob);
    const getJob = vi.fn(async (id?: string) => (id ? relocatedJob : undefined));
    const relocate = vi.fn(async () => ({ sessionId: "imp-u1", targetId: "target-new", workingDir: "/repo/new" }));
    const client: ExternalSessionImportClient = {
      scan,
      start,
      getJob,
      cancel: vi.fn(async () => ({ cancelled: true, job: finishedJob })),
      relocate,
      async *watch() {
        yield runningJob;
        yield finishedJob;
      }
    };
    const onOpenSession = vi.fn();
    const onRefreshSessions = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <ExternalSessionImportPanel
          getClient={() => client}
          locale="en"
          onOpenSession={onOpenSession}
          onRefreshSessions={onRefreshSessions}
        />
      );
    });

    expect(container.textContent).toContain("Fix race condition");
    expect(container.textContent).toContain("Folder missing");

    const checkA = container.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="Fix race condition"]')!;
    const checkB = container.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="Old repo chat"]')!;
    await act(async () => { checkA.click(); checkB.click(); });

    const importBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Import selected (2)"))!;
    await act(async () => { importBtn.click(); });

    expect(start).toHaveBeenCalledWith(["claude:c1", "cursor:u1"]);
    expect(container.textContent).toContain("Import finished: 1 ready · 1 need folder · 0 failed");
    expect(onRefreshSessions).toHaveBeenCalled();

    const openBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "Open task")!;
    await act(async () => { openBtn.click(); });
    expect(onOpenSession).toHaveBeenCalledWith("imp-c1");

    const dirInput = container.querySelector<HTMLInputElement>('input[aria-label="Enter an existing local directory path"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(dirInput, "/repo/new");
      dirInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const relocateBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Relocate folder"))!;
    await act(async () => { relocateBtn.click(); });
    expect(relocate).toHaveBeenCalledWith("imp-u1", "/repo/new");
    expect(container.textContent).toContain("Folder updated and task is ready.");
  });
});

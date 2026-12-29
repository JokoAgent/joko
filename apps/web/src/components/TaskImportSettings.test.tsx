// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import type { ExternalSessionImportClient } from "@joko/connection-transport";
import { ExternalSessionImportJobSchema, ScanExternalSessionsResponseSchema } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import {
  emptySnapshot,
  type AppSnapshot,
  type BackendView,
  type NativeSessionCatalogEntryView,
  type NativeSessionCatalogView
} from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { TaskImportSettings } from "./SettingsPage.js";
import { importProjectIdFromHash, withoutImportProject } from "./native-import-project.js";

const roots: Root[] = [];
const t: Translator = (key, values) => key
  + (values?.bytes === undefined ? "" : `:${values.bytes}`)
  + (values?.count === undefined ? "" : `:${values.count}`);

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("TaskImportSettings", () => {
  it("shows POSIX project siblings with literal whitespace in separate native import groups", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog(
      ["/repos/project", "/repos/project "].map((projectDirectory, index) => entry({
        id: "literal-" + index, reference: "native://literal-" + index, projectDirectory, workingDirectory: projectDirectory
      }))));
    const container = await renderSettings(controller({ scanNativeSessionCatalog }), makeSnapshot([backend("paths", true, "Runtime")]));
    await waitFor(() => container.querySelectorAll(".task-import-group").length === 2);
    const titles = [...container.querySelectorAll(".task-import-group__identity strong")].map(node => node.textContent);
    expect(titles.sort()).toEqual(['"project "', "project"]);
    expect(container.textContent).toContain('"/repos/project "');
  });

  it("renders supported sources, mixed global ordering, cross-source projects, exact counts, and partial errors", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (backendId): Promise<NativeSessionCatalogView> => {
      if (backendId === "backend-gamma") throw new Error("profile is unreadable");
      if (backendId === "backend-alpha") return catalog([
        entry({ id: "dialogue", reference: "native://dialogue", title: undefined, placement: "dialogue", archived: true, modifiedAt: 500 }),
        entry({ id: "alpha-project", reference: "native://alpha", title: "Alpha task", workingDirectory: "C:\\repo\\.worktrees\\alpha", projectDirectory: "C:\\repo", modifiedAt: 300 })
      ], 2, 3);
      return catalog([
        entry({ id: "beta-project", reference: "native://beta", title: "Beta task", workingDirectory: "c:\\repo", projectDirectory: "c:\\repo", modifiedAt: 400 })
      ], 1, 1);
    });
    const snapshot = makeSnapshot([
      backend("alpha", true, "Runtime Alpha"),
      backend("beta", true, "Runtime Beta", false),
      backend("gamma", true, "Runtime Gamma"),
      backend("hidden", false, "Unsupported Runtime"),
      backend("unrelated", undefined, "Unrelated Runtime")
    ]);
    const container = await renderSettings(controller({ scanNativeSessionCatalog }), snapshot);

    await waitFor(() => scanNativeSessionCatalog.mock.calls.length === 3 && container.querySelectorAll(".task-import-group").length === 1);

    expect(scanNativeSessionCatalog.mock.calls.map(([backendId, options]) => [backendId, options?.force, options?.signal instanceof AbortSignal]))
      .toEqual([
        ["backend-alpha", false, true],
        ["backend-beta", false, true],
        ["backend-gamma", false, true]
      ]);
    expect(container.textContent).not.toContain("Unsupported Runtime");
    expect(container.textContent).not.toContain("Unrelated Runtime");
    expect([...container.querySelectorAll(".task-import-summary strong")].map((node) => node.textContent)).toEqual(["3", "2", "1", "7"]);
    expect(sourceLabels(container)).toEqual(["settings.sessionImport.all (3)", "Runtime Alpha (2)", "Runtime Beta (1)"]);
    expect(container.querySelector(".task-import-source-errors")?.textContent).toBe("Runtime Gamma: settings.sessionImport.scanSourceFailed");
    expect(container.textContent).not.toContain("profile is unreadable");
    expect(container.querySelector(".task-import-list")?.firstElementChild?.classList.contains("task-import-row--direct")).toBe(true);
    expect(container.querySelector(".task-import-row--direct")?.textContent).toContain("settings.sessionImport.untitled");
    expect(container.querySelector(".task-import-row--direct")?.textContent).toContain("settings.sessionImport.archived");
    expect(container.querySelector(".task-import-group__items")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>(".task-import-group__identity")?.click());
    expect([...container.querySelectorAll(".task-import-group__items .task-import-row strong")].map((node) => node.textContent))
      .toEqual(["Beta task", "Alpha task"]);
    expect(container.querySelector(".task-import-group__items")?.textContent).toContain("Runtime Alpha");
    expect(container.querySelector(".task-import-group__items")?.textContent).toContain("Runtime Beta");
    expect(container.querySelector(".task-import-group__items")?.textContent).not.toContain("settings.sessionImport.importUnavailable");
    expect(container.querySelectorAll<HTMLInputElement>(".task-import-group__items input")[0]?.disabled).toBe(false);
  });

  it("combines capsule filters while preserving selection outside the current result", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (backendId) => catalog(backendId === "backend-filter-alpha" ? [
      entry({ id: "alpha-project", reference: "native://filter-alpha-project", title: "Alpha project", modifiedAt: 300 }),
      entry({ id: "alpha-dialogue", reference: "native://filter-alpha-dialogue", title: "Alpha dialogue", placement: "dialogue", modifiedAt: 200 })
    ] : [
      entry({ id: "beta-project", reference: "native://filter-beta-project", title: "Beta project", modifiedAt: 100 })
    ]));
    const container = await renderSettings(controller({ scanNativeSessionCatalog }), makeSnapshot([
      backend("filter-alpha", true, "Filter Alpha"),
      backend("filter-beta", true, "Filter Beta")
    ]));
    await waitFor(() => container.querySelectorAll(".task-import-group").length === 1);

    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:3");

    await clickRadio(container, "Filter Alpha (2)");
    await clickRadio(container, "settings.sessionImport.dialogues");
    expect(container.querySelectorAll(".task-import-row--direct")).toHaveLength(1);
    expect(container.querySelectorAll(".task-import-group")).toHaveLength(0);
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:2");

    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:2");
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:2");
  });

  it("counts listed tasks before filtering and retains a selected source when a rescan leaves it empty", async () => {
    const now = Date.now();
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (id, options) => {
      if (id === "backend-fewer") return catalog([entry({ title: "Match elsewhere", modifiedAt: now })]);
      if (options?.force) return catalog([]);
      return catalog([
        entry({ title: "Match here", modifiedAt: now }),
        entry({ id: "older", reference: "native://older", title: "Match older", modifiedAt: 1 }),
        entry({ id: "missing", reference: "native://missing", title: "Ineligible", workingDirectory: undefined })
      ], 4, 2);
    });
    const host = await renderSettings(controller({ scanNativeSessionCatalog }), makeSnapshot([
      backend("fewer", true, "Fewer"), backend("more", true, "More")
    ]));
    const labels = ["settings.sessionImport.all (4)", "More (3)", "Fewer (1)"];
    expect(sourceLabels(host)).toEqual(labels);
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')!.click());
    await clickRadio(host, "More (3)");
    await searchCatalog(host, "match");
    await clickRadio(host, "settings.sessionImport.last7Days");
    expect(sourceLabels(host)).toEqual(labels);
    expect(host.querySelector(".task-import-select-all")?.textContent).toBe("settings.sessionImport.selectAll:1");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:2");
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(2);
    await act(async () => buttonWithText(host, "settings.sessionImport.scan").click());
    expect(sourceLabels(host)).toEqual(["settings.sessionImport.all (1)", "Fewer (1)", "More (0)"]);
    expect(buttonWithText(host, "More (0)").getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector(".task-import-list__empty")?.textContent).toBe("settings.sessionImport.noCandidates");
    await clickRadio(host, "settings.sessionImport.all (1)");
    expect(sourceLabels(host)).toEqual(["settings.sessionImport.all (1)", "Fewer (1)"]);
    expect(host.querySelector(".task-import-row strong")?.textContent).toBe("Match elsewhere");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(4);
  });

  it("filters by title and visible paths across inclusive rolling ranges without rescanning or losing group state", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const week = now - 7 * 86_400_000;
    const month = now - 30 * 86_400_000;
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog([
      entry({ id: "week", reference: "native://week", title: "Quartz draft", projectDirectory: "C:\\Orchard", workingDirectory: "C:\\worktrees\\Pear", modifiedAt: week }),
      entry({ id: "earlier", reference: "native://earlier", title: "Earlier task", projectDirectory: "C:\\Orchard", modifiedAt: week - 1 }),
      entry({ id: "month", reference: "native://month", title: "Quartz notes", placement: "dialogue", modifiedAt: month }),
      entry({ id: "old", reference: "native://private-reference", title: "Quartz archive", placement: "dialogue", modifiedAt: month - 1 })
    ]));
    const container = await renderSettings(controller({ scanNativeSessionCatalog }), makeSnapshot([backend("rolling", true, "Rolling")]));
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    const titles = (): (string | null)[] => [...container.querySelectorAll(".task-import-row strong")].map((node) => node.textContent);
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    await searchCatalog(container, "  QuARTz  ");
    expect(titles()).toEqual(["Quartz draft", "Quartz notes", "Quartz archive"]);
    await clickRadio(container, "settings.sessionImport.last30Days");
    expect(titles()).toEqual(["Quartz draft", "Quartz notes"]);
    await clickRadio(container, "settings.sessionImport.last7Days");
    expect(titles()).toEqual(["Quartz draft"]);
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:3");
    await act(async () => container.querySelector<HTMLButtonElement>(".task-import-group__identity")?.click());
    expect(titles()).toEqual([]);
    await searchCatalog(container, "ORCHARD");
    expect(titles()).toEqual(["Quartz draft"]);
    await clickRadio(container, "settings.sessionImport.anyTime");
    expect(titles()).toEqual(["Quartz draft", "Earlier task"]);
    await searchCatalog(container, "trees\\pear");
    expect(titles()).toEqual(["Quartz draft"]);
    await searchCatalog(container, "private-reference");
    expect(container.querySelector(".task-import-list__empty")).not.toBeNull();
    await searchCatalog(container, "  ");
    expect(container.querySelector(".task-import-group__items")).toBeNull();
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:4");
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(1);
  });

  it("replaces hidden selections with only eligible recent matches and preflights just those tasks", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const week = now - 7 * 86_400_000;
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (backendId) => catalog(backendId === "backend-recent" ? [
      entry({ id: "recent", reference: "native://recent", title: "Review draft", modifiedAt: week }),
      entry({ id: "older", reference: "native://older", title: "Review old", modifiedAt: week - 1 }),
      entry({ id: "missing", reference: "native://missing", title: "Review unavailable", workingDirectory: undefined, modifiedAt: now }),
      entry({ id: "other", reference: "native://other", title: "Other project", modifiedAt: now }),
      entry({ id: "dialogue", reference: "native://dialogue", title: "Review dialogue", placement: "dialogue", modifiedAt: now })
    ] : [entry({ id: "external", reference: "native://external", title: "Review elsewhere", modifiedAt: now })]));
    const createSession = vi.fn<AppController["createSession"]>(async () => ({ sessionId: "session-recent", generation: 1n }));
    let actionPromise: Promise<void> | undefined;
    const container = await renderSettings(controller({ scanNativeSessionCatalog, createSession }), makeSnapshot([
      backend("recent", true, "First source"), backend("external", true, "Other source")
    ]), (_key, action) => { actionPromise = action(); });
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    await clickRadio(container, "First source (5)");
    await clickRadio(container, "settings.sessionImport.projects");
    await searchCatalog(container, "review");
    expect(container.querySelector(".task-import-select-all")?.textContent).toContain("settings.sessionImport.selectAll:2");
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:3");
    await act(async () => buttonWithText(container, "settings.sessionImport.selectRecent:1").click());
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");
    expect(container.querySelector(".task-import-footer")?.textContent).not.toContain("settings.sessionImport.selectedOutsideFilter");
    expect([...container.querySelectorAll(".task-import-row input:checked")].map((input) => input.closest("label")?.querySelector("strong")?.textContent))
      .toEqual(["Review draft"]);
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(2);
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(scanNativeSessionCatalog.mock.calls[2]).toEqual(["backend-recent", { force: true }]);
    expect(createSession.mock.calls.map(([draft]) => draft.nativeStart)).toEqual([{ kind: "attach", reference: "native://recent" }]);
  });

  it("scopes native import to the local project owner and drops selection and review when its route changes", async () => {
    const data = catalog([
      ...batchEntries(51).map((item) => ({ ...item, projectTargetId: "orchard", projectDirectory: "C:\\Orchard",
        workingDirectory: "C:\\worktrees\\orchard", targetId: "worktree" })),
      entry({ id: "pear", reference: "native://pear", projectTargetId: "pear", projectDirectory: "C:\\Pear", targetId: "pear-runtime" }),
      entry({ id: "dialogue", reference: "native://dialogue", placement: "dialogue", workingDirectory: "C:\\Orchard" }),
      entry({ id: "other", reference: "native://other", projectTargetId: "other", projectDirectory: "C:\\Orchard" }),
      entry({ id: "unbound", reference: "native://unbound", projectDirectory: "C:\\Orchard" }),
      entry({ id: "relocated", reference: "native://relocated", projectTargetId: "orchard", projectDirectory: "C:\\Elsewhere" })
    ]);
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => data);
    const current = controller({ scanNativeSessionCatalog });
    let actionPromise: Promise<void> | undefined;
    const { host, render } = projectImportFixture(current, "grouped", (_key, action) => { actionPromise = action(); });
    await render("orchard");
    const selectAll = () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')!;
    expect(host.querySelector(".task-import-select-all")?.textContent).toBe("settings.sessionImport.selectAll:51");
    expect(sourceLabels(host)).toEqual([]);
    expect(host.querySelector(".task-import-row--direct")).toBeNull();
    await act(async () => selectAll().click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("settings.sessionImport.reviewTitle:51");
    await render("pear");
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector(".task-import-select-all")?.textContent).toBe("settings.sessionImport.selectAll:1");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    expect(current.createSession).not.toHaveBeenCalled();
    await act(async () => selectAll().click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(current.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetId: "pear-runtime", nativeStart: { kind: "attach", reference: "native://pear" },
      catalogImport: expect.objectContaining({ projectId: "pear" })
    }));
    expect(new Set(scanNativeSessionCatalog.mock.calls.map(([id]) => id))).toEqual(new Set(["backend-grouped"]));
  });

  it("ignores an earlier project's pending refresh and stops its preflight across a route switch", async () => {
    const data = catalog(["Orchard", "Pear"].map((name) => entry({
      id: name, title: name, reference: "native://" + name, projectTargetId: name.toLowerCase(), projectDirectory: "C:\\" + name
    })));
    const manual = deferred<NativeSessionCatalogView>();
    const preflight = deferred<NativeSessionCatalogView>();
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => data);
    const current = controller({ scanNativeSessionCatalog });
    let actionPromise: Promise<void> | undefined;
    const { host, render } = projectImportFixture(current, "switch", (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    await render("orchard");
    scanNativeSessionCatalog.mockReturnValueOnce(manual.promise);
    await act(async () => buttonWithText(host, "settings.sessionImport.scan").click());
    await render("pear");
    await act(async () => manual.resolve(catalog([])));
    expect(host.querySelector(".task-import-group__identity")?.textContent).toContain("Pear");
    scanNativeSessionCatalog.mockReturnValueOnce(preflight.promise);
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.importing");
    await render("orchard");
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => {
      preflight.resolve(data);
      await expect(actionPromise).rejects.toThrow("settings.sessionImport.ownerChanged");
    });
    expect(host.querySelector(".task-import-group__identity")?.textContent).toContain("Orchard");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");
    expect(current.createTarget).not.toHaveBeenCalled();
    expect(current.createSession).not.toHaveBeenCalled();
  });

  it("keeps unavailable and ambiguous project links closed until their project filter is cleared", async () => {
    const current = controller({ scanNativeSessionCatalog: async () => catalog([]) });
    const { host, render, clear } = projectImportFixture(current, "unavailable", () => undefined);
    expect(importProjectIdFromHash("#/settings/import?project=local+%2B%26%2F%23")).toBe("local +&/#");
    for (const hash of ["#/settings/import?project=missing", "#/settings/import?project=", "#/settings/import?project=orchard&project=pear"]) {
      await render(importProjectIdFromHash(hash));
      expect(host.textContent).toContain("settings.sessionImport.projectUnavailable");
      expect(host.querySelector(".task-import-select-all")).toBeNull();
    }
    expect(current.scanNativeSessionCatalog).not.toHaveBeenCalled();
    await act(async () => buttonWithText(host, "settings.sessionImport.clearProject").click());
    expect(clear).toHaveBeenCalledOnce();
    const cleared = withoutImportProject("#/settings/import?help=1&project=orchard");
    expect(cleared).toBe("#/settings/import?help=1");
    expect(importProjectIdFromHash(cleared)).toBeUndefined();
    await render("orchard");
    expect(host.querySelector(".task-import-list__empty")?.textContent).toBe("settings.sessionImport.noCandidates");
    await render(importProjectIdFromHash(cleared));
    expect(host.querySelector(".task-import-list__empty")?.textContent).toContain("settings.sessionImport.noneFound");
  });

  it("scans external history in the selected project without requiring a native catalog", async () => {
    const scan = vi.fn(async () => create(ScanExternalSessionsResponseSchema));
    const external: ExternalSessionImportClient = { scan, getJob: async () => undefined, start: vi.fn(), cancel: vi.fn(), relocate: vi.fn(), async *watch() {} };
    const current = { ...controller({ scanNativeSessionCatalog: async () => catalog([]) }),
      externalSessionImport: () => external };
    const { host, render } = projectImportFixture(current, "external-only-project", () => undefined, false);
    await render("orchard");
    expect(host.querySelector('[data-testid="external-session-import-panel"]')).not.toBeNull();
    expect(host.textContent).not.toContain("settings.sessionImport.unavailableTitle");
    expect(current.scanNativeSessionCatalog).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledExactlyOnceWith({ projectDir: "c:/orchard/", force: false, includeHidden: false });

    await render("missing");
    expect(host.textContent).toContain("settings.sessionImport.projectUnavailable");
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("refreshes the saved external task before opening it when the project changes: %s", async (changed) => {
    const refreshed = deferred<void>();
    const navigate = vi.fn<AppController["navigate"]>();
    const current = controller({ scanNativeSessionCatalog: async () => catalog([]), refresh: () => refreshed.promise });
    const key = "pi:scoped";
    const external: ExternalSessionImportClient = {
      scan: async () => create(ScanExternalSessionsResponseSchema, { candidates: [{ key, title: "Imported project task" }] }),
      getJob: async () => create(ExternalSessionImportJobSchema, { requestId: "saved-batch", status: "done",
        items: [{ key, title: "Imported project task", sessionId: "original-imported-task", status: "ready" }] }),
      start: vi.fn(), cancel: vi.fn(), relocate: vi.fn(), async *watch() {}
    };
    let opened: Promise<void> | undefined;
    const { host, render } = projectImportFixture({ ...current, navigate, externalSessionImport: () => external },
      `external-open-${changed}`, (_key, action) => { opened = action(); }, false, "saved-batch");
    await render("orchard");
    await waitFor(() => host.querySelector('[data-testid="external-import-item-pi:scoped"]') !== null);
    await act(async () => buttonWithText(host, "Open task").click());
    expect(current.refresh).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    if (changed) await render("pear");
    await act(async () => { refreshed.resolve(undefined); await opened; });
    if (changed) expect(navigate).not.toHaveBeenCalled();
    else expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "original-imported-task" }, { isCurrent: expect.any(Function) });
  });

  it("starts exactly 50 eligible imports totaling exactly 1 GiB without a bulk review", async () => {
    const data = catalog([
      ...batchEntries(50).map((item, index) => ({ ...item, sourceSizeBytes: index === 0 ? 1_073_741_824n : 0n })),
      entry({ id: "ineligible", workingDirectory: undefined, sourceSizeBytes: 2_000_000_000n })
    ]);
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => ({ sessionId: `session:${draft.name}`, generation: 1n }));
    let actionPromise: Promise<void> | undefined;
    const container = await renderSettings(controller({ scanNativeSessionCatalog: async () => data, createSession }),
      makeSnapshot([backend("fifty", true, "Fifty")]), (_key, action) => { actionPromise = action(); });
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.sourceSize:1,073,741,824");
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(createSession).toHaveBeenCalledTimes(50);
  });

  it("includes hidden measured bytes in a mixed-size review and distinguishes unknown from zero", async () => {
    const data = catalog(batchEntries(3).map((item, index) => ({
      ...item, sourceSizeBytes: [1_073_741_824n, 1n, undefined][index]
    })));
    const current = controller({ scanNativeSessionCatalog: async () => data });
    const runAction = vi.fn<RunAction>();
    const host = await renderSettings(current, makeSnapshot([backend("mixed-sizes", true, "Mixed")]), runAction);
    await waitFor(() => host.querySelector(".task-import-group") !== null);
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await searchCatalog(host, "Task 0");
    const footer = host.querySelector(".task-import-footer")!;
    expect(footer.textContent).toContain("settings.sessionImport.selectedOutsideFilter:2");
    expect(footer.textContent).toContain("settings.sessionImport.partialSize:1,073,741,825:1");
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    const review = document.querySelector('[role="alertdialog"]')!;
    expect(review.textContent).toContain("settings.sessionImport.reviewTitle:3");
    expect(review.textContent).toContain("settings.sessionImport.reviewOverSize");
    expect(review.textContent).toContain("settings.sessionImport.partialSize:1,073,741,825:1");
    expect(review.textContent).toContain("settings.sessionImport.reviewHidden:2");
    await act(async () => buttonWithText(review, "common.cancel").click());
    expect(footer.textContent).toContain("settings.sessionImport.selected:3");
    expect(current.scanNativeSessionCatalog).toHaveBeenCalledOnce();
    expect(runAction).not.toHaveBeenCalled();
  });

  it("stops the entire batch before target creation, reclassification or import when preflight crosses 1 GiB or grows again", async () => {
    let scanNumber = 0;
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => {
      const sourceSizeBytes = [undefined, 1_073_741_825n, 1_073_741_826n][Math.min(scanNumber, 2)];
      return { ...catalog([
        entry({ id: "move", reference: "native://move", existingSessionId: "previous", placement: "dialogue",
          projectDirectory: undefined, sourceSizeBytes: 0n }),
        entry({ id: "grow", reference: "native://grow", title: "Growing", sourceSizeBytes })
      ]), snapshotToken: `size-snapshot-${++scanNumber}` };
    });
    const current = controller({ scanNativeSessionCatalog });
    let actionPromise: Promise<void> | undefined;
    const host = await renderSettings(current, makeSnapshot([backend("growth", true, "Growth")]),
      (_key, action) => { actionPromise = action(); });
    await waitFor(() => host.querySelector(".task-import-group") !== null);
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.partialSize:0:1");
    const step = async (label: string): Promise<void> => {
      await act(async () => buttonWithText(document, label).click());
      await act(async () => { await actionPromise; });
    };
    for (const [label, bytes] of [
      ["settings.sessionImport.importSelected", "1,073,741,825"],
      ["settings.sessionImport.reviewConfirm:2", "1,073,741,826"]
    ] as const) {
      await step(label);
      const review = document.querySelector('[role="alertdialog"]')!;
      expect(review.textContent).toContain("settings.sessionImport.reviewGrowth");
      expect(host.querySelector('[role="progressbar"]')).toBeNull();
      expect(review.textContent).toContain(`settings.sessionImport.sourceSize:${bytes}`);
      expect(current.createTarget).not.toHaveBeenCalled();
      expect(current.moveSessionProject).not.toHaveBeenCalled();
      expect(current.createSession).not.toHaveBeenCalled();
      expect(current.refresh).not.toHaveBeenCalled();
    }
    await step("settings.sessionImport.reviewConfirm:2");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(current.createTarget).toHaveBeenCalledOnce();
    expect(current.moveSessionProject).toHaveBeenCalledExactlyOnceWith("previous", undefined,
      expect.objectContaining({ snapshotToken: "size-snapshot-4" }));
    expect(current.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      nativeStart: { kind: "attach", reference: "native://grow" },
      catalogImport: expect.objectContaining({ snapshotToken: "size-snapshot-4" })
    }));
    expect(scanNativeSessionCatalog.mock.calls.map(([, options]) => options?.force)).toEqual([false, true, true, true, true]);
  });

  it("reviews 51 across sources, cancels without preflight, then imports the frozen set on the same connection", async () => {
    const first = batchEntries(50);
    const last = entry({ id: "last", reference: "native://last", title: "Hidden", placement: "dialogue", targetId: "target-last" });
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (backendId, options) => {
      if (backendId === "backend-review-b") return catalog([last]);
      return catalog(options?.force ? [...first, entry({ id: "new", reference: "native://new" })] : first);
    });
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => ({ sessionId: `session:${draft.name}`, generation: 1n }));
    const snapshot = makeSnapshot([backend("review-a", true, "One source"), backend("review-b", true, "Another source")]);
    const base = controller({ scanNativeSessionCatalog, createSession });
    const connected: AppController = { ...base, state: {
      ...base.state, snapshot, connectionState: "connected", connectionGeneration: 3,
      activeProfile: { id: "review", serverId: "node", deviceId: "browser", name: "Review", origin: "https://review.test" }
    } };
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => { actionPromise = action(); };
    const container = await renderSettings(connected, snapshot, runAction);
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await clickRadio(container, "One source (50)");
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    const review = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(review.textContent).toContain("settings.sessionImport.reviewTitle:51");
    expect(review.textContent).toContain("settings.sessionImport.reviewHidden:1");
    expect(review.textContent).toContain("settings.sessionImport.unknownSizes:51");
    expect(review.textContent).not.toContain("settings.sessionImport.reviewOverSize");
    await act(async () => buttonWithText(review, "common.cancel").click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:51");
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(2);
    expect(createSession).not.toHaveBeenCalled();
    expect(actionPromise).toBeUndefined();

    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    const updated = { ...connected, state: { ...connected.state, snapshot: { ...snapshot } } };
    await act(async () => roots.at(-1)!.render(<TaskImportSettings controller={updated}
      snapshot={updated.state.snapshot} runAction={runAction} onSuccess={() => undefined} t={t} />));
    await act(async () => buttonWithText(document, "settings.sessionImport.reviewConfirm:51").click());
    await act(async () => { await actionPromise; });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(createSession.mock.calls.map(([draft]) => draft.nativeStart)).toEqual(expect.arrayContaining(
      [...first, last].map(({ reference }) => ({ kind: "attach", reference }))
    ));
    expect(createSession).toHaveBeenCalledTimes(51);
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    const refreshed: AppSnapshot = { ...snapshot, sessions: first.map((item) => ({
      ...importedSession(`session:${item.title}`, item.title!), backendId: "backend-review-a"
    })) };
    await act(async () => roots.at(-1)!.render(<TaskImportSettings controller={{ ...connected, state: { ...connected.state, snapshot: refreshed } }}
      snapshot={refreshed} runAction={runAction} onSuccess={() => undefined} t={t} />));
    const disclosure = buttonWithText(container, "settings.sessionImport.completedTasks:50");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    await act(async () => disclosure.click());
    expect(container.querySelectorAll(".task-import-results button:not([aria-expanded])")).toHaveLength(50);
  });

  it("opens only confirmed new and reclassified task IDs surviving rescan and the current connection", async () => {
    const [stale, create, move, duplicate, fail] = batchEntries(5);
    const scanned = catalog([stale!, create!, { ...move!, existingSessionId: "previous" }, duplicate!, fail!]);
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>()
      .mockResolvedValueOnce(scanned).mockResolvedValueOnce(scanned).mockResolvedValue(catalog([fail!]));
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => {
      if (draft.name === fail!.title) throw new Error("Not imported");
      return { sessionId: "created", generation: draft.name === stale!.title ? 9n : 1n };
    });
    const navigate = vi.fn<AppController["navigate"]>();
    const original = { ...importedSession("previous", "Existing"), targetId: "original-runtime", projectId: undefined };
    const initial: AppSnapshot = { ...makeSnapshot([backend("receipts", true, "Runtime")]), sessions: [original] };
    const base = controller({ scanNativeSessionCatalog, createSession });
    const connected: AppController = { ...base, navigate, state: {
      ...base.state, snapshot: initial, connectionState: "connected", connectionGeneration: 3,
      activeProfile: { id: "receipts", serverId: "node", deviceId: "browser", name: "Receipts", origin: "https://receipts.test" }
    } };
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    };
    const host = await renderSettings(connected, initial, runAction);
    const render = async (sessions: AppSnapshot["sessions"], connectionGeneration = 3): Promise<void> => {
      const snapshot = { ...initial, sessions };
      await act(async () => roots.at(-1)!.render(<TaskImportSettings
        controller={{ ...connected, state: { ...connected.state, snapshot, connectionGeneration } }}
        snapshot={snapshot} runAction={runAction} onSuccess={() => undefined} t={t} />));
    };
    await waitFor(() => host.querySelector(".task-import-select-all") !== null);
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    await act(async () => { await expect(actionPromise).rejects.toThrow("settings.sessionImport.item.error"); });
    expect(host.querySelector(".task-import-results")).toBeNull();
    const ready = importedSession("created", "New task");
    const moved = { ...original, projectId: "target-batch" };
    await render([moved, importedSession("unrelated", fail!.title!), ready]);
    expect(host.querySelector(".task-import-results")?.textContent).toContain("settings.sessionImport.completedTasks:2");
    expect(host.querySelector(".task-import-group__identity")?.textContent).toContain("settings.sessionImport.needsReview:1");
    await searchCatalog(host, fail!.title!);
    expect(host.querySelector(".task-import-row.is-error em")?.textContent).toBe("settings.sessionImport.item.error");
    const rows = [...host.querySelectorAll<HTMLButtonElement>(".task-import-results button:not([aria-expanded])")];
    expect(rows.map((button) => button.textContent)).toEqual(["New task", "Existing"]);
    await act(async () => { rows[0]!.click(); rows[1]!.click(); });
    expect(navigate.mock.calls.map(([route]) => route)).toEqual([
      { kind: "session", sessionId: "created" }, { kind: "session", sessionId: "previous" }
    ]);
    const stillCurrent = navigate.mock.calls[0]![1]!.isCurrent!;
    expect(stillCurrent()).toBe(true);
    await render([{ ...ready, generation: 2n }, { ...moved, projectId: "elsewhere" }]);
    expect(stillCurrent()).toBe(false);
    expect(host.querySelector(".task-import-results")).toBeNull();
    await render([ready, moved], 4);
    expect(stillCurrent()).toBe(false);
    expect(host.querySelector(".task-import-results")).toBeNull();
    await searchCatalog(host, fail!.title!);
    expect(host.querySelector(".task-import-row strong")?.textContent).toBe(fail!.title);
    expect(host.querySelector(".task-import-row.is-error")).toBeNull();
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    expect(createSession).toHaveBeenCalledTimes(4);
    expect(base.moveSessionProject).toHaveBeenCalledOnce();
  });

  it("does not submit a stale review when the connection generation changes before confirmation", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog(batchEntries(51)));
    const current = controller({ scanNativeSessionCatalog });
    const runAction = vi.fn<RunAction>();
    const container = await renderSettings(current, makeSnapshot([backend("review-stale", true, "Review stale")]), runAction);
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    (current.state as unknown as { connectionGeneration: number }).connectionGeneration = 2;
    await act(async () => buttonWithText(document, "settings.sessionImport.reviewConfirm:51").click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(runAction).not.toHaveBeenCalled();
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(1);
    expect(current.createSession).not.toHaveBeenCalled();
  });

  it("rejects a changed import destination during preflight instead of moving a different existing task", async () => {
    const item = batchEntries(1)[0]!;
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async (_id, options) =>
      catalog([options?.force ? { ...item, existingSessionId: "unexpected" } : item]));
    const current = controller({ scanNativeSessionCatalog });
    let actionPromise: Promise<void> | undefined;
    const container = await renderSettings(current, makeSnapshot([backend("changed-target", true, "Changed")]), (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    await waitFor(() => container.querySelector(".task-import-group") !== null);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await expect(actionPromise).rejects.toThrow("settings.sessionImport.changed"); });
    await act(async () => container.querySelector<HTMLButtonElement>(".task-import-group__identity")?.click());
    expect(container.querySelector(".task-import-row strong")?.textContent).toBe(item.title);
    expect(container.querySelector(".task-import-row.is-error")).toBeNull();
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    expect(current.moveSessionProject).not.toHaveBeenCalled();
    expect(current.createSession).not.toHaveBeenCalled();
    expect(current.createTarget).not.toHaveBeenCalled();
  });

  it("distinguishes an all-source scan failure, an empty rescan and a filtered miss without losing partial results", async () => {
    const unavailable = new Error("native://private-catalog");
    const retry = deferred<NativeSessionCatalogView>();
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>()
      .mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable)
      .mockImplementationOnce(() => retry.promise).mockResolvedValueOnce(catalog([]))
      .mockResolvedValueOnce(catalog([])).mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(catalog([entry({ title: "Available task", placement: "dialogue" })])).mockRejectedValueOnce(unavailable);
    const current = controller({ scanNativeSessionCatalog });
    const host = await renderSettings(current, makeSnapshot([
      backend("retry-one", true, "Runtime One"), backend("retry-two", true, "Runtime Two")
    ]));
    const status = (): string | null | undefined => host.querySelector('.task-import-list__empty [role="status"]')?.textContent;
    await waitFor(() => status() === "settings.sessionImport.scanFailed");
    expect(host.querySelectorAll(".task-import-source-errors p")).toHaveLength(2);
    expect(host.textContent).not.toContain(unavailable.message);
    const rescan = buttonWithText(host, "settings.sessionImport.rescan");
    await act(async () => rescan.click());
    expect(rescan.disabled).toBe(true);
    await act(async () => rescan.click());
    expect(scanNativeSessionCatalog.mock.calls.map(([id, options]) => [id, options?.force])).toEqual([
      ["backend-retry-one", false], ["backend-retry-two", false],
      ["backend-retry-one", true], ["backend-retry-two", true]
    ]);
    await act(async () => retry.resolve(catalog([], 1, 2)));
    await waitFor(() => status() === "settings.sessionImport.noneFound");
    expect(host.querySelector(".task-import-source-errors")).toBeNull();
    expect([...host.querySelectorAll(".task-import-summary strong")].map((node) => node.textContent)).toEqual(["0", "0", "0", "3"]);
    await act(async () => buttonWithText(host, "settings.sessionImport.rescan").click());
    await waitFor(() => status() === "settings.sessionImport.noCandidates");
    expect(host.querySelector(".task-import-source-errors")?.textContent).toBe("Runtime Two: settings.sessionImport.scanSourceFailed");
    expect(host.textContent).not.toContain("settings.sessionImport.noneFound");
    await act(async () => buttonWithText(host, "settings.sessionImport.scan").click());
    await waitFor(() => host.textContent?.includes("Available task") === true);
    expect(host.querySelector(".task-import-source-errors")?.textContent).toBe("Runtime Two: settings.sessionImport.scanSourceFailed");
    await act(async () => host.querySelector<HTMLInputElement>(".task-import-row input")?.click());
    await searchCatalog(host, "missing");
    expect(status()).toBe("settings.sessionImport.noCandidates");
    expect(host.textContent).not.toContain("settings.sessionImport.rescan");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:1");
    expect(scanNativeSessionCatalog.mock.calls.slice(4).map(([, options]) => options?.force)).toEqual([true, true, true, true]);
    expect(current.createTarget).not.toHaveBeenCalled();
    expect(current.createSession).not.toHaveBeenCalled();
    expect(current.moveSessionProject).not.toHaveBeenCalled();
  });

  it("keeps the first scan non-blocking, reuses cached results on remount, and forces manual refresh", async () => {
    const first = deferred<NativeSessionCatalogView>();
    const firstScan = vi.fn<AppController["scanNativeSessionCatalog"]>(() => first.promise);
    const snapshot = makeSnapshot([backend("cache", true, "Cache Runtime")]);
    const firstRender = await renderSettings(controller({ scanNativeSessionCatalog: firstScan }), snapshot);

    expect(firstRender.querySelector(".task-import-empty")?.textContent).toContain("settings.sessionImport.emptyTitle");
    expect(firstRender.querySelector(".task-import-empty")?.textContent).toContain("settings.sessionImport.emptyBody");
    expect(firstRender.querySelector(".task-import-empty .is-spinning")).toBeNull();
    first.resolve(catalog([entry({ id: "cached", reference: "native://cached", title: "Cached task", placement: "dialogue" })]));
    await waitFor(() => firstRender.textContent?.includes("Cached task") === true);
    await unmountRoot(firstRender);

    const refresh = deferred<NativeSessionCatalogView>();
    const secondScan = vi.fn<AppController["scanNativeSessionCatalog"]>(() => refresh.promise);
    const secondRender = await renderSettings(controller({ scanNativeSessionCatalog: secondScan }), snapshot);
    expect(secondRender.textContent).toContain("Cached task");
    await waitFor(() => secondScan.mock.calls.length === 1);
    expect(secondScan.mock.calls[0]?.[1]?.force).toBe(false);
    refresh.resolve(catalog([entry({ id: "fresh", reference: "native://fresh", title: "Fresh task", placement: "dialogue" })]));
    await waitFor(() => secondRender.textContent?.includes("Fresh task") === true);
    await act(async () => secondRender.querySelector<HTMLInputElement>(".task-import-row--direct input")?.click());
    expect(secondRender.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");

    secondScan.mockRejectedValueOnce(new Error("refresh unavailable"));
    await act(async () => buttonWithText(secondRender, "settings.sessionImport.scan").click());
    await waitFor(() => secondScan.mock.calls.length === 2);
    expect(secondScan.mock.calls[1]?.[1]?.force).toBe(true);
    await waitFor(() => secondRender.textContent?.includes("settings.sessionImport.scanSourceFailed") === true);
    expect(secondRender.textContent).not.toContain("refresh unavailable");
    expect(secondRender.textContent).toContain("Fresh task");
    expect(secondRender.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");

    const forced = deferred<NativeSessionCatalogView>();
    secondScan.mockImplementationOnce(() => forced.promise);
    await act(async () => buttonWithText(secondRender, "settings.sessionImport.scan").click());
    await waitFor(() => secondScan.mock.calls.length === 3);
    expect(secondScan.mock.calls[2]?.[1]?.force).toBe(true);
    forced.resolve(catalog([entry({ id: "forced", reference: "native://forced", title: "Forced task", placement: "dialogue" })]));
    await waitFor(() => secondRender.textContent?.includes("Forced task") === true);
    expect(secondRender.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
  });

  it("imports runtime histories, moves project tasks to their grouping target, archives hidden targets, and rescans", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog([
      entry({
        id: "worktree-task",
        reference: "native://worktree",
        title: "Worktree task",
        workingDirectory: "C:\\repo\\.worktrees\\one",
        projectDirectory: "C:\\repo",
        placement: "project",
        archived: true,
        modifiedAt: 200
      }),
      entry({
        id: "dialogue-task",
        reference: "native://direct",
        title: "Direct task",
        workingDirectory: "C:\\dialogue",
        projectDirectory: undefined,
        placement: "dialogue",
        modifiedAt: 100
      }),
      entry({
        id: "existing-task",
        reference: "native://existing",
        title: "Existing task",
        workingDirectory: undefined,
        projectDirectory: "C:\\repo",
        placement: "project",
        existingSessionId: "session-existing",
        modifiedAt: 150
      })
    ]));
    const createTarget = vi.fn(async (draft: Parameters<AppController["createTarget"]>[0]) => `target:${draft.serverPath}`);
    const createSession = vi.fn(async (draft: Parameters<AppController["createSession"]>[0]) => ({ sessionId: `session:${draft.name}`, generation: 1n }));
    const moveSessionProject = vi.fn<AppController["moveSessionProject"]>(async () => undefined);
    const archiveTarget = vi.fn<AppController["archiveTarget"]>(async () => undefined);
    const archiveSession = vi.fn<AppController["archiveSession"]>(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const onSuccess = vi.fn();
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => { actionPromise = action(); };
    const container = await renderSettings(controller({
      scanNativeSessionCatalog,
      createTarget,
      createSession,
      moveSessionProject,
      archiveTarget,
      archiveSession,
      refresh
    }), makeSnapshot([backend("import", true, "Import Runtime")]), runAction, onSuccess);
    await waitFor(() => container.querySelectorAll(".task-import-group").length === 1 && container.querySelectorAll(".task-import-row--direct").length === 1);

    await act(async () => container.querySelector<HTMLInputElement>(".task-import-group input")?.click());
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-row--direct input")?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await waitFor(() => actionPromise !== undefined);
    await act(async () => { await actionPromise; });

    expect(createTarget.mock.calls.map(([draft]) => draft.serverPath).sort()).toEqual([
      "C:\\dialogue",
      "C:\\repo",
      "C:\\repo\\.worktrees\\one"
    ]);
    expect(createSession.mock.calls.map(([draft]) => [draft.targetId, draft.initialPlacement])).toEqual(expect.arrayContaining([
      ["target:C:\\repo\\.worktrees\\one", "project"],
      ["target:C:\\dialogue", "dialogue"]
    ]));
    expect(createSession.mock.calls.map(([draft]) => draft.catalogImport)).toEqual(expect.arrayContaining([
      { projectId: "target:C:\\repo", archived: true, createdAt: 1, modifiedAt: 200, snapshotToken: "scan-token" },
      { archived: false, createdAt: 1, modifiedAt: 100, snapshotToken: "scan-token" }
    ]));
    expect(moveSessionProject).toHaveBeenCalledExactlyOnceWith(
      "session-existing",
      "target:C:\\repo",
      { archived: false, modifiedAt: 150, snapshotToken: "scan-token" }
    );
    expect(archiveSession).not.toHaveBeenCalled();
    expect(archiveTarget.mock.calls.map(([targetId]) => targetId).sort()).toEqual([
      "target:C:\\dialogue",
      "target:C:\\repo\\.worktrees\\one"
    ]);
    expect(scanNativeSessionCatalog.mock.calls.map(([backendId, options]) => [backendId, options?.force])).toEqual([
      ["backend-import", false],
      ["backend-import", true],
      ["backend-import", true]
    ]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith("settings.sessionImport.importComplete");
  });

  it("keeps each public catalog issue on its own project row without exposing diagnostics or carrying issues across projects", async () => {
    const codes = ["CODEX_CATALOG_SOURCE_CHANGED", "CATALOG_SOURCE_CHANGED", "CODEX_CATALOG_TARGET_CONFLICT",
      "CODEX_CATALOG_MATERIALIZATION_UNAVAILABLE", "UNKNOWN"];
    const data = catalog(batchEntries(8).map((item, index) => ({
      ...item, projectDirectory: "C:\\Orchard", projectTargetId: "orchard",
      ...(index === 5 ? { existingSessionId: "previous" } : {}),
      ...(index === 6 ? { targetId: undefined, workingDirectory: "C:\\worktrees\\unavailable" } : {})
    })));
    const failure = (code: string) => Object.assign(new Error("CODEX_CATALOG_TARGET_CONFLICT C:\\private native://secret"), { code });
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => {
      const code = codes[data.entries.findIndex((item) => item.title === draft.name)];
      if (code) throw failure(code);
      return { sessionId: "confirmed", generation: 1n };
    });
    const current = controller({
      scanNativeSessionCatalog: async () => data, createSession,
      createTarget: async () => { throw failure("CODEX_CATALOG_SOURCE_CHANGED"); },
      moveSessionProject: async () => { throw failure("CODEX_CATALOG_TARGET_CONFLICT"); }
    });
    let actionPromise: Promise<void> | undefined;
    const { host, render } = projectImportFixture(current, "issues", (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    await render("orchard");
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    let message = "";
    await act(async () => { await actionPromise?.catch((error: Error) => { message = error.message; }); });
    expect(message).toContain("settings.sessionImport.importFailed:7");
    expect(message.match(/settings\.sessionImport\.changed/gu)).toHaveLength(1);
    expect(message + host.textContent).not.toMatch(/CODEX_CATALOG|private|native:\/\//u);
    expect(host.querySelector(".task-import-group__identity")?.textContent).toContain("settings.sessionImport.needsReview:7");
    await act(async () => host.querySelector<HTMLButtonElement>(".task-import-group__identity")?.click());
    const rows = [...host.querySelectorAll(".task-import-row")];
    expect(rows.map((row) => row.querySelector("em")?.textContent)).toEqual([
      "changed", "changed", "item.conflict", "item.unavailable", "item.error", "item.move", "item.workspace", "item.success"
    ].map((key) => `settings.sessionImport.${key}`));
    expect(rows.filter((row) => row.matches(".is-error"))).toHaveLength(7);
    expect(host.querySelector(".task-import-group__items")?.textContent).not.toContain("common.retry");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:7");
    await render("pear");
    await render("orchard");
    await act(async () => host.querySelector<HTMLButtonElement>(".task-import-group__identity")?.click());
    expect(host.querySelectorAll(".task-import-row")).toHaveLength(8);
    expect(host.querySelector(".task-import-row.is-error")).toBeNull();
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    expect(createSession).toHaveBeenCalledTimes(6);
    expect(current.createTarget).toHaveBeenCalledOnce();
    expect(current.moveSessionProject).toHaveBeenCalledOnce();
  });

  it("counts failed, created and reclassified tasks against the frozen batch despite filtering and retry", async () => {
    const [create, missing, existing] = batchEntries(3);
    const move = { ...existing!, existingSessionId: "previous" };
    const preflight = deferred<NativeSessionCatalogView>();
    const created = deferred<Awaited<ReturnType<AppController["createSession"]>>>();
    const moved = deferred<void>();
    const refreshed = deferred<void>();
    const retried = deferred<Awaited<ReturnType<AppController["createSession"]>>>();
    const current = controller({
      scanNativeSessionCatalog: vi.fn<AppController["scanNativeSessionCatalog"]>()
        .mockResolvedValueOnce(catalog([create!, missing!, move])).mockReturnValueOnce(preflight.promise)
        .mockResolvedValue(catalog([missing!])),
      createSession: vi.fn<AppController["createSession"]>().mockReturnValueOnce(created.promise).mockReturnValueOnce(retried.promise),
      moveSessionProject: () => moved.promise,
      refresh: () => refreshed.promise
    });
    let actionPromise: Promise<void> | undefined;
    const host = await renderSettings(current, makeSnapshot([backend("progress", true, "Runtime")]), (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    const progress = () => host.querySelector('[role="progressbar"]');
    const check = (settled: number, total: number): void => {
      expect(progress()?.getAttribute("aria-label")).toBe("settings.sessionImport.item.importing");
      expect(progress()?.getAttribute("aria-valuenow")).toBe(String(settled));
      expect(progress()?.getAttribute("aria-valuemax")).toBe(String(total));
      expect(host.querySelector(".task-import-footer p")?.textContent).toBe(`${settled} / ${total}`);
    };
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')!.click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    expect(progress()).toBeNull();
    await act(async () => preflight.resolve(catalog([create!, move])));
    check(1, 3);
    await searchCatalog(host, missing!.title!);
    expect(host.querySelector(".task-import-row.is-error em")?.textContent).toBe("settings.sessionImport.changed");
    await act(async () => created.resolve({ sessionId: "new", generation: 1n }));
    check(2, 3);
    await act(async () => moved.resolve());
    check(3, 3);
    await act(async () => {
      refreshed.resolve();
      await expect(actionPromise).rejects.toThrow("settings.sessionImport.changed");
    });
    expect(progress()).toBeNull();
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    check(0, 1);
    await act(async () => {
      retried.resolve({ sessionId: "retry", generation: 1n });
      await actionPromise;
    });
    expect(progress()).toBeNull();
    expect(current.createSession).toHaveBeenCalledTimes(2);
    expect(current.moveSessionProject).toHaveBeenCalledOnce();
  });

  it("retries only the unsubmitted row with a fresh size review, retaining hidden failures and previous receipts", async () => {
    const [first, retry, other] = batchEntries(3);
    const enlarged = catalog([{ ...retry!, sourceSizeBytes: 1_073_741_825n }, other!]);
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>()
      .mockResolvedValueOnce(catalog([first!, retry!, other!]))
      .mockResolvedValueOnce(catalog([first!]))
      .mockResolvedValueOnce(catalog([retry!, other!]))
      .mockResolvedValueOnce({ ...enlarged, snapshotToken: "before-review" })
      .mockResolvedValueOnce({ ...enlarged, snapshotToken: "after-review" })
      .mockResolvedValue(catalog([other!]));
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => ({
      sessionId: draft.name === first!.title ? "original" : "retried", generation: 1n
    }));
    const snapshot: AppSnapshot = {
      ...makeSnapshot([backend("receipts", true, "Runtime")]),
      sessions: [importedSession("original", "First receipt"), importedSession("retried", "Retry receipt")]
    };
    const base = controller({ scanNativeSessionCatalog, createSession });
    const current: AppController = { ...base, state: {
      ...base.state, snapshot, connectionState: "connected", connectionGeneration: 1,
      activeProfile: { id: "row-retry", serverId: "node", deviceId: "browser", name: "Retry", origin: "https://retry.test" }
    } };
    let actionPromise: Promise<void> | undefined;
    const host = await renderSettings(current, snapshot, (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    await act(async () => host.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')!.click());
    await act(async () => buttonWithText(host, "settings.sessionImport.importSelected").click());
    await act(async () => { await expect(actionPromise).rejects.toThrow("settings.sessionImport.importFailed:2"); });
    expect(host.querySelector(".task-import-results")?.textContent).toContain("First receipt");
    await searchCatalog(host, retry!.title!);
    await act(async () => {
      const retryButton = buttonWithText(host, "common.retry");
      retryButton.click();
      retryButton.click();
    });
    await act(async () => { await actionPromise; });
    expect(scanNativeSessionCatalog).toHaveBeenCalledTimes(4);
    const review = document.querySelector('[role="alertdialog"]')!;
    expect(review.textContent).toContain("settings.sessionImport.reviewOneTitle");
    expect(review.textContent).toContain("settings.sessionImport.reviewGrowth");
    expect(review.textContent).not.toContain("settings.sessionImport.reviewHidden");
    expect(createSession).toHaveBeenCalledOnce();
    await act(async () => {
      const confirm = buttonWithText(review, "settings.sessionImport.reviewOneConfirm");
      confirm.click();
      confirm.click();
    });
    await act(async () => { await actionPromise; });
    expect(createSession.mock.calls.map(([draft]) => draft.name)).toEqual([first!.title, retry!.title]);
    expect(createSession.mock.calls[1]![0].catalogImport?.snapshotToken).toBe("after-review");
    expect(host.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selectedOutsideFilter:1");
    expect([...host.querySelectorAll(".task-import-results button:not([aria-expanded])")].map((row) => row.textContent))
      .toEqual(["First receipt", "Retry receipt"]);
    await searchCatalog(host, other!.title!);
    expect(host.querySelector('.task-import-row [role="checkbox"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector(".task-import-row.is-error em")?.textContent).toBe("settings.sessionImport.changed");
    expect(scanNativeSessionCatalog.mock.calls.map(([, options]) => options?.force)).toEqual([false, true, true, true, true, true]);
  });

  it("reports a failed preflight on its original row without submitting or exposing the source error", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog([
      entry({ id: "broken", reference: "native://broken", title: "Broken task", placement: "dialogue" })
    ]));
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    };
    const current = controller({ scanNativeSessionCatalog });
    const container = await renderSettings(current, makeSnapshot([backend("failure", true, "Failure Runtime")]), runAction);
    await waitFor(() => container.querySelector(".task-import-row--direct") !== null);
    scanNativeSessionCatalog.mockRejectedValueOnce(new Error("native://secret"));
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-row--direct input")?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await waitFor(() => actionPromise !== undefined);
    let actionError: unknown;
    await act(async () => {
      try {
        await actionPromise;
      } catch (error) {
        actionError = error;
      }
    });

    expect(actionError).toBeInstanceOf(Error);
    expect((actionError as Error).message).toBe("settings.sessionImport.importFailed:1 settings.sessionImport.scanSourceFailed");
    expect(current.createSession).not.toHaveBeenCalled();
    expect(current.createTarget).not.toHaveBeenCalled();
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");
    expect(container.querySelector(".task-import-row--direct.is-error em")?.textContent).toBe("settings.sessionImport.scanSourceFailed");
    const changed = catalog([entry({ id: "broken", reference: "native://broken", title: "Broken task", placement: "dialogue",
      existingSessionId: "another-session" })]);
    scanNativeSessionCatalog.mockResolvedValueOnce(changed).mockResolvedValueOnce(changed);
    await act(async () => buttonWithText(container, "common.retry").click());
    await act(async () => { await expect(actionPromise).rejects.toThrow("settings.sessionImport.changed"); });
    expect(current.createTarget).not.toHaveBeenCalled();
    expect(current.createSession).not.toHaveBeenCalled();
    expect(current.moveSessionProject).not.toHaveBeenCalled();
    expect(container.querySelector(".task-import-row--direct")?.textContent).not.toContain("common.retry");
  });

  it("keeps partial import results when refresh fails and retries only failed tasks", async () => {
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => catalog([
      entry({ id: "ready", reference: "native://ready", title: "Ready task", placement: "dialogue" }),
      entry({ id: "broken", reference: "native://broken", title: "Broken task", placement: "dialogue" })
    ]));
    let brokenFailuresRemaining = 1;
    const createSession = vi.fn<AppController["createSession"]>(async (draft) => {
      if (draft.name === "Broken task" && brokenFailuresRemaining-- > 0) throw new Error("native import failed");
      return { sessionId: `session:${draft.name}`, generation: 1n };
    });
    const refresh = vi.fn<AppController["refresh"]>()
      .mockRejectedValueOnce(new Error("snapshot refresh failed"))
      .mockResolvedValue(undefined);
    const archiveTarget = vi.fn<AppController["archiveTarget"]>()
      .mockRejectedValueOnce(new Error("temporary target cleanup failed"))
      .mockResolvedValue(undefined);
    const onSuccess = vi.fn();
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    };
    const container = await renderSettings(controller({
      scanNativeSessionCatalog,
      createTarget: vi.fn(async () => "target-shared"),
      createSession,
      refresh,
      archiveTarget
    }), makeSnapshot([backend("partial", true, "Partial Runtime")]), runAction, onSuccess);
    await waitFor(() => container.querySelectorAll(".task-import-row--direct").length === 2);
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await waitFor(() => actionPromise !== undefined);
    let firstError: unknown;
    await act(async () => {
      try { await actionPromise; } catch (error) { firstError = error; }
    });

    expect((firstError as Error).message).toBe("settings.sessionImport.importFailed:1 settings.sessionImport.item.error "
      + "settings.sessionImport.cleanupFailed settings.sessionImport.refreshFailed");
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith("settings.sessionImport.importComplete");
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:1");
    const rows = [...container.querySelectorAll<HTMLElement>(".task-import-row--direct")];
    expect(rows.find((row) => row.textContent?.includes("Ready task"))?.textContent).toContain("settings.sessionImport.item.success");
    expect(rows.find((row) => row.textContent?.includes("Broken task"))?.textContent).toContain("settings.sessionImport.item.error");
    expect(container.querySelector(".task-import-select-all")?.textContent).toContain("settings.sessionImport.selectAll:1");
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());

    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(createSession.mock.calls.map(([draft]) => draft.name)).toEqual(["Ready task", "Broken task", "Broken task"]);
    expect(container.querySelector<HTMLInputElement>(".task-import-select-all input")?.disabled).toBe(true);
    expect(container.querySelector(".task-import-footer")?.textContent).toContain("settings.sessionImport.selected:0");
  });

  it("releases unsettled rows when the same catalog reconnects during preflight without resubmitting successes", async () => {
    const data = catalog([
      entry({ id: "committed", reference: "native://committed", title: "Complete", placement: "dialogue" }),
      entry({ id: "pending", reference: "native://pending", title: "Pending", placement: "dialogue" })
    ]);
    const preflight = deferred<NativeSessionCatalogView>();
    const scanNativeSessionCatalog = vi.fn<AppController["scanNativeSessionCatalog"]>(async () => data);
    const createSession = vi.fn<AppController["createSession"]>(async () => ({ sessionId: "session", generation: 1n }));
    const currentController = controller({ scanNativeSessionCatalog, createSession });
    let actionPromise: Promise<void> | undefined;
    const container = await renderSettings(currentController, makeSnapshot([backend("reconnect", true, "Reconnect")]), (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    });
    await waitFor(() => container.querySelectorAll(".task-import-row--direct").length === 2);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-row [role="checkbox"]')?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(container.querySelector(".task-import-row.is-success")?.textContent).toContain("Complete");
    scanNativeSessionCatalog.mockReturnValueOnce(preflight.promise);
    await act(async () => container.querySelector<HTMLButtonElement>('.task-import-select-all [role="checkbox"]')?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    expect(container.querySelector(".task-import-row.is-importing")?.textContent).toContain("Pending");
    expect(buttonWithText(container, "settings.sessionImport.scan").disabled).toBe(true);
    (currentController.state as unknown as { connectionGeneration: number }).connectionGeneration = 2;
    preflight.resolve(data);
    await act(async () => { await expect(actionPromise).rejects.toThrow("settings.sessionImport.ownerChanged"); });
    expect(container.querySelector(".task-import-row.is-importing")).toBeNull();
    expect(buttonWithText(container, "settings.sessionImport.scan").disabled).toBe(false);
    expect(container.querySelector(".task-import-row.is-success")?.textContent).toContain("Complete");
    expect(container.querySelectorAll('.task-import-row [role="checkbox"]:enabled')).toHaveLength(1);
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await act(async () => { await actionPromise; });
    expect(createSession.mock.calls.map(([draft]) => draft.name)).toEqual(["Complete", "Pending"]);
  });

  it("stops an in-flight import before another mutation after the profile changes", async () => {
    const target = deferred<string>();
    const createTarget = vi.fn<AppController["createTarget"]>(() => target.promise);
    const createSession = vi.fn<AppController["createSession"]>();
    const refresh = vi.fn<AppController["refresh"]>();
    const archiveTarget = vi.fn<AppController["archiveTarget"]>();
    let actionPromise: Promise<void> | undefined;
    const runAction: RunAction = (_key, action) => {
      actionPromise = action();
      void actionPromise.catch(() => undefined);
    };
    const currentController = controller({
      scanNativeSessionCatalog: async () => catalog([
        entry({ id: "first", reference: "native://first", title: "First", placement: "dialogue" }),
        entry({ id: "second", reference: "native://second", title: "Second", placement: "dialogue" })
      ]),
      createTarget,
      createSession,
      refresh,
      archiveTarget
    });
    const container = await renderSettings(currentController, makeSnapshot([backend("owner", true, "Owner Runtime")]), runAction);
    await waitFor(() => container.querySelectorAll(".task-import-row--direct").length === 2);
    await act(async () => container.querySelector<HTMLInputElement>(".task-import-select-all input")?.click());
    await act(async () => buttonWithText(container, "settings.sessionImport.importSelected").click());
    await waitFor(() => createTarget.mock.calls.length === 1);
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuemax")).toBe("2");
    (currentController.state as unknown as { activeProfile?: { id: string; serverId: string } }).activeProfile = {
      id: "another-profile", serverId: "another-server"
    };
    await searchCatalog(container, "First");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    target.resolve("target-old-profile");
    let actionError: unknown;
    await act(async () => {
      try { await actionPromise; } catch (error) { actionError = error; }
    });

    expect((actionError as Error).message).toContain("settings.sessionImport.ownerChanged");
    expect(createSession).not.toHaveBeenCalled();
    expect(createTarget).toHaveBeenCalledOnce();
    expect(archiveTarget).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

function projectImportFixture(current: AppController, key: string, runAction: RunAction, catalogSupported = true, externalJobId?: string) {
  const source = backend(key, catalogSupported, "Local source");
  const targets = ["Orchard", "Pear"].map((name) => ({
    id: name.toLowerCase(), backendId: source.id, name, workspaceId: "workspace-" + name, workspaceName: name,
    revision: 1n, trusted: true, archived: false, pinned: false
  }));
  const snapshot: AppSnapshot = {
    ...makeSnapshot([source, backend(key + "-other", true, "Other source")]), targets,
    workspaces: targets.map((target) => ({
      id: target.workspaceId, targetId: target.id, name: target.name, trusted: true,
      serverPath: "c:/" + target.name.toLowerCase() + "/", kind: "userProject", dirty: false, entries: []
    }))
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const clear = vi.fn();
  const render = (projectId?: string) => act(async () => root.render(<TaskImportSettings
    controller={current} snapshot={snapshot} projectId={projectId} externalJobId={externalJobId} onClearProject={clear}
    runAction={runAction} onSuccess={() => undefined} t={t}
  />));
  return { host, render, clear };
}

async function renderSettings(
  controllerValue: AppController,
  snapshot: AppSnapshot,
  runAction: RunAction = () => undefined,
  onSuccess: (text: string) => void = () => undefined
): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<TaskImportSettings
    controller={controllerValue}
    snapshot={snapshot}
    runAction={runAction}
    onSuccess={onSuccess}
    t={t}
  />));
  return container;
}

async function unmountRoot(container: HTMLDivElement): Promise<void> {
  const root = roots.pop();
  if (root === undefined) throw new Error("Missing test root");
  await act(async () => root.unmount());
  container.remove();
}

function controller(options: {
  readonly scanNativeSessionCatalog: AppController["scanNativeSessionCatalog"];
  readonly createTarget?: AppController["createTarget"];
  readonly refresh?: AppController["refresh"];
  readonly createSession?: AppController["createSession"];
  readonly moveSessionProject?: AppController["moveSessionProject"];
  readonly archiveTarget?: AppController["archiveTarget"];
  readonly archiveSession?: AppController["archiveSession"];
}): AppController {
  return {
    state: { preferences: { locale: "en" } },
    listNativeCatalogAdoptions: vi.fn(async () => []),
    scanNativeSessionCatalog: vi.fn(options.scanNativeSessionCatalog),
    createTarget: vi.fn(options.createTarget ?? (async () => "target-created")),
    refresh: vi.fn(options.refresh ?? (async () => undefined)),
    createSession: vi.fn(options.createSession ?? (async () => ({ sessionId: "session-created", generation: 1n }))),
    moveSessionProject: vi.fn(options.moveSessionProject ?? (async () => undefined)),
    archiveTarget: vi.fn(options.archiveTarget ?? (async () => undefined)),
    archiveSession: vi.fn(options.archiveSession ?? (async () => undefined))
  } as unknown as AppController;
}

function makeSnapshot(backends: readonly BackendView[]): AppSnapshot {
  return { ...emptySnapshot(), backends };
}

function backend(key: string, catalogSupported: boolean | undefined, name: string, resumeSupported = true): BackendView {
  const capabilities = new Map<string, BackendView["capabilities"] extends ReadonlyMap<string, infer T> ? T : never>();
  if (catalogSupported !== undefined) capabilities.set("session.catalog", {
    name: "session.catalog",
    supported: catalogSupported,
    options: [],
    ...(catalogSupported ? {} : { reason: "runtime_missing" })
  });
  capabilities.set("session.discovery", { name: "session.discovery", supported: true, options: [] });
  capabilities.set("session.resume", { name: "session.resume", supported: resumeSupported, options: [], ...(resumeSupported ? {} : { reason: "runtime_missing" }) });
  return {
    id: `backend-${key}`,
    name,
    version: "1",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities
  };
}

function catalog(entries: readonly NativeSessionCatalogEntryView[], rejectedCount = 0, existingCount = 0): NativeSessionCatalogView {
  return { entries, rejectedCount, existingCount, snapshotToken: "scan-token" };
}

function entry(overrides: Partial<NativeSessionCatalogEntryView> = {}): NativeSessionCatalogEntryView {
  return {
    id: "native-1",
    reference: "native://restored",
    title: "Restored native task",
    workingDirectory: "C:\\workspace",
    projectDirectory: "C:\\workspace",
    createdAt: 1,
    modifiedAt: 1,
    archived: false,
    placement: "project",
    ...overrides
  };
}

function importedSession(id: string, name: string): AppSnapshot["sessions"][number] {
  return {
    id, name, backendId: "backend-receipts", targetId: "target-batch", projectId: "target-batch",
    state: "idle", generation: 1n, pinned: false, archived: false, updatedAt: 1,
    permissionMode: "ask", planMode: false, fastMode: false
  };
}

function batchEntries(count: number): NativeSessionCatalogEntryView[] {
  return Array.from({ length: count }, (_, index) => entry({
    id: `task-${index}`, reference: `native://task-${index}`, title: `Task ${index}`,
    targetId: "target-batch", projectTargetId: "target-batch"
  }));
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((accept) => { resolve = accept; }), resolve };
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.trim() === text);
  if (button === undefined) throw new Error(`Button not found: ${text}`);
  return button;
}

async function searchCatalog(container: ParentNode, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(".task-import-search");
  if (input === null) throw new Error("Missing catalog search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function sourceLabels(container: ParentNode): (string | null)[] {
  return [...container.querySelectorAll('[role="radiogroup"][aria-label="settings.sessionImport.source"] [role="radio"]')]
    .map((option) => option.textContent);
}

async function clickRadio(container: ParentNode, text: string): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    .find((candidate) => candidate.textContent?.trim() === text);
  if (button === undefined) throw new Error(`Radio not found: ${text}`);
  await act(async () => button.click());
}

async function waitFor(assertion: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    });
    if (assertion()) return;
  }
  throw new Error("Condition was not met");
}

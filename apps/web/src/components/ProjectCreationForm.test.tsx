// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { ExtraDirectoryAccess, GetProjectCreationReviewResponseSchema, ProjectClonePhase, ProjectCreationDraftSchema,
  ProjectImportFailure, ProjectImportJobSchema, ProjectImportState, type ProjectCreationDraft } from "@joko/contracts";
import type { AppController, ControllerState } from "../controller.js";
import { emptySnapshot } from "../model.js";
import { ProjectEditor } from "./ProjectEditor.js";
import { ProjectImports } from "./ProjectImports.js";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const creation = (repositoryUrl = "") => create(ProjectCreationDraftSchema, { backendId: "pi", displayName: "Orange",
  parentPath: "/projects", repositoryUrl });
const command = (label: string, index = 0) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === label)[index];
  if (!button) throw new Error("Missing " + label);
  return button;
};
async function click(label: string, index = 0) { await act(async () => command(label, index).click()); }
async function enter(selector: string, text: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function fixture() {
  const snapshot = { ...emptySnapshot(), backends: [{ id: "pi", name: "Pi", version: "1", health: "healthy" as const,
    capabilities: new Map([["workspace.extra_dirs", { name: "workspace.extra_dirs", supported: true, options: ["read_only", "read_write"] }]]) }] };
  const profile = { id: "owner", origin: "https://node.example", serverId: "node", deviceId: "desktop" };
  let state = { activeProfile: profile, connectionState: "connected", connectionGeneration: 1, snapshot } as unknown as ControllerState;
  const onCreated = vi.fn(), onClose = vi.fn(), onSave = vi.fn(), refresh = vi.fn();
  const api = { connectionId: profile.id, list: vi.fn(async () => [] as ReturnType<typeof job>[]),
    submit: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(), read: vi.fn(),
    review: vi.fn(async (draft: ProjectCreationDraft) => create(GetProjectCreationReviewResponseSchema, {
      reviewKey: "sha256:" + "a".repeat(64), displayName: draft.displayName || "Orange", repositoryUrl: draft.repositoryUrl,
      requestedPath: "/projects/Orange", serverPath: "/projects/Orange-2", projectsRoot: "/projects", requestedPathIsDirectory: true
    })) };
  const listProjectDirectories = vi.fn(async () => ({ path: "/projects", parentPath: "/", truncated: false, directories: [] }));
  const controller = { get state() { return state; }, projectCreation: () => api, refresh, listProjectDirectories } as unknown as AppController;
  const render = (initialCreation?: ProjectCreationDraft) => act(async () => root.render(<ProjectEditor open controller={controller}
    initialCreation={initialCreation} snapshot={snapshot} onClose={onClose} onCreated={onCreated} onSave={onSave} t={key => key} />));
  const jobs = () => act(async () => root.render(<ProjectImports controller={controller} t={key => key} onRetry={vi.fn()} />));
  const retire = () => { state = { ...state, activeProfile: { ...state.activeProfile!, id: "another" } }; };
  return { api, controller, render, jobs, retire, onCreated, onClose, onSave, refresh, listProjectDirectories };
}

function job(operationId: string, draft: ProjectCreationDraft) {
  return create(ProjectImportJobSchema, { operationId, draft, serverPath: "/projects/Orange-2", state: ProjectImportState.CLONING,
    progress: { phase: ProjectClonePhase.RECEIVING, done: 1n, total: 4n, percent: 25, bytes: 2048n } });
}

it.each(["picked", "typed"] as const)("reviews the original %s POSIX service project path", async mode => {
  const { render, api, listProjectDirectories } = fixture();
  const path = "/projects/\\Repo ";
  listProjectDirectories.mockResolvedValueOnce({ path, parentPath: "/projects", truncated: false, directories: [] });
  await render(create(ProjectCreationDraftSchema, { backendId: "pi", serverPath: "/projects" }));
  await click("projects.browseService");
  await click("projects.browseServiceChoose");
  if (mode === "typed") await enter("#project-creation-directory", "  " + path);
  await click("projectCreation.check");
  expect(api.review.mock.calls[0]?.[0]).toMatchObject({ serverPath: mode === "typed" ? path.trim() : path, parentPath: "" });
  expect(api.submit).not.toHaveBeenCalled();
});

it("reviews a numbered project, icon, mute and ordered grants on the service computer before submitting once", async () => {
  const { render, api, onCreated, onSave, listProjectDirectories } = fixture();
  api.submit.mockResolvedValue({ state: "created", targetId: "new" });
  await render();
  await click("projectCreation.start");
  await enter('input[placeholder="projectCreation.nameHint"]', "Orange");
  await enter('input[aria-label="projects.letters"]', "OK");
  await act(async () => document.querySelector<HTMLButtonElement>(".check-row [role=checkbox]")!.click());
  await click("projects.browseService");
  await click("projects.browseServiceChoose");
  expect(listProjectDirectories).toHaveBeenCalledOnce();
  await click("projects.addDirectory");
  await enter('input[aria-label="projects.serverPath 1"]', "/extra-one");
  await click("projects.addDirectory");
  await enter('input[aria-label="projects.serverPath 2"]', "/extra-two");
  await click("projectCreation.moveUp", 1);
  await click("projectCreation.check");
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.review.mock.calls[0]![0]).toMatchObject({ parentPath: "/projects", serverPath: "", displayName: "Orange",
    projectIcon: "text:OK", projectNotificationsMuted: true,
    directories: [{ serverPath: "/extra-two", access: ExtraDirectoryAccess.READ_WRITE }, { serverPath: "/extra-one" }] });
  expect(document.body.textContent).toContain("/projects/Orange-2");
  expect(document.body.textContent).toContain("projectCreation.collision");
  expect(command("projectCreation.confirm").disabled).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>(".check-row [role=checkbox]")!.click());
  await click("projectCreation.confirm");
  expect(api.submit).toHaveBeenCalledOnce();
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("new");
  expect(onSave).not.toHaveBeenCalled();
  expect(window.localStorage.length).toBe(0);
});

it("tracks the original clone, cancels and starts a separately reviewed shallow retry with the same source", async () => {
  const { render, api } = fixture();
  const draft = creation("https://github.com/owner/Orange.git");
  let active: ReturnType<typeof job>;
  api.submit.mockImplementation(async (id, value) => {
    active = job(id, value);
    return { state: "pending" };
  });
  api.list.mockImplementation(async () => [active]);
  api.cancel.mockImplementation(async () => {
    active = { ...active, state: ProjectImportState.FAILED, failure: ProjectImportFailure.CANCELLED };
    return active;
  });
  await render(draft);
  await click("projectCreation.check");
  expect(document.body.textContent).toContain(draft.repositoryUrl);
  await click("projectCreation.clone");
  expect(document.body.textContent).toContain("25%");
  const id = api.submit.mock.calls[0]![0];
  expect(JSON.stringify(window.localStorage)).not.toMatch(/github|Orange|projects\//u);
  expect(window.localStorage.key(0)).toContain(id);
  await click("projectCreation.cancel");
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(id);
  expect(document.body.textContent).toContain("projectCreation.stopped");
  await click("projectCreation.retry");
  expect(document.querySelector<HTMLInputElement>('input[placeholder*="github.com"]')?.readOnly).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>(".check-row [role=checkbox]")!.click());
  await click("projectCreation.check");
  expect(api.submit).toHaveBeenCalledOnce();
  expect(api.review.mock.calls[1]![0]).toMatchObject({ repositoryUrl: draft.repositoryUrl, shallow: true, replaceImportOperationId: id });
  await click("projectCreation.clone");
  expect(api.submit).toHaveBeenCalledTimes(2);
  expect(api.submit.mock.calls[1]![0]).not.toBe(id);
});

it("keeps an uncertain result body-free across reopening and checks only the original operation", async () => {
  const { render, api, jobs, refresh } = fixture();
  api.submit.mockResolvedValue({ state: "uncertain" });
  api.read.mockResolvedValue({ state: "uncertain" });
  await render(creation());
  await click("projectCreation.check");
  await click("projectCreation.confirm");
  const id = api.submit.mock.calls[0]![0];
  expect(document.body.textContent).toContain("projectCreation.unknown");
  expect(window.localStorage.key(0)).toContain(id);
  expect(JSON.stringify(window.localStorage)).not.toMatch(/Orange|projects\//u);
  await jobs();
  expect(api.read).toHaveBeenLastCalledWith(id);
  api.read.mockResolvedValue({ state: "created", targetId: "original" });
  await click("projectCreation.checkAgain");
  expect(refresh).toHaveBeenCalledOnce();
  expect(api.submit).toHaveBeenCalledOnce();
  expect(window.localStorage.length).toBe(0);
});

it("ignores a late directory review after the selected computer changes", async () => {
  const { render, api, retire } = fixture();
  const input = creation();
  let resolve!: (value: ReturnType<typeof original> extends Promise<infer T> ? T : never) => void;
  const original = api.review.getMockImplementation()!;
  api.review.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render(input);
  await click("projectCreation.check");
  retire();
  await render(input);
  await act(async () => resolve(await original(input)));
  expect(document.body.textContent).not.toContain("/projects/Orange-2");
  expect(document.body.textContent).toContain("projectCreation.owner");
  expect(api.submit).not.toHaveBeenCalled();
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptySnapshot, type ArtifactDownloadContext, type PortableSessionExportOutcomeView, type SessionView } from "../model.js";
import { translate } from "../i18n.js";
import { PortableSessionDialogHost, type PortableSessionImportRequest } from "./PortableSessionDialogHost.js";

import {
  PortableSessionExportDialog,
  PortableSessionImportDialog,
  type PortableSessionDialogLabels,
  type PortableSessionImportDraftView,
  type PortableSessionImportResultView
} from "./PortableSessionDialogs.js";

const roots: Root[] = [];
const labels: PortableSessionDialogLabels = {
  exportTitle: "Export task",
  sensitiveWarning: "The package may contain sensitive content.",
  encrypt: "Encrypt with a password",
  password: "Password",
  confirmPassword: "Confirm password",
  showPassword: "Show password",
  hidePassword: "Hide password",
  passwordMismatch: "Passwords do not match",
  passwordTooShort: "Use at least four characters",
  cancel: "Cancel",
  export: "Export",
  exportWithoutMedia: "Export without media",
  oversizeHint: (megabytes) => `${megabytes} MB of media cannot fit.`,
  oversizeFailure: "The task is too large to export.",
  exportFailed: "Export failed.",
  importTitle: "Import task",
  chooseFile: "Choose package",
  chooseAnotherFile: "Choose another package",
  passwordPrompt: "Enter the package password.",
  unlock: "Unlock",
  wrongPassword: "Wrong password",
  previewMeta: (preview) => `${preview.messageCount} messages`,
  workerSummary: (count) => `${count} workers`,
  fidelity: (value) => `Fidelity: ${value}`,
  riskWarning: "Imported history can influence later agent behavior.",
  destination: "Destination",
  noDestination: "No compatible destination",
  createWorktree: "Create in a worktree",
  createWorktreeHint: "Keep the imported task isolated.",
  import: "Import",
  importFailed: "Import failed.",
  conflictTitle: "This task already exists",
  conflictBody: "Replace the existing task?",
  overwrite: "Replace and import",
  importComplete: "Import complete",
  activationFailedTitle: "Imported, activation incomplete",
  activationFailedBody: (reason) => `Activation failed: ${reason}`,
  retryActivation: "Retry activation",
  activationRetryFailed: "Activation retry failed.",
  fidelityResult: (value) => `Imported with ${value} fidelity.`,
  importedWorkers: (count) => `${count} workers imported`,
  close: "Close",
  openTask: "Open task"
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("PortableSessionExportDialog", () => {
  it("keeps import and export host siblings distinct while closed and when their ids stringify equally", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const controller = {
        cancelPortableSessionImport: vi.fn(), commitPortableSessionImport: vi.fn(),
        exportPortableSession: vi.fn(), inspectPortableSessionImport: vi.fn(),
        retryPortableSessionActivation: vi.fn(), unlockPortableSessionImport: vi.fn()
      };
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      roots.push(root);
      const element = (open: boolean) => <PortableSessionDialogHost
        controller={controller}
        snapshot={emptySnapshot()}
        locale="en"
        t={(key, values) => translate("en", key, values)}
        exportSession={open ? { id: "7", name: "Exported task" } as SessionView : undefined}
        importRequest={open ? { id: 7, owner: { key: "connection-a", api: controller } } : undefined}
        connectionOwner="connection-a"
        worktreeSupportedTargetIds={new Set()}
        onCloseExport={vi.fn()} onCloseImport={vi.fn()} onExported={vi.fn()} onOpenTask={vi.fn()}
      />;
      await act(async () => root.render(element(false)));
      expect(host.querySelectorAll(".portable-session-dialog")).toHaveLength(0);
      await act(async () => root.render(element(true)));
      expect(host.querySelectorAll(".portable-session-dialog--export")).toHaveLength(1);
      expect(host.querySelectorAll(".portable-session-dialog--import")).toHaveLength(1);
      await act(async () => root.render(element(false)));
      expect(host.querySelectorAll(".portable-session-dialog")).toHaveLength(0);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("retires a pending export across connection ABA and closing, and keeps cancellation in the current dialog", async () => {
    const attempts: { readonly context: ArtifactDownloadContext; readonly result: ReturnType<typeof deferred<PortableSessionExportOutcomeView>> }[] = [];
    const onExport = vi.fn((_options, context: ArtifactDownloadContext) => {
      const result = deferred<PortableSessionExportOutcomeView>();
      attempts.push({ context, result });
      return result.promise;
    });
    const onExported = vi.fn();
    const onClose = vi.fn();
    const firstConnection = {};
    let connection = firstConnection;
    let open = true;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const renderCurrent = () => act(async () => root.render(<PortableSessionExportDialog open={open} labels={labels} connectionOwner={connection} onClose={onClose} onExport={onExport} onExported={onExported} />));
    await renderCurrent();
    await act(async () => { buttonWithText(host, "Export").click(); buttonWithText(host, "Export").click(); });
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(attempts[0]!.context.ownerDocument).toBe(document);
    await renderCurrent();
    expect(attempts[0]!.context.signal.aborted).toBe(false);
    connection = {};
    await renderCurrent();
    connection = firstConnection;
    await renderCurrent();
    expect(attempts[0]!.context.signal.aborted).toBe(true);
    await act(async () => buttonWithText(host, "Export").click());
    await act(async () => attempts[0]!.result.resolve({ status: "exported", fidelity: "full" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onExported).not.toHaveBeenCalled();
    expect(buttonWithText(host, "Export").disabled).toBe(true);
    await act(async () => attempts[1]!.result.resolve({ status: "cancelled" }));
    expect(buttonWithText(host, "Export").disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => buttonWithText(host, "Export").click());
    open = false;
    await renderCurrent();
    expect(attempts[2]!.context.signal.aborted).toBe(true);
    await act(async () => attempts[2]!.result.resolve({ status: "exported", fidelity: "full" }));
    expect(onExported).not.toHaveBeenCalled();
  });

  it("validates encryption and retries an oversized export without media", async () => {
    const onExport = vi.fn()
      .mockResolvedValueOnce({ status: "oversize", mediaBytes: 12 * 1024 * 1024, limitBytes: 10 * 1024 * 1024 })
      .mockResolvedValueOnce({ status: "exported", fidelity: "partial" });
    const onExported = vi.fn();
    const onClose = vi.fn();
    const container = await render(<PortableSessionExportDialog
      open
      labels={labels}
      onClose={onClose}
      onExport={onExport}
      connectionOwner={onExport}
      onExported={onExported}
    />);

    await act(async () => checkbox(container).click());
    const inputs = [...container.querySelectorAll<HTMLInputElement>('input[type="password"]')];
    await change(required(inputs[0]), "abc");
    expect(buttonWithText(container, "Export").disabled).toBe(true);
    expect(container.textContent).toContain("Use at least four characters");

    await change(required(inputs[0]), "secret");
    await change(required(inputs[1]), "secret");
    await act(async () => buttonWithText(container, "Export").click());

    expect(onExport).toHaveBeenNthCalledWith(1, { password: "secret", excludeMedia: false }, { ownerDocument: document, signal: expect.any(AbortSignal) });
    expect(container.textContent).toContain("12 MB of media cannot fit.");
    await act(async () => buttonWithText(container, "Export without media").click());
    expect(onExport).toHaveBeenNthCalledWith(2, { password: "secret", excludeMedia: true }, { ownerDocument: document, signal: expect.any(AbortSignal) });
    expect(onExported).toHaveBeenCalledWith("partial", "exported");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([false, true])("reports a size failure when excluding media cannot help, retry=%s", async (withMedia) => {
    const onExport = vi.fn()
      .mockResolvedValueOnce({ status: "oversize", mediaBytes: withMedia ? 12 * 1024 * 1024 : 0, limitBytes: 10 * 1024 * 1024 })
      .mockResolvedValueOnce({ status: "oversize", mediaBytes: 0, limitBytes: 10 * 1024 * 1024 });
    const onExported = vi.fn();
    const container = await render(<PortableSessionExportDialog open labels={labels} onClose={vi.fn()}
      onExport={onExport} connectionOwner={onExport} onExported={onExported} />);

    await act(async () => buttonWithText(container, "Export").click());
    if (withMedia) await act(async () => buttonWithText(container, "Export without media").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(labels.oversizeFailure);
    expect(container.querySelector(".portable-session-form__hint")).toBeNull();
    expect(onExported).not.toHaveBeenCalled();
  });
});

describe("PortableSessionImportDialog", () => {
  it.each(["inspect", "unlock", "commit"] as const)(
    "retires %s on disconnect and never uploads the retained File or adopts its late result on another node",
    async stage => {
      const pending = deferred<PortableSessionImportDraftView & PortableSessionImportResultView>();
      const original = {
        inspectPortableSessionImport: vi.fn().mockImplementation(() => stage === "inspect" ? pending.promise : Promise.resolve({
          draftId: "original-draft", expiresAt: Date.now() + 60_000, encrypted: stage === "unlock", passwordRequired: stage === "unlock",
          ...(stage === "unlock" ? {} : { preview: preview() })
        })),
        unlockPortableSessionImport: vi.fn(() => pending.promise), commitPortableSessionImport: vi.fn(() => pending.promise),
        cancelPortableSessionImport: vi.fn(async () => undefined), retryPortableSessionActivation: vi.fn(), exportPortableSession: vi.fn()
      };
      const replacement = { ...original, inspectPortableSessionImport: vi.fn(), unlockPortableSessionImport: vi.fn(),
        commitPortableSessionImport: vi.fn(), cancelPortableSessionImport: vi.fn() };
      const request: PortableSessionImportRequest = { id: 1, file: new File(["private original history"], "original.jshare"),
        owner: { key: "connection-a", api: original } };
      const base = emptySnapshot();
      const snapshot = { ...base, backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const,
        capabilities: new Map([["session.portable_transfer", { name: "session.portable_transfer", supported: true, options: [] }]]) }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n,
          workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        workspaces: [{ id: "workspace", targetId: "target", name: "Project", kind: "userProject" as const,
          serverPath: "/project", trusted: true, dirty: false, entries: [] }] };
      const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
      roots.push(root);
      const onOpenTask = vi.fn();
      const element = (connectionOwner?: string) => <PortableSessionDialogHost
        controller={connectionOwner === "connection-b" ? replacement : original} snapshot={snapshot}
        locale="en" t={(key, values) => translate("en", key, values)} importRequest={request} connectionOwner={connectionOwner}
        defaultTargetId="target" worktreeSupportedTargetIds={new Set()}
        onCloseExport={vi.fn()} onCloseImport={vi.fn()} onExported={vi.fn()} onOpenTask={onOpenTask} />;
      await act(async () => root.render(element("connection-a")));
      await flush();
      if (stage === "unlock") {
        await change(required(container.querySelector<HTMLInputElement>('input[type="password"]')), "private-password");
        await act(async () => buttonWithText(container, translate("en", "portable.unlock")).click());
        expect(original.unlockPortableSessionImport).toHaveBeenCalledExactlyOnceWith("original-draft", "private-password");
      } else if (stage === "commit") {
        await act(async () => buttonWithText(container, translate("en", "portable.import")).click());
        expect(original.commitPortableSessionImport).toHaveBeenCalledOnce();
      }
      await act(async () => root.render(element()));
      await act(async () => root.render(element("connection-b")));
      await act(async () => root.render(null));
      await act(async () => root.render(element("connection-b")));
      await act(async () => pending.resolve({ draftId: "original-draft", expiresAt: Date.now() + 60_000,
        encrypted: false, passwordRequired: false, preview: preview(), sessionId: "imported-original", fidelity: "full",
        messageCount: 1, mediaCount: 0, workerCount: 0, replacedSessionIds: [], status: "ready" }));

      expect(original.inspectPortableSessionImport).toHaveBeenCalledExactlyOnceWith(request.file);
      expect(original.cancelPortableSessionImport).toHaveBeenCalledWith("original-draft");
      expect(replacement.inspectPortableSessionImport).not.toHaveBeenCalled();
      expect(replacement.unlockPortableSessionImport).not.toHaveBeenCalled();
      expect(replacement.commitPortableSessionImport).not.toHaveBeenCalled();
      expect(replacement.cancelPortableSessionImport).not.toHaveBeenCalled();
      expect(onOpenTask).not.toHaveBeenCalled();
      expect(container.querySelector(".portable-session-dialog--import")).toBeNull();
    }
  );

  it("unlocks, previews, confirms replacement, and opens the imported task", async () => {
    const encryptedDraft: PortableSessionImportDraftView = {
      draftId: "draft-1",
      expiresAt: Date.now() + 60_000,
      encrypted: true,
      passwordRequired: true
    };
    const previewDraft: PortableSessionImportDraftView = {
      ...encryptedDraft,
      passwordRequired: false,
      preview: preview()
    };
    const imported: PortableSessionImportResultView = {
      sessionId: "session-new",
      fidelity: "full",
      messageCount: 7,
      mediaCount: 2,
      workerCount: 1,
      replacedSessionIds: ["session-old"],
      status: "ready"
    };
    const onUnlock = vi.fn()
      .mockRejectedValueOnce({ code: "DECRYPTION_FAILED" })
      .mockResolvedValueOnce(previewDraft);
    const onCommit = vi.fn()
      .mockRejectedValueOnce({ publicError: { code: "PORTABLE_SESSION_IMPORT_CONFLICT" } })
      .mockResolvedValueOnce(imported);
    const onOpenTask = vi.fn();
    const onClose = vi.fn();
    const container = await render(<PortableSessionImportDialog
      open
      initialFile={new File(["package"], "task.jshare", { type: "application/vnd.joko.session" })}
      labels={labels}
      targets={[{ id: "target-1", label: "Local project", worktreeSupported: true, nativeFormat: "native-portable-session-v1" }]}
      defaultTargetId="target-1"
      executionForTarget={() => ({ fastMode: true, permissionMode: "ask", planMode: false })}
      onClose={onClose}
      onInspect={vi.fn().mockResolvedValue(encryptedDraft)}
      onUnlock={onUnlock}
      onCancelDraft={vi.fn().mockResolvedValue(undefined)}
      onCommit={onCommit}
      onRetryActivation={vi.fn()}
      onOpenTask={onOpenTask}
    />);

    await flush();
    const password = required(container.querySelector<HTMLInputElement>('input[type="password"]'));
    await change(password, "wrong");
    await act(async () => buttonWithText(container, "Unlock").click());
    expect(container.textContent).toContain("Wrong password");

    await change(password, "correct");
    await act(async () => buttonWithText(container, "Unlock").click());
    expect(container.textContent).toContain("Shared task");
    await act(async () => checkbox(container).click());
    await act(async () => buttonWithText(container, "Import").click());
    expect(container.textContent).toContain("This task already exists");
    expect(onCommit).toHaveBeenNthCalledWith(1, {
      draftId: "draft-1",
      targetId: "target-1",
      execution: { fastMode: true, permissionMode: "ask", planMode: false },
      overwrite: false,
      useWorktree: true
    });

    await act(async () => buttonWithText(container, "Replace and import").click());
    expect(onCommit).toHaveBeenNthCalledWith(2, expect.objectContaining({ overwrite: true }));
    expect(container.textContent).toContain("Import complete");
    await act(async () => buttonWithText(container, "Open task").click());
    expect(onOpenTask).toHaveBeenCalledWith("session-new");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("waits for the destination sparse profile before importing and retains the selection through replacement", async () => {
    const selection = { id: "docs", revision: "b".repeat(64) };
    const catalog = deferred<import("../model.js").TargetWorktreeProbeView>();
    const probe = vi.fn().mockResolvedValueOnce({ targetId: "other", eligibility: "eligible", canRefreshRemote: false })
      .mockImplementationOnce(() => catalog.promise);
    const commit = vi.fn().mockRejectedValueOnce({ publicError: { code: "PORTABLE_SESSION_IMPORT_CONFLICT" } })
      .mockResolvedValueOnce({ sessionId: "imported", fidelity: "full", status: "ready", replacedSessionIds: [] });
    const container = await render(<PortableSessionImportDialog
      open initialFile={new File(["task"], "task.jshare")} labels={labels} t={key => key}
      targets={[{ id: "target", label: "Local", worktreeSupported: true, nativeFormat: "native-portable-session-v1" }]}
      defaultTargetId="target" executionForTarget={() => ({ fastMode: false, permissionMode: "ask", planMode: false })}
      onInspect={vi.fn().mockResolvedValue({ draftId: "scoped", passwordRequired: false, preview: preview() })}
      probeTargetWorktree={probe} onCommit={commit} onUnlock={vi.fn()} onCancelDraft={vi.fn().mockResolvedValue(undefined)}
      onClose={vi.fn()} onOpenTask={vi.fn()} onRetryActivation={vi.fn()}
    />);
    await flush();
    await act(async () => checkbox(container).click());
    expect(buttonWithText(container, "Import").disabled).toBe(true);
    await act(async () => buttonWithText(container, "worktree.retry").click());
    expect(buttonWithText(container, "Import").disabled).toBe(true);
    await act(async () => catalog.resolve({ targetId: "target", eligibility: "eligible", canRefreshRemote: false,
      sparseProfiles: { profiles: [{ selection, pathCount: 2 }], defaultProfile: "docs", unavailable: false } }));
    expect(required(container.querySelector<HTMLSelectElement>(".worktree-profile-field select")).value).toBe("docs");
    await act(async () => buttonWithText(container, "Import").click());
    await act(async () => buttonWithText(container, "Replace and import").click());
    expect(commit).toHaveBeenCalledTimes(2);
    for (const [index, call] of commit.mock.calls.entries()) {
      expect(call[0]).toMatchObject({ targetId: "target", useWorktree: true, worktreeSparseProfile: selection, overwrite: index > 0 });
    }
  });

  it("cancels a draft returned after the dialog unmounts", async () => {
    const inspection = deferred<PortableSessionImportDraftView>();
    const onCancelDraft = vi.fn().mockResolvedValue(undefined);
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    await act(async () => root.render(<PortableSessionImportDialog
      open
      initialFile={new File(["package"], "late.jshare")}
      labels={labels}
      targets={[]}
      executionForTarget={() => ({ fastMode: false, permissionMode: "ask", planMode: false })}
      onClose={vi.fn()}
      onInspect={() => inspection.promise}
      onUnlock={vi.fn()}
      onCancelDraft={onCancelDraft}
      onCommit={vi.fn()}
      onRetryActivation={vi.fn()}
      onOpenTask={vi.fn()}
    />));

    roots.pop();
    await act(async () => root.unmount());
    await act(async () => inspection.resolve({
      draftId: "late-draft",
      expiresAt: Date.now() + 60_000,
      encrypted: false,
      passwordRequired: false,
      preview: preview()
    }));
    expect(onCancelDraft).toHaveBeenCalledWith("late-draft");
  });

  it("filters destinations by native history format and commits the selected execution defaults", async () => {
    const onCommit = vi.fn().mockResolvedValue({
      sessionId: "session-new",
      fidelity: "product_only",
      messageCount: 1,
      mediaCount: 0,
      workerCount: 0,
      replacedSessionIds: [],
      status: "ready"
    });
    const container = await render(<PortableSessionImportDialog
      open
      initialFile={new File(["package"], "task.jshare")}
      labels={labels}
      targets={[
        { id: "target-1", label: "First", worktreeSupported: false, nativeFormat: "native-portable-session-v1" },
        { id: "target-2", label: "Second", worktreeSupported: false, nativeFormat: "codex-native-portable-session-v1" }
      ]}
      defaultTargetId="target-1"
      executionForTarget={(targetId) => targetId === "target-2"
        ? { providerId: "provider", modelId: "model", fastMode: true, permissionMode: "auto", planMode: true }
        : { fastMode: false, permissionMode: "ask", planMode: false }}
      onClose={vi.fn()}
      onInspect={vi.fn().mockResolvedValue({
        draftId: "draft-2",
        expiresAt: Date.now() + 60_000,
        encrypted: false,
        passwordRequired: false,
        preview: { ...preview(), backendCapability: "codex-native-portable-session-v1" }
      })}
      onUnlock={vi.fn()}
      onCancelDraft={vi.fn()}
      onCommit={onCommit}
      onRetryActivation={vi.fn()}
      onOpenTask={vi.fn()}
    />);

    await flush();
    const selector = required(container.querySelector("select"));
    expect([...selector.options].map(option => option.value)).toEqual(["target-2"]);
    expect(selector.value).toBe("target-2");
    await act(async () => buttonWithText(container, "Import").click());
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({
      targetId: "target-2",
      execution: { providerId: "provider", modelId: "model", fastMode: true, permissionMode: "auto", planMode: true }
    }));
  });

  it("warns when a native import was persisted but activation failed, then retries without importing again", async () => {
    const onCommit = vi.fn().mockResolvedValue({
      sessionId: "session-recovery",
      fidelity: "full",
      messageCount: 3,
      mediaCount: 0,
      workerCount: 0,
      replacedSessionIds: [],
      status: "imported_activation_failed",
      activationError: {
        code: "PORTABLE_SESSION_ACTIVATION_FAILED",
        message: "Runtime unavailable",
        phase: "session_activation",
        severity: "retryable",
        retryable: true,
        recovery: []
      }
    } satisfies PortableSessionImportResultView);
    const onRetryActivation = vi.fn().mockResolvedValue({
      sessionId: "session-recovery",
      status: "ready"
    });
    const container = await render(<PortableSessionImportDialog
      open
      initialFile={new File(["package"], "task.jshare")}
      labels={labels}
      targets={[{ id: "target-1", label: "Local", worktreeSupported: false, nativeFormat: "native-portable-session-v1" }]}
      defaultTargetId="target-1"
      executionForTarget={() => ({ fastMode: false, permissionMode: "ask", planMode: false })}
      onClose={vi.fn()}
      onInspect={vi.fn().mockResolvedValue({
        draftId: "draft-recovery",
        expiresAt: Date.now() + 60_000,
        encrypted: false,
        passwordRequired: false,
        preview: preview()
      })}
      onUnlock={vi.fn()}
      onCancelDraft={vi.fn()}
      onCommit={onCommit}
      onRetryActivation={onRetryActivation}
      onOpenTask={vi.fn()}
    />);

    await flush();
    await act(async () => buttonWithText(container, "Import").click());
    expect(container.textContent).toContain("Imported, activation incomplete");
    expect(container.textContent).toContain("Runtime unavailable");
    expect(container.textContent).not.toContain("Import complete");
    expect(() => buttonWithText(container, "Open task")).toThrow();

    await act(async () => buttonWithText(container, "Retry activation").click());
    expect(onCommit).toHaveBeenCalledOnce();
    expect(onRetryActivation).toHaveBeenCalledWith("session-recovery");
    expect(container.textContent).toContain("Import complete");
    expect(buttonWithText(container, "Open task")).toBeDefined();
  });
});

function preview() {
  return {
    title: "Shared task",
    workspaceKind: "project" as const,
    exportedAt: Date.now(),
    applicationVersion: "1.0.0",
    backendCapability: "native-portable-session-v1",
    fidelity: "full" as const,
    messageCount: 7,
    mediaCount: 2,
    workerCount: 1,
    nativeHistory: true
  };
}

async function render(element: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  return container;
}

function checkbox(container: ParentNode): HTMLInputElement {
  return required(container.querySelector<HTMLInputElement>('input[type="checkbox"]'));
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === text);
  return required(match);
}

async function change(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected value");
  return value;
}

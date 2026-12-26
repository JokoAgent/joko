// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExternalSessionImportCandidateSchema,
  ExternalSessionImportItemSchema,
  ExternalSessionImportJobSchema,
  ExternalSessionImportSourceSummarySchema,
  ScanExternalSessionsResponseSchema,
  type ExternalSessionImportCandidate,
  type ExternalSessionImportJob
} from "@joko/contracts";
import type { ExternalSessionImportClient } from "@joko/connection-transport";
import { MobileSessionImportSheet, MOBILE_IMPORT_SOURCE_LABELS } from "./MobileSessionImportSheet";
import type { MobileSettingsColors } from "./MobileSettingsScreen";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    accessibilityValue,
    testID,
    onPress,
    disabled,
    numberOfLines: _numberOfLines,
    contentContainerStyle: _contentContainerStyle,
    style: _style,
    ...props
  }: Record<string, unknown> & {
    children?: React.ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityValue?: { text: string };
    accessibilityState?: { checked?: boolean; disabled?: boolean };
    testID?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => React.createElement(tag, {
    ...props,
    ...(testID ? { "data-testid": testID } : {}),
    ...(accessibilityLabel ? { "aria-label": accessibilityLabel } : {}),
    ...(accessibilityValue ? { "aria-valuetext": accessibilityValue.text } : {}),
    ...(accessibilityRole ? { role: accessibilityRole } : {}),
    ...(accessibilityState?.checked === undefined ? {} : { "aria-checked": accessibilityState.checked }),
    ...(accessibilityState?.disabled === undefined ? {} : { "aria-disabled": accessibilityState.disabled }),
    ...(onPress ? { onClick: onPress } : {}),
    ...(disabled ? { disabled: true } : {})
  }, props.children);
  return {
    Pressable: element("button"),
    ScrollView: element("div"),
    StyleSheet: { create: <T,>(value: T) => value },
    Text: element("span"),
    TextInput: ({
      accessibilityLabel,
      testID,
      value,
      onChangeText,
      placeholder,
      placeholderTextColor: _placeholderTextColor,
      style: _style
    }: {
      accessibilityLabel?: string;
      testID?: string;
      value?: string;
      onChangeText?: (value: string) => void;
      placeholder?: string;
      placeholderTextColor?: string;
      style?: unknown;
    }) => React.createElement("input", {
      "data-testid": testID,
      "aria-label": accessibilityLabel,
      placeholder,
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(event.currentTarget.value)
    }),
    View: element("div")
  };
});

const colors: MobileSettingsColors = {
  background: "#fafafa",
  surface: "#ffffff",
  ink: "#17120a",
  muted: "#666666",
  border: "#dddddd",
  accent: "#ff9800",
  negative: "#b00020",
  brandBackground: "#fff2dc"
};

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

function makeCandidate(overrides: Partial<{
  key: string;
  source: string;
  sourceLabel: string;
  title: string;
  groupKey: string;
  groupName: string;
  cwd: string;
  dialogue: boolean;
  missingDir: boolean;
  unsupportedVersion: string;
  sizeBytes: bigint;
}>): ExternalSessionImportCandidate {
  const key = overrides.key ?? "claude:sess-1";
  return create(ExternalSessionImportCandidateSchema, {
    key,
    source: overrides.source ?? "claude",
    sourceLabel: overrides.sourceLabel ?? "Claude Code",
    sourceSessionId: key.split(":")[1] ?? key,
    title: overrides.title ?? "Fix gateway retry loop",
    updatedAtMs: BigInt(Date.now()),
    sizeBytes: overrides.sizeBytes ?? 4096n,
    cwd: overrides.cwd ?? "/work/alpha",
    groupKey: overrides.groupKey ?? "/work/alpha",
    groupLabel: overrides.groupName ?? "alpha",
    groupName: overrides.groupName ?? "alpha",
    groupPath: overrides.cwd ?? "/work/alpha",
    dialogue: overrides.dialogue ?? false,
    missingDir: overrides.missingDir ?? false,
    unsupportedVersion: overrides.unsupportedVersion ?? "",
    archived: overrides.archived ?? false
  });
}

function makeClient(overrides: Partial<ExternalSessionImportClient> = {}): ExternalSessionImportClient {
  return {
    scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, { candidates: [], sources: [], scannedAtMs: BigInt(Date.now()) })),
    start: vi.fn(async () => create(ExternalSessionImportJobSchema, { requestId: "job-1", status: "done", startedAtMs: 1n, finishedAtMs: 2n, items: [] })),
    getJob: vi.fn(async () => undefined),
    cancel: vi.fn(async () => ({ cancelled: true, job: undefined })),
    relocate: vi.fn(async () => ({ sessionId: "sess-1", targetId: "target-1", workingDir: "/work/alpha" })),
    watch: vi.fn(async function* () {}),
    ...overrides
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderSheet(props: Partial<Parameters<typeof MobileSessionImportSheet>[0]> & { client?: ExternalSessionImportClient }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const client = props.client ?? makeClient();
  const onBack = props.onBack ?? vi.fn();
  const onOpenSession = props.onOpenSession ?? vi.fn();
  const onRefresh = props.onRefresh ?? vi.fn();
  await act(async () => {
    root?.render(createElement(MobileSessionImportSheet, {
      api: { ownerKey: "node-1:conn-1", deviceName: "Studio Mac", client, openResult: vi.fn(async () => undefined), ...props.api },
      colors,
      locale: props.locale ?? "en",
      online: props.online ?? true,
      onBack,
      onOpenSession,
      onRefresh
    }));
  });
  await flush();
  return { host, client, onBack, onOpenSession, onRefresh };
}

describe("MobileSessionImportSheet", () => {
  it.each([["en", "Archived", "Unsupported format"], ["zh-CN", "已归档", "暂不支持此格式"]])(
    "distinguishes duplicate titles across projects and filters while selecting by original key (%s)", async (locale, archived, unsupported) => {
      const title = "Shared title";
      const scan = create(ScanExternalSessionsResponseSchema, {
        candidates: [
          makeCandidate({ key: "claude:first", title, archived: true }),
          makeCandidate({ key: "pi:second", title, groupKey: "/work/beta", groupName: "beta", source: "pi", sourceLabel: "Pi" }),
          makeCandidate({ key: "pi:third", title, source: "pi", sourceLabel: "Pi", unsupportedVersion: "newer" }),
          makeCandidate({ key: "claude:unique", title: "Only once" })
        ],
        sources: [create(ExternalSessionImportSourceSummarySchema, { id: "pi", label: "Pi", count: 2 })]
      });
      const { host, client } = await renderSheet({ locale, client: makeClient({ scan: async () => scan }) });
      const row = (key: string) => host.querySelector<HTMLButtonElement>(`[data-testid="mobile-session-import-row-${key}"]`)!;
      expect(row("claude:first").getAttribute("aria-label")).toBe(title);
      expect(row("claude:first").getAttribute("aria-valuetext")).toBe(`Claude Code, ${archived}`);
      expect(row("pi:third").getAttribute("aria-valuetext")).toBe(`Pi, ${unsupported}`);
      expect(row("pi:third").disabled).toBe(true);
      expect(row("claude:unique").hasAttribute("aria-valuetext")).toBe(false);
      await act(async () => row("claude:first").click());
      expect(row("pi:second").getAttribute("aria-checked")).toBe("false");
      await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Pi (2)")!.click());
      expect(row("claude:first")).toBeNull();
      expect(row("pi:second").getAttribute("aria-valuetext")).toBe("Pi");
      await act(async () => row("pi:second").click());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-start"]')!.click());
      expect(client.start).toHaveBeenCalledWith(["claude:first", "pi:second"]);
    }
  );

  it.each(["same", "other-device", "other-scope", "other-language", "expired", "imported"] as const)(
    "previews a recent scan only for its live owner while refreshing (%s)", async mode => {
      const session = new AbortController();
      const cached = create(ScanExternalSessionsResponseSchema, { candidates: [makeCandidate({ key: "claude:first", title: "First scan" })] });
      const common = { ownerKey: "node-1:conn-1", scanScope: session.signal, deviceName: "Mac", openResult: vi.fn(async () => undefined) };
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      try {
        const first = await renderSheet({ api: { ...common, client: makeClient({ scan: async () => cached }) } });
        const row = '[data-testid="mobile-session-import-row-claude:first"]';
        expect(first.host.textContent).toContain("First scan");
        await act(async () => first.host.querySelector<HTMLButtonElement>(row)!.click());
        if (mode === "imported") await act(async () => first.host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-start"]')!.click());
        await act(async () => root?.unmount());
        first.host.remove();
        if (mode === "expired") clock.mockReturnValue(301_001);
        let release!: (data: typeof cached) => void;
        const scan = vi.fn(() => new Promise<typeof cached>(resolve => { release = resolve; }));
        const current = mode === "other-scope" ? new AbortController() : session;
        const second = await renderSheet({ locale: mode === "other-language" ? "zh-CN" : "en", api: {
          ...common, scanScope: current.signal, ownerKey: mode === "other-device" ? "node-2:conn-2" : common.ownerKey,
          client: makeClient({ scan })
        } });
        expect(scan).toHaveBeenCalledWith({ force: false }, expect.any(AbortSignal));
        const preview = second.host.querySelector<HTMLButtonElement>(row);
        if (mode === "same") expect(preview?.disabled).toBe(true);
        else expect(preview).toBeNull();
        await act(async () => release(create(ScanExternalSessionsResponseSchema, {
          candidates: [makeCandidate({ key: "claude:first", title: "Fresh scan" })]
        })));
        expect(second.host.textContent).not.toContain("First scan");
        expect(second.host.textContent).toContain("Fresh scan");
        expect(second.host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-start"]')?.disabled).toBe(true);
        await act(async () => current.abort());
        expect(second.host.textContent).not.toContain("Fresh scan");
      } finally { clock.mockRestore(); }
    }
  );

  it("does not restore scan metadata after a revoked connection returns late", async () => {
    const session = new AbortController();
    const response = create(ScanExternalSessionsResponseSchema, {
      candidates: [makeCandidate({ key: "claude:first", title: "Private scan" })]
    });
    let finish!: (value: typeof response) => void;
    const client = makeClient({ scan: () => new Promise<typeof response>(resolve => { finish = resolve; }) });
    const view = await renderSheet({ api: {
      ownerKey: "node:old", scanScope: session.signal, deviceName: "Mac", client, openResult: vi.fn(async () => undefined)
    } });
    await act(async () => { session.abort(); finish(response); });
    expect(view.host.textContent).not.toContain("Private scan");
    expect(client.start).not.toHaveBeenCalled();
  });

  it("keeps the original terminal result ahead of stale stop replies and clears the result on retirement", async () => {
    const scope = new AbortController();
    const running = create(ExternalSessionImportJobSchema, { requestId: "original", status: "running",
      items: [{ key: "pi:1", status: "running", title: "Current", step: "copy" }] });
    const finished = create(ExternalSessionImportJobSchema, { requestId: "original", status: "done",
      items: [{ key: "pi:1", status: "ready", title: "Ready", sessionId: "s" },
        { key: "pi:2", status: "action", title: "Choose folder", issue: "missing-dir" }] });
    let settle!: () => void, release!: () => void;
    const progress = new Promise<void>(resolve => { settle = resolve; });
    const late = new Promise<void>(resolve => { release = resolve; });
    const cancel = vi.fn(async () => { await late; return { cancelled: false, job: running }; })
      .mockRejectedValueOnce(new Error("private diagnostic"));
    const client = makeClient({
      getJob: async () => running,
      cancel,
      async *watch() { await progress; yield finished; }
    });
    const { host, onRefresh } = await renderSheet({ api: {
      ownerKey: "node:current", scanScope: scope.signal, deviceName: "Mac", client, openResult: vi.fn(async () => undefined)
    } });
    expect(host.textContent).toContain("Copying native history");
    const stop = host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-stop"]')!;
    await act(async () => stop.click());
    expect(host.textContent).toContain("Could not confirm the import stopped");
    expect(host.textContent).not.toContain("private diagnostic");
    await act(async () => { stop.click(); stop.click(); settle(); });
    await act(async () => release());
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("Could not confirm");
    expect(host.querySelector('[data-testid="mobile-session-import-stop"]')).toBeNull();
    expect(Array.from(host.querySelectorAll('[data-testid^="mobile-session-import-result-"]'), row => row.getAttribute("data-testid")))
      .toEqual(["mobile-session-import-result-pi:2", "mobile-session-import-result-pi:1"]);
    await act(async () => scope.abort());
    expect(host.textContent).not.toContain("Choose folder");
    expect(host.querySelector('[data-testid="mobile-session-import-job"]')).toBeNull();
  });

  it("recovers a receipt while a retired open is pending and never lets it replace the next selection", async () => {
    const original = new AbortController();
    const replacement = new AbortController();
    const running = create(ExternalSessionImportJobSchema, { requestId: "original", status: "running" });
    const ready = create(ExternalSessionImportJobSchema, { requestId: "original", status: "done",
      items: [{ key: "codex:1", status: "ready", title: "Checkpoint", sessionId: "task" }] });
    const client = makeClient({ getJob: async () => running, async *watch() { yield ready; } });
    let finish!: (selection: AbortSignal) => void;
    const slow = new Promise<AbortSignal>(resolve => { finish = resolve; });
    const openResult = vi.fn(async () => slow);
    const owner = { ownerKey: "node:current", deviceName: "Mac" };
    const { host, onBack, onOpenSession } = await renderSheet({ api: { ...owner, scanScope: original.signal, client, openResult } });
    const result = () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-result-codex:1"]');
    await act(async () => { result()!.click(); });
    expect(openResult).toHaveBeenCalledOnce();
    expect(result()?.disabled).toBe(true);
    const getJob = vi.fn(async () => ready);
    const next = vi.fn(async () => replacement.signal);
    await act(async () => {
      original.abort();
      root?.render(createElement(MobileSessionImportSheet, {
        api: { ...owner, scanScope: replacement.signal, client: { ...client, getJob }, openResult: next },
        colors, locale: "en", online: true, onOpenSession, onBack
      }));
    });
    expect(getJob).toHaveBeenCalledExactlyOnceWith("original", expect.any(AbortSignal));
    expect(result()?.disabled).toBe(false);
    expect(result()?.getAttribute("aria-label")).toMatch(/^Checkpoint,/u);
    expect(next).not.toHaveBeenCalled();
    await act(async () => { result()!.click(); });
    expect(next).toHaveBeenCalledExactlyOnceWith("original", "codex:1", "task", expect.any(AbortSignal));
    await act(async () => { finish(new AbortController().signal); });
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("task");
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("rejects a different same-owner batch after retirement and a superseded selection after adoption", async () => {
    let scope = new AbortController();
    const running = create(ExternalSessionImportJobSchema, { requestId: "original", status: "running" });
    const ready = create(ExternalSessionImportJobSchema, { requestId: "original", status: "done",
      items: [{ key: "pi:1", status: "ready", title: "Original", sessionId: "task" }] });
    const openResult = vi.fn(async () => {
      scope.abort();
      const selected = new AbortController();
      selected.abort();
      return selected.signal;
    });
    const owner = { ownerKey: "node:current", deviceName: "Mac", openResult };
    const client = makeClient({ getJob: async () => running, async *watch() { yield ready; } });
    const { host, onBack, onOpenSession } = await renderSheet({ api: { ...owner, scanScope: scope.signal, client } });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-result-pi:1"]')!.click());
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    scope = new AbortController();
    const getJob = vi.fn(async () => create(ExternalSessionImportJobSchema, { ...ready, requestId: "different" }));
    await act(async () => { root?.render(createElement(MobileSessionImportSheet, {
      api: { ...owner, scanScope: scope.signal, client: { ...client, getJob } },
      colors, locale: "en", online: true, onOpenSession, onBack
    })); });
    expect(getJob).toHaveBeenCalledWith("original", expect.any(AbortSignal));
    expect(host.querySelector('[data-testid="mobile-session-import-job"]')).toBeNull();
    expect(client.scan).not.toHaveBeenCalled();
  });

  it("shows an unconfirmed folder and keeps its handoff closed until relocation", async () => {
    const key = "claude:unknown";
    const client = makeClient({
      scan: async () => create(ScanExternalSessionsResponseSchema, {
        candidates: [{ ...makeCandidate({ key, title: "Slow folder" }), directoryUnconfirmed: true }]
      }),
      start: async () => create(ExternalSessionImportJobSchema, {
        requestId: "check-folder", status: "done", items: [{
          key, title: "Slow folder", sessionId: "pending", status: "action", issue: "directory-unconfirmed"
        }]
      })
    });
    const { host, onOpenSession } = await renderSheet({ client });
    expect(host.textContent).toContain("Folder not verified");
    expect(host.textContent).not.toContain("Folder missing");
    const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="mobile-session-import-${id}"]`)!;
    await act(async () => button("row-" + key).click());
    await act(async () => button("start").click());
    expect(host.textContent).toContain("Could not verify the original folder");
    expect(button("result-" + key).disabled).toBe(true);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("lists all 21 supported external coding tools when scan finds no candidates", async () => {
    const { host } = await renderSheet({});
    expect(MOBILE_IMPORT_SOURCE_LABELS).toHaveLength(21);
    expect(host.textContent).toContain("No importable tasks found");
    expect(host.textContent).toContain("Claude Code");
    expect(host.textContent).toContain("Codex");
    expect(host.textContent).toContain("Antigravity");
    expect(host.textContent).toContain("Paseo");
  });

  it("filters cross-project candidates, runs batch import with live watch, and opens ready session", async () => {
    const alpha = makeCandidate({ key: "claude:a", source: "claude", sourceLabel: "Claude Code", title: "Fix auth handshake", groupKey: "/work/alpha", groupName: "alpha" });
    const dialogue = makeCandidate({ key: "codex:b", source: "codex", sourceLabel: "Codex", title: "Draft architecture memo", groupKey: "__dialogue__", groupName: "Dialogue", dialogue: true });
    const runningJob: ExternalSessionImportJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-42",
      status: "running",
      startedAtMs: 1n,
      items: [
        create(ExternalSessionImportItemSchema, {
          key: "claude:a",
          source: "claude",
          title: "Fix auth handshake",
          status: "running",
          messagesWritten: 7
        })
      ]
    });
    const doneJob: ExternalSessionImportJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-42",
      status: "done",
      startedAtMs: 1n,
      finishedAtMs: 3n,
      items: [
        create(ExternalSessionImportItemSchema, {
          key: "claude:a",
          source: "claude",
          title: "Fix auth handshake",
          status: "ready",
          sessionId: "imported-session-a",
          mode: "native",
          harness: "claude",
          harnessLabel: "Claude Code",
          messagesWritten: 14
        })
      ]
    });
    let resolveWatch!: (job: ExternalSessionImportJob) => void;
    const watchDone = new Promise<ExternalSessionImportJob>(resolve => { resolveWatch = resolve; });
    const client = makeClient({
      scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, {
        candidates: [alpha, dialogue],
        sources: [
          create(ExternalSessionImportSourceSummarySchema, { id: "claude", label: "Claude Code", count: 1 }),
          create(ExternalSessionImportSourceSummarySchema, { id: "codex", label: "Codex", count: 1 })
        ],
        scannedAtMs: BigInt(Date.now())
      })),
      start: vi.fn(async () => runningJob),
      watch: vi.fn(async function* () {
        yield await watchDone;
      })
    });

    let rejectOpen!: (error: Error) => void;
    const opening = new Promise<void>((_resolve, reject) => { rejectOpen = reject; });
    const openResult = vi.fn(async (): Promise<void> => {}).mockImplementationOnce(() => opening);
    const api = { ownerKey: "node-1:conn-1", deviceName: "Studio Mac", client, openResult };
    const { host, onBack, onOpenSession, onRefresh } = await renderSheet({ client, api });
    expect(host.textContent).toContain("Found 2 importable tasks on Studio Mac");
    expect(host.textContent).toContain("Dialogue");

    const search = host.querySelector('[data-testid="mobile-session-import-search"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "auth");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="mobile-session-import-row-claude:a"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="mobile-session-import-row-codex:b"]')).toBeNull();

    await act(async () => {
      (host.querySelector('[data-testid="mobile-session-import-row-claude:a"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-testid="mobile-session-import-start"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(client.start).toHaveBeenCalledWith(["claude:a"]);
    expect(host.textContent).toContain("Importing 1 tasks");
    expect(host.textContent).toContain("7 messages written");

    await act(async () => {
      resolveWatch(doneJob);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRefresh).toHaveBeenCalled();
    expect(host.textContent).toContain("Imported 1 tasks");
    expect(host.textContent).toContain("Native resume · Claude Code");

    const result = host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-result-claude:a"]')!;
    const setOnline = (online: boolean) => act(async () => root?.render(createElement(MobileSessionImportSheet, {
      api, colors, locale: "en", online, onBack, onOpenSession, onRefresh
    })));
    await setOnline(false);
    expect(host.querySelector('[data-testid="mobile-session-import-offline"]')?.textContent).toContain("Studio Mac");
    expect(result.disabled).toBe(true);
    expect(result.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { result.click(); });
    expect(openResult).not.toHaveBeenCalled();
    await setOnline(true);
    expect(host.querySelector('[data-testid="mobile-session-import-offline"]')).toBeNull();
    expect(result.disabled).toBe(false);
    await act(async () => { result.click(); });
    expect(openResult).toHaveBeenCalledExactlyOnceWith("req-42", "claude:a", "imported-session-a", expect.any(AbortSignal));
    expect(result.disabled).toBe(true);
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => { rejectOpen(new Error("Original task is still loading")); });
    expect(host.textContent).toContain("Could not open the imported task. Try again.");
    expect(result.disabled).toBe(false);
    await act(async () => { result.click(); });
    expect(openResult).toHaveBeenLastCalledWith("req-42", "claude:a", "imported-session-a", expect.any(AbortSignal));
    expect(onOpenSession).toHaveBeenCalledWith("imported-session-a");
    expect(onBack).toHaveBeenCalled();
  });

  it("keeps selections across two filtered projects and opens only the ready result of the mixed-source batch", async () => {
    const candidates = [
      makeCandidate({ key: "claude:first", title: "Alpha issue" }),
      makeCandidate({ key: "codex:second", source: "codex", sourceLabel: "Codex", title: "Beta issue",
        cwd: "/work/beta", groupKey: "/work/beta", groupName: "beta", missingDir: true })
    ];
    const client = makeClient({
      scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, { candidates })),
      start: vi.fn(async () => create(ExternalSessionImportJobSchema, {
        requestId: "mixed", status: "done", items: [
          create(ExternalSessionImportItemSchema, { key: "claude:first", title: "Alpha issue", status: "ready",
            sessionId: "first-id", mode: "handoff", harnessLabel: "Pi" }),
          create(ExternalSessionImportItemSchema, { key: "codex:second", title: "Beta issue", status: "action",
            sessionId: "second-id", issue: "missing-dir" })
        ]
      }))
    });
    const { host, onOpenSession } = await renderSheet({ client });
    const click = async (id: string) => act(async () => {
      (host.querySelector('[data-testid="mobile-session-import-' + id + '"]') as HTMLButtonElement).click();
    });
    await click("row-claude:first");
    const search = host.querySelector('[data-testid="mobile-session-import-search"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Beta");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="mobile-session-import-row-claude:first"]')).toBeNull();
    await click("row-codex:second");
    await click("start");
    expect(client.start).toHaveBeenCalledExactlyOnceWith(["claude:first", "codex:second"]);
    expect(host.textContent).toContain("Handoff · Pi");
    expect(host.textContent).toContain("Original folder is missing");
    await click("result-codex:second");
    expect(onOpenSession).not.toHaveBeenCalled();
    await click("result-claude:first");
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("first-id");
  });

  it("confirms exactly the visible 400-task limit without silently discarding an extra selection", async () => {
    const candidates = Array.from({ length: 401 }, (_, i) => makeCandidate({ key: "claude:" + i, title: "Task " + i }));
    const client = makeClient({ scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, { candidates })) });
    const { host } = await renderSheet({ client });
    const rows = host.querySelectorAll<HTMLButtonElement>('[data-testid^="mobile-session-import-row-"]');
    expect(rows.length).toBe(401);
    await act(async () => { rows.forEach(row => row.click()); });
    expect(host.textContent).toContain("up to 400 tasks");
    expect(rows[400]!.disabled).toBe(true);
    await act(async () => { rows[0]!.click(); });
    expect(rows[400]!.disabled).toBe(false);
    await act(async () => { rows[400]!.click(); });
    const submit = host.querySelector('[data-testid="mobile-session-import-start"]') as HTMLButtonElement;
    await act(async () => { submit.click(); });
    expect(client.start).not.toHaveBeenCalled();
    await act(async () => { submit.click(); });
    expect(client.start).toHaveBeenCalledExactlyOnceWith(candidates.slice(1).map(c => c.key));
  });

  it("invalidates confirmation on rescan and starts only the current supported selection once", async () => {
    const large = makeCandidate({ key: "claude:large", sizeBytes: 1_073_741_825n });
    const other = makeCandidate({ key: "claude:changed" });
    let finish!: () => void;
    const scanned = new Promise<void>(resolve => { finish = resolve; });
    const client = makeClient({
      scan: vi.fn<ExternalSessionImportClient["scan"]>(async request => {
        if (request?.force) await scanned;
        return create(ScanExternalSessionsResponseSchema, { candidates: [
          large, request?.force ? makeCandidate({ key: other.key, unsupportedVersion: "newer" }) : other
        ] });
      })
    });
    const { host, onBack } = await renderSheet({ client });
    const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="mobile-session-import-${id}"]`)!;
    await act(async () => { button("row-claude:large").click(); button("row-claude:changed").click(); });
    await act(async () => { button("start").click(); });
    expect(button("start").textContent).toContain("Confirm import (2)");
    await act(async () => root?.render(createElement(MobileSessionImportSheet, {
      api: { ownerKey: "node-1:conn-1", deviceName: "Studio Mac", client: { ...client }, openResult: vi.fn(async () => undefined) },
      colors, locale: "en", online: true, onBack
    })));
    expect(client.scan).toHaveBeenCalledOnce();
    await act(async () => { button("rescan").click(); button("start").click(); });
    expect(button("start").disabled).toBe(true);
    expect(client.start).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(button("row-claude:changed").disabled).toBe(true);
    await act(async () => { button("start").click(); });
    expect(button("start").textContent).toContain("Confirm import (1)");
    expect(client.start).not.toHaveBeenCalled();
    await act(async () => { button("start").click(); button("start").click(); });
    expect(client.start).toHaveBeenCalledExactlyOnceWith([large.key]);
    await act(async () => { button("rescan").click(); });
    expect(host.querySelector('[data-testid="mobile-session-import-job"]')).toBeNull();
    expect(button("start").disabled).toBe(true);
    await act(async () => { button("row-claude:large").click(); });
    vi.mocked(client.scan).mockRejectedValueOnce(new Error("Scan unavailable"));
    await act(async () => { button("rescan").click(); });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="mobile-session-import-start"]')).toBeNull();
    expect(client.start).toHaveBeenCalledOnce();
  });

  it("requires second-tap confirmation for large batches (>50 tasks) and supports cancelling running jobs", async () => {
    const candidates = Array.from({ length: 51 }, (_, index) =>
      makeCandidate({
        key: `claude:s-${index}`,
        title: `Task ${index}`,
        sizeBytes: 1024n
      })
    );
    const runningJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-big",
      status: "running",
      startedAtMs: 1n,
      items: [
        create(ExternalSessionImportItemSchema, {
          key: "claude:s-0",
          source: "claude",
          title: "Task 0",
          status: "queued"
        })
      ]
    });
    const cancelledJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-big",
      status: "cancelled",
      startedAtMs: 1n,
      finishedAtMs: 3n,
      items: [
        create(ExternalSessionImportItemSchema, {
          key: "claude:s-0",
          source: "claude",
          title: "Task 0",
          status: "cancelled"
        })
      ]
    });
    const client = makeClient({
      scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, {
        candidates,
        sources: [create(ExternalSessionImportSourceSummarySchema, { id: "claude", label: "Claude Code", count: 51 })],
        scannedAtMs: BigInt(Date.now())
      })),
      start: vi.fn(async () => runningJob),
      cancel: vi.fn(async () => ({ cancelled: true, job: cancelledJob })),
      watch: vi.fn(async function* (_id, signal) {
        await new Promise<void>(resolve => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      })
    });

    const { host } = await renderSheet({ client });
    await act(async () => {
      for (const candidate of candidates) {
        (host.querySelector(`[data-testid="mobile-session-import-row-${candidate.key}"]`) as HTMLButtonElement).click();
      }
    });

    const startButton = host.querySelector('[data-testid="mobile-session-import-start"]') as HTMLButtonElement;
    await act(async () => {
      startButton.click();
    });
    expect(client.start).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Confirm import (51)");

    await act(async () => {
      startButton.click();
    });
    await flush();
    expect(client.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      (host.querySelector('[data-testid="mobile-session-import-stop"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(client.cancel).toHaveBeenCalledWith("req-big");
    expect(host.textContent).toContain("Cancelled");
  });

  it("keeps polling and finishes when watch fails or stalls after a running update", async () => {
    vi.useFakeTimers();
    try {
      const pi = makeCandidate({ key: "pi:p1", source: "pi", sourceLabel: "Pi", title: "Pi task" });
      const codex = makeCandidate({ key: "codex:c1", source: "codex", sourceLabel: "Codex", title: "Codex task", cwd: "/work/beta", groupKey: "/work/beta", groupName: "beta" });
      const runningJob = create(ExternalSessionImportJobSchema, {
        requestId: "req-stalled",
        status: "running",
        startedAtMs: 1n,
        items: [
          create(ExternalSessionImportItemSchema, { key: "pi:p1", source: "pi", title: "Pi task", status: "running" }),
          create(ExternalSessionImportItemSchema, { key: "codex:c1", source: "codex", title: "Codex task", status: "ready", sessionId: "sess-c1", mode: "handoff", harnessLabel: "Pi" })
        ]
      });
      const doneJob = create(ExternalSessionImportJobSchema, {
        requestId: "req-stalled",
        status: "done",
        startedAtMs: 1n,
        finishedAtMs: 3n,
        items: [
          create(ExternalSessionImportItemSchema, { key: "pi:p1", source: "pi", title: "Pi task", status: "ready", sessionId: "sess-p1", mode: "handoff", harnessLabel: "Pi" }),
          create(ExternalSessionImportItemSchema, { key: "codex:c1", source: "codex", title: "Codex task", status: "ready", sessionId: "sess-c1", mode: "handoff", harnessLabel: "Pi" })
        ]
      });

      let finished = false;
      let watchCalls = 0;
      let stalledAborted = false;
      const client = makeClient({
        scan: vi.fn(async () => create(ScanExternalSessionsResponseSchema, { candidates: [pi, codex] })),
        start: vi.fn(async () => runningJob),
        getJob: vi.fn(async (id?: string) => (id ? (finished ? doneJob : runningJob) : undefined)),
        watch: vi.fn(async function* (_id, signal) {
          watchCalls += 1;
          if (watchCalls === 1) throw new Error("transient stream reset");
          yield runningJob;
          await new Promise<void>(resolve => {
            signal?.addEventListener("abort", () => { stalledAborted = true; resolve(); }, { once: true });
          });
        })
      });

      const { host, onRefresh } = await renderSheet({ client });
      await act(async () => {
        (host.querySelector('[data-testid="mobile-session-import-row-pi:p1"]') as HTMLButtonElement).click();
        (host.querySelector('[data-testid="mobile-session-import-row-codex:c1"]') as HTMLButtonElement).click();
      });
      await act(async () => {
        (host.querySelector('[data-testid="mobile-session-import-start"]') as HTMLButtonElement).click();
      });
      await flush();
      expect(host.textContent).toContain("Importing 2 tasks");
      // First watch threw -> immediate getJob returned runningJob -> backoff retries watch #2 which stalls after yielding runningJob.
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(watchCalls).toBe(2);
      expect(host.textContent).toContain("Importing 2 tasks");
      // Server completes while watch #2 is stalled -> idle safety poll observes completion and aborts the stalled stream.
      finished = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
      expect(host.textContent).toContain("Imported 2 tasks");
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(stalledAborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { readFileSync } from "node:fs";
import { verifyMobileDiagnosticJournal } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { MobileDiagnosticsStore } from "./mobile-diagnostics";

const project = new URL("../", import.meta.url);
const diagnostics = readFileSync(new URL("src/mobile-diagnostics.ts", project), "utf8");
const app = readFileSync(new URL("src/App.tsx", project), "utf8");
const settings = readFileSync(new URL("src/MobileSettingsScreen.tsx", project), "utf8");
const messages = readFileSync(new URL("src/mobile-messages.ts", project), "utf8");

describe("mobile local diagnostics native boundary", () => {
  it("records explicit lifecycle, connection-state, bounded stall and opted-in iOS hold events", () => {
    expect(app).toContain('mobileDiagnostics.record("app.started"');
    expect(app).toContain('mobileDiagnostics.record("app.lifecycle"');
    expect(app).toContain('mobileDiagnostics.record("connection.state"');
    expect(app).toContain('mobileDiagnostics.record("js.stall"');
    expect(app).toContain('Platform.OS === "ios" && diagnostics.enabled');
    expect(app).toContain("observeHoldInterruptions(mobileDiagnostics)");
    expect(app).toContain("mobileDiagnostics.flush()");
    expect(app).toContain('AppState.addEventListener("change"');
    expect(diagnostics).not.toMatch(/fetch\(|WebSocket|XMLHttpRequest|upload/iu);
  });

  it.each(["android", "ios"])("keeps the same strict event fields on disk and in a verified %s attachment", async platform => {
    let saved = null;
    const at = 1_800_000_000_000;
    const storage = {
      getItem: async () => saved,
      setItem: async (_key, value) => { saved = value; }
    };
    const store = new MobileDiagnosticsStore(storage, undefined, () => at);
    await store.setEnabled(true);
    const expected = [
      { at, name: "app.started", fields: { state: "active" } },
      { at, name: "app.lifecycle", fields: { state: "background" } },
      { at, name: "connection.state", fields: { foreground: false, state: "offline" } },
      { at, name: "js.stall", fields: { elapsedMs: 86_400_000 } }
    ];
    for (const { name, fields } of expected) {
      store.record(name, fields);
      store.record(name, { ...fields, text: "private" });
      store.record(name, {});
    }
    store.record("connection.state", { foreground: "false", state: "offline" });
    store.record("connection.state", { foreground: true, state: "private" });
    store.record("js.stall", { elapsedMs: -1 });
    store.record("js.stall", { elapsedMs: 86_400_001 });
    store.record("js.stall", { elapsedMs: Infinity });
    store.record("message", { text: "private" });
    await store.flush();
    expect(JSON.parse(saved).events).toEqual(expected);

    const restored = new MobileDiagnosticsStore(storage, undefined, () => at);
    const bytes = await restored.taskAttachment({ platform, appVersion: "0.1.0" });
    expect(verifyMobileDiagnosticJournal(bytes, platform)).toEqual(bytes);
    expect(JSON.parse(new TextDecoder().decode(bytes)).events).toEqual(expected);
    expect(() => verifyMobileDiagnosticJournal(bytes, platform === "ios" ? "android" : "ios")).toThrow();
  });

  it("rejects a hold event in an Android envelope or with injected transcript content", () => {
    const at = 1_800_000_000_000;
    const event = { at, name: "hold.interrupted", fields: { source: "audioInterruption", tapMode: false,
      targetInWindow: true, nativeElapsedMs: 500, touchElapsedMs: 900, audioReason: 1 } };
    const encode = (platform, data) => new TextEncoder().encode(JSON.stringify({
      format: "joko.mobile.diagnostics", version: 1, generatedAt: at, app: { appVersion: "1", platform }, retentionDays: 7, events: [data]
    }));
    expect(verifyMobileDiagnosticJournal(encode("ios", event), "ios")).toEqual(encode("ios", event));
    expect(() => verifyMobileDiagnosticJournal(encode("android", event), "android")).toThrow();
    expect(() => verifyMobileDiagnosticJournal(encode("ios", { ...event, fields: { ...event.fields, text: "private" } }), "ios")).toThrow();
  });

  it("stages one verified JSON file in the Joko app cache and delegates only to the native share sheet", () => {
    expect(diagnostics).toContain('const EXPORT_ROOT = "joko-mobile-diagnostics"');
    expect(diagnostics).toContain('const EXPORT_FILE_NAME = "joko-mobile-diagnostics.json"');
    expect(diagnostics).toContain('new Directory(Paths.cache, EXPORT_ROOT)');
    expect(diagnostics).toContain("const written = await file.bytes()");
    expect(diagnostics).toContain("equalBytes(bytes, written)");
    expect(diagnostics).toContain('Sharing.shareAsync(file.uri, { mimeType: "application/json", UTI: "public.json" })');
    expect(diagnostics).toContain("if (root.exists) root.delete()");
  });

  it("exposes explicit opt-in, retention, clear, and export without a diagnostic upload action", () => {
    expect(messages).toContain("Off by default.");
    expect(messages).toContain("Message text, files, paths, IDs, credentials, raw errors, audio, and transcripts are never included.");
    expect(messages).toContain('"settings.diagnostics.clearTitle": "Clear local diagnostics?"');
    expect(messages).toContain('"settings.diagnostics.export": "Export diagnostics"');
    expect(settings).toContain('accessibilityLabel={t("settings.diagnostics.record")}');
    expect(settings).toContain('t("settings.diagnostics.privacy")');
    expect(settings).toContain('t("settings.diagnostics.clearTitle")');
    expect(settings).toContain('t("settings.diagnostics.export")');
    expect(settings).not.toMatch(/uploadDiagnostics|Upload diagnostics/iu);
    expect(messages).not.toMatch(/uploadDiagnostics|Upload diagnostics/iu);
  });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { VoiceInputSessionSchema, VoiceInputState, type DesktopLocalAsrApi, type DesktopLocalAsrStatus } from "@joko/contracts";
import { readVoiceInputPreferences, writeVoiceInputPreferences } from "../voice-input-preferences.js";
import { localDictationApi } from "../desktop-local-asr.js";
import { translate } from "../i18n.js";
import { DesktopLocalAsrSettings } from "./DesktopLocalAsrSettings.js";

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.body.replaceChildren();
});

function fixture() {
  let state: DesktopLocalAsrStatus = { supported: true, state: "missing", total: 240, received: 0 };
  const api = {
    status: vi.fn(async () => state),
    download: vi.fn(async () => (state = { ...state, state: "ready", received: 240 })),
    cancelDownload: vi.fn(),
    capabilities: vi.fn(), start: vi.fn(), append: vi.fn(), stop: vi.fn(), read: vi.fn(), cancel: vi.fn()
  } satisfies DesktopLocalAsrApi;
  return api;
}

it("keeps local dictation opt-in, persists the choice after model verification and supports switching back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const api = fixture();
  const render = async () => act(async () => root.render(<DesktopLocalAsrSettings api={api} disabled={false}
    enabled={!!readVoiceInputPreferences().offlineDictation} t={(key, values) => translate("en", key, values)} />));
  const toggle = () => host.querySelector<HTMLElement>('[aria-label="Transcribe on this computer"]')!;
  try {
    await render();
    expect(toggle().matches(":disabled")).toBe(true);
    await act(async () => Array.from(host.querySelectorAll("button")).find(item => item.textContent === "Download model")!.click());
    expect(api.download).toHaveBeenCalledOnce();
    expect(readVoiceInputPreferences().offlineDictation).toBeUndefined();
    await act(async () => toggle().click());
    expect(readVoiceInputPreferences().offlineDictation).toBe(true);
    writeVoiceInputPreferences({ playInteractionSound: false });
    expect(readVoiceInputPreferences().offlineDictation).toBe(true);
    await render();
    await act(async () => toggle().click());
    expect(readVoiceInputPreferences().offlineDictation).toBeUndefined();
  } finally { await act(async () => root.unmount()); }
});

it("sends only the selected locale or original retry ID locally and cancels an open after disposal", async () => {
  const native = fixture();
  const local = localDictationApi(native, "paired");
  const receipt = create(VoiceInputSessionSchema, { voiceInputId: "local", state: VoiceInputState.LISTENING,
    nextChunkSequence: 1n, acceptedAudioDuration: {}, createdAt: { seconds: 1n }, updatedAt: { seconds: 1n } });
  native.start.mockResolvedValue(receipt);
  await expect(local.startVoiceInput("first", "audio/pcm", "zh-CN", { instructions: "private" }, undefined,
    { contextData: [{ text: "private" }] })).resolves.toMatchObject({ id: "local" });
  expect(native.start).toHaveBeenCalledExactlyOnceWith("paired", "first", "zh-CN", undefined);
  const abort = new AbortController();
  const result = local.startVoiceInput("next", "audio/pcm", undefined, { retryOfVoiceInputId: "original" }, abort.signal);
  abort.abort();
  await expect(result).rejects.toThrow();
  expect(native.start).toHaveBeenLastCalledWith("paired", "next", undefined, "original");
  expect(native.cancel).toHaveBeenCalledExactlyOnceWith("paired", "local");
  await expect(localDictationApi().getVoiceInputCapabilities()).rejects.toThrow();
  await expect(local.startVoiceInput("other", "audio/webm")).rejects.toThrow();
});

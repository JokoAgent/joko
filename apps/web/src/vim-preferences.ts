import { useSyncExternalStore } from "react";

const storageKey = "joko.keyboard.vimMode";
const changed = "joko:vim-mode";

export function readVimMode(): boolean {
  try { return typeof window !== "undefined" && window.localStorage.getItem(storageKey) === "1"; }
  catch { return false; }
}

export function writeVimMode(enabled: boolean): boolean {
  try {
    if (enabled) window.localStorage.setItem(storageKey, "1");
    else window.localStorage.removeItem(storageKey);
  } catch { return false; }
  window.dispatchEvent(new Event(changed));
  return true;
}

function subscribeVimMode(listener: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === null || event.key === storageKey) listener(); };
  window.addEventListener("storage", storage);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(changed, listener);
  };
}

export function useVimMode(): boolean {
  return useSyncExternalStore(subscribeVimMode, readVimMode, () => false);
}

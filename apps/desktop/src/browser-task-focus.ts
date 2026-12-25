import { setTimeout as delay } from "node:timers/promises";
import { createClient, type Transport } from "@connectrpc/connect";
import { BrowserService } from "@joko/contracts";
import { withManagedDesktopHostAuthority, type ManagedDesktopHostAuthority } from "./managed-desktop-host-authority.js";

interface TaskWindow {
  readonly documentId: string;
  readonly current: () => boolean;
  readonly privateScreen: () => boolean;
  readonly open: (sessionId: string) => void;
}

export async function receiveBrowserTaskFocus(transport: Transport, window: TaskWindow, signal: AbortSignal) {
  const client = createClient(BrowserService, transport);
  const documentId = window.documentId;
  for await (const event of client.watchBrowserTaskFocus({ documentId }, { signal, timeoutMs: 0 })) {
    if (signal.aborted || !window.current()) return;
    if (!event.requestId) continue;
    const request = { documentId, requestId: event.requestId };
    const { sessionId } = await client.claimBrowserTaskFocus(request, { signal, timeoutMs: 4_000 });
    if (!sessionId) continue;
    let opened = false;
    try {
      if (!signal.aborted && window.current() && !window.privateScreen()) {
        window.open(sessionId);
        opened = true;
      }
    } finally {
      if (!signal.aborted) await client.completeBrowserTaskFocus({ ...request, opened }, { signal, timeoutMs: 4_000 });
    }
  }
}

export async function watchBrowserTaskFocus(authority: ManagedDesktopHostAuthority, window: TaskWindow): Promise<void> {
  const { signal } = authority;
  while (!signal.aborted && window.current()) {
    try {
      await withManagedDesktopHostAuthority(authority, transport => receiveBrowserTaskFocus(transport, window, signal));
    } catch { /* Reconnect only the live document. A navigation request is never replayed. */ }
    if (signal.aborted || !window.current()) return;
    await delay(3_000, undefined, { signal, ref: false }).catch(() => undefined);
  }
}

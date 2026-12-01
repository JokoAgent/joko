import { randomUUID } from "node:crypto";
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from "electron";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { AnswerDesktopExtensionFormRequestSchema, WatchDesktopExtensionFormsResponseSchema, ExtensionService } from "@joko/contracts";
import { withManagedDesktopHostAuthority, type ManagedDesktopHostAuthority } from "./managed-desktop-host-authority.js";
import { DesktopMainDocumentOccurrenceAuthority } from "./main-document-occurrence.js";

type Capture = {
  assertSource: (event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">) => void;
  focused: (event: IpcMainInvokeEvent) => BrowserWindow;
  authority: (event: IpcMainInvokeEvent, serverId: string, signal: AbortSignal) => ManagedDesktopHostAuthority;
};

/** The renderer receives only its own form. Both host proofs stay in Main. */
export function registerDesktopExtensionForms(capture: Capture): void {
  type Watch = { nonce: string; document: string; id: string; abort: AbortController; requestId?: string; serverId: string };
  const watches = new Map<number, Watch>();
  const documents = new WeakMap<WebContents, DesktopMainDocumentOccurrenceAuthority<WebContents>>();
  ipcMain.on("joko:extension-forms:document", (event, claim: unknown) => {
    try {
      capture.assertSource(event);
      if (typeof claim !== "string") throw new Error("Invalid form document.");
      const contents = event.sender;
      let registry = documents.get(contents);
      if (!registry) {
        registry = new DesktopMainDocumentOccurrenceAuthority(randomUUID);
        documents.set(contents, registry);
        contents.on("render-process-gone", () => documents.get(contents)?.retire(contents));
      }
      const captured = registry.capture(contents, claim);
      if (captured.retired) watches.get(contents.id)?.abort.abort();
      event.returnValue = captured.current.occurrence;
    } catch { event.returnValue = null; }
  });
  const requireDocument = (event: IpcMainInvokeEvent, occurrence: unknown): string => {
    capture.assertSource(event);
    if (typeof occurrence !== "string" || !documents.get(event.sender)?.isCurrent(event.sender, occurrence)) throw new Error("The form document retired.");
    return occurrence;
  };
  ipcMain.handle("joko:extension-forms:watch", async (event, occurrence: unknown, serverId: unknown, nonce: unknown) => {
    const document = requireDocument(event, occurrence), window = capture.focused(event);
    if (typeof serverId !== "string" || typeof nonce !== "string" || !/^[a-f0-9-]{36}$/u.test(nonce)) throw new Error("Invalid form subscription.");
    const contents = event.sender, sender = contents.id, lifetime = new AbortController();
    const authority = capture.authority(event, serverId, lifetime.signal);
    const watch: Watch = { document, nonce, id: randomUUID(), abort: lifetime, serverId };
    watches.get(sender)?.abort.abort(); watches.set(sender, watch);
    const abort = () => lifetime.abort();
    const blur = () => { if (!watch.requestId) abort(); };
    const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (!inPlace && mainFrame) abort(); };
    contents.on("did-start-navigation", navigate); contents.once("render-process-gone", abort); contents.once("destroyed", abort);
    window.on("blur", blur); window.once("closed", abort);
    try {
      await withManagedDesktopHostAuthority(authority, async transport => {
        lifetime.signal.throwIfAborted(); capture.focused(event); requireDocument(event, document);
        for await (const item of createClient(ExtensionService, transport).watchDesktopExtensionForms({ documentId: watch.id }, { signal: lifetime.signal, timeoutMs: 0 })) {
          if (watches.get(sender) !== watch || !await authority.isAuthorityCurrent(authority.connection)) break;
          lifetime.signal.throwIfAborted(); requireDocument(event, document);
          if (item.spec) capture.focused(event);
          if (!item.requestId) continue;
          watch.requestId = item.spec ? item.requestId : undefined;
          contents.send("joko:extension-forms:event", document, nonce, toBinary(WatchDesktopExtensionFormsResponseSchema, item));
        }
      });
    } finally {
      lifetime.abort();
      if (watches.get(sender) === watch) watches.delete(sender);
      contents.removeListener("did-start-navigation", navigate); contents.removeListener("render-process-gone", abort); contents.removeListener("destroyed", abort);
      window.removeListener("blur", blur); window.removeListener("closed", abort);
    }
  });
  ipcMain.handle("joko:extension-forms:close", (event, occurrence: unknown, nonce: unknown) => {
    const document = requireDocument(event, occurrence), watch = watches.get(event.sender.id);
    if (watch?.document === document && watch.nonce === nonce) watch.abort.abort();
  });
  ipcMain.handle("joko:extension-forms:answer", async (event, occurrence: unknown, nonce: unknown, bytes: unknown) => {
    const document = requireDocument(event, occurrence), watch = watches.get(event.sender.id);
    capture.focused(event);
    if (!watch || watch.document !== document || watch.nonce !== nonce || !(bytes instanceof Uint8Array) || bytes.byteLength > 4 * 1024 * 1024) return false;
    const answer = fromBinary(AnswerDesktopExtensionFormRequestSchema, bytes);
    if (!watch.requestId || answer.requestId !== watch.requestId) return false;
    answer.documentId = watch.id;
    const authority = capture.authority(event, watch.serverId, watch.abort.signal);
    return withManagedDesktopHostAuthority(authority, async transport => {
      requireDocument(event, document); capture.focused(event); watch.abort.signal.throwIfAborted();
      if (watches.get(event.sender.id) !== watch || watch.requestId !== answer.requestId) return false;
      return (await createClient(ExtensionService, transport).answerDesktopExtensionForm(answer, { signal: watch.abort.signal })).resolved;
    });
  });
}

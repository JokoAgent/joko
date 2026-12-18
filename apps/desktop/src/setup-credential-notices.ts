import { createClient } from "@connectrpc/connect";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { SettingsService, SetupCredentialTransferKind as Kind, type DesktopSetupCredentialNotice } from "@joko/contracts";
import { setTimeout as delay } from "node:timers/promises";
import { withManagedDesktopHostAuthority, type ManagedDesktopHostAuthority } from "./managed-desktop-host-authority.js";

type Section = "providers" | "general" | "tools";
interface Prompt {
  readonly title: string;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly open: () => void;
}
interface NoticeOwner {
  readonly current: () => boolean;
  readonly privateScreen: () => boolean;
  readonly focused: () => boolean;
  readonly chinese: () => boolean;
  readonly navigate: (section: Section) => void;
  readonly prompt: (request: Prompt) => void;
  readonly notify: (request: Prompt) => void;
}

function section(kind: Kind): Section | undefined {
  switch (kind) {
    case Kind.MCP: return "tools";
    case Kind.PROVIDER:
    case Kind.BUILTIN: return "providers";
    case Kind.PLUGIN: return "general";
    default: return undefined;
  }
}

/** No credential values, approval operations or renderer-supplied notifications cross this boundary. */
export class DesktopSetupCredentialNotices {
  readonly #seen = new Map<string, { abort: AbortController; expires: number }>();
  constructor(private readonly owner: NoticeOwner) {}

  update(pending: readonly DesktopSetupCredentialNotice[]) {
    if (!this.owner.current()) { this.clear(); return; }
    const now = Date.now(), ids = new Set(pending.map(item => item.kind + "/" + item.transferId));
    for (const [id, active] of this.#seen) {
      if (!ids.has(id) || active.expires <= now) {
        this.#seen.delete(id);
        active.abort.abort();
      }
    }
    for (const item of pending) {
      const key = item.kind + "/" + item.transferId, target = section(item.kind);
      const expires = item.expiresAt && timestampMs(item.expiresAt);
      // The authenticated host derives the code from the complete offer. The
      // public request UUID only identifies the review and cannot reproduce it.
      if (!target || !expires || expires <= now || expires > now + 630_000 || this.#seen.has(key)
        || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(item.transferId)
        || !/^[0-9A-F]{8}$/u.test(item.confirmationCode)) continue;
      const abort = new AbortController();
      this.#seen.set(key, { abort, expires });
      const timer = setTimeout(() => { this.#seen.delete(key); abort.abort(); }, expires - now);
      timer.unref();
      abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      const live = () => !abort.signal.aborted && this.owner.current() && !this.owner.privateScreen() && Date.now() < expires;
      if (!live()) continue;
      const chinese = this.owner.chinese(), code = item.confirmationCode;
      const name = item.requesterDeviceName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 80).trim()
        || (chinese ? "已配对的电脑" : "A paired computer");
      const request: Prompt = {
        title: chinese ? "核对凭据迁移请求" : "Review a credential transfer",
        body: chinese ? name + " 请求迁移凭据。请在两台电脑上核对短码 " + code + "。"
          : name + " requested credentials. Match code " + code + " on both computers.",
        signal: abort.signal, open: () => {
          if (!live()) return;
          abort.abort();
          this.owner.navigate(target);
        }
      };
      try {
        if (this.owner.focused()) this.owner.prompt(request);
        else this.owner.notify(request);
      } catch { abort.abort(); }
    }
  }

  hide() { for (const active of this.#seen.values()) active.abort.abort(); }
  clear() { this.hide(); this.#seen.clear(); }
}

export async function watchDesktopSetupCredentialNotices(authority: ManagedDesktopHostAuthority, observer: DesktopSetupCredentialNotices) {
  const { signal } = authority;
  try {
    while (!signal.aborted && await authority.isAuthorityCurrent(authority.connection)) {
      try {
        await withManagedDesktopHostAuthority(authority, async transport => {
          for await (const event of createClient(SettingsService, transport).watchDesktopSetupCredentialNotices({}, { signal, timeoutMs: 0 })) {
            if (signal.aborted || !await authority.isAuthorityCurrent(authority.connection)) return;
            observer.update(event.pending);
          }
        });
      } catch { /* Reconnect to the same managed host while its authority remains current. */ }
      if (signal.aborted) break;
      observer.hide();
      await delay(3_000, undefined, { signal, ref: false }).catch(() => {});
    }
  } finally { observer.clear(); }
}

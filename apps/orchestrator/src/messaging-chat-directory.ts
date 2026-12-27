import { FeishuTaskPermissionError, MessagingTransportError } from "@joko/messaging";
import { networkHash, type MessagingChatSettingsRecord, type MessagingConnectionRecord, type OperationalStore,
  type PutMessagingChatSettingsInput } from "@joko/store";

interface Entry { readonly id: string; readonly name?: string; readonly avatarUrl?: string }
export interface ChatDirectoryPort {
  listChatDirectory?(signal?: AbortSignal): Promise<readonly Entry[]>;
}
type ChatAddress = NonNullable<PutMessagingChatSettingsInput["directoryChat"]>;
export type NamedChat = MessagingChatSettingsRecord & Pick<Entry, "name" | "avatarUrl">;
type Status = "local" | "remote" | "permission" | "unavailable";
interface Directory {
  readonly status: Status;
  readonly entries: readonly Entry[];
}
const local: Directory = { status: "local", entries: [] };

function cleanEntry(entry: Entry): Entry {
  const name = typeof entry.name === "string" ? entry.name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 256) : "";
  let avatarUrl: string | undefined;
  if (typeof entry.avatarUrl === "string" && entry.avatarUrl.length <= 2048) {
    try {
      const url = new URL(entry.avatarUrl);
      if (url.protocol === "https:" && !url.username && !url.password) avatarUrl = url.href;
    } catch { /* malformed avatar */ }
  }
  return { id: entry.id, ...(name ? { name } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

/** A directory has no delivery authority. Never create an observed conversation
 * to display it, and never cache the bot's results beyond its worker lifetime. */
export class MessagingChatDirectory {
  readonly #rows = new WeakMap<AbortSignal, { result: Directory; at: number }>();
  readonly #pending = new WeakMap<AbortSignal, Promise<void>>();
  constructor(private readonly store: OperationalStore, private readonly now: () => number) {}

  async refresh(port: ChatDirectoryPort, worker: AbortSignal, force: boolean) {
    if (worker.aborted || !port.listChatDirectory) return;
    const existing = this.#pending.get(worker);
    if (existing) return existing;
    const previous = this.#rows.get(worker);
    if (!force && previous && this.now() - previous.at < 30_000) return;
    const signal = AbortSignal.any([worker, AbortSignal.timeout(10_000)]);
    const read = async () => {
      let result: Directory;
      try {
        const entries = await Promise.race([port.listChatDirectory!(signal), new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        signal.throwIfAborted();
        result = { status: "remote", entries: entries.map(cleanEntry) };
      } catch (error) {
        const permission = error instanceof FeishuTaskPermissionError || error instanceof MessagingTransportError && error.options.providerStatus === 403;
        result = { status: permission ? "permission" : "unavailable", entries: [] };
      }
      if (!worker.aborted) this.#rows.set(worker, { result, at: this.now() });
    };
    const pending = read().finally(() => this.#pending.delete(worker));
    this.#pending.set(worker, pending);
    await pending;
  }

  project(connection: MessagingConnectionRecord, worker: AbortSignal | undefined, known: readonly MessagingChatSettingsRecord[],
    rules: Readonly<Record<string, string>>) {
    const row = worker && !worker.aborted && this.#rows.get(worker);
    const { entries, status } = row && this.now() - row.at < 30_000 ? row.result : local;
    const chats = new Map<string, NamedChat>();
    const candidates = new Map<string, ChatAddress>();
    const id = (kind: ChatAddress["conversationKind"], address: string) => JSON.stringify([kind, address]);
    for (const chat of known) chats.set(id(chat.conversationKind, chat.providerConversationId), chat);
    const add = (kind: ChatAddress["conversationKind"], address: string, entry?: Entry) => {
      const key = id(kind, address);
      let chat = chats.get(key);
      if (!chat) {
        const conversationId = "directory:" + networkHash([connection.id, connection.generation, connection.providerAccountId ?? "",
          connection.ownerProviderUserId ?? "", kind, address]);
        const candidate = { conversationKind: kind, providerConversationId: address };
        candidates.set(conversationId, candidate);
        chat = this.store.getMessagingChatSettings({ id: conversationId, connectionId: connection.id, channelGeneration: connection.generation, ...candidate });
      }
      chats.set(key, entry ? { ...chat, name: entry.name, avatarUrl: entry.avatarUrl } : chat);
    };
    // A personal bot has one owner DM. Do not send or synthesize an inbound
    // message to establish its defaults. The real address wins once known.
    if (!known.some(item => item.conversationKind === "direct")) add("direct", "@dm");
    const discord = connection.channel === "discord";
    const kind = discord ? "channel" : "group";
    for (const entry of entries) {
      if (discord ? !Object.entries(rules).some(([key, mode]) => key.split("/")[1] === entry.id && mode !== "disabled")
        : !/^oc_[A-Za-z0-9_-]{1,253}$/u.test(entry.id)) continue;
      add(kind, entry.id, entry);
    }
    for (const [key, mode] of Object.entries(rules)) {
      if (mode === "disabled") continue;
      const address = discord ? key.split("/")[1] : key;
      if (address && !chats.has(id(kind, address))) add(kind, address);
    }
    for (const saved of this.store.listConfiguredMessagingChats(connection.id)) {
      if (saved.conversationKind !== "direct" && !chats.has(id(saved.conversationKind, saved.providerConversationId))) {
        add(saved.conversationKind, saved.providerConversationId);
      }
    }
    return { status, chats: [...chats.values()], candidates };
  }
}

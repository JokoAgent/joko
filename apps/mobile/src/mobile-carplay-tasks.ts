import type { CarPlayTask } from "@joko/contracts";
import type { CarPlayBinding, CarTaskRow } from "./mobile-carplay-native";
import { MobilePartnerVoiceAccessError, type MobilePartnerVoiceTransport } from "./mobile-partner-voice";

type Reading = {
  id: string;
  requestId: string;
  task: CarPlayTask;
  phase: "processing" | "speaking";
  abort: AbortController;
  deadline?: ReturnType<typeof setTimeout>;
};

/** Session identities stay on the paired transport. Native rows and speech
 * acknowledgements are ephemeral, separately scoped handles. */
export class MobileCarPlayTasks {
  readonly #rows = new Map<string, CarPlayTask>();
  #reading?: Reading;
  #closed = false;
  #online = false;
  #sequence = 0;
  #signature = "";
  constructor(
    private readonly port: MobilePartnerVoiceTransport,
    private readonly native: CarPlayBinding,
    private readonly scope: string,
    private readonly epoch: number,
    private readonly update: (reason?: string) => Promise<void>,
    private readonly interrupted: (task: CarPlayTask) => void,
    private readonly busy: () => boolean,
  ) {}
  get phase() { return this.#reading?.phase; }

  async watch(signal: AbortSignal) {
    if (!this.port.watchCarPlayTasks) return;
    try {
      for await (const tasks of this.port.watchCarPlayTasks(signal)) {
        if (this.#closed || signal.aborted) return;
        this.port.assertCurrent();
        const previous = [...this.#rows];
        this.#rows.clear();
        this.#online = true;
        for (const task of tasks.slice(0, 8)) {
          if (!task.sessionId || task.sessionGeneration < 1n || !task.title || Array.from(task.title).length > 26) continue;
          const same = (item: CarPlayTask) => task.sessionId === item.sessionId && task.sessionGeneration === item.sessionGeneration;
          if ([...this.#rows.values()].some(same)) continue;
          const id = previous.find(([, item]) => same(item))?.[0] ?? this.#newId();
          this.#rows.set(id, task);
          if (task.phoneOnly || task.listenOnly) this.interrupted(task);
        }
        const reading = this.#reading;
        if (reading && !this.#current(reading)) {
          this.stop();
          void this.update(this.#rows.get(reading.id)?.phoneOnly ? "phoneOnly" : "unavailableTask");
        }
        await this.#publish();
      }
    } catch (error) {
      if (this.#closed || signal.aborted) return;
      if (error instanceof MobilePartnerVoiceAccessError) this.#rows.clear();
      try { this.port.assertCurrent(); } catch { this.#rows.clear(); }
    }
    if (!this.#closed && !signal.aborted) {
      this.#online = false;
      if (this.stop()) void this.update("unavailableTask");
      await this.#publish();
    }
  }

  #newId() { return "item-" + this.epoch + "-" + ++this.#sequence; }

  async #publish() {
    const rows = [...this.#rows].map(([id, task]): CarTaskRow => ({
      id, title: task.title,
      status: !this.#online ? "offlineShort" : task.phoneOnly ? "phoneOnly" : task.running ? "running"
        : task.dialogue ? "conversation" : "task",
      ...(task.listenOnly ? { mode: "listenOnly" as const } : {}),
    }));
    const signature = JSON.stringify(rows);
    if (signature === this.#signature) return;
    this.#signature = signature;
    try { await this.native.setRecent(this.scope, rows); }
    catch { this.#signature = ""; }
  }

  task(id: string, read: boolean) {
    const row = this.#rows.get(id);
    return !this.#closed && this.#online && row && !row.phoneOnly && !(read ? row.running : row.listenOnly) ? row : undefined;
  }
  rejection(id: string) { return this.#rows.get(id)?.phoneOnly ? "phoneOnly" : "unavailableTask"; }

  #current(reading: Reading) {
    const row = this.task(reading.id, true);
    return this.#reading === reading && row?.revision === reading.task.revision && !this.busy();
  }

  async read(id: string) {
    if (this.#closed || this.#reading || this.busy()) return;
    const task = this.task(id, true);
    if (!task || !this.port.readCarPlayConclusion) return this.update(this.rejection(id));
    const reading: Reading = { id, requestId: this.#newId(), task, abort: new AbortController(), phase: "processing" };
    this.#reading = reading;
    const fail = (reason: string) => {
      if (this.#reading !== reading) return;
      this.stop();
      void this.update(reason);
    };
    reading.deadline = setTimeout(() => fail("voiceFailed"), 45_000);
    try {
      await this.update();
      if (!this.#current(reading)) return;
      const text = await this.port.readCarPlayConclusion(task, reading.abort.signal);
      if (!this.#current(reading)) return;
      this.port.assertCurrent();
      if (!text.trim() || Array.from(text).length > 50) return fail("noResult");
      reading.phase = "speaking";
      await this.update();
      if (!this.#current(reading)) return;
      this.port.assertCurrent();
      if (!await this.native.speak(this.scope, reading.id, reading.requestId, text)) fail("voiceFailed");
    } catch { fail("unavailableTask"); }
  }

  stop(requestId?: string): boolean {
    const current = this.#reading;
    if (!current || requestId !== undefined && current.requestId !== requestId) return false;
    this.#reading = undefined;
    clearTimeout(current.deadline);
    current.abort.abort();
    if (requestId === undefined) void this.native.stopReading(this.scope, current.id, current.requestId).catch(() => {});
    return true;
  }

  close() {
    this.#closed = true;
    this.stop();
    this.#rows.clear();
    if (this.#signature && this.#signature !== "[]") void this.native.setRecent(this.scope, []).catch(() => {});
  }
}

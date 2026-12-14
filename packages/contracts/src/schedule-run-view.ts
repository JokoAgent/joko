const journalPrefix = "joko.schedule-run-view.v1:";
const maximumViews = 200;

export interface ScheduleRunViewReceipt {
  readonly operationId: string;
  readonly scheduleId: string;
  readonly triggerId: string;
  readonly viewedAt: number;
}

type ViewStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
};
type ViewLock = (key: string, update: () => Promise<void>) => Promise<void>;

export function scheduleRunViewProfilePrefix(profileId: string): string {
  return `${journalPrefix}[${JSON.stringify(profileId)},`;
}

function validScheduleRunView(value: unknown): value is ScheduleRunViewReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).sort().join(",") === "operationId,scheduleId,triggerId,viewedAt"
    && typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && typeof row.scheduleId === "string" && row.scheduleId.length > 0 && row.scheduleId.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(row.scheduleId)
    && typeof row.triggerId === "string" && /^[1-9]\d{0,18}$/u.test(row.triggerId)
    && BigInt(row.triggerId) <= 9_223_372_036_854_775_807n
    && typeof row.viewedAt === "number" && Number.isSafeInteger(row.viewedAt) && row.viewedAt >= 0;
}

export class ScheduleRunViewJournal {
  readonly key: string;

  constructor(private readonly storage: ViewStorage, owner: readonly string[], private readonly lock: ViewLock) {
    this.key = journalPrefix + JSON.stringify(owner);
  }

  async list(): Promise<ScheduleRunViewReceipt[]> {
    const raw = await this.storage.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 300_000) throw new Error("The saved Automation view records are too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumViews || !rows.every(validScheduleRunView)
      || new Set(rows.map(row => row.operationId)).size !== rows.length
      || new Set(rows.map(row => row.triggerId)).size !== rows.length) throw new Error("The saved Automation view records are invalid.");
    return rows;
  }

  async queue(row: ScheduleRunViewReceipt): Promise<void> {
    if (!validScheduleRunView(row)) throw new Error("The original Automation run is invalid.");
    await this.lock(this.key, async () => {
      const rows = await this.list();
      const previous = rows.find(candidate => candidate.triggerId === row.triggerId);
      if (previous?.scheduleId === row.scheduleId) return;
      if (previous || rows.length >= maximumViews || rows.some(candidate => candidate.operationId === row.operationId)) {
        throw new Error("The Automation view cannot be retained.");
      }
      await this.storage.setItem(this.key, JSON.stringify([...rows, row]));
    });
  }

  async remove(row: ScheduleRunViewReceipt): Promise<void> {
    await this.lock(this.key, async () => {
      const rows = await this.list();
      const current = rows.find(candidate => candidate.operationId === row.operationId);
      if (current?.triggerId !== row.triggerId || current.scheduleId !== row.scheduleId || current.viewedAt !== row.viewedAt) return;
      await this.storage.setItem(this.key, JSON.stringify(rows.filter(candidate => candidate !== current)));
    });
  }
}

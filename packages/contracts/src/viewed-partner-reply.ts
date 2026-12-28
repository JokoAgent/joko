export interface ViewedPartnerReply {
  readonly partnerId: string;
  readonly canonicalSessionId: string;
  readonly expectedRuntimeGeneration: string;
  readonly throughCursor: string;
}

const prefix = "joko.viewed-partner-reply.v1:";
const maximumEntries = 200;

export const viewedPartnerReplyProfilePrefix = (profileId: string) => `${prefix}[${JSON.stringify(profileId)},`;

type Driver = { getItem(key: string): string | null | Promise<string | null>; setItem(key: string, value: string): void | Promise<void> };
type Lock = (key: string, action: () => Promise<void>) => Promise<void>;

const id = (value: unknown) => typeof value === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/u.test(value);
const positive = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value)
  && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
const binding = (row: ViewedPartnerReply) => JSON.stringify([row.partnerId, row.canonicalSessionId, row.expectedRuntimeGeneration]);

export function isViewedPartnerReply(value: unknown): value is ViewedPartnerReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<ViewedPartnerReply>;
  return Object.keys(row).sort().join(",") === "canonicalSessionId,expectedRuntimeGeneration,partnerId,throughCursor"
    && id(row.partnerId) && id(row.canonicalSessionId) && positive(row.expectedRuntimeGeneration) && positive(row.throughCursor);
}

export class ViewedPartnerReplyJournal {
  readonly key: string;

  constructor(private readonly driver: Driver, owner: readonly string[], private readonly lock: Lock) {
    this.key = prefix + JSON.stringify(owner);
  }

  async list(): Promise<ViewedPartnerReply[]> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 500_000) throw new Error("The saved Partner read records are too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumEntries || !rows.every(isViewedPartnerReply)
      || new Set(rows.map(binding)).size !== rows.length) throw new Error("The saved Partner read records are invalid.");
    return rows;
  }

  async queue(row: ViewedPartnerReply): Promise<void> {
    if (!isViewedPartnerReply(row)) throw new Error("The original viewed Partner reply is invalid.");
    await this.lock(this.key, async () => {
      const rows = await this.list(), key = binding(row);
      const previous = rows.find(candidate => binding(candidate) === key);
      if (previous && BigInt(previous.throughCursor) >= BigInt(row.throughCursor)) return;
      if (!previous && rows.length === maximumEntries) throw new Error("The Partner read journal is full.");
      await this.driver.setItem(this.key, JSON.stringify([...rows.filter(candidate => candidate !== previous), row]));
    });
  }

  async remove(row: ViewedPartnerReply): Promise<void> {
    await this.lock(this.key, async () => {
      const rows = await this.list(), key = binding(row);
      const current = rows.find(candidate => binding(candidate) === key);
      if (current?.throughCursor !== row.throughCursor) return;
      await this.driver.setItem(this.key, JSON.stringify(rows.filter(candidate => candidate !== current)));
    });
  }
}

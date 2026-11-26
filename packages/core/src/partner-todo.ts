/** Read-only historical Partner Todo ledger types and query helpers. */
export interface TodoSource {
  kind: 'conversation' | 'mail' | 'feishu' | 'github' | 'community' | 'task';
  id: string;
  label: string;
  ref?: string;
  project?: string;
  version?: number;
  observedAt?: string;
}
export interface TodoDeadline {
  kind: 'date' | 'instant';
  date: string;
  timeZone: string;
  at?: string;
  sourceId?: string;
  sourceVersion?: number;
  quote?: string;
  observedAt?: string;
}
export interface TodoNext {
  label: string;
  instruction: string;
  kind: 'advance' | 'view' | 'decide';
}
export interface TodoCompletion {
  summary: string;
  ref?: string;
  at: string;
}
export interface PartnerTodoRecord {
  id: string;
  revision: number;
  key: string;
  origin: 'assigned' | 'discovered';
  title: string;
  progress: string;
  outcome: string;
  value: string;
  next: TodoNext | null;
  sources: TodoSource[];
  associations: Array<{ kind: 'task' | 'pr'; id: string; label: string }>;
  status: 'open' | 'done';
  createdAt: string;
  updatedAt: string;
  sourceDeadline: TodoDeadline | null;
  deadlineOverride?: { value: TodoDeadline | null };
  deadlineCandidate: { value: TodoDeadline; reason: string } | null;
  suggestedDate: string | null;
  decision: { kind: 'deleted' | 'muted' | 'later'; until?: string } | null;
  history: TodoCompletion[];
  action: {
    requestId: string;
    revision: number;
    state: 'received' | 'accepted' | 'failed' | 'unknown';
    error?: string;
  } | null;
}
export interface TodoState {
  version: 1;
  items: PartnerTodoRecord[];
  cursors: Record<string, number>;
  receipts: Record<string, string>;
}
export const emptyTodoState = (): TodoState => ({
  version: 1,
  items: [],
  cursors: {},
  receipts: {},
});
export class TodoError extends Error {
  constructor(
    public code: string,
    message = code,
  ) {
    super(message);
  }
}
const text = (s: unknown, max: number, required = false): string => {
  if (typeof s !== 'string' || (required && !s.trim()) || s.length > max)
    throw new TodoError('INVALID_INPUT');
  return s.trim();
};
export function validateTodoTimestamp(s: unknown): string {
  if (
    typeof s !== 'string' ||
    s.length > 64 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(s) ||
    !Number.isFinite(Date.parse(s))
  )
    throw new TodoError('INVALID_DATE');
  return s;
}
const iso = validateTodoTimestamp;
export function validateTodoDeadline(d: TodoDeadline | null): void {
  if (d === null) return;
  if (
    !d ||
    !['date', 'instant'].includes(d.kind) ||
    typeof d.date !== 'string' ||
    d.date.length !== 10 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(d.date) ||
    !Number.isFinite(Date.parse(d.date)) ||
    new Date(d.date).toISOString().slice(0, 10) !== d.date
  )
    throw new TodoError('INVALID_DATE');
  if (typeof d.timeZone !== 'string' || !d.timeZone.trim() || d.timeZone.length > 100)
    throw new TodoError('INVALID_TIME_ZONE');
  try {
    new Intl.DateTimeFormat('en', { timeZone: d.timeZone }).format();
  } catch {
    throw new TodoError('INVALID_TIME_ZONE');
  }
  if (d.kind === 'instant') {
    iso(d.at);
    if (todoLocalDate(new Date(d.at!), d.timeZone) !== d.date) throw new TodoError('INVALID_DATE');
  } else if (d.at !== undefined) throw new TodoError('INVALID_DATE');
  if (
    d.sourceVersion !== undefined &&
    (!Number.isSafeInteger(d.sourceVersion) || d.sourceVersion < 0)
  )
    throw new TodoError('INVALID_INPUT');
  if (d.observedAt !== undefined) iso(d.observedAt);
  if (d.sourceId !== undefined) text(d.sourceId, 512, true);
  if (d.quote !== undefined) text(d.quote, 2000);
}
export function todoLocalDate(now: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  return ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)!.value).join('-');
}
export function effectiveTodoDeadline(t: PartnerTodoRecord): TodoDeadline | null {
  return t.deadlineOverride ? t.deadlineOverride.value : t.sourceDeadline;
}
/** Date-only items sort at the end of their source-local day, without inventing a stored time. */
export function createTodoDueComparator() {
  const values = new Map<string, number>();
  const value = (t: PartnerTodoRecord) => {
    const d = effectiveTodoDeadline(t);
    if (!d) return Infinity;
    if (d.kind === 'instant') return Date.parse(d.at!);
    const key = d.date + '\0' + d.timeZone;
    const cached = values.get(key);
    if (cached !== undefined) return cached;
    // Locate the next local calendar day, including DST transitions and midnight gaps.
    const target = Number(d.date.replaceAll('-', ''));
    const nominal = Date.parse(d.date + 'T00:00:00Z') + 86_400_000;
    const format = new Intl.DateTimeFormat('en', {
      timeZone: d.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    let lo = nominal - 36 * 3_600_000,
      hi = nominal + 36 * 3_600_000;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2),
        parts = format.formatToParts(new Date(mid));
      const date = Number(
        ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)!.value).join(''),
      );
      if (date > target) hi = mid;
      else lo = mid + 1;
    }
    values.set(key, lo - 1);
    return lo - 1;
  };
  return (a: PartnerTodoRecord, b: PartnerTodoRecord) => {
    const left = value(a),
      right = value(b);
    return left === right ? 0 : left - right;
  };
}
export function todoVisible(t: PartnerTodoRecord, now = new Date()): boolean {
  return (
    !t.decision ||
    (t.decision.kind === 'later' &&
      !!t.decision.until &&
      Date.parse(t.decision.until) <= now.getTime())
  );
}
/** Earliest visibility boundary; independent of pagination, with no reminder or execution side effect. */
export function nextTodoDeferralAt(items: PartnerTodoRecord[], now = new Date()): string | null {
  let next: string | null = null;
  for (const t of items) {
    const until = t.decision?.kind === 'later' ? t.decision.until : undefined;
    if (
      until &&
      Date.parse(until) > now.getTime() &&
      (!next || Date.parse(until) < Date.parse(next))
    )
      next = until;
  }
  return next;
}
export interface TodoListQuery {
  query?: string;
  view?: 'open' | 'done' | 'hidden';
  origin?: 'all' | 'assigned' | 'discovered';
  order?: 'due' | 'created';
  offset?: number;
  limit?: number;
}
export function queryTodoItems(items: PartnerTodoRecord[], q: TodoListQuery = {}, now = new Date()) {
  if (
    !q ||
    typeof q !== 'object' ||
    Array.isArray(q) ||
    (q.query !== undefined && typeof q.query !== 'string') ||
    (q.view !== undefined && !['open', 'done', 'hidden'].includes(q.view)) ||
    (q.origin !== undefined && !['all', 'assigned', 'discovered'].includes(q.origin)) ||
    (q.order !== undefined && !['due', 'created'].includes(q.order))
  )
    throw new TodoError('INVALID_INPUT');
  const search = (q.query ?? '').trim().toLocaleLowerCase();
  if (search.length > 300) throw new TodoError('INVALID_INPUT');
  const compareDue = createTodoDueComparator();
  const filtered = items
    .filter(
      (t) =>
        (q.view === 'done'
          ? t.status === 'done' && todoVisible(t, now)
          : q.view === 'hidden'
            ? !todoVisible(t, now)
            : t.status === 'open' && todoVisible(t, now)) &&
        (!q.origin || q.origin === 'all' || t.origin === q.origin) &&
        (!search ||
          [t.title, t.progress, ...t.sources.map((s) => s.label)]
            .join(' ')
            .toLocaleLowerCase()
            .includes(search)),
    )
    .sort(
      (a, b) =>
        (q.order !== 'created' ? compareDue(a, b) : 0) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
  const requestedOffset = Number.isSafeInteger(q.offset) && q.offset! >= 0 ? q.offset! : 0;
  const limit = Math.min(25, Math.max(1, Number.isSafeInteger(q.limit) ? q.limit! : 25));
  const offset = Math.min(
    requestedOffset,
    Math.max(0, Math.ceil(filtered.length / limit) - 1) * limit,
  );
  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    offset,
    limit,
    nextDeferredAt: nextTodoDeferralAt(items, now),
    completedTotal: items.filter((t) => t.status === 'done' && todoVisible(t, now)).length,
  };
}

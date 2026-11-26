import { describe, expect, it } from 'vitest';
import {
  createTodoDueComparator,
  effectiveTodoDeadline,
  emptyTodoState,
  nextTodoDeferralAt,
  queryTodoItems,
  todoVisible,
  validateTodoDeadline,
  validateTodoTimestamp,
  type PartnerTodoRecord,
} from './partner-todo.js';

const now = new Date('2026-10-10T12:00:00Z');

function record(overrides: Partial<PartnerTodoRecord> & Pick<PartnerTodoRecord, 'id'>): PartnerTodoRecord {
  return {
    revision: 1,
    key: `key:${overrides.id}`,
    origin: 'discovered',
    title: `Todo ${overrides.id}`,
    progress: '',
    outcome: 'Completed outcome',
    value: '',
    next: null,
    sources: [{ kind: 'mail', id: 'm1', label: '反馈邮件' }],
    associations: [],
    status: 'open',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    sourceDeadline: null,
    deadlineCandidate: null,
    suggestedDate: null,
    decision: null,
    history: [],
    action: null,
    ...overrides,
  };
}

describe('Partner read-only todo ledger helpers', () => {
  it('validates ISO timestamps and calendar/instant deadlines across timezones', () => {
    expect(emptyTodoState()).toEqual({ version: 1, items: [], cursors: {}, receipts: {} });
    expect(validateTodoTimestamp('2026-10-10T12:00:00Z')).toBe('2026-10-10T12:00:00Z');
    expect(() => validateTodoTimestamp('not-a-timestamp')).toThrow('INVALID_DATE');
    expect(() => validateTodoDeadline({ kind: 'date', date: '2026-02-30', timeZone: 'UTC' })).toThrow('INVALID_DATE');
    expect(() => validateTodoDeadline({ kind: 'date', date: '2026-10-10', timeZone: 'Invalid/Zone' })).toThrow('INVALID_TIME_ZONE');
    expect(() =>
      validateTodoDeadline({
        kind: 'instant',
        date: '2026-10-10',
        timeZone: 'Asia/Shanghai',
        at: '2026-10-10T18:00:00Z',
      }),
    ).toThrow('INVALID_DATE');
    expect(() =>
      validateTodoDeadline({
        kind: 'instant',
        date: '2026-10-11',
        timeZone: 'Asia/Shanghai',
        at: '2026-10-10T18:00:00Z',
      }),
    ).not.toThrow();
  });

  it('prefers explicit deadlineOverride (including clearing to null) and evaluates deferred visibility', () => {
    const base = record({
      id: 'one',
      sourceDeadline: { kind: 'date', date: '2026-10-10', timeZone: 'Asia/Shanghai' },
    });
    expect(effectiveTodoDeadline(base)).toEqual(base.sourceDeadline);
    expect(effectiveTodoDeadline({ ...base, deadlineOverride: { value: null } })).toBeNull();

    const deferred = record({
      id: 'later',
      decision: { kind: 'later', until: '2026-10-11T00:00:00Z' },
    });
    expect(todoVisible(deferred, now)).toBe(false);
    expect(todoVisible(deferred, new Date('2026-10-11T00:00:00Z'))).toBe(true);
    expect(nextTodoDeferralAt([base, deferred], now)).toBe('2026-10-11T00:00:00Z');
    expect(nextTodoDeferralAt([deferred], new Date('2026-10-11T00:00:00Z'))).toBeNull();
  });

  it('sorts date-only and instant deadlines across DST transitions and filters/paginates queries', () => {
    const items = [
      record({
        id: 'c',
        title: 'No deadline',
        createdAt: '2026-10-09T00:00:00Z',
      }),
      record({
        id: 'b',
        title: 'Spring forward date',
        sourceDeadline: { kind: 'date', date: '2026-03-08', timeZone: 'America/New_York' },
      }),
      record({
        id: 'a',
        title: 'Earlier instant',
        sourceDeadline: {
          kind: 'instant',
          date: '2026-03-08',
          timeZone: 'America/New_York',
          at: '2026-03-09T03:59:59Z',
        },
      }),
      record({
        id: 'done-1',
        status: 'done',
        title: 'Finished report',
      }),
      record({
        id: 'muted-1',
        decision: { kind: 'muted' },
        title: 'Muted item',
      }),
    ];
    const compare = createTodoDueComparator();
    expect([items[0]!, items[1]!, items[2]!].sort(compare).map((x) => x.id)).toEqual(['a', 'b', 'c']);

    const openPage = queryTodoItems(items, { view: 'open', order: 'due', limit: 2, offset: 0 }, now);
    expect(openPage.total).toBe(3);
    expect(openPage.completedTotal).toBe(1);
    expect(openPage.items.map((x) => x.id)).toEqual(['a', 'b']);

    expect(queryTodoItems(items, { view: 'done' }, now).items.map((x) => x.id)).toEqual(['done-1']);
    expect(queryTodoItems(items, { view: 'hidden' }, now).items.map((x) => x.id)).toEqual(['muted-1']);
    expect(queryTodoItems(items, { query: 'spring' }, now).items.map((x) => x.id)).toEqual(['b']);
    expect(() => queryTodoItems(items, { query: 'x'.repeat(301) }, now)).toThrow('INVALID_INPUT');
  });
});

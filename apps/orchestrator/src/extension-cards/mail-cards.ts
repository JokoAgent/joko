import { Buffer } from 'node:buffer';
import {
  EXTENSION_CARD_PENDING_LABEL_ATTR,
  normalizeExtensionCardPendingLabel,
  parseMailCard,
  readMailCard,
  mailCardStatus,
  mailSendRemainingFraction,
  MAIL_CARD_MAX_BYTES,
  type MailCardData,
} from '@joko/contracts';
import type { ExtensionCardService, ExtensionCardPush, ExtensionCardRow } from './service.js';
import {
  cloneMailDraftRecords,
  isValidMailDraftRecordKey,
  MAIL_RECORDS_HARD_MAX_BYTES,
  MAIL_RECORDS_SOFT_MAX_BYTES,
  MAIL_RECORDS_SOFT_MAX_ENTRIES,
  parseLegacyMailDraftRecord,
  parseMailDraftRecord,
  serializeMailDraftRecordDocument,
  type LegacyMailKvStore,
  type MailDraftRecord,
  type MailDraftRecordDocument,
  type MailDraftRecordStore,
  type MailRecordPruneLimits,
} from './mail-record-store.js';

const MAX_MUTATE_UPSERT = 64;
const MAX_MUTATE_REMOVE = 256;

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only the host creates this marker. Plugin HTML cannot retain data-joko-mail. */
export function renderMailCard(mail: MailCardData): string {
  const active = !mail.supersededBy && ['draft', 'syncing', 'error'].includes(mail.state);
  const form = active && mail.addQuoteLabel
    ? mail.fields.map(f => f.name === 'quote' ? { ...f, kind: 'hidden' as const } : f)
    : mail.fields;
  const sending = normalizeExtensionCardPendingLabel(mail.sendingLabel);
  const button = (action: string, label: string, submit = false) =>
    `<button data-joko-action="mail:${action}:${escape(mail.key)}"${submit ? ' data-joko-submit="true"' : ''}` +
    `${sending && (action === 'send' || action === 'now') ? ` ${EXTENSION_CARD_PENDING_LABEL_ATTR}="${escape(sending)}"` : ''} style="position:relative;overflow:hidden;min-height:36px;padding:7px 16px;border:1px solid var(--line);border-radius:var(--radius-sm,2px);font:inherit;cursor:pointer;background:${action === 'cancel' || action === 'delete' ? 'transparent' : action === 'now' ? 'var(--surface)' : 'var(--accent)'};color:${action === 'cancel' || action === 'delete' || action === 'now' ? 'var(--text)' : 'var(--accent-ink)'}">` +
    (action === 'now' ? `<span data-mail-progress="true" aria-hidden="true" style="position:absolute;inset:0;pointer-events:none"><span style="display:block;height:100%;background:var(--text);opacity:0.14;transform-origin:left;transform:scaleX(${1 - mailSendRemainingFraction(mail)})"></span></span>` : '') +
    `<span style="position:relative">${escape(label)}</span></button>`;
  return `<div data-joko-mail="${escape(JSON.stringify(mail))}"></div>` +
    `<div data-joko-form="${escape(JSON.stringify(form))}"${active ? ` data-joko-change="mail:change:${escape(mail.key)}"` : ''}>` +
    form.filter(f => (f.kind !== 'hidden' || f.name === 'body') && f.kind !== 'mail-html' && f.kind !== 'mail-attachments').map(f => `<p style="white-space:pre-wrap"><b>${escape(f.label)}</b><br>${escape(f.value)}</p>`).join('') + '</div>' +
    (active && mail.addQuoteLabel ? `<div style="padding:0 12px"><button data-joko-action="mail:quote:${escape(mail.key)}" data-joko-submit="true" style="min-height:32px;padding:4px 0;font-size:12px;background:transparent;border:0;color:var(--text-soft);font-family:inherit;cursor:pointer">${escape(mail.addQuoteLabel)}</button></div>` : '') +
    '<div style="padding:10px 12px;font-size:12px;line-height:1.5;color:var(--text-soft);overflow-wrap:anywhere">' +
    `<div>${escape(mail.fromLabel)}: ${escape(mail.from)}</div>` +
    (mail.attachments.length && !mail.fields.some(f => f.kind === 'mail-attachments') ? `<div style="margin-top:4px">${mail.attachments.map(escape).join(' · ')}</div>` : '') +
    '<div style="display:flex;align-items:center;gap:12px;justify-content:space-between;margin-top:8px">' +
    `<span data-mail-status>${escape(mailCardStatus(mail))}</span><div style="display:flex;align-items:flex-end;gap:8px;flex-shrink:0;font-size:14px;color:var(--text)">` +
    (active && mail.deleteLabel ? button('delete', mail.deleteLabel) : '') +
    (active ? button('send', mail.sendLabel, true) : '') +
    (!mail.supersededBy && mail.pendingSend ? button('cancel', mail.pendingSend.cancelLabel) + button('now', mail.pendingSend.sendNowLabel) : '') +
    (!mail.supersededBy && !mail.pendingSend && mail.state === 'sending' && mail.cancelLabel ? button('cancel', mail.cancelLabel) : '') +
    (!mail.supersededBy && mail.state === 'sent' && mail.continueLabel ? button('continue', mail.continueLabel) : '') + '</div></div></div>';
}

export class MailCardService {
  // Publication is ordered; autosaves update one call, subsequent reads create a
  // new view. Reuse card persistence, ownership and transport, no parallel DB.
  private pending: Promise<unknown> = Promise.resolve();
  private recordsPending: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: {
    cards: ExtensionCardService;
    read(callId: string): Promise<ExtensionCardRow | null>;
    list(sessionId: string): Promise<ExtensionCardRow[]>;
    persist(row: ExtensionCardRow): Promise<void>;
    broadcast(payload: ExtensionCardPush): void;
    records: MailDraftRecordStore;
    legacyKv: LegacyMailKvStore;
    recordLimits?: Partial<MailRecordPruneLimits>;
    log?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  handle(sender: string, authorityKey: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean }> {
    const task = this.pending.catch(() => {}).then(() => this.publish(sender, authorityKey, payload, current));
    this.pending = task;
    return task;
  }
  handleRecords(
    sender: string,
    payload: unknown,
    current: () => boolean,
  ): Promise<{ ok: boolean; records?: Record<string, MailDraftRecord> }> {
    const task = this.recordsPending.catch(() => {}).then(() => this.runRecords(sender, payload, current));
    this.recordsPending = task;
    return task;
  }
  /** Recovery reads the existing host-owned row, under the same call/owner scope
   * as updates. No mailbox bodies are copied into the plugin's small routing KV. */
  async restore(sender: string, authorityKey: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean; draft?: MailCardData }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-read rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!payload || typeof payload !== 'object') return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (typeof p.callId !== 'string' || p.callId.length > 128) return reject('invalid-call-id');
    await this.pending.catch(() => {});
    const row = await this.deps.read(p.callId);
    const mail = row && readMailCard(row.html);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!row || row.extensionId !== sender || row.authorityKey !== authorityKey || !mail || mail.supersededBy) {
      return reject(!row ? 'missing-card' : row.extensionId !== sender || row.authorityKey !== authorityKey ? 'foreign-card' : !mail ? 'unreadable-card' : 'superseded', { callId: p.callId });
    }
    if (p.sourceCallId !== undefined && (typeof p.sourceCallId !== 'string' ||
        !this.deps.cards.reopenForTool(sender, authorityKey, p.callId, p.sourceCallId, row))) {
      return reject('reopen-failed', { callId: p.callId });
    }
    const info = this.deps.cards.callInfoOf(p.callId);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!info || info.extensionId !== sender || info.authorityKey !== authorityKey || !info.sessionId || info.sessionId !== row.sessionId) {
      return reject('unknown-call', { callId: p.callId });
    }
    if (!['draft', 'syncing', 'error', 'sending'].includes(mail.state)) {
      return reject('terminal-state', { callId: p.callId, state: mail.state });
    }
    return { ok: true, draft: mail };
  }
  private async publish(sender: string, authorityKey: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-update rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!payload || typeof payload !== 'object') return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (typeof p.callId !== 'string' || p.callId.length > 128) return reject('invalid-call-id');
    const previous = await this.deps.read(p.callId);
    const priorMail = previous && readMailCard(previous.html);
    if (priorMail?.supersededBy) return reject('superseded', { callId: p.callId });
    if (previous && (previous.extensionId !== sender || previous.authorityKey !== authorityKey)) return reject('foreign-card', { callId: p.callId });
    if (p.sourceCallId !== undefined) {
      if (typeof p.sourceCallId !== 'string' || !previous || !this.deps.cards.reopenForTool(sender, authorityKey, p.callId, p.sourceCallId, previous)) {
        return reject('reopen-failed', { callId: p.callId });
      }
    }
    const info = this.deps.cards.callInfoOf(p.callId);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!info || info.extensionId !== sender || info.authorityKey !== authorityKey || !info.sessionId) return reject('unknown-call', { callId: p.callId });
    let mail = parseMailCard(p.draft);
    if (!mail && priorMail && p.statusOnly && typeof p.statusOnly === 'object') {
      const status = p.statusOnly as Record<string, unknown>;
      mail = parseMailCard({ ...priorMail, status: status.status, state: status.state,
        continueLabel: status.continueLabel, pendingSend: status.pendingSend, cancelLabel: status.cancelLabel });
    }
    if (!mail) return reject('invalid-mail-card', { callId: p.callId });
    if (mail.supersededBy) return reject('superseded-payload', { callId: p.callId });
    if (priorMail && (priorMail.accountId !== mail.accountId || priorMail.draftId !== mail.draftId)) {
      return reject('identity-mismatch', { callId: p.callId });
    }
    if (priorMail && ['sent', 'deleted'].includes(priorMail.state) && mail.state !== priorMail.state) {
      return reject('terminal-state', { callId: p.callId, priorState: priorMail.state, nextState: mail.state });
    }
    const html = renderMailCard(mail);
    const htmlBytes = Buffer.byteLength(html);
    if (htmlBytes > MAIL_CARD_MAX_BYTES) return reject('html-too-large', { callId: p.callId, bytes: htmlBytes });
    const result = await this.deps.cards.publishHostMail(sender, authorityKey, {
      callId: p.callId, html,
      state: ['syncing', 'sending', 'deleting'].includes(mail.state) ? 'working' : 'done',
    }, () => { if (!current()) throw new Error('Mail provider changed.'); });
    if (!result.accepted) return reject('card-service-rejected', { callId: p.callId, cardReason: result.reason });
    await this.deps.cards.flushWrites();
    if (!priorMail) {
      const rows = await this.deps.list(info.sessionId);
      if (!current()) return reject('stale-owner', { callId: p.callId });
      for (const row of rows) {
        if (!current()) return reject('stale-owner', { callId: p.callId });
        if (row.callId === p.callId || row.extensionId !== sender || row.authorityKey !== authorityKey) continue;
        const old = readMailCard(row.html);
        if (!old || old.accountId !== mail.accountId || old.draftId !== mail.draftId) continue;
        // Snapshot stays intact, but can no longer submit. Always point at newest.
        const oldHtml = renderMailCard({ ...old, supersededBy: p.callId });
        await this.deps.persist({ ...row, html: oldHtml, updatedAt: Date.now() });
        if (current()) this.deps.broadcast({ ...row, html: oldHtml, animatedHtml: null, state: 'done' });
      }
    }
    if (!current()) return reject('stale-owner', { callId: p.callId });
    return { ok: true };
  }
  private recordLimits(): MailRecordPruneLimits {
    return {
      softMaxEntries: this.deps.recordLimits?.softMaxEntries ?? MAIL_RECORDS_SOFT_MAX_ENTRIES,
      softMaxBytes: this.deps.recordLimits?.softMaxBytes ?? MAIL_RECORDS_SOFT_MAX_BYTES,
      hardMaxBytes: this.deps.recordLimits?.hardMaxBytes ?? MAIL_RECORDS_HARD_MAX_BYTES,
    };
  }
  private tryCleanLegacyKv(sender: string): boolean {
    try {
      const latestKv = this.deps.legacyKv.readStrict(sender);
      if (!Object.hasOwn(latestKv, 'mailDraftCards')) return true;
      const nextKv: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(latestKv)) {
        if (key !== 'mailDraftCards') nextKv[key] = value;
      }
      this.deps.legacyKv.write(sender, nextKv);
      return true;
    } catch {
      this.deps.log?.warn('mail-draft-records legacy-kv-cleanup failed', { sender });
      return false;
    }
  }
  private async pruneRecords(
    sender: string,
    doc: MailDraftRecordDocument,
    protectedKey: string | undefined,
    limits: MailRecordPruneLimits,
    current: () => boolean,
  ): Promise<void> {
    const records = doc.records;
    const keys = Object.keys(records);
    let count = keys.length;
    const fits = () =>
      count <= limits.softMaxEntries &&
      Buffer.byteLength(JSON.stringify(doc), 'utf8') <= limits.softMaxBytes;
    if (fits()) return;

    const settled: Array<{ id: string; ts: number }> = [];
    for (const id of keys) {
      const rec = records[id];
      if (!rec || id === protectedKey) continue;
      if (rec.state !== 'sent' && rec.state !== 'deleted') continue;
      if (rec.state === 'sent' && rec.continuePending === true) continue;
      const ts = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      settled.push({ id, ts });
    }
    settled.sort((older, newer) => (older.ts - newer.ts) || (older.id < newer.id ? -1 : older.id > newer.id ? 1 : 0));

    for (const item of settled) {
      if (fits() || !current()) return;
      const rec = records[item.id];
      if (!rec) continue;
      if (rec.state === 'sent' && rec.continuePending === undefined) {
        let card: ExtensionCardRow | null;
        try {
          card = await this.deps.read(rec.callId);
        } catch {
          continue;
        }
        if (!current()) return;
        const mail = card && card.extensionId === sender ? readMailCard(card.html) : null;
        if (mail && !mail.supersededBy && mail.state === 'sent' && mail.continueLabel) {
          rec.continuePending = true;
          continue;
        }
      }
      delete records[item.id];
      count -= 1;
    }
  }
  private async runRecords(
    sender: string,
    payload: unknown,
    current: () => boolean,
  ): Promise<{ ok: boolean; records?: Record<string, MailDraftRecord> }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-records rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!current()) return reject('stale-owner');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (p.op !== 'read' && p.op !== 'mutate') return reject('invalid-op');

    let protectedKey: string | undefined;
    const upsertEntries: Array<[string, MailDraftRecord]> = [];
    const removeKeys: string[] = [];
    if (p.op === 'mutate') {
      if (p.protectedKey !== undefined) {
        if (!isValidMailDraftRecordKey(p.protectedKey)) return reject('invalid-protected-key');
        protectedKey = p.protectedKey;
      }
      if (p.upsert !== undefined) {
        if (!p.upsert || typeof p.upsert !== 'object' || Array.isArray(p.upsert)) return reject('invalid-upsert');
        const rawEntries = Object.entries(p.upsert as Record<string, unknown>);
        if (rawEntries.length > MAX_MUTATE_UPSERT) return reject('too-many-upserts', { count: rawEntries.length });
        for (const [key, value] of rawEntries) {
          if (!isValidMailDraftRecordKey(key)) return reject('invalid-record-key');
          const parsed = parseMailDraftRecord(value);
          if (!parsed) return reject('invalid-record');
          upsertEntries.push([key, parsed]);
        }
      }
      if (p.remove !== undefined) {
        if (!Array.isArray(p.remove)) return reject('invalid-remove');
        if (p.remove.length > MAX_MUTATE_REMOVE) return reject('too-many-removes', { count: p.remove.length });
        for (const item of p.remove) {
          if (!isValidMailDraftRecordKey(item)) return reject('invalid-remove-key');
          removeKeys.push(item);
        }
      }
    }

    let doc: MailDraftRecordDocument | null;
    try {
      doc = this.deps.records.readStrict(sender);
    } catch {
      return reject('store-read-failed');
    }

    let migratedFromKv = doc?.migratedFromKv === true;
    let legacyKvCleaned = doc?.legacyKvCleaned === true;
    const records: Record<string, MailDraftRecord> = doc ? cloneMailDraftRecords(doc.records) : {};

    if (!migratedFromKv) {
      let legacyKvData: Record<string, unknown> | null = null;
      let legacyKvCorrupt = false;
      try {
        legacyKvData = this.deps.legacyKv.readStrict(sender);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          legacyKvData = {};
        } else if (error instanceof SyntaxError) {
          legacyKvCorrupt = true;
          this.deps.log?.warn('mail-draft-records legacy-kv-corrupt', { sender });
        } else {
          return reject('legacy-kv-read-failed');
        }
      }
      const hasLegacyKey = !legacyKvCorrupt && legacyKvData !== null && Object.hasOwn(legacyKvData, 'mailDraftCards');
      if (hasLegacyKey) {
        const rawLegacy = legacyKvData!.mailDraftCards;
        if (rawLegacy && typeof rawLegacy === 'object' && !Array.isArray(rawLegacy)) {
          let skipped = 0;
          for (const [key, value] of Object.entries(rawLegacy as Record<string, unknown>)) {
            if (!isValidMailDraftRecordKey(key) || Object.hasOwn(records, key)) continue;
            const parsed = parseLegacyMailDraftRecord(value);
            if (parsed) records[key] = parsed;
            else skipped += 1;
          }
          if (skipped > 0) {
            this.deps.log?.warn('mail-draft-records legacy-entries-skipped', { sender, skipped });
          }
        }
        migratedFromKv = true;
        legacyKvCleaned = false;
        const limits = this.recordLimits();
        const migratedDoc: MailDraftRecordDocument = {
          version: 1,
          migratedFromKv: true,
          legacyKvCleaned: false,
          records,
        };
        try {
          serializeMailDraftRecordDocument(migratedDoc, limits.hardMaxBytes);
        } catch {
          return reject('store-too-large', { count: Object.keys(records).length });
        }
        if (!current()) return reject('stale-owner');
        try {
          this.deps.records.write(sender, migratedDoc);
        } catch {
          return reject('migration-write-failed');
        }
        if (!current()) return reject('stale-owner');
        legacyKvCleaned = this.tryCleanLegacyKv(sender);
        if (legacyKvCleaned && current()) {
          try {
            this.deps.records.write(sender, {
              version: 1,
              migratedFromKv: true,
              legacyKvCleaned: true,
              records,
            });
          } catch {
            this.deps.log?.warn('mail-draft-records cleanup-flag-write-failed', { sender });
          }
        }
      } else {
        migratedFromKv = true;
        legacyKvCleaned = true;
      }
    } else if (!legacyKvCleaned && p.op === 'mutate') {
      if (!current()) return reject('stale-owner');
      legacyKvCleaned = this.tryCleanLegacyKv(sender);
    }

    if (p.op === 'read') {
      if (!current()) return reject('stale-owner');
      return { ok: true, records: cloneMailDraftRecords(records) };
    }

    for (const id of removeKeys) {
      const prior = records[id];
      if (prior && prior.state !== 'draft') {
        return reject('protected-record-remove', { state: prior.state });
      }
    }
    for (const [key, next] of upsertEntries) {
      const prior = records[key];
      if (prior && (prior.state === 'sent' || prior.state === 'deleted') && next.state !== prior.state) {
        return reject('terminal-state', { priorState: prior.state, nextState: next.state });
      }
    }

    for (const id of removeKeys) {
      delete records[id];
    }
    for (const [key, next] of upsertEntries) {
      records[key] = next;
    }

    const limits = this.recordLimits();
    const nextDoc: MailDraftRecordDocument = {
      version: 1,
      migratedFromKv: true,
      legacyKvCleaned,
      records,
    };
    if (Object.keys(records).length > limits.softMaxEntries ||
        Buffer.byteLength(JSON.stringify(nextDoc), 'utf8') > limits.softMaxBytes) {
      await this.pending.catch(() => {});
      if (!current()) return reject('stale-owner');
      await this.pruneRecords(sender, nextDoc, protectedKey, limits, current);
      if (!current()) return reject('stale-owner');
    }

    try {
      serializeMailDraftRecordDocument(nextDoc, limits.hardMaxBytes);
    } catch {
      return reject('store-too-large', { count: Object.keys(records).length });
    }
    if (!current()) return reject('stale-owner');
    try {
      this.deps.records.write(sender, nextDoc);
    } catch {
      return reject('store-write-failed');
    }
    if (!current()) return reject('stale-owner');
    return { ok: true };
  }
}

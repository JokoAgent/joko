import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { AgentImportError } from './types.js';

export interface ImportedMonitorApproval {
  readonly urlHash: string;
  readonly address: string;
}

export function importedMonitorUrl(value: unknown): URL | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 8_192 || /[\u0000-\u0020\u007f]/u.test(value)) throw invalidMonitorUrl();
  let url: URL;
  try { url = new URL(value); } catch { throw invalidMonitorUrl(); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) throw invalidMonitorUrl();
  return url;
}

export function importedMonitorHash(url: URL): string {
  return createHash('sha256').update(url.href).digest('hex');
}

export function approvedImportedMonitorAddress(url: URL, approval: ImportedMonitorApproval | undefined): string | undefined {
  if (!approval || approval.urlHash !== importedMonitorHash(url) || typeof approval.address !== 'string' || isIP(approval.address) === 0) return undefined;
  const host = hostname(url);
  return isIP(host) === 0 || host === approval.address ? approval.address : undefined;
}

export async function resolveImportedMonitor(url: URL, signal: AbortSignal): Promise<readonly string[]> {
  signal.throwIfAborted();
  const host = hostname(url);
  if (isIP(host) > 0) return [host];
  return new Promise((accept, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); return; }
    void lookup(host, { all: true }).then(answers => accept(answers.map(answer => answer.address)), reject)
      .then(() => signal.removeEventListener('abort', abort));
  });
}

export function readImportedMonitor(url: URL, address: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const host = hostname(url);
  if (isIP(address) === 0 || (isIP(host) > 0 && address !== host)) throw invalidMonitorUrl();
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((accept, reject) => {
    const request = send({ hostname: address, port: url.port || undefined, path: `${url.pathname}${url.search}`,
      headers: { Host: url.host }, ...(url.protocol === 'https:' && isIP(host) === 0 ? { servername: host } : {}),
      method: 'GET', agent: false, signal }, async response => {
      try {
        if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
          throw new AgentImportError('AUTOMATION_DATA_READ_FAILED');
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const part of response) {
          signal.throwIfAborted();
          const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += bytes.byteLength;
          if (total > 2 * 1024 * 1024) throw new AgentImportError('AUTOMATION_OUTPUT_TOO_LARGE');
          chunks.push(bytes);
        }
        accept(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
        response.destroy();
        reject(error instanceof AgentImportError ? error : new AgentImportError('AUTOMATION_DATA_READ_FAILED'));
      }
    });
    request.once('error', () => reject(new AgentImportError('AUTOMATION_DATA_READ_FAILED')));
    request.end();
  });
}

function hostname(url: URL): string { return url.hostname.replace(/^\[|\]$/gu, ''); }
function invalidMonitorUrl(): AgentImportError { return new AgentImportError('SOURCE_AUTOMATION_INVALID'); }

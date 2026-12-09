import type { ImportSourceId, NormalizedMessage, ParseContext, SourceAdapter, SourceSession } from '../types.js';
import { ampAdapter } from './amp.js';
import { antigravityAdapter } from './antigravity.js';
import { claudeAdapter } from './claude.js';
import { clineAdapter } from './cline.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { deepseekAdapter } from './deepseek.js';
import { factoryAdapter } from './factory.js';
import { geminiAdapter } from './gemini.js';
import { gooseAdapter } from './goose.js';
import { kilocodeAdapter } from './kilocode.js';
import { kimiAdapter } from './kimi.js';
import { opencodeAdapter } from './opencode.js';
import { orcaAdapter } from './orca.js';
import { paseoAdapter } from './paseo.js';
import { piAdapter } from './pi.js';
import { qwenAdapter } from './qwen.js';
import { roocodeAdapter } from './roocode.js';
import { t3Adapter } from './t3.js';
import { workbuddyAdapter } from './workbuddy.js';

export {
  ampAdapter,
  antigravityAdapter,
  claudeAdapter,
  clineAdapter,
  codexAdapter,
  copilotAdapter,
  cursorAdapter,
  deepseekAdapter,
  factoryAdapter,
  geminiAdapter,
  gooseAdapter,
  kilocodeAdapter,
  kimiAdapter,
  opencodeAdapter,
  orcaAdapter,
  paseoAdapter,
  piAdapter,
  qwenAdapter,
  roocodeAdapter,
  t3Adapter,
  workbuddyAdapter,
};

export const SOURCE_ADAPTERS: readonly SourceAdapter[] = [
  claudeAdapter,
  codexAdapter,
  piAdapter,
  antigravityAdapter,
  opencodeAdapter,
  geminiAdapter,
  cursorAdapter,
  copilotAdapter,
  clineAdapter,
  roocodeAdapter,
  kilocodeAdapter,
  gooseAdapter,
  ampAdapter,
  qwenAdapter,
  kimiAdapter,
  factoryAdapter,
  workbuddyAdapter,
  deepseekAdapter,
  t3Adapter,
  orcaAdapter,
  paseoAdapter,
] as const;

const ADAPTER_BY_ID = new Map<ImportSourceId, SourceAdapter>(SOURCE_ADAPTERS.map((a) => [a.id, a]));

export function adapterFor(id: ImportSourceId): SourceAdapter | undefined {
  return ADAPTER_BY_ID.get(id);
}

export async function collectParsedSessionMessages(
  session: SourceSession,
  ctx?: ParseContext,
): Promise<NormalizedMessage[]> {
  const adapter = adapterFor(session.source);
  if (!adapter) throw new Error(`Unknown import source: ${session.source}`);
  const out: NormalizedMessage[] = [];
  for await (const msg of adapter.parse(session, ctx)) {
    out.push(msg);
  }
  return out;
}

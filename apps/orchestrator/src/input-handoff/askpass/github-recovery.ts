import type { ExtensionCatalogManager } from '../../extension-catalog.js';
import type { ExtensionOAuthAccounts } from '../../extension-cards/oauth-accounts.js';
import { extensionRuntimeProviderId } from '../../extension-cards/runtime.js';
import type { McpRouter } from '../../mcp-router.js';
import { INPUT_HANDOFF_PREFER_TERMINAL_ENV } from './host.js';

/** Use the existing installation and OAuth projections, with the original task's live tool visibility. */
export function githubAskpassRecovery(options: {
  readonly catalog: Pick<ExtensionCatalogManager, 'snapshot'>;
  readonly accounts: Pick<ExtensionOAuthAccounts, 'get'>;
  readonly router: Pick<McpRouter, 'hasBridgeToolsForSession'>;
  readonly sessionId: string;
  readonly targetId: string;
}): string | undefined {
  const { catalog, accounts, router, sessionId, targetId } = options;
  const connected = [];
  for (const entry of catalog.snapshot().entries) {
    if (!entry.installed || !entry.enabled || entry.owner.kind !== 'resource' || !entry.runtime?.tools.length
      || (entry.setup.state !== 'ready' && entry.setup.state !== 'not_required')
      || !router.hasBridgeToolsForSession(extensionRuntimeProviderId(entry.id), sessionId, targetId)) continue;
    const active = accounts.get(entry.id).slots.some(slot => slot.authorizeOrigin === 'https://github.com' && slot.tokenOrigin === 'https://github.com'
      && slot.clientConfigured && slot.accounts.some(account => account.isDefault && account.status === 'connected' && !account.scopeStale));
    if (!active) continue;
    connected.push(entry.id);
    if (connected.length === 6) break;
  }
  if (!connected.length) return undefined;
  return `GitHub is connected for this task through ${JSON.stringify(connected)}. Inspect the available plugin tools for the requested operation. `
    + `If the operation requires native Git authentication, retry with ${INPUT_HANDOFF_PREFER_TERMINAL_ENV}=1.`;
}

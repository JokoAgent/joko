import { markImportEnvironmentChoices, previewImportRedactions, resolveImportEnvironmentDependencies, resolveImportReferences } from './environmentSelection.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import JSON5 from 'json5';
import { redactEnvironmentValues } from './process.js';
import yaml from 'js-yaml';
import { parse as parseEnv } from 'dotenv';
import { createImportBudget, fingerprint, inside, optionalText, readImportFile, readImportTree, snapshotFingerprintAsync, type ImportReadBudget } from './files.js';
import { discoverImportSkills } from './skills.js';
import { discoverGrokBotSources, inspectGrokBotSource } from './grok-bot.js';
import { indexAutomationDependencies, normalizeAutomation } from './sourceAutomations.js';
import { memoryFileContent } from './memoryFiles.js';
import { sniffImportedMediaMime } from './media.js';
import { AgentImportError, object, string, type ImportItem, type ImportSnapshot, type ImportSource, type ImportedRoutineInput } from './types.js';

export interface SourceReaderDeps {
  assertOwner(): void;
  parseRoutineInput(value: unknown): ImportedRoutineInput;
  home: string;
  env: NodeJS.ProcessEnv;
  readCronDatabase(input: { database: string; storeKey: string; agentId: string; defaultAgent: boolean }): Promise<Record<string, unknown>[]>;
}

async function directories(folder: string): Promise<string[]> {
  try { return (await fs.readdir(folder, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function sourcePath(home: string, value: string, relativeTo: string): string {
  return value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : path.resolve(relativeTo, value);
}

function importFileRoot(file: string, roots: readonly string[]): string {
  const root = roots.find(candidate => inside(candidate, file));
  if (root === undefined) throw new AgentImportError('SOURCE_LINK_OUTSIDE_FOLDER');
  return root;
}

function importAvatarBase64(bytes: Buffer): string | undefined {
  if (bytes.length >= 1_500_000) return undefined;
  const mime = sniffImportedMediaMime(bytes);
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' ? bytes.toString('base64') : undefined;
}

async function config(root: string, file: string, budget = createImportBudget(), ancestors: string[] = [], readText = optionalText, cache?: Map<string, Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (ancestors.includes(file) || ancestors.length > 8) throw new AgentImportError('SOURCE_CONFIG_INCLUDE_CYCLE');
  const key = JSON.stringify([root, file]);
  const cached = cache?.get(key);
  if (cached) return cached;
  const load = async () => {
    const text = await readText(root, file, budget);
    if (text === undefined) return {};
    try {
      const resolve = async (value: unknown): Promise<unknown> => {
        if (Array.isArray(value)) return Promise.all(value.map(resolve));
        if (!value || typeof value !== 'object') return value;
        const record = object(value);
        const includes = record.$include === undefined ? [] : Array.isArray(record.$include) ? record.$include : [record.$include];
        let result: Record<string, unknown> = {};
        for (const include of includes) {
          if (typeof include !== 'string') throw new Error('Invalid include');
          result = mergeConfig(result, await config(root, path.resolve(path.dirname(file), include), budget, [...ancestors, file], readText, cache));
        }
        for (const [key, child] of Object.entries(record)) if (key !== '$include' && !['__proto__', 'constructor', 'prototype'].includes(key)) result = mergeConfig(result, { [key]: await resolve(child) });
        return result;
      };
      return object(await resolve(/\.ya?ml$/i.test(file) ? yaml.load(text) : JSON5.parse(text)));
    }
    catch (error) { if (error instanceof AgentImportError) throw error; throw new AgentImportError('SOURCE_CONFIG_INVALID'); }
  };
  // Cache completed parses only: concurrent include branches must still walk
  // their ancestry to reject cycles rather than await each other's promises.
  const values = await load();
  cache?.set(key, values);
  return values;
}

function mergeConfig(base: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const output = { ...base };
  for (const [key, value] of Object.entries(next)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    output[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeConfig(object(output[key]), object(value)) : value;
  }
  return output;
}

function agentRows(config: Record<string, unknown>): Record<string, unknown>[] {
  const agents = object(config.agents);
  const rows = agents.entries ?? agents.list;
  if (Array.isArray(rows)) return rows.map(object);
  if (rows && typeof rows === 'object') return Object.entries(object(rows)).map(([id, value]) => ({ ...object(value), id }));
  return [{ id: 'main', default: true }];
}

/** Only installed default roots are discovered. Custom locations require a host folder grant. */
export async function discoverImportSources(deps: SourceReaderDeps, reader = createImportSourceReader(deps), includeGrokBot = true): Promise<ImportSource[]> {
  deps.assertOwner();
  const results: ImportSource[] = [];
  const hermesRoot = sourcePath(deps.home, deps.env.HERMES_HOME || path.join(deps.home, '.hermes'), deps.home);
  const roots = [{ root: hermesRoot, id: 'default' }, ...(await directories(path.join(hermesRoot, 'profiles'))).map(id => ({ root: path.join(hermesRoot, 'profiles', id), id }))];
  for (const { root, id } of roots) {
    const configFile = path.join(root, 'config.yaml');
    if (await reader.readText(root, configFile) === undefined) continue;
    const values = await reader.readConfig(root, configFile);
    const terminal = object(values.terminal);
    const workspace = string(terminal.cwd) || string(values.workdir) || root;
    results.push({ kind: 'hermes', agentId: id, name: string(values.name) || id, root, configFile,
      workspace: sourcePath(deps.home, workspace, root) });
  }
  const clawRoot = sourcePath(deps.home, deps.env.OPENCLAW_STATE_DIR || path.join(deps.home, '.openclaw'), deps.home);
  const configFile = sourcePath(deps.home, deps.env.OPENCLAW_CONFIG_PATH || path.join(clawRoot, 'openclaw.json'), clawRoot);
  // An explicitly configured external config is itself a trusted discovery root, not a renderer path.
  if (await reader.readText(path.dirname(configFile), configFile) !== undefined) {
    const values = await reader.readConfig(path.dirname(configFile), configFile);
    const defaults = object(object(values.agents).defaults);
    for (const row of agentRows(values)) {
      const id = string(row.id);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new AgentImportError('SOURCE_AGENT_INVALID');
      results.push({ kind: 'openclaw', agentId: id, name: string(row.name) || string(object(row.identity).name) || id,
        root: clawRoot, configFile,
        workspace: sourcePath(deps.home, deps.env.OPENCLAW_WORKSPACE_DIR || string(row.workspace) || string(defaults.workspace) || path.join(clawRoot, id === 'main' ? 'workspace' : `workspace-${id}`), clawRoot) });
    }
  }
  if (includeGrokBot) results.push(...await discoverGrokBotSources(deps.home, createImportBudget(undefined, deps.assertOwner)));
  deps.assertOwner(); return results;
}

function entryId(prefix: string, name: string): string { return `${prefix}-${fingerprint(name).slice(0, 20)}`; }

async function document(items: ImportItem[], root: string, name: string, role: ImportItem['role'], category: 'personality' | 'memory', budget: ImportReadBudget) {
  try {
    const text = await optionalText(root, path.join(root, name), budget);
    if (text === undefined) return;
    if (!text.trim()) {
      items.push({ view: { id: entryId(category, name), category, name, selected: true }, asset: { name, bytes: Buffer.from(text) } });
      return;
    }
    items.push({ view: { id: entryId(category, name), category, name, selected: true }, text, role });
  } catch (error) {
    items.push({ view: { id: entryId(category, name), category, name, selected: true }, role,
      sourceFile: { root, file: path.join(root, name), kind: 'file' }, captureIssue: error instanceof AgentImportError ? error.code : 'IMPORT_ITEM_FAILED' });
  }
}

async function memoryDocuments(items: ImportItem[], root: string, prefix: string, budget: ImportReadBudget, sharedDocumentRoots: string[]) {
  if (!(await directories(root)).includes(prefix)) return;
  const directory = path.join(root, prefix);
  const failed = (name: string, error: unknown, kind: 'file' | 'directory' | 'unknown') => items.push({ view: { id: entryId('memory', `${prefix}/${name}`), category: 'memory', name: name || prefix, selected: true },
    sourceFile: { root: directory, file: path.join(directory, name), kind, logicalPrefix: prefix, sharedDocumentRoots }, captureIssue: error instanceof AgentImportError ? error.code : 'IMPORT_ITEM_FAILED' });
  let files;
  try { files = await readImportTree(directory, undefined, budget, failed, directory, sharedDocumentRoots); }
  catch (error) { failed('', error, 'directory'); return; }
  for (const file of files) {
    const content = memoryFileContent(file);
    if (content.kind !== 'text') {
      items.push({ view: { id: entryId('memory', `${prefix}/${file.name}`), category: 'memory', name: `${prefix}/${file.name}`, selected: true }, asset: { name: `${prefix}/${file.name}`, bytes: file.bytes } });
      continue;
    }
    items.push({ view: { id: entryId('memory', `${prefix}/${file.name}`), category: 'memory', name: file.name, description: prefix, selected: true },
      text: content.text, role: /(^|\/)USER\.md$/i.test(file.name) ? 'user' : undefined });
  }
}

function scalarEnv(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, string] =>
    /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(entry[0]) && !['__proto__', 'prototype', 'constructor'].includes(entry[0]) && typeof entry[1] === 'string'));
}

type BotChannel = "telegram" | "discord";
interface NativeBot {
  readonly channel: BotChannel;
  readonly account: string;
  readonly token: string;
  readonly owners: readonly string[];
  readonly enabledPath: readonly string[];
  readonly enabled: boolean;
  readonly switchValue: unknown;
  readonly shared: boolean;
  readonly selectedAgent: boolean;
}

function botEntries(value: unknown): unknown[] {
  return Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\s]+/u) : [];
}

function botOwners(channel: BotChannel, entries: readonly unknown[]): string[] {
  const pattern = channel === "telegram" ? /^[1-9]\d{0,19}$/u : /^[1-9]\d{16,19}$/u;
  const prefix = channel === "telegram" ? /^(telegram|tg):/iu : /^(discord|user):/iu;
  const owners = entries.flatMap(entry => {
    const text = typeof entry === "number" && Number.isSafeInteger(entry) ? String(entry) : string(entry);
    const id = text.trim().replace(prefix, "");
    return pattern.test(id) ? [id] : [];
  });
  return [...new Set(owners)].sort();
}

function enabledBotValue(value: unknown): boolean { return value !== false && value !== "false" && value !== "off"; }

function resolvedBotToken(value: unknown, env: Record<string, string>): string {
  const reference = object(value);
  const input = reference.source === "env" && typeof reference.id === "string"
    ? Object.hasOwn(env, reference.id) ? env[reference.id] : undefined
    : resolveImportReferences(value, env, true);
  const token = string(input).trim();
  return token.length <= 512 && !/\s|\p{Cc}|\$\{/u.test(token) ? token : "";
}

async function nativeBots(source: ImportSource, values: Record<string, unknown>, env: Record<string, string>,
  deps: SourceReaderDeps, budget: ImportReadBudget, readText = optionalText): Promise<NativeBot[]> {
  const bots: NativeBot[] = [];
  if (source.kind === "package" || source.kind === "grok-bot") return bots;
  if (source.kind === "openclaw" && object(values.gateway).mode === "remote") return bots;
  for (const channel of ["telegram", "discord"] as const) {
    const variable = channel.toUpperCase();
    if (source.kind === "hermes") {
      const platform = object(object(values.platforms)[channel]);
      const extra = object(platform.extra);
      const token = resolvedBotToken(env[`${variable}_BOT_TOKEN`] ?? platform.token, env);
      if (!token) continue;
      const allowed = botOwners(channel, botEntries(env[`${variable}_ALLOWED_USERS`]));
      const home = channel === "telegram"
        ? botOwners(channel, [env.TELEGRAM_HOME_CHANNEL ?? object(platform.home_channel).chat_id ?? platform.home_channel]) : [];
      const admins = channel === "telegram" ? botOwners(channel, [...botEntries(extra.group_allow_admin_from), ...botEntries(extra.admins)]) : [];
      const owners = home.length && (allowed.includes(home[0]!) || allowed.length === 0)
        ? home : allowed.length ? allowed : admins;
      bots.push({ channel, account: "default", token, owners, enabledPath: ["platforms", channel, "enabled"],
        switchValue: platform.enabled, enabled: enabledBotValue(platform.enabled), shared: false, selectedAgent: true });
      continue;
    }

    const platform = object(object(values.channels)[channel]);
    const accounts = object(platform.accounts);
    const configuredAccounts = Object.keys(accounts);
    const fallbackAccount = string(platform.defaultAccount) || "default";
    const agents = agentRows(values);
    const defaultAgent = string((agents.find(agent => agent.default === true) ?? agents[0])?.id) || "main";
    for (const account of configuredAccounts.length ? configuredAccounts : ["default"]) {
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(account)) continue;
      const own = object(accounts[account]);
      const merged = { ...platform, ...own };
      const bindings = botEntries(values.bindings).map(object).filter(binding => {
        const match = object(binding.match);
        return (binding.type ?? "route") === "route" && string(match.channel).toLowerCase() === channel
          && (match.accountId === "*" || (match.accountId === undefined ? account === fallbackAccount : match.accountId === account));
      });
      const fullAccount = bindings.filter(binding => Object.keys(object(binding.match)).every(key => key === "channel" || key === "accountId"));
      const route = fullAccount.find(binding => object(binding.match).accountId !== "*") ?? fullAccount[0];
      const agent = string(route?.agentId) || defaultAgent;
      const groupRoutes = Object.values(object(merged.groups)).flatMap(group =>
        [object(group).agentId, ...Object.values(object(object(group).topics)).map(topic => object(topic).agentId)]);
      const shared = bindings.some(binding => string(binding.agentId) !== agent) || groupRoutes.some(id => typeof id === "string" && id !== agent);

      let token = channel === "discord" ? resolvedBotToken(merged.token, env) : "";
      if (channel === "telegram") {
        for (const settings of [own, platform]) {
          const tokenFile = string(settings.tokenFile).trim();
          if (tokenFile) {
            const file = sourcePath(deps.home, tokenFile, source.root);
            token = resolvedBotToken(await readText(importFileRoot(file, [source.root]), file, budget), env);
          }
          if (!token) token = resolvedBotToken(settings.botToken, env);
          if (token) break;
        }
      }
      if (!token && account === fallbackAccount) token = resolvedBotToken(env[`${variable}_BOT_TOKEN`], env);
      if (!token) continue;
      const commandOwners = botOwners(channel, botEntries(object(values.commands).ownerAllowFrom)
        .filter(entry => typeof entry === "string" && entry.toLowerCase().startsWith(`${channel}:`)));
      const allowed = channel === "telegram" ? merged.allowFrom
        : [own.allowFrom, object(own.dm).allowFrom, platform.allowFrom, object(platform.dm).allowFrom].find(value => value !== undefined);
      const owners = commandOwners.length ? commandOwners : botOwners(channel, botEntries(allowed));
      const enabledPath = configuredAccounts.length
        ? ["channels", channel, "accounts", account, "enabled"] : ["channels", channel, "enabled"];
      bots.push({ channel, account, token, owners, enabledPath, enabled: enabledBotValue(platform.enabled) && enabledBotValue(own.enabled),
        switchValue: configuredAccounts.length ? own.enabled : platform.enabled, shared, selectedAgent: agent === source.agentId });
    }
  }
  return bots.filter(bot => bot.selectedAgent).map(bot => ({ ...bot,
    shared: bot.shared || bots.some(other => other !== bot && other.channel === bot.channel && other.token === bot.token) }));
}

function botFingerprint(source: ImportSource, bot: NativeBot): string {
  return fingerprint([source.kind, source.agentId, source.configFile, bot.channel, bot.account, bot.token, bot.owners, bot.enabledPath, bot.shared]);
}

function appendNativeBotEntries(source: ImportSource, items: ImportItem[], bots: readonly NativeBot[]): void {
  for (const bot of bots) {
    const name = `${bot.channel === "telegram" ? "Telegram" : "Discord"} · ${bot.account}`;
    const ids = bot.owners.map(owner => entryId(`bot-${bot.channel}`, `${bot.account}:${owner}`));
    const blockingIssue = bot.shared ? "IMPORT_IM_BOT_SHARED_ROUTE"
      : bot.owners.length === 0 || bot.owners.length > 5 ? "IMPORT_IM_BOT_OWNER_MISSING" : undefined;
    if (blockingIssue !== undefined) {
      items.push({ view: { id: entryId(`bot-${bot.channel}`, bot.account), category: "bots", name, selected: false,
        enabled: bot.enabled, issues: [blockingIssue] }, credential: { format: bot.channel, value: { token: bot.token } } });
      continue;
    }
    bot.owners.forEach((owner, index) => {
      const id = ids[index]!;
      items.push({ view: { id, category: "bots", name, description: owner, selected: false, enabled: bot.enabled,
        exclusiveWith: ids.filter(candidate => candidate !== id) }, credential: { format: bot.channel, value: { token: bot.token } },
        bot: { channel: bot.channel, account: bot.account, ownerProviderUserId: owner, sourceFingerprint: botFingerprint(source, bot) } });
    });
  }
}

export async function readImportSourceBot(source: ImportSource, selection: NonNullable<ImportItem["bot"]>, deps: SourceReaderDeps) {
  const budget = createImportBudget(4 * 1024 * 1024, deps.assertOwner);
  const values = await config(path.dirname(source.configFile), source.configFile, budget);
  const dotenv = parseEnv(await optionalText(source.root, path.join(source.root, ".env"), budget) ?? "");
  const env = { ...dotenv, ...scalarEnv(values.env), ...scalarEnv(object(values.env).vars) };
  const bot = (await nativeBots(source, values, env, deps, budget)).find(candidate => candidate.channel === selection.channel && candidate.account === selection.account);
  deps.assertOwner();
  if (!bot || bot.shared || !bot.owners.includes(selection.ownerProviderUserId)
    || botFingerprint(source, bot) !== selection.sourceFingerprint) throw new AgentImportError("IMPORT_IM_BOT_SOURCE_CHANGED");
  return bot;
}

function openClawDiscordRedactions(source: ImportSource, values: Record<string, unknown>, env: Record<string, string>): Record<string, string> {
  if (source.kind !== 'openclaw') return {};
  const discord = object(object(values.channels).discord);
  const configured = [discord.token, ...Object.values(object(discord.accounts)).map(account => object(account).token)];
  const tokens = new Set<string>();
  for (const value of configured) {
    const reference = object(value);
    const raw = typeof value === 'string' ? value.trim()
      : reference.source === 'env' && typeof reference.id === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(reference.id)
        ? `\${${reference.id}}` : '';
    const token = resolveImportReferences(raw, env, true);
    if (typeof token === 'string' && token.trim() && !/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(token)) tokens.add(token.trim());
  }
  return Object.fromEntries([...tokens].map((token, index) => [`openclaw_discord_credential_${index}`, token]));
}

async function connections(items: ImportItem[], source: ImportSource, values: Record<string, unknown>, deps: SourceReaderDeps, budget: ImportReadBudget, readText = optionalText) {
  const dotenv = parseEnv(await readText(source.root, path.join(source.root, '.env'), budget) ?? '');
  const envConfig = object(values.env);
  const env = { ...dotenv, ...scalarEnv(envConfig), ...scalarEnv(envConfig.vars) };
  for (const [name, value] of Object.entries(env)) {
    items.push({ view: { id: entryId('env', name), category: 'connections', name, selected: true }, env: { [name]: value } });
  }
  const servers = object(values.mcp_servers ?? values.mcpServers ?? object(values.mcp).servers);
  for (const [name, raw] of Object.entries(servers)) {
    // References resolve only from source entries, never the host's process environment.
    // Keep placeholders until selection is final. Otherwise deselecting an env item
    // would still copy its expanded secret inside an independently selected MCP.
    const references = new Set<string>();
    JSON.stringify(raw).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => { references.add(key); return ''; });
    const record = object(raw);
    const enabled = record.enabled !== false && record.disabled !== true;
    const command = string(record.command), url = string(record.url);
    if (!command && url && !url.includes('${')) {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new AgentImportError('SOURCE_CONFIG_INVALID'); }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash) {
        throw new AgentImportError('SOURCE_CONFIG_INVALID');
      }
    }
    let cwd: string | undefined;
    if (command) {
      if (record.cwd !== undefined && (typeof record.cwd !== 'string' || !record.cwd.trim() || record.cwd.includes('\0')))
        throw new AgentImportError('SOURCE_CONFIG_INVALID');
      const rawCwd = string(record.cwd) || source.workspace;
      // Do not expand an unselected env value into the private connection. A
      // leading reference may become absolute, so anchor it only after selection.
      cwd = rawCwd.includes('${')
        ? rawCwd.startsWith('~/') ? path.join(deps.home, rawCwd.slice(2)) : rawCwd
        : sourcePath(deps.home, rawCwd, source.workspace);
    }
    items.push({ view: { id: entryId('mcp', name), category: 'connections', name, selected: true, enabled, dependsOn: [...references].map(key => entryId('env', key)) },
      envDependencies: { names: [...references], entries: [] },
      mcp: { name, enabled, ...(command ? { command, args: Array.isArray(record.args) ? record.args.map(string) : [], cwd, transport: 'stdio' as const } : { url, transport: record.transport === 'sse' ? 'sse' as const : 'http' as const }),
        env: scalarEnv(record.env), headers: scalarEnvHeaders(record.headers) } });
  }
  const telegram = object(object(values.channels).telegram);
  const accounts = Object.keys(object(telegram.accounts)).length ? object(telegram.accounts) : { default: telegram };
  for (const [account, raw] of Object.entries(accounts)) {
    const settings = object(raw);
    let token = string(settings.botToken) || (source.kind === 'hermes' && env.TELEGRAM_BOT_TOKEN ? '${TELEGRAM_BOT_TOKEN}' : '');
    const references = [...token.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(match => match[1]!);
    if (!token && typeof settings.tokenFile === 'string') {
      const file = sourcePath(deps.home, settings.tokenFile, source.root);
      token = (await readText(importFileRoot(file, [source.root]), file, budget))?.trim() ?? '';
    }
    if (token) items.push({ view: { id: entryId('telegram', account), name: `Telegram · ${account}`, category: 'connections', selected: true, dependsOn: references.map(key => entryId('env', key)) }, envDependencies: { names: references, entries: [] }, credential: { format: 'telegram', value: { token, account } } });
  }
  appendNativeBotEntries(source, items, await nativeBots(source, values, env, deps, budget, readText));
  // Keep native auth metadata without exposing its contents or inventing a refresh protocol.
  // API keys have a direct environment equivalent; provider OAuth needs its native refresh adapter.
  const authFiles = source.kind === 'hermes' ? ['auth.json'] : [`agents/${source.agentId}/agent/auth-profiles.json`];
  for (const name of authFiles) {
    const raw = await readText(source.root, path.join(source.root, name), budget);
    if (!raw) continue;
    let value: Record<string, unknown>;
    try { value = object(JSON.parse(raw)); } catch { throw new AgentImportError('SOURCE_CREDENTIAL_INVALID'); }
    const profiles = source.kind === 'hermes' ? { ...object(value.providers), ...Object.fromEntries(Object.entries(object(value.credential_pool)).map(([key, records]) => [key, { ...object(object(value.providers)[key]), credential_pool: records }])) } : object(value.profiles);
    for (const [id, record] of Object.entries(profiles)) {
      if (!record || typeof record !== 'object') continue;
      const profile = object(record);
      const provider = string(profile.provider) || id.split(':')[0]!;
      const keyVariables: Record<string, string> = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openrouter: 'OPENROUTER_API_KEY', xai: 'XAI_API_KEY', google: 'GEMINI_API_KEY', deepseek: 'DEEPSEEK_API_KEY' };
      const apiKey = profile.type === 'api_key' || profile.auth_type === 'api_key' ? string(profile.key) || string(profile.api_key) : '';
      const variable = keyVariables[provider];
      items.push({ view: { id: entryId('credential', `${name}:${id}`), category: 'connections', name: `${id} · ${path.basename(name)}`, selected: true,
        ...(apiKey && variable ? {} : { issues: ['NATIVE_AUTH_REFRESH_REQUIRED'] }) }, ...(apiKey && variable ? { env: { [variable]: apiKey } } : {}), credential: { format: 'native-auth', value: { source: source.kind, file: name, profile: id, value: profile } } });
    }
  }
  return env;
}

function scalarEnvHeaders(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function sourceConfiguration(items: ImportItem[], source: ImportSource, values: Record<string, unknown>) {
  const row = source.kind === 'openclaw' ? agentRows(values).find(row => row.id === source.agentId) ?? {} : values;
  const tools = source.kind === 'openclaw' ? { ...(values.tools ? { global: values.tools } : {}), ...(row.tools ? { agent: row.tools } : {}) } : object(values.tools);
  if (Object.keys(tools).length) items.push({ view: { id: entryId('configuration', 'tools'), name: 'tools', category: 'connections', selected: true, issues: ['SOURCE_TOOL_POLICY_NEEDS_MAPPING'] }, credential: { format: 'source-tools', value: tools } });
  const nativeModel = source.kind === 'hermes' ? values.model : row.model ?? object(object(values.agents).defaults).model;
  if (nativeModel) items.push({ view: { id: entryId('configuration', 'model'), name: 'model', category: 'connections', selected: true, issues: ['AUTOMATION_MODEL_NEEDS_MAPPING'] }, credential: { format: 'source-model', value: nativeModel } });
}

/** One discovery request shares a small metadata budget/cache. Never read cron,
 * memory, portraits or skill trees until the user chooses a source for preview. */
export function createImportSourceReader(deps: SourceReaderDeps, budget = createImportBudget(4 * 1024 * 1024, deps.assertOwner)) {
  const texts = new Map<string, Promise<string | undefined>>();
  const configs = new Map<string, Record<string, unknown>>();
  const readText: typeof optionalText = (root, file) => {
    // Include the trust root: a cached read must not bypass a narrower root fence.
    const key = JSON.stringify([root, file]);
    let pending = texts.get(key);
    if (!pending) { pending = optionalText(root, file, budget); texts.set(key, pending); }
    return pending;
  };
  const readConfig = (root: string, file: string) => config(root, file, budget, [], readText, configs);
  const readRedactions = async (source: ImportSource): Promise<Record<string, string>> => {
    if (source.kind === 'grok-bot') return {};
    const values = await readConfig(path.dirname(source.configFile), source.configFile);
    const items: ImportItem[] = [];
    // Skill credential settings live in config; no manifest/resource read is
    // needed to recognize their values, including unselected skills/API keys.
    for (const [slug, raw] of Object.entries(object(object(values.skills).entries))) {
      const settings = object(raw);
      items.push({ view: { id: entryId('skill', slug), category: 'skills', name: slug, selected: false },
        env: scalarEnv(settings.env), ...(typeof settings.apiKey === 'string'
          ? { credential: { format: 'source-tools', value: { apiKey: settings.apiKey } } } : {}) });
    }
    const env = await connections(items, source, values, deps, budget, readText);
    sourceConfiguration(items, source, values);
    return { ...previewImportRedactions(items), ...openClawDiscordRedactions(source, values, env) };
  };
  return { readText: (root: string, file: string) => readText(root, file, budget), readConfig, readRedactions, readName: async (source: ImportSource) => redactEnvironmentValues(source.name, await readRedactions(source)) };
}

/** Snapshot immutable bytes once, then give the client only a safe selection projection. */
export async function inspectImportSource(source: ImportSource, deps: SourceReaderDeps, budget = createImportBudget(undefined, deps.assertOwner)): Promise<ImportSnapshot> {
  deps.assertOwner();
  if (source.kind === 'grok-bot') {
    return inspectGrokBotSource(source, { env: deps.env, budget, assertOwner: deps.assertOwner, parseRoutineInput: deps.parseRoutineInput });
  }
  const values = await config(path.dirname(source.configFile), source.configFile, budget);
  const items: ImportItem[] = [];
  const workspace = source.workspace;
  // A memory-tree symlink cannot grant access to arbitrary account files. Only
  // the source's explicitly configured document vault supplies external roots;
  // do not infer trust from filenames, all PATH-like env values or the host's env.
  const envConfig = object(values.env);
  const sourceEnv = { ...parseEnv(await optionalText(source.root, path.join(source.root, '.env'), budget) ?? ''), ...scalarEnv(envConfig), ...scalarEnv(envConfig.vars) };
  const sharedDocumentRoots: string[] = [];
  if (sourceEnv.OBSIDIAN_VAULT_PATH) {
    try {
      const vault = await fs.realpath(sourcePath(deps.home, sourceEnv.OBSIDIAN_VAULT_PATH, source.root));
      if ((await fs.stat(vault)).isDirectory()) sharedDocumentRoots.push(vault);
    } catch { /* An unavailable vault does not grant a fallback to another root. */ }
  }
  let jobs: Record<string, unknown>[];
  if (source.kind === 'hermes') {
    await document(items, source.root, 'SOUL.md', 'identity', 'personality', budget);
    await document(items, source.root, 'USER.md', 'user', 'memory', budget);
    // Hermes-specific context files take precedence, rather than concatenating conflicting files.
    for (const filename of ['.hermes.md', 'HERMES.md']) {
      const before = items.length;
      await document(items, workspace, filename, 'instructions', 'personality', budget);
      if (items.length !== before) break;
    }
    await memoryDocuments(items, source.root, 'memories', budget, sharedDocumentRoots);
    // Some installations keep their own archive alongside Hermes' built-in memories.
    // Keep distinct paths/IDs; this does not redefine the upstream layout.
    await memoryDocuments(items, source.root, 'memory', budget, sharedDocumentRoots);
    await document(items, source.root, 'MEMORY.md', undefined, 'memory', budget);
    const raw = await optionalText(source.root, path.join(source.root, 'cron', 'jobs.json'), budget);
    let decoded: unknown;
    try { decoded = raw ? JSON.parse(raw) : []; } catch { throw new AgentImportError('SOURCE_AUTOMATIONS_INVALID'); }
    jobs = (Array.isArray(decoded) ? decoded : Array.isArray(object(decoded).jobs) ? object(decoded).jobs as unknown[] : []).map(object);
  } else {
    await document(items, workspace, 'SOUL.md', 'identity', 'personality', budget);
    await document(items, workspace, 'IDENTITY.md', 'identity', 'personality', budget);
    for (const file of ['AGENTS.md', 'TOOLS.md']) await document(items, workspace, file, 'instructions', 'personality', budget);
    await document(items, workspace, 'USER.md', 'user', 'memory', budget);
    await document(items, workspace, 'MEMORY.md', undefined, 'memory', budget);
    await memoryDocuments(items, workspace, 'memory', budget, sharedDocumentRoots);
    for (const file of ['DREAMS.md', 'HEARTBEAT.md']) await document(items, workspace, file, undefined, 'memory', budget);
    const rows = agentRows(values);
    const defaultAgent = (rows.find(row => row.default === true) ?? rows[0])?.id === source.agentId;
    const storeKey = sourcePath(deps.home, string(object(values.cron).store) || path.join(source.root, 'cron', 'jobs.json'), source.root);
    const database = path.join(source.root, 'state', 'openclaw.sqlite');
    const cronRoot = importFileRoot(storeKey, [source.root, workspace]);
    const databaseInfo = await fs.lstat(database).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (databaseInfo !== undefined) {
      if (!databaseInfo.isFile()) throw new AgentImportError('SOURCE_LINK_OUTSIDE_FOLDER');
      const root = await fs.realpath(source.root);
      const nativeDatabase = await fs.realpath(database);
      if (!inside(root, nativeDatabase)) throw new AgentImportError('SOURCE_LINK_OUTSIDE_FOLDER');
      deps.assertOwner();
      jobs = await deps.readCronDatabase({ database: nativeDatabase, storeKey, agentId: source.agentId, defaultAgent });
      budget.reserve(Buffer.byteLength(JSON.stringify(jobs)));
    } else {
      const raw = await optionalText(cronRoot, storeKey, budget);
      let data: Record<string, unknown>;
      try { data = object(raw ? JSON.parse(raw) : {}); } catch { throw new AgentImportError('SOURCE_AUTOMATIONS_INVALID'); }
      jobs = (Array.isArray(data.jobs) ? data.jobs : []).map(object).filter(job => (job.agentId ?? (defaultAgent ? source.agentId : undefined)) === source.agentId);
    }
  }
  items.push(...await discoverImportSkills(source, values, deps.home, deps.env, budget, new Set(jobs.flatMap(job => [string(job.skill), ...(Array.isArray(job.skills) ? job.skills.map(string) : [])]).filter(Boolean))));
  // Credential alternatives must not deselect the skill that owns them.
  for (const item of [...items]) if (item.view.category === 'skills' && item.env && Object.keys(item.env).length) {
    const id = entryId('skill-env', item.view.id);
    items.push({ view: { id, category: 'connections', name: item.view.name, selected: true }, env: item.env });
    item.envDependencies = { names: Object.keys(item.env), entries: [] };
    delete item.env;
  }
  const connectionEnvironment = await connections(items, source, values, deps, budget);
  if (source.kind === 'hermes' && (await directories(source.root)).includes('scripts')) {
    for (const file of await readImportTree(path.join(source.root, 'scripts'), undefined, budget)) items.push({ view: { id: entryId('script', file.name), category: 'connections', name: `scripts/${file.name}`, selected: true }, asset: { name: `scripts/${file.name}`, bytes: file.bytes, executable: file.executable } });
  }
  const row = source.kind === 'openclaw' ? agentRows(values).find(row => row.id === source.agentId) ?? {} : values;
  sourceConfiguration(items, source, values);
  const automationDependencies = indexAutomationDependencies(items);
  const timezone = string(values.timezone) || deps.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const [index, job] of jobs.entries()) {
    items.push(normalizeAutomation(source, job, automationDependencies, timezone, index, deps.parseRoutineInput));
  }
  const identity = items.find(item => item.view.name === 'IDENTITY.md')?.text ?? '';
  const avatar = string(object(row.identity).avatar) || string(row.avatar) || /^\s*[-*]?\s*\*{0,2}Avatar\*{0,2}:\s*(.+)$/im.exec(identity)?.[1]?.trim() || '';
  const inlineAvatar = avatar.length < 2_000_000 ? /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(avatar)?.[1] : undefined;
  let avatarImageBase64: string | undefined;
  if (inlineAvatar) avatarImageBase64 = importAvatarBase64(Buffer.from(inlineAvatar, 'base64'));
  else if (avatar && !/^[a-z][a-z0-9+.-]*:/i.test(avatar) && /\.(png|jpe?g|webp)$/i.test(avatar)) {
    const file = sourcePath(deps.home, avatar, workspace);
    try {
      const bytes = (await readImportFile(importFileRoot(file, [workspace, source.root]), file, budget)).bytes;
      avatarImageBase64 = importAvatarBase64(bytes);
    } catch (error) {
      if (error instanceof AgentImportError && error.code === 'SOURCE_SNAPSHOT_TOO_LARGE') throw error;
      // A stale source portrait falls back to the existing portrait picker.
    }
  }
  markImportEnvironmentChoices(items);
  const resolved = resolveImportEnvironmentDependencies(items, items.filter(item => item.view.selected));
  const discord = openClawDiscordRedactions(source, values, connectionEnvironment);
  deps.assertOwner();
  return { source, items: resolved.map((item, sourceIndex) => ({ ...item, sourceIndex })),
    ...(Object.keys(discord).length === 0 ? {} : { publicationRedactions: { ...previewImportRedactions(resolved), ...discord } }),
    ...(avatarImageBase64 ? { avatarImageBase64 } : {}), fingerprint: await snapshotFingerprintAsync(resolved, deps.assertOwner) };
}

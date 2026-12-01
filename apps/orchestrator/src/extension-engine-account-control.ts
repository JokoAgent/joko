import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { JokoError } from "@joko/core";
import type { BeginPluginEngineLoginInputRequest, ManagePluginEngineAccountRequest, PluginEngineAccountLogin, PluginEngineAccountSelection } from "@joko/contracts";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import { operationBodyHash } from "@joko/store";
import { addedEngineAccountId, type AccountConfig, type EngineLoginFlight, type ExtensionEngineAccountPool } from "./extension-engine-accounts.js";
import { accountStrategy, providerStrategy } from "./extension-engine-account-routing.js";
import { toProtoTimestamp } from "./proto-mapper.js";

const kind = "managePluginEngineAccount";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
interface Receipt { operationId: string; accountId: string; state: "pending" | "succeeded" | "failed" | "cancelled" | "outcome-unknown"; reason: string }
type Owner = Pick<ConnectionRecord, "id" | "authKeyDigest">;
function invalid(message: string): never { throw new ConnectError(message, Code.FailedPrecondition); }

function assertSelection(pool: ExtensionEngineAccountPool, selection: PluginEngineAccountSelection | undefined): asserts selection is PluginEngineAccountSelection {
  pool.assertCurrent();
  if (!selection || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(selection.operationId) || selection.backendId !== pool.options.backendId
    || selection.expectedAuthority !== pool.options.authority || selection.expectedRevision !== pool.settings().revision) {
    invalid("The engine account selection changed.");
  }
  if (selection.providerId !== undefined && selection.providerId !== selection.backendId && !pool.settings().providers.some(provider => provider.id === selection.providerId)) {
    invalid("The engine account provider is unavailable.");
  }
}

function loginMethod(pool: ExtensionEngineAccountPool, providerId: string, login?: PluginEngineAccountLogin) {
  if (!login) invalid("The engine sign-in method is unavailable.");
  const methods = pool.options.declaration.methods;
  const method = login.methodId ? methods?.find(item => item.id === login.methodId) : methods?.[0];
  if (!method) invalid("The engine sign-in method is unavailable.");
  if (login.accountId !== undefined) {
    const account = pool.settings().accounts.find(account => account.id === login.accountId);
    if (!account || (account.providerId ?? pool.options.backendId) !== providerId) invalid("The account belongs to another provider.");
    if (pool.busy(login.accountId)) invalid("The engine account is in use.");
  } else if (pool.settings().accounts.length + [...pool.logins.values()].filter(item => !pool.settings().accounts.some(account => account.id === item.accountId)).length >= 32) {
    invalid("The engine account pool is full.");
  }
  return method;
}

function inputPurpose(selection: PluginEngineAccountSelection, login: PluginEngineAccountLogin) {
  return `plugin-engine-login:${hash(JSON.stringify([selection.backendId, selection.expectedAuthority, selection.expectedRevision.toString(),
    selection.operationId, login.accountId ?? null, login.methodId, selection.providerId ?? selection.backendId]))}`;
}

export function beginEngineAccountInput(pool: ExtensionEngineAccountPool, owner: Owner, request: BeginPluginEngineLoginInputRequest) {
  const { selection, login } = request;
  assertSelection(pool, selection);
  if (!login || loginMethod(pool, selection.providerId ?? selection.backendId, login).kind !== "secret" || pool.options.store.findOperation(selection.operationId)) invalid("The sign-in input is unavailable.");
  const ticket = pool.options.credentials.createUploadTicket({ maximumBytes: 4096, connectionId: owner.id, kind: "api_key",
    servicePurpose: inputPurpose(selection, login) });
  return { ticket: { ticketId: ticket.credentialUploadTicketId, maximumBytes: BigInt(ticket.maximumBytes), expiresAt: toProtoTimestamp(ticket.expiresAt),
    relativeEndpoint: `/v1/credentials/upload/${encodeURIComponent(ticket.credentialUploadTicketId)}` } };
}

export function readEngineAccountReceipt(store: OperationalStore, owner: Owner, backendId: string, operationId: string, providerId?: string): Receipt | undefined {
  const operation = store.findOperation<Receipt>(operationId);
  if (!operation) return undefined;
  if (operation.connectionId !== owner.id || operation.kind !== kind || typeof operation.body !== "object"
    || !operation.body || Reflect.get(operation.body, "backendId") !== backendId) throw new ConnectError("The engine account receipt is unavailable.", Code.NotFound);
  if (providerId !== undefined && (Reflect.get(operation.body, "providerId") ?? backendId) !== providerId) return undefined;
  if (operation.status === "completed" && operation.response) return operation.response;
  const unknown = !!(operation.error && typeof operation.error === "object" && Reflect.get(operation.error, "stateMayHaveChanged"));
  return { operationId, accountId: "", state: operation.status === "started" ? "pending" : unknown ? "outcome-unknown" : "failed", reason: "" };
}

export async function manageEngineAccount(pool: ExtensionEngineAccountPool, owner: Owner, request: ManagePluginEngineAccountRequest,
  onRevoked: (callback: () => void) => () => void): Promise<Receipt> {
  const { action, selection, credentialUploadTicketId } = request;
  if (!selection || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(selection.operationId) || !action.case) invalid("The engine account operation is invalid.");
  const { store, backendId, credentials } = pool.options;
  const operationId = selection.operationId;
  const providerId = selection.providerId ?? backendId;
  const body = { backendId, authority: selection.expectedAuthority, revision: selection.expectedRevision.toString(), action: action.case,
    value: typeof action.value === "string" ? action.value : Object.fromEntries(Object.entries(action.value).filter(([key]) => key !== "$typeName")),
    ...(providerId === backendId ? {} : { providerId }), ...(credentialUploadTicketId ? { ticketDigest: hash(credentialUploadTicketId) } : {}) };
  const bodyHash = operationBodyHash(body);
  const prior = readEngineAccountReceipt(store, owner, backendId, operationId);
  if (prior) {
    if (store.getOperation(operationId).bodyHash !== bodyHash) invalid("The operation ID has different account inputs.");
    return prior;
  }
  assertSelection(pool, selection);
  const current = () => { store.authorizeConnection(owner.id, owner.authKeyDigest); pool.assertCurrent(); };
  const checkRevision = () => assertSelection(pool, selection);
  const login = action.case === "login" ? action.value : undefined;
  const method = login && loginMethod(pool, providerId, login);
  if ((method?.kind === "secret") !== (credentialUploadTicketId !== undefined)) invalid("The engine sign-in input does not match the selected method.");
  const accountId = login ? login.accountId ?? addedEngineAccountId(backendId, owner.id, operationId)
    : action.case === "configure" || action.case === "place" ? action.value.accountId : action.case === "removeAccountId" ? action.value : "";
  const receipt = (state: Receipt["state"], reason = ""): Receipt => ({ operationId, accountId, state, reason });
  const settle = (outcome: Receipt, effect?: () => void): Receipt =>
    store.completeAuthorizedDeferredEffectOperation(owner.id, owner.authKeyDigest, operationId, bodyHash, () => {
      current(); effect?.(); return outcome;
    }).value;
  store.claimAuthorizedDeferredEffectOperation(owner.id, owner.authKeyDigest, { id: operationId, kind, body }, checkRevision);
  try {
    if (login && method) {
      const secret = credentialUploadTicketId && credentials.consumeServiceInput({ credentialUploadTicketId, connectionId: owner.id,
        servicePurpose: inputPurpose(selection, login), kind: "api_key" });
      if (method.kind === "secret" && (!secret?.trim() || Buffer.byteLength(secret) > 4096)) return settle(receipt("failed", "invalid-secret"));
      const flight: EngineLoginFlight = { id: operationId, connectionId: owner.id, providerId, accountId,
        controller: new AbortController(), cancelled: false };
      pool.logins.set(operationId, flight);
      const stop = onRevoked(() => flight.controller.abort());
      const guard = () => { current(); flight.controller.signal.throwIfAborted(); if (flight.cancelled) invalid("Engine sign-in was cancelled."); };
      flight.done = Promise.resolve().then(async () => {
        guard();
        const directory = await pool.directory(accountId, login.accountId === undefined);
        const params = { harnessId: pool.options.harnessId, ...(directory ? { accountDir: directory } : {}) };
        let expectedIdentity: string | undefined;
        if (login.accountId !== undefined) {
          const previous = pool.requireAccount(accountId);
          const known = pool.identities.read(accountId);
          expectedIdentity = known.relogin ?? known.confirmed ?? previous.identity;
          if (expectedIdentity) pool.identities.expectRelogin(accountId, expectedIdentity);
          pool.invalidate(accountId);
          const observed = (await pool.observe(accountId, true, undefined, flight.controller.signal)).status;
          guard();
          if (expectedIdentity && observed?.signedIn && observed.identity && observed.identity.toLowerCase() !== expectedIdentity.toLowerCase()) {
            settle(receipt("failed", "identity-mismatch")); return;
          }
          if (!expectedIdentity && observed?.signedIn && observed.identity) {
            expectedIdentity = observed.identity;
            pool.identities.expectRelogin(accountId, expectedIdentity);
          }
        }
        guard();
        const response = await pool.options.worker.request("accountLogin", { ...params, methodId: method.id, ...(secret ? { secret } : {}) },
          flight.controller.signal, guard, worker => { flight.worker = worker; });
        guard();
        if (!response || typeof response !== "object" || Array.isArray(response) || response["ok"] !== true) {
          const reason = response && typeof response === "object" && !Array.isArray(response) ? response["error"] : undefined;
          settle(receipt(reason === "cancelled" ? "cancelled" : "failed",
            typeof reason === "string" && ["cancelled", "timeout", "busy", "unsupported", "invalid-secret"].includes(reason) ? reason : "login-failed"));
          return;
        }
        pool.invalidate(accountId);
        const status = (await pool.observe(accountId, true, secret, flight.controller.signal)).status;
        guard();
        if (!status || !status.signedIn) { settle(receipt(status ? "failed" : "outcome-unknown", "unconfirmed")); return; }
        if (expectedIdentity && status.identity?.toLowerCase() !== expectedIdentity.toLowerCase()) {
          settle(receipt("failed", "identity-mismatch")); return;
        }
        settle(receipt("succeeded"), () => {
          const layout = pool.settings(), { accounts } = layout;
          providerStrategy(layout, backendId, providerId);
          pool.clearCooling(accountId);
          if (login.accountId === undefined) {
            if (accounts.length >= 32 || accounts.some(account => account.id === accountId)) invalid("The engine account pool changed.");
            pool.save([...accounts, { id: accountId, paused: false, identity: status.identity, providerId: providerId === backendId ? undefined : providerId }]);
          } else {
            if ((pool.requireAccount(accountId).providerId ?? backendId) !== providerId) invalid("The account provider changed during login.");
            pool.save(accounts.map(account => account.id === accountId ? { ...account, identity: status.identity ?? expectedIdentity } : account));
          }
          if (status.identity) pool.identities.confirm(accountId, status.identity);
        });
      }).catch(() => {
        const result = flight.cancelled ? receipt("cancelled") : receipt(flight.worker ? "outcome-unknown" : "failed", "unconfirmed");
        try { settle(result); } catch { store.failEffectOperation(operationId, bodyHash, new Error("The engine sign-in authority changed.")); }
      }).finally(async () => {
        stop(); pool.logins.delete(operationId); pool.invalidate(accountId);
        const status = store.findOperation<Receipt>(operationId)?.response?.state;
        if (login.accountId === undefined && (status === "failed" || status === "cancelled")) {
          await pool.discardUnaddedDirectory(accountId).catch(() => undefined);
        }
      });
      return receipt("pending");
    }

    if (action.case === "cancelLoginId") {
      const flight = pool.logins.get(action.value);
      if (!flight || flight.connectionId !== owner.id || selection.providerId !== undefined && flight.providerId !== selection.providerId) {
        return settle(receipt("failed", "login-unavailable"));
      }
      if (flight.worker) {
        const directory = await pool.directory(flight.accountId);
        const confirmed = await pool.options.worker.request("accountLoginCancel", {
          harnessId: pool.options.harnessId, ...(directory ? { accountDir: directory } : {})
        }, AbortSignal.timeout(26_000), () => {
          current(); if (pool.logins.get(action.value) !== flight) invalid("The login is no longer pending.");
        }, undefined, flight.worker);
        if (!confirmed || typeof confirmed !== "object" || Array.isArray(confirmed) || confirmed["ok"] !== true) return settle(receipt("outcome-unknown"));
      }
      flight.cancelled = true; flight.controller.abort();
      await flight.done;
      return settle(receipt(store.findOperation<Receipt>(flight.id)?.response?.state === "cancelled" ? "succeeded" : "outcome-unknown"));
    }

    if (!pool.options.declaration.methods?.length) return settle(receipt("failed", "unsupported"));
    return settle(receipt("succeeded"), () => {
      checkRevision();
      const layout = pool.settings(), { accounts, providers } = layout;
      const selected = accounts.filter(account => (account.providerId ?? backendId) === providerId);
      if (accountId && !selected.some(account => account.id === accountId)) invalid("The account belongs to another provider.");
      if (action.case === "reorder") {
        const ids = action.value.ids;
        const byId = new Map(selected.map(account => [account.id, account]));
        const moving = new Set(ids);
        if (moving.size !== ids.length || !ids.every(id => byId.has(id))) invalid("The account order changed.");
        let next = 0;
        pool.save(accounts.map(account => moving.has(account.id) ? byId.get(ids[next++]!)! : account));
      } else if (action.case === "removeAccountId") {
        pool.requireAccount(accountId);
        if (pool.busy(accountId)) invalid("The engine account is in use.");
        const remaining = accounts.filter(account => account.id !== accountId);
        const activeProviders = new Set(remaining.map(account => account.providerId).filter((id): id is string => id !== undefined));
        pool.save(remaining, { ...layout, providers: providers.filter(provider => activeProviders.has(provider.id)) });
        pool.invalidate(accountId); pool.clearCooling(accountId); pool.identities.remove(accountId);
      } else if (action.case === "configure") {
        const account = pool.requireAccount(accountId);
        const next: AccountConfig = { ...account, paused: action.value.paused, limit: action.value.concurrencyLimit, weight: action.value.weight ?? account.weight };
        if (next.limit !== undefined && (!Number.isInteger(next.limit) || next.limit < 1 || next.limit > 16)) invalid("The account concurrency limit is invalid.");
        pool.save(accounts.map(item => item.id === accountId ? next : item));
      } else if (action.case === "strategy") {
        const strategy = accountStrategy.parse(action.value);
        pool.save(accounts, providerId === backendId ? { ...layout, strategy } : { ...layout,
          providers: providers.map(provider => provider.id === providerId ? { ...provider, strategy } : provider) });
      } else if (action.case === "place") {
        const target = action.value.targetProviderId;
        if (target !== undefined) providerStrategy(layout, backendId, target);
        if (pool.logins.size && [...pool.logins.values()].some(login => login.accountId === accountId)) invalid("The account is signing in.");
        const destination = target ?? `${backendId}-${hash(JSON.stringify([owner.id, operationId])).slice(0, 8)}`;
        if (target === undefined && (providers.some(provider => provider.id === destination) || providers.length >= 32)) invalid("The engine provider pool is full.");
        const nextAccounts = accounts.map(account => account.id === accountId ? { ...account, providerId: destination === backendId ? undefined : destination } : account);
        const activeProviders = new Set(nextAccounts.map(account => account.providerId).filter((id): id is string => id !== undefined));
        const nextProviders = (target === undefined ? [...providers, { id: destination, strategy: "expiring" as const }] : providers)
          .filter(provider => activeProviders.has(provider.id));
        pool.save(nextAccounts, { ...layout, providers: nextProviders });
      } else if (action.case === "mergeIntoProviderId") {
        const destination = action.value;
        if (providerId === backendId || providerId === destination) invalid("Select two different engine providers.");
        providerStrategy(layout, backendId, destination);
        const nextAccounts = accounts.map(account => account.providerId === providerId ? { ...account, providerId: destination === backendId ? undefined : destination } : account);
        pool.save(nextAccounts, { ...layout, providers: providers.filter(provider => provider.id !== providerId) });
      } else if (action.case === "removeProviderId") {
        if (providerId === backendId || action.value !== providerId || selected.some(account => pool.busy(account.id))) invalid("The engine provider cannot be removed.");
        pool.save(accounts.filter(account => account.providerId !== providerId), { ...layout, providers: providers.filter(provider => provider.id !== providerId) });
        for (const account of selected) { pool.clearCooling(account.id); pool.invalidate(account.id); }
      } else invalid("Invalid engine account action.");
    });
  } catch (error) {
    store.failEffectOperation(operationId, bodyHash, new JokoError({ code: "PLUGIN_ENGINE_ACCOUNT_REFUSED", phase: "effect",
      retryable: false, stateMayHaveChanged: action.case === "cancelLoginId",
      message: "The engine account operation could not complete.", recovery: "Read the original operation and current account state." }));
    throw error instanceof ConnectError ? error : new ConnectError("The engine account operation could not complete.", Code.FailedPrecondition);
  }
}

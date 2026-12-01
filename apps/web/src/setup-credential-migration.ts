import { Code, ConnectError } from "@connectrpc/connect";
import {
  SetupCredentialTransferKind, setupPluginCredentialId, type SetupBuiltinCredential, type SetupBuiltinCredentialTransferReview, type SetupCredentialImportReceipt,
  type SetupPluginCredential, type SetupPluginCredentialTransferReview
} from "@joko/contracts";
import { randomUuid, sha256HexSync } from "./web-crypto.js";

export type SetupCredentialProgress<T> = { readonly state: "applied" } | { readonly state: "review"; readonly review: T };

export interface SetupCredentialReviews<T> {
  list(signal: AbortSignal): Promise<readonly T[] | undefined>;
  decide(id: string, approve: boolean, signal: AbortSignal): Promise<T | undefined>;
}

export interface SetupCredentialImportReceipts {
  readonly mcp: readonly SetupCredentialImportReceipt[];
  readonly providers: readonly SetupCredentialImportReceipt[];
  readonly builtin: readonly SetupCredentialImportReceipt[];
  readonly plugin: readonly SetupCredentialImportReceipt[];
  readonly pending: readonly PendingSetupCredentialImport[];
}

export interface SetupCredentialImportList {
  readonly received: readonly SetupCredentialImportReceipt[];
  readonly pending: readonly SetupCredentialImportReceipt[];
}

export interface PendingSetupCredentialImport {
  readonly kind: SetupCredentialTransferKind;
  readonly receipt: SetupCredentialImportReceipt;
}

export async function setupCredentialReceipts(
  signal: AbortSignal, assertCurrent: () => void,
  mcp: () => Promise<SetupCredentialImportList> | undefined,
  providers: () => Promise<SetupCredentialImportList> | undefined,
  builtin: () => Promise<SetupCredentialImportList> | undefined,
  plugin: () => Promise<SetupCredentialImportList> | undefined
): Promise<SetupCredentialImportReceipts> {
  const check = () => { assertCurrent(); signal.throwIfAborted(); };
  const read = async (kind: SetupCredentialTransferKind, load: typeof mcp) => {
    let rows: SetupCredentialImportList | undefined;
    try { rows = await load(); }
    catch (error) {
      if (ConnectError.from(error).code !== Code.Unimplemented) throw error;
    }
    return { received: rows?.received ?? [], pending: rows?.pending?.map(receipt => ({ kind, receipt })) ?? [] };
  };
  check();
  const Kind = SetupCredentialTransferKind;
  const [mcpRows, providerRows, builtinRows, pluginRows] = await Promise.all([
    read(Kind.MCP, mcp), read(Kind.PROVIDER, providers), read(Kind.BUILTIN, builtin), read(Kind.PLUGIN, plugin)
  ]);
  check();
  return { mcp: mcpRows.received, providers: providerRows.received, builtin: builtinRows.received, plugin: pluginRows.received,
    pending: [...mcpRows.pending, ...providerRows.pending, ...builtinRows.pending, ...pluginRows.pending] };
}

export type SetupBuiltinCredentialProgress = SetupCredentialProgress<SetupBuiltinCredentialTransferReview>;
export type SetupBuiltinCredentialReviews = SetupCredentialReviews<SetupBuiltinCredentialTransferReview>;
export type SetupPluginCredentialProgress = SetupCredentialProgress<SetupPluginCredentialTransferReview>;
export type SetupPluginCredentialReviews = SetupCredentialReviews<SetupPluginCredentialTransferReview>;
export type SetupBuiltinCredentialItem = SetupCredentialItem<SetupBuiltinCredential, SetupBuiltinCredentialTransferReview>;
export type SetupPluginCredentialItem = SetupCredentialItem<SetupPluginCredential, SetupPluginCredentialTransferReview>;

interface SetupCredentialItem<Credential, Review> {
  readonly credential: Credential;
  readonly status: "saved" | "unavailable" | "ready";
  transfer?(signal: AbortSignal): Promise<SetupCredentialProgress<Review>>;
}

type CredentialHint = { readonly saved: boolean; readonly credentialTransferRevision?: { readonly value: bigint } };
type Transfer<Credential, Review> = (credential: Credential, transferId: string, signal: AbortSignal) => Promise<SetupCredentialProgress<Review>>;

export function setupBuiltinCredentialItems(
  from: readonly SetupBuiltinCredential[], to: readonly SetupBuiltinCredential[], transfer: Transfer<SetupBuiltinCredential, SetupBuiltinCredentialTransferReview>
): readonly SetupBuiltinCredentialItem[] {
  return credentialItems(from, to, row => row.kind + ":" + row.backendId, transfer);
}

export function setupPluginCredentialItems(
  from: readonly SetupPluginCredential[], to: readonly SetupPluginCredential[], transfer: Transfer<SetupPluginCredential, SetupPluginCredentialTransferReview>
): readonly SetupPluginCredentialItem[] {
  return credentialItems(from, to, row => setupPluginCredentialId(row), transfer);
}

function credentialItems<Credential extends CredentialHint, Review>(
  from: readonly Credential[], to: readonly Credential[], identity: (credential: Credential) => string, transfer: Transfer<Credential, Review>
): readonly SetupCredentialItem<Credential, Review>[] {
  return from.flatMap<SetupCredentialItem<Credential, Review>>(credential => {
    if (!credential.saved || !credential.credentialTransferRevision || credential.credentialTransferRevision.value <= 0n) return [];
    const key = identity(credential), local = to.find(row => identity(row) === key);
    if (!local || local.saved) return [{ credential, status: local ? "saved" : "unavailable" }];
    const id = randomUuid();
    return [{ credential, status: "ready", transfer: signal => transfer(credential, id, signal) }];
  });
}

interface CredentialOffer<Credential> {
  readonly credential?: Credential;
  readonly sourceServerId: string;
  readonly destinationServerId: string;
  readonly transferId: string;
}
interface CredentialReview<Credential> {
  readonly credential?: Credential;
  readonly transferId: string;
  readonly confirmationCode: string;
  readonly state: number;
}

export async function exchangeSetupCredential<Credential, Offer extends CredentialOffer<Credential>, Review extends CredentialReview<Credential>, Sealed>(
  credential: Credential, sourceServerId: string, destinationServerId: string, itemId: string, assertCurrent: () => void,
  endpoint: {
    prepare(): Promise<{ offer?: Offer; applied: boolean }>;
    request(offer: Offer): Promise<{ review?: Review; sealed?: Sealed }>;
    apply(id: string, sealed: Sealed): Promise<{ transferId: string; itemId: string }>;
    equal(a: Credential, b: Credential): boolean;
    encode(offer: Offer): Uint8Array;
    approved: number;
  }
): Promise<SetupCredentialProgress<Review>> {
  assertCurrent();
  const { offer, applied } = await endpoint.prepare();
  assertCurrent();
  if (!offer?.credential || offer.sourceServerId !== sourceServerId || offer.destinationServerId !== destinationServerId
    || !endpoint.equal(offer.credential, credential)) throw new Error("The receiving credential review changed.");
  if (applied) return { state: "applied" };
  const { review, sealed } = await endpoint.request(offer);
  assertCurrent();
  const code = sha256HexSync(endpoint.encode(offer)).slice(0, 8).toUpperCase();
  if (!review?.credential || review.transferId !== offer.transferId || review.confirmationCode !== code
    || !endpoint.equal(review.credential, credential)) throw new Error("The source returned a different credential review.");
  if (!sealed || review.state !== endpoint.approved) return { state: "review", review };
  const receipt = await endpoint.apply(offer.transferId, sealed);
  assertCurrent();
  if (receipt.transferId !== offer.transferId || receipt.itemId !== itemId) throw new Error("The receiving node returned a different credential transfer receipt.");
  return { state: "applied" };
}

export function setupCredentialReviews<T>(assertCurrent: () => void, api: SetupCredentialReviews<T>): SetupCredentialReviews<T> {
  const check = (signal: AbortSignal) => { assertCurrent(); signal.throwIfAborted(); };
  return {
    async list(signal) {
      check(signal);
      try {
        const rows = await api.list(signal);
        check(signal);
        return rows;
      } catch (error) {
        check(signal);
        if (ConnectError.from(error).code !== Code.Unimplemented) throw error;
        return undefined;
      }
    },
    async decide(id, approve, signal) {
      check(signal);
      const review = await api.decide(id, approve, signal);
      check(signal);
      return review;
    }
  };
}

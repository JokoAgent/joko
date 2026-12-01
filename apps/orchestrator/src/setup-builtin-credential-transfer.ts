import { validateHeaderValue } from "node:http";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { operationBodyHash } from "@joko/store";
import { z } from "zod";
import { resolveDeclaredProviderCredentialSurface } from "./provider-credential-surface.js";
import {
  SetupCredentialExchange, setupCredentialRevision, type SetupCredentialExchangeHost,
  type SetupCredentialReview, type SetupCredentialTransferActor
} from "./setup-credential-exchange.js";

const Kind = contract.SetupBuiltinCredentialKind;
const OFFER = contract.SetupBuiltinCredentialOfferSchema, SEALED = contract.SetupBuiltinCredentialCiphertextSchema;
const surfaces = [
  { kind: Kind.GEMINI_IMAGE, adapterKind: "pi", providerId: "gemini", executionApi: "gemini-images" },
  { kind: Kind.OPENAI_IMAGE, adapterKind: "codex", providerId: "openai", executionApi: "openai-images" }
] as const;
const backendIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const sealedPayload = z.strictObject({
  value: z.string().min(1).max(16 * 1024),
  expiresAt: z.number().int().positive().optional()
});

type Host = SetupCredentialExchangeHost;
type Secret = z.infer<typeof sealedPayload>;

function resolveSurface(host: Pick<Host, "store" | "credentials">, kind: contract.SetupBuiltinCredentialKind, backendId: string) {
  const declaration = surfaces.find(item => item.kind === kind);
  if (!declaration) return undefined;
  const surface = resolveDeclaredProviderCredentialSurface(host.store, host.credentials, { backendId, providerId: declaration.providerId,
    surfaceId: "image-generation" });
  if (surface?.backend.adapterKind !== declaration.adapterKind || surface.surface.executionApi !== declaration.executionApi
    || surface.surface.kind !== "api_key" || surface.surface.capability !== "image_generation") return undefined;
  const credential = host.credentials.find(surface.credentialReferenceId);
  const witness = credential?.configured === true && credential.providerId === declaration.providerId && credential.kind === "api_key"
    ? operationBodyHash({ backendId, surface: surface.surface, credentialGeneration: credential.generation }) : undefined;
  return { ...surface, credential, witness, kind, displayName: surface.provider.displayName + " image generation" };
}

function publicSurface(row: NonNullable<ReturnType<typeof resolveSurface>>) {
  return create(contract.SetupBuiltinCredentialSchema, { kind: row.kind, backendId: row.backend.id, displayName: row.displayName,
    saved: row.credential !== undefined, credentialTransferRevision: row.witness === undefined ? undefined : { value: setupCredentialRevision(row.witness) } });
}

export function setupBuiltinCredentialHints(host: Pick<Host, "store" | "credentials">) {
  return host.store.listBackends().flatMap(({ descriptor }) => {
    const declaration = surfaces.find(row => row.adapterKind === descriptor.adapterKind);
    if (!declaration) return [];
    const row = resolveSurface(host, declaration.kind, descriptor.id);
    return row && backendIdPattern.test(row.backend.id) && row.displayName.length <= 256
      && [row.backend.id, row.displayName].every(value => host.credentials.redactText(value) === value) ? [publicSurface(row)] : [];
  }).slice(0, 32);
}

function reviewedCredential(value?: contract.SetupBuiltinCredential): contract.SetupBuiltinCredential {
  if (!value || !value.saved || !value.credentialTransferRevision || value.credentialTransferRevision.value <= 0n
    || !surfaces.some(row => row.kind === value.kind) || !backendIdPattern.test(value.backendId)
    || !value.displayName.trim() || value.displayName.length > 256 || /[\0-\x1f\x7f]/u.test(value.displayName)) {
    throw new ConnectError("Choose a reviewed built-in image credential.", Code.InvalidArgument);
  }
  return value;
}

function review(row: SetupCredentialReview<contract.SetupBuiltinCredential>) {
  const { subject, ...summary } = row;
  return create(contract.SetupBuiltinCredentialTransferReviewSchema, { ...summary, credential: subject });
}

export class SetupBuiltinCredentialTransferOwner {
  readonly #exchange: SetupCredentialExchange<contract.SetupBuiltinCredential, contract.SetupBuiltinCredentialOffer, Secret>;

  constructor(host: Host & { refresh(): Promise<void> }) {
    function receivingSlot(subject: contract.SetupBuiltinCredential, importDigest?: string) {
      const current = resolveSurface(host, subject.kind, subject.backendId);
      if (!current) throw new ConnectError("The receiving image credential surface is unavailable.", Code.FailedPrecondition);
      if (current.credential && (importDigest === undefined || !host.credentials.ownsSetupTransferWrite(current.credentialReferenceId, importDigest))) {
        throw new ConnectError("The receiving image credential is already configured.", Code.AlreadyExists);
      }
      return current;
    }
    this.#exchange = new SetupCredentialExchange(host, {
      purpose: "setup-builtin-credentials",
      sourceScope: "setup-builtin-credential-exports",
      destinationScope: "setup-builtin-credential-imports",
      createOffer: (fields, credential) => create(OFFER, { ...fields, credential }),
      subject: offer => offer.credential,
      validateSubject: reviewedCredential,
      sameSubject: (a, b) => equals(contract.SetupBuiltinCredentialSchema, a, b),
      subjectId: credential => String(credential.kind),
      subjectName: credential => credential.displayName,
      encodeOffer: offer => toBinary(OFFER, offer, { writeUnknownFields: false }),
      decodeOffer: bytes => fromBinary(OFFER, bytes),
      encodeSealed: value => toBinary(SEALED, create(SEALED, value), { writeUnknownFields: false }),
      decodeSealed: bytes => fromBinary(SEALED, bytes),
      sourceAuthority(requested, witness) {
        const actual = resolveSurface(host, requested.kind, requested.backendId);
        if (!actual?.witness || !equals(contract.SetupBuiltinCredentialSchema, publicSurface(actual), requested)
          || witness !== undefined && actual.witness !== witness) {
          throw new ConnectError("The reviewed source image credential changed.", Code.FailedPrecondition);
        }
        const { credentialReferenceId, credential, witness: currentWitness } = actual;
        return { witness: currentWitness, read: () => {
          const value = host.credentials.resolve(credentialReferenceId);
          if (!value || Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error("The image credential is outside the transfer limit.");
          validateHeaderValue("Authorization", value);
          return { value, expiresAt: credential?.expiresAt };
        } };
      },
      assertDestinationAvailable(credential, importDigest) {
        const { backend, surface, credentialReferenceId } = receivingSlot(credential, importDigest);
        return operationBodyHash({ backendId: backend.id, adapterKind: backend.adapterKind, surface, credentialReferenceId });
      },
      parse(data, _credential, now) {
        const payload = sealedPayload.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
        if (Buffer.byteLength(payload.value, "utf8") > 16 * 1024 || payload.expiresAt !== undefined && payload.expiresAt <= now) {
          throw new Error("The sealed image credential is unavailable.");
        }
        validateHeaderValue("Authorization", payload.value);
        return { payload, secrets: [] };
      },
      async install(subject, secret, _references, control) {
        const { credentialReferenceId, provider, displayName } = receivingSlot(subject, control.importDigest);
        const assertCurrent = () => {
          control.assertCurrent();
          if (secret.expiresAt !== undefined && secret.expiresAt <= (host.now?.() ?? Date.now())) {
            throw new ConnectError("The original image credential expired.", Code.FailedPrecondition);
          }
          if (receivingSlot(subject, control.importDigest).credentialReferenceId !== credentialReferenceId) {
            throw new ConnectError("The receiving image credential surface changed.", Code.FailedPrecondition);
          }
        };
        if (!await host.credentials.compareAndSetManagedSecret({ credentialReferenceId, kind: "api_key", providerId: provider.providerId,
          displayName, secret: secret.value, expiresAt: secret.expiresAt, expectedSecret: undefined,
          setupTransfer: { digest: control.importDigest, assertCurrent } })) {
          throw new ConnectError("The receiving image credential is already configured.", Code.AlreadyExists);
        }
        assertCurrent();
        control.commitCatalog(() => undefined);
        await host.refresh();
      }
    });
  }

  initialize() { return this.#exchange.initialize(); }

  prepare(actor: SetupCredentialTransferActor, request: contract.PrepareSetupBuiltinCredentialTransferRequest) {
    return this.#exchange.prepare(actor, request.transferId, request.sourceServerId, request.credential);
  }

  request(actor: SetupCredentialTransferActor, offer?: contract.SetupBuiltinCredentialOffer) {
    const reply = this.#exchange.request(actor, offer);
    return { review: review(reply.review), sealed: reply.sealed && create(SEALED, reply.sealed) };
  }

  list(actor: SetupCredentialTransferActor) {
    return { reviews: this.#exchange.list(actor).map(review), ...this.#exchange.receipts(actor) };
  }

  resume(actor: SetupCredentialTransferActor, id: string) { return this.#exchange.resume(actor, id); }

  resolve(actor: SetupCredentialTransferActor, id: string, approve: boolean) { return review(this.#exchange.resolve(actor, id, approve)); }

  async apply(actor: SetupCredentialTransferActor, request: contract.ApplySetupBuiltinCredentialTransferRequest) {
    const { transferId, subjectId } = await this.#exchange.apply(actor, request.transferId, request.sealed);
    return { transferId, kind: subjectId === String(Kind.GEMINI_IMAGE) ? Kind.GEMINI_IMAGE : Kind.OPENAI_IMAGE };
  }
}

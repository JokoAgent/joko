import { validateHeaderValue } from "node:http";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { operationBodyHash } from "@joko/store";
import { z } from "zod";
import type { ExtensionCatalogManager } from "./extension-catalog.js";
import { extensionNetworkCredentialReference } from "./extension-cards/network-manifest.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import { setupExtensionPackages, setupPackageName } from "./setup-extension-packages.js";
import {
  SetupCredentialExchange, setupCredentialRevision, type SetupCredentialExchangeHost,
  type SetupCredentialReview, type SetupCredentialTransferActor
} from "./setup-credential-exchange.js";

const OFFER = contract.SetupPluginCredentialOfferSchema, SEALED = contract.SetupPluginCredentialCiphertextSchema;
const digest = /^[a-f0-9]{64}$/u;
const packageDigest = /^sha256:[a-f0-9]{64}$/u;
const label = (value: string) => value.trim() !== "" && value.length <= 256 && !/[/\\\0-\x1f\x7f]/u.test(value);
const fieldKey = /^[a-z][a-z0-9_]{0,31}$/u;
const sealedPayload = z.strictObject({
  kind: z.enum(["api_key", "header_secret"]),
  value: z.string().min(1).max(16 * 1024),
  expiresAt: z.number().int().positive().optional()
});
type Secret = z.infer<typeof sealedPayload>;
interface Host extends SetupCredentialExchangeHost {
  readonly catalog: ExtensionCatalogManager;
  resources(): readonly PiResourceDescriptor[];
  sources(): readonly ExtensionSourceDescriptor[];
}

function slots(host: Host, selected?: contract.SetupPluginCredential) {
  const snapshot = host.catalog.snapshot();
  const resources = host.resources(), byId = new Map(resources.map(row => [row.id, row])), entries = new Map(snapshot.entries.map(row => [row.id, row]));
  const result = [];
  for (const pkg of setupExtensionPackages(resources, host.sources(), snapshot.entries, true)) {
    if (!pkg.receiver?.installed || !pkg.backendId || !pkg.packageName
      || selected && (pkg.backendId !== selected.backendId || pkg.packageName !== selected.packageName || (pkg.gitMarketName ?? "") !== selected.marketName)) continue;
    for (const binding of pkg.bindings) {
      if (!binding.extensionId || binding.ordinal !== 0 || selected && binding.name !== selected.bindingName) continue;
      const extension = entries.get(binding.extensionId), owner = extension?.owner;
      if (!extension?.installed || owner?.kind !== "resource") continue;
      const resource = byId.get(owner.resourceId);
      if (!resource || resource.symbolicLinkDetected || resource.specialFileDetected || resource.discoveredRevision !== owner.discoveredRevision
        || owner.resourceVersion !== resource.versionNumber || !packageDigest.test(resource.discoveredRevision)
        || (pkg.gitMarketName ? pkg.packageContentRevision !== resource.discoveredRevision : resource.sourceKind !== "npm")
        || selected && resource.discoveredRevision !== selected.contentRevision) continue;
      const network = extension.runtime?.network;
      if (!network) continue;
      for (const secret of network.secrets ?? []) {
        if (secret.source === "oauth" || selected && secret.key !== selected.fieldKey) continue;
        const declarationSha256 = operationBodyHash({ hosts: network.hosts, secret }).slice("sha256:".length);
        if (selected && declarationSha256 !== selected.declarationSha256) continue;
        const reference = extensionNetworkCredentialReference(extension.id, network, secret);
        const credential = host.credentials.find(reference);
        const displayName = pkg.packageName + " · " + binding.name + " · " + secret.label;
        const id = { backendId: pkg.backendId, packageName: pkg.packageName, marketName: pkg.gitMarketName ?? "",
          contentRevision: resource.discoveredRevision, bindingName: binding.name, fieldKey: secret.key, declarationSha256 };
        const witness = credential?.configured === true && credential.providerId === undefined && (credential.kind === "api_key" || credential.kind === "header_secret")
          ? operationBodyHash({ id, extensionId: extension.id, resource: owner, credentialGeneration: credential.generation }) : undefined;
        if (!label(id.backendId) || !label(binding.name) || displayName.length > 256 || !fieldKey.test(secret.key)
          || [displayName, id.backendId, id.marketName, id.packageName, id.bindingName, id.fieldKey].some(text => host.credentials.redactText(text) !== text)) continue;
        const hint = create(contract.SetupPluginCredentialSchema, { ...id, displayName, saved: credential !== undefined,
          credentialTransferRevision: witness === undefined ? undefined : { value: setupCredentialRevision(witness) } });
        result.push({ hint, reference, extensionId: extension.id, revision: extension.revision, owner, credential, witness });
      }
    }
  }
  return result;
}

function reviewedCredential(value?: contract.SetupPluginCredential): contract.SetupPluginCredential {
  if (!value || !value.saved || !value.credentialTransferRevision || value.credentialTransferRevision.value <= 0n
    || !label(value.backendId) || !setupPackageName(value.packageName) || value.marketName && !label(value.marketName)
    || !packageDigest.test(value.contentRevision) || !label(value.bindingName) || !fieldKey.test(value.fieldKey)
    || !value.displayName.trim() || value.displayName.length > 256 || /[\0-\x1f\x7f]/u.test(value.displayName) || !digest.test(value.declarationSha256)) {
    throw new ConnectError("Choose a reviewed user credential field in an installed plugin.", Code.InvalidArgument);
  }
  return value;
}

function review(row: SetupCredentialReview<contract.SetupPluginCredential>) {
  const { subject, ...summary } = row;
  return create(contract.SetupPluginCredentialTransferReviewSchema, { ...summary, credential: subject });
}

export class SetupPluginCredentialTransferOwner {
  readonly #exchange: SetupCredentialExchange<contract.SetupPluginCredential, contract.SetupPluginCredentialOffer, Secret>;

  constructor(private readonly host: Host) {
    function receivingSlot(subject: contract.SetupPluginCredential, importDigest?: string) {
      const current = slots(host, subject);
      if (current.length !== 1) throw new ConnectError("The exact receiving plugin credential field is unavailable.", Code.FailedPrecondition);
      const slot = current[0]!;
      if (slot.credential && (importDigest === undefined || !host.credentials.ownsSetupTransferWrite(slot.reference, importDigest))) {
        throw new ConnectError("The receiving plugin already has a credential for this field.", Code.AlreadyExists);
      }
      return slot;
    }
    this.#exchange = new SetupCredentialExchange<contract.SetupPluginCredential, contract.SetupPluginCredentialOffer, Secret>(host, {
      purpose: "setup-plugin-credentials",
      sourceScope: "setup-plugin-credential-exports",
      destinationScope: "setup-plugin-credential-imports",
      createOffer: (fields, credential) => create(OFFER, { ...fields, credential }),
      subject: offer => offer.credential,
      validateSubject: reviewedCredential,
      sameSubject: (a, b) => equals(contract.SetupPluginCredentialSchema, a, b),
      subjectId: contract.setupPluginCredentialId,
      subjectName: credential => credential.displayName,
      encodeOffer: offer => toBinary(OFFER, offer, { writeUnknownFields: false }),
      decodeOffer: bytes => fromBinary(OFFER, bytes),
      encodeSealed: value => toBinary(SEALED, create(SEALED, value), { writeUnknownFields: false }),
      decodeSealed: bytes => fromBinary(SEALED, bytes),
      sourceAuthority(requested, witness) {
        const current = slots(host, requested);
        const slot = current.length === 1 ? current[0] : undefined;
        if (!slot?.witness || !equals(contract.SetupPluginCredentialSchema, slot.hint, requested)
          || witness !== undefined && slot.witness !== witness) {
          throw new ConnectError("The reviewed source plugin field or credential changed.", Code.FailedPrecondition);
        }
        const { reference, credential } = slot;
        return { witness: slot.witness, read: () => {
          const value = host.credentials.resolve(reference);
          if (!value || Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error("The plugin credential is outside the transfer limit.");
          validateHeaderValue("Authorization", value);
          return { value, kind: credential?.kind, expiresAt: credential?.expiresAt };
        } };
      },
      assertDestinationAvailable(credential, importDigest) {
        const { owner, extensionId, reference } = receivingSlot(credential, importDigest);
        return operationBodyHash({ owner, extensionId, reference });
      },
      parse(data, _credential, now) {
        const payload = sealedPayload.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
        if (Buffer.byteLength(payload.value, "utf8") > 16 * 1024 || payload.expiresAt !== undefined && payload.expiresAt <= now) {
          throw new Error("The sealed plugin credential is unavailable.");
        }
        validateHeaderValue("Authorization", payload.value);
        return { payload, secrets: [] };
      },
      async install(subject, secret, _references, control) {
        const slot = receivingSlot(subject, control.importDigest);
        const assertCurrent = () => {
          control.assertCurrent();
          if (secret.expiresAt !== undefined && secret.expiresAt <= (host.now?.() ?? Date.now())) {
            throw new ConnectError("The original plugin credential expired.", Code.FailedPrecondition);
          }
          const current = receivingSlot(subject, control.importDigest);
          if (current.reference !== slot.reference || current.extensionId !== slot.extensionId
            || current.owner.resourceVersion !== slot.owner.resourceVersion) {
            throw new ConnectError("The receiving plugin installation changed.", Code.FailedPrecondition);
          }
        };
        assertCurrent();
        const reference = host.catalog.reserveImportedNetworkCredential(slot.extensionId, slot.revision, subject.fieldKey, secret.kind);
        if (reference !== slot.reference) throw new ConnectError("The receiving plugin field changed.", Code.FailedPrecondition);
        if (!await host.credentials.compareAndSetManagedSecret({ credentialReferenceId: reference, kind: secret.kind,
          displayName: slot.hint.displayName, secret: secret.value, expiresAt: secret.expiresAt, expectedSecret: undefined,
          setupTransfer: { digest: control.importDigest, assertCurrent } })) {
          throw new ConnectError("The receiving plugin already has a credential for this field.", Code.AlreadyExists);
        }
        assertCurrent();
        control.commitCatalog(() => undefined);
      }
    });
  }

  initialize() { return this.#exchange.initialize(); }

  hints() {
    const rows = slots(this.host), instances = new Map<string, number>();
    for (const { hint } of rows) {
      const id = contract.setupPluginCredentialId(hint);
      instances.set(id, (instances.get(id) ?? 0) + 1);
    }
    return rows.filter(({ hint }) => instances.get(contract.setupPluginCredentialId(hint)) === 1)
      .map(row => row.hint).slice(0, 64);
  }

  prepare(actor: SetupCredentialTransferActor, request: contract.PrepareSetupPluginCredentialTransferRequest) {
    return this.#exchange.prepare(actor, request.transferId, request.sourceServerId, request.credential);
  }

  request(actor: SetupCredentialTransferActor, offer?: contract.SetupPluginCredentialOffer) {
    const reply = this.#exchange.request(actor, offer);
    return { review: review(reply.review), sealed: reply.sealed && create(SEALED, reply.sealed) };
  }

  list(actor: SetupCredentialTransferActor) {
    return { reviews: this.#exchange.list(actor).map(review), ...this.#exchange.receipts(actor) };
  }

  resume(actor: SetupCredentialTransferActor, id: string) { return this.#exchange.resume(actor, id); }

  resolve(actor: SetupCredentialTransferActor, id: string, approve: boolean) { return review(this.#exchange.resolve(actor, id, approve)); }

  async apply(actor: SetupCredentialTransferActor, request: contract.ApplySetupPluginCredentialTransferRequest) {
    const { transferId, subjectId } = await this.#exchange.apply(actor, request.transferId, request.sealed);
    return { transferId, itemId: subjectId };
  }
}

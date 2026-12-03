import { validateHeaderValue } from "node:http";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { z } from "zod";
import type { ProviderCatalogManager } from "./credential-manager.js";
import {
  cleanSetupCredentialJournal, SetupCredentialExchange, setupCredentialHttpsEndpoint, setupCredentialRevision,
  type SetupCredentialExchangeHost, type SetupCredentialReview, type SetupCredentialTransferActor, type SetupReceivingCredential
} from "./setup-credential-exchange.js";

const OFFER = contract.SetupProviderCredentialOfferSchema, SEALED = contract.SetupProviderCredentialCiphertextSchema;
const scopes = { sourceScope: "setup-provider-credential-exports", destinationScope: "setup-provider-credential-imports" };
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const environment = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u);
const sealedPayload = z.array(z.strictObject({
  backendId: z.string().min(1).max(128),
  apiKeyEnvironment: environment.optional(),
  headers: z.array(z.strictObject({
    headerName: z.string().min(1).max(128),
    environmentName: environment
  })).max(8),
  secrets: z.array(z.strictObject({
    environmentName: environment,
    kind: z.enum(["api_key", "header_secret"]),
    value: z.string().min(1).max(16 * 1024),
    expiresAt: z.number().int().positive().optional()
  })).max(8)
})).min(1).max(8);

type ProviderInput = Parameters<ProviderCatalogManager["upsertConfiguration"]>[0];
type ProviderCredentialMetadata = Omit<z.infer<typeof sealedPayload>[number], "secrets"> & { slots: ReadonlyMap<string, number> };
interface ProviderRoutes {
  readSource(providerId: string): contract.SetupProvider | undefined;
  validate(configuration: contract.ProviderConfiguration): ProviderInput;
  refresh(providerId: string, backendIds: ReadonlySet<string>): Promise<void>;
}
type Host = SetupCredentialExchangeHost & { readonly providers: ProviderCatalogManager };

function reviewedProvider(value?: contract.SetupProvider): contract.SetupProvider {
  const config = value?.configuration;
  if (!value || !config || !value.credentialTransferRevision || value.credentialTransferRevision.value <= 0n || !value.credentialsRequired
    || value.localOnly || value.addressChanged || value.nativeSignInRequired
    || ![contract.ProviderKind.CUSTOM_ENDPOINT, contract.ProviderKind.API_KEY].includes(config.kind)
    || !ID.test(config.providerId) || !config.displayName.trim() || config.displayName.length > 256 || /[\0-\x1f\x7f]/u.test(config.displayName)
    || config.version || config.geminiImageBackendId !== undefined || !config.runtimes.length || config.runtimes.length > 8) {
    throw new ConnectError("Choose a reviewed HTTPS Provider with transferable credentials.", Code.InvalidArgument);
  }
  const backends = new Set<string>();
  for (const runtime of config.runtimes) {
    if (!ID.test(runtime.backendId) || backends.has(runtime.backendId) || !runtime.models.length
      || runtime.apiKeyEnvironment || runtime.credentialOrigin || runtime.credentialReferenceId || runtime.headers.length
      || !setupCredentialHttpsEndpoint(runtime.endpoint) || runtime.endpoint.length > 2048) {
      throw new ConnectError("Choose an exact HTTPS Provider runtime with no credentials in its review.", Code.InvalidArgument);
    }
    const origin = new URL(runtime.endpoint).origin;
    if ([runtime.modelsEndpoint, ...runtime.models.map(model => model.endpoint)].some(url =>
      url !== undefined && (url.length > 2048 || !setupCredentialHttpsEndpoint(url) || new URL(url).origin !== origin))) {
      throw new ConnectError("The Provider review contains an invalid model or catalog endpoint.", Code.InvalidArgument);
    }
    backends.add(runtime.backendId);
  }
  return value;
}

function receivingConfiguration(provider: contract.SetupProvider, metadata?: ReadonlyMap<string, ProviderCredentialMetadata>, references?: readonly string[]) {
  const config = provider.configuration!;
  return create(contract.ProviderConfigurationSchema, {
    ...config, enabled: false, version: create(contract.EntityVersionSchema, { revision: { value: 0n } }),
    runtimes: config.runtimes.map(runtime => {
      const row = metadata?.get(runtime.backendId);
      if (!row) return runtime;
      const bind = (env: string | undefined) => env === undefined ? "" : references?.[row.slots.get(env)!] ?? "";
      return create(contract.ProviderRuntimeConfigurationSchema, {
        ...runtime, apiKeyEnvironment: row.apiKeyEnvironment ?? "", credentialReferenceId: bind(row.apiKeyEnvironment),
        credentialOrigin: row.slots.size ? new URL(runtime.endpoint).origin : "",
        headers: row.headers.map(header => create(contract.ProviderHeaderConfigurationSchema,
          { ...header, credentialReferenceId: bind(header.environmentName) }))
      });
    })
  });
}

function readPayload(data: Buffer, provider: contract.SetupProvider, now: number) {
  const rows = sealedPayload.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
  const config = provider.configuration!;
  if (rows.length !== config.runtimes.length) throw new Error("The sealed Provider runtime count changed.");
  const metadata = new Map<string, ProviderCredentialMetadata>();
  const secrets: SetupReceivingCredential[] = [];
  for (const row of rows) {
    const { backendId, apiKeyEnvironment, headers } = row;
    const runtime = config.runtimes.find(candidate => candidate.backendId === backendId);
    if (!runtime || metadata.has(backendId)) throw new Error("The sealed Provider runtime is outside the review.");
    const names = new Set(headers.map(header => header.environmentName));
    if (apiKeyEnvironment) names.add(apiKeyEnvironment);
    if (row.secrets.length !== names.size || new Set([...names].map(name => name.toUpperCase())).size !== names.size
      || (runtime.keyless ? names.size !== 0 || runtime.authHeader : names.size === 0 || runtime.authHeader && !apiKeyEnvironment)) {
      throw new Error("The sealed Provider declarations do not match the reviewed authentication.");
    }
    const slots = new Map<string, number>();
    for (const secret of row.secrets) {
      const { environmentName, value, expiresAt, kind } = secret;
      if (!names.has(environmentName) || slots.has(environmentName) || Buffer.byteLength(value, "utf8") > 16 * 1024
        || expiresAt !== undefined && expiresAt <= now || environmentName === apiKeyEnvironment && kind !== "api_key") {
        throw new Error("The sealed Provider credential does not match the declared runtime.");
      }
      validateHeaderValue("Authorization", value);
      slots.set(environmentName, secrets.length);
      secrets.push({ providerId: config.providerId, kind, value, expiresAt, displayName: config.displayName + " · " + backendId + " · " + environmentName });
    }
    metadata.set(backendId, { backendId, apiKeyEnvironment, headers, slots });
  }
  if (!secrets.length || secrets.length > 24) throw new Error("The sealed Provider credentials are outside the transfer limit.");
  return { payload: metadata, secrets };
}

function review(row: SetupCredentialReview<contract.SetupProvider>) {
  const { subject, ...summary } = row;
  return create(contract.SetupProviderCredentialTransferReviewSchema, { ...summary, provider: subject });
}

export async function prepareSetupProviderCredentialHost(host: Host) {
  await cleanSetupCredentialJournal(host, scopes, host.now?.() ?? Date.now());
  return (routes: ProviderRoutes) => new SetupProviderCredentialTransferOwner(host, routes);
}

class SetupProviderCredentialTransferOwner {
  readonly #exchange: SetupCredentialExchange<contract.SetupProvider, contract.SetupProviderCredentialOffer, ReadonlyMap<string, ProviderCredentialMetadata>>;

  constructor(host: Host, routes: ProviderRoutes) {
    this.#exchange = new SetupCredentialExchange(host, {
      purpose: "setup-provider-credentials", ...scopes,
      createOffer: (fields, provider) => create(OFFER, { ...fields, provider }),
      subject: offer => offer.provider,
      validateSubject: reviewedProvider,
      sameSubject: contract.equalSetupProviderReview,
      subjectId: provider => provider.configuration!.providerId,
      subjectName: provider => provider.configuration!.displayName,
      encodeOffer: offer => toBinary(OFFER, offer, { writeUnknownFields: false }),
      decodeOffer: bytes => fromBinary(OFFER, bytes),
      encodeSealed: value => toBinary(SEALED, create(SEALED, value), { writeUnknownFields: false }),
      decodeSealed: bytes => fromBinary(SEALED, bytes),
      sourceAuthority(requested, witness) {
        const id = requested.configuration!.providerId;
        const actual = routes.readSource(id);
        const authority = actual && host.providers.setupProviderCredentialAuthority(id);
        if (!actual || !authority || !contract.equalSetupProviderReview(actual, requested)
          || requested.credentialTransferRevision?.value !== setupCredentialRevision(authority.witness)
          || witness !== undefined && authority.witness !== witness) {
          throw new ConnectError("The reviewed source Provider binding changed.", Code.FailedPrecondition);
        }
        return authority;
      },
      assertDestinationAvailable(provider) {
        const config = provider.configuration!;
        if (host.providers.listConfigurations().some(row => row.providerId === config.providerId)) {
          throw new ConnectError("The receiving Provider already exists.", Code.AlreadyExists);
        }
        routes.validate(receivingConfiguration(provider));
      },
      parse(data, provider, now) {
        const decoded = readPayload(data, provider, now);
        routes.validate(receivingConfiguration(provider, decoded.payload));
        return decoded;
      },
      async install(provider, metadata, references, control) {
        const config = receivingConfiguration(provider, metadata, references);
        const entry = routes.validate(config);
        await host.providers.upsertConfiguration(entry, { createOnly: true, commitCatalog: control.commitCatalog, importedCredentialReferences: references, stillActive() {
          control.assertCurrent(); routes.validate(config); return true;
        } });
        await routes.refresh(config.providerId, new Set(config.runtimes.map(runtime => runtime.backendId)));
      }
    });
  }

  prepare(actor: SetupCredentialTransferActor, request: contract.PrepareSetupProviderCredentialTransferRequest) {
    return this.#exchange.prepare(actor, request.transferId, request.sourceServerId, request.provider);
  }

  request(actor: SetupCredentialTransferActor, offer?: contract.SetupProviderCredentialOffer) {
    const reply = this.#exchange.request(actor, offer);
    return { review: review(reply.review), sealed: reply.sealed && create(SEALED, reply.sealed) };
  }

  list(actor: SetupCredentialTransferActor) {
    return { reviews: this.#exchange.list(actor).map(review), ...this.#exchange.receipts(actor) };
  }

  resume(actor: SetupCredentialTransferActor, id: string) { return this.#exchange.resume(actor, id); }

  resolve(actor: SetupCredentialTransferActor, id: string, approve: boolean) { return review(this.#exchange.resolve(actor, id, approve)); }

  async apply(actor: SetupCredentialTransferActor, request: contract.ApplySetupProviderCredentialTransferRequest) {
    const { transferId, subjectId } = await this.#exchange.apply(actor, request.transferId, request.sealed);
    return { transferId, providerId: subjectId };
  }
}

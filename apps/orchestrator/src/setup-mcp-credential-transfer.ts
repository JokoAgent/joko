import { validateHeaderValue } from "node:http";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { assertHeaderName, type McpRouter, type SetupMcpHeaderValue } from "./mcp-router.js";
import {
  SetupCredentialExchange, setupCredentialHttpsEndpoint, type SetupCredentialExchangeHost, type SetupCredentialReview, type SetupCredentialTransferActor
} from "./setup-credential-exchange.js";

const OFFER = contract.SetupMcpCredentialOfferSchema, SEALED = contract.SetupMcpCredentialCiphertextSchema;
const SERVER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function transport(value: contract.McpTransport): "sse" | "streamable_http" {
  if (value === contract.McpTransport.HTTP_SSE) return "sse";
  if (value === contract.McpTransport.HTTPS_STREAMABLE_HTTP) return "streamable_http";
  throw new ConnectError("Choose a remote MCP transport.", Code.InvalidArgument);
}

function reviewedServer(value?: contract.SetupMcpServer): contract.SetupMcpServer {
  if (!value || !value.credentialTransferRevision || value.credentialTransferRevision.value <= 0n || !value.credentialsRequired
    || !SERVER.test(value.mcpServerId) || !value.displayName.trim() || value.displayName.length > 256
    || /[\0-\x1f\x7f]/u.test(value.displayName) || value.endpoint.length > 2048 || !setupCredentialHttpsEndpoint(value.endpoint)) {
    throw new ConnectError("Choose a reviewed HTTPS MCP service with transferable credentials.", Code.InvalidArgument);
  }
  transport(value.transport);
  return value;
}

function rowsFromPlaintext(plaintext: Buffer, now: number): readonly SetupMcpHeaderValue[] {
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 8) throw new Error("Invalid sealed MCP headers.");
  const names = new Set<string>();
  return parsed.map((row: unknown) => {
    if (!row || typeof row !== "object" || Object.keys(row).some(key => key !== "name" && key !== "value" && key !== "expiresAt")) {
      throw new Error("Invalid sealed MCP header.");
    }
    const { name, value, expiresAt } = row as Record<string, unknown>;
    if (typeof name !== "string" || name.length > 128
      || typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 16 * 1024
      || expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
      || names.has(name.toLowerCase())) throw new Error("Invalid sealed MCP header.");
    assertHeaderName(name);
    validateHeaderValue(name, value);
    names.add(name.toLowerCase());
    return { name, value, expiresAt: expiresAt as number | undefined };
  });
}

function review(review: SetupCredentialReview<contract.SetupMcpServer>) {
  const { subject, ...summary } = review;
  return create(contract.SetupMcpCredentialTransferReviewSchema, { ...summary, server: subject });
}

export class SetupMcpCredentialTransferOwner {
  readonly #exchange: SetupCredentialExchange<contract.SetupMcpServer, contract.SetupMcpCredentialOffer, readonly SetupMcpHeaderValue[]>;

  constructor(options: SetupCredentialExchangeHost & { readonly router: McpRouter }) {
    const { router } = options;
    this.#exchange = new SetupCredentialExchange(options, {
      purpose: "setup-mcp-credentials",
      sourceScope: "setup-mcp-credential-exports",
      destinationScope: "setup-mcp-credential-imports",
      createOffer: (fields, server) => create(OFFER, { ...fields, server }),
      subject: offer => offer.server,
      validateSubject: reviewedServer,
      sameSubject: (a, b) => equals(contract.SetupMcpServerSchema, a, b),
      subjectId: server => server.mcpServerId,
      subjectName: server => server.displayName,
      encodeOffer: offer => toBinary(OFFER, offer, { writeUnknownFields: false }),
      decodeOffer: bytes => fromBinary(OFFER, bytes),
      encodeSealed: value => toBinary(SEALED, create(SEALED, value), { writeUnknownFields: false }),
      decodeSealed: bytes => fromBinary(SEALED, bytes),
      sourceAuthority(requested, witness) {
        const actual = router.portableSetupServers().find(item => item.id === requested.mcpServerId);
        const authority = actual && router.setupMcpCredentialAuthority(actual.id);
        if (!authority || !actual || actual.credentialTransferRevision !== requested.credentialTransferRevision?.value
          || actual.displayName !== requested.displayName || actual.endpoint !== requested.endpoint || actual.enabled !== requested.enabled
          || actual.transport !== transport(requested.transport) || witness !== undefined && authority.witness !== witness) {
          throw new ConnectError("The reviewed source MCP binding changed.", Code.FailedPrecondition);
        }
        return authority;
      },
      assertDestinationAvailable(server) {
        if (router.list().some(item => item.id === server.mcpServerId)) throw new ConnectError("The receiving MCP service already exists.", Code.AlreadyExists);
      },
      parse(data, server, now) {
        const payload = rowsFromPlaintext(data, now);
        return { payload, secrets: payload.map(header => ({ kind: "header_secret", value: header.value, expiresAt: header.expiresAt,
          displayName: server.displayName + " · " + header.name })) };
      },
      async install(server, headers, references, control) {
        await router.upsert({ id: server.mcpServerId, displayName: server.displayName, enabled: false, endpoint: server.endpoint,
          transport: transport(server.transport), credentialBindings: headers.map((header, index) => ({
            target: "header", name: header.name, credentialReferenceId: references[index]!
          })) }, 0n, control.assertCurrent, control.commitCatalog);
      }
    });
  }

  initialize() { return this.#exchange.initialize(); }

  prepare(actor: SetupCredentialTransferActor, request: contract.PrepareSetupMcpCredentialTransferRequest) {
    return this.#exchange.prepare(actor, request.transferId, request.sourceServerId, request.server);
  }

  request(actor: SetupCredentialTransferActor, offer?: contract.SetupMcpCredentialOffer) {
    const reply = this.#exchange.request(actor, offer);
    return { review: review(reply.review), sealed: reply.sealed && create(SEALED, reply.sealed) };
  }

  list(actor: SetupCredentialTransferActor) {
    return { reviews: this.#exchange.list(actor).map(review), ...this.#exchange.receipts(actor) };
  }

  resume(actor: SetupCredentialTransferActor, id: string) { return this.#exchange.resume(actor, id); }

  resolve(actor: SetupCredentialTransferActor, id: string, approve: boolean) { return review(this.#exchange.resolve(actor, id, approve)); }

  async apply(actor: SetupCredentialTransferActor, request: contract.ApplySetupMcpCredentialTransferRequest) {
    const { transferId, subjectId } = await this.#exchange.apply(actor, request.transferId, request.sealed);
    return { transferId, mcpServerId: subjectId };
  }
}

import { createHash } from "node:crypto";
import { z } from "zod";
import type { RpcTransport } from "@joko/adapter-codex";
import { redactSecrets } from "@joko/core";
import type { ExtensionAcpProcess } from "./extension-acp-adapter.js";

type Params = NonNullable<Parameters<RpcTransport["request"]>[1]>;
type Method = "accountStatus" | "usage" | "accountLogin" | "accountLoginCancel";

/** One approved worker handles both the login and its cancellation. A lost
 * process has no authority to finish a login through a replacement worker. */
export class ExtensionEngineAccountWorker {
  private readonly lifetime = new AbortController();
  private opening?: Promise<ExtensionAcpProcess>;
  private owner?: ExtensionAcpProcess;
  private retiring?: { readonly owner: ExtensionAcpProcess; stopped: boolean };
  private cleanup?: Promise<void>;
  private readonly identities = new WeakMap<ExtensionAcpProcess, symbol>();

  constructor(private readonly launch: (signal: AbortSignal) => Promise<ExtensionAcpProcess>) {}

  async request(method: Method, params: Params, signal: AbortSignal, guard: () => void, dispatched?: (worker: symbol) => void,
    expectedWorker?: symbol): ReturnType<RpcTransport["request"]> {
    const active = AbortSignal.any([this.lifetime.signal, signal]);
    active.throwIfAborted(); guard();
    if (this.retiring) await this.retire(this.retiring.owner);
    active.throwIfAborted(); guard();
    if (!this.opening && expectedWorker) throw new Error("The original account worker exited.");
    if (!this.opening) this.opening = this.start();
    const owner = await this.opening;
    const identity = this.identities.get(owner)!;
    if (expectedWorker && expectedWorker !== identity) throw new Error("The original account worker exited.");
    const current = () => {
      active.throwIfAborted(); guard();
      if (this.owner !== owner) throw new Error("The original account worker exited.");
      owner.assertCurrent();
    };
    current();
    const result = await owner.transport.request(method, params, {
      beforeDispatch: current, onDispatch: () => dispatched?.(identity), signal: active,
      mutation: method === "accountLogin" || method === "accountLoginCancel", timeoutMs: method === "accountLogin" ? 300_000 : 26_000
    });
    current();
    return result;
  }

  private async start(): Promise<ExtensionAcpProcess> {
    let process: ExtensionAcpProcess | undefined;
    try {
      process = await this.launch(this.lifetime.signal);
      const owner = process;
      this.owner = owner;
      this.identities.set(owner, Symbol());
      this.lifetime.signal.throwIfAborted(); owner.assertCurrent();
      await owner.transport.start({
        onNotification: () => undefined,
        onRequest: request => owner.transport.respondError(request.id, -32601, "Account workers have no host callbacks."),
        onExit: () => { void this.retire(owner).catch(() => undefined); }
      });
      this.lifetime.signal.throwIfAborted(); owner.assertCurrent();
      if (this.owner !== owner) throw new Error("The original account worker exited.");
      return owner;
    } catch (error) {
      if (process) await this.retire(process);
      else this.opening = undefined;
      throw error;
    }
  }

  private retire(owner: ExtensionAcpProcess): Promise<void> {
    if (this.owner === owner) {
      this.owner = undefined;
      this.opening = undefined;
      this.retiring = { owner, stopped: false };
    }
    const retirement = this.retiring;
    if (retirement?.owner !== owner) return Promise.resolve();
    this.cleanup ??= Promise.resolve().then(async () => {
      if (!retirement.stopped) {
        if (owner.transport.forceClose) await owner.transport.forceClose(); else await owner.transport.close();
        retirement.stopped = true;
      }
      await owner.release();
      this.retiring = undefined;
    }).finally(() => { this.cleanup = undefined; });
    return this.cleanup;
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    const owner = (await this.opening?.catch(() => undefined)) ?? this.retiring?.owner;
    if (owner) await this.retire(owner);
  }
}

const plain = (length: number) => z.string().min(1).max(length).refine(value =>
  value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));
const modelIds = z.array(plain(256)).max(200).transform(ids => [...new Set(ids)]);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const quotaSchema = z.object({
  updatedAt: timestamp,
  windows: z.array(z.object({ label: plain(120), remainingPercent: z.number().min(0).max(100),
    resetsAt: timestamp.optional(), windowMinutes: z.number().int().positive().max(527_040).optional(), models: modelIds.optional() })).max(24).optional(),
  balances: z.array(z.object({ currency: z.string().regex(/^[A-Z]{3}$/u), amount: z.string().regex(/^-?\d{1,15}(?:\.\d{1,12})?$/u) })).max(8).optional()
});
export type EngineQuota = z.infer<typeof quotaSchema>;
export interface EngineStatus {
  readonly signedIn: boolean;
  readonly identity?: string;
  readonly fingerprint?: string;
  readonly plan?: string;
  readonly verificationUrl?: string;
  readonly models?: readonly string[];
}

const statusSchema = z.object({ state: z.enum(["signed-in", "signed-out"]),
  identity: z.object({ email: plain(254).pipe(z.string().regex(/^[^\s@]{1,64}@[^\s@]{1,253}$/u)).optional().catch(undefined), name: plain(80).optional().catch(undefined),
    detail: plain(80).optional().catch(undefined) }).optional().catch(undefined),
  plan: plain(64).optional().catch(undefined), fingerprint: plain(128).optional().catch(undefined), models: modelIds.optional().catch(undefined),
  verification: z.object({ url: plain(2048) }).optional().catch(undefined) });

export function readEngineStatus(value: unknown, redact: (text: string) => string): EngineStatus | undefined {
  const parsed = statusSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const row = parsed.data;
  const safe = (text?: string) => text && redactSecrets(redact(text)) === text ? text : undefined;
  const link = safe(row.verification?.url);
  const url = link && URL.canParse(link) ? new URL(link) : undefined;
  return { signedIn: row.state === "signed-in", identity: safe(row.identity?.email) ?? safe(row.identity?.name) ?? safe(row.identity?.detail),
    plan: safe(row.plan), models: row.models?.filter(model => safe(model) !== undefined),
    verificationUrl: row.state === "signed-in" && url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined,
    fingerprint: row.fingerprint && createHash("sha256").update(row.fingerprint).digest("hex") };
}

export function readEngineQuota(value: unknown, redact: (text: string) => string): EngineQuota | undefined {
  const parsed = quotaSchema.safeParse(value);
  if (!parsed.success || !(parsed.data.windows?.length || parsed.data.balances?.length)) return undefined;
  const quota = parsed.data;
  if (quota.windows?.some(row => [row.label, ...row.models ?? []].some(text => redactSecrets(redact(text)) !== text))) return undefined;
  return quota;
}

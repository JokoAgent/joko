import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import type { ProviderModel } from "@joko/core";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

type Provider = ReturnType<ModelRuntime["getProviders"]>[number];
type Model = ReturnType<Provider["getModels"]>[number];
type OAuth = NonNullable<Provider["auth"]["oauth"]>;
type Credential = Parameters<OAuth["toAuth"]>[0];

export type PiDeviceModel = Pick<ProviderModel, "modelId" | "displayName" | "contextWindow" | "maxOutputTokens"
  | "contextWindowMax" | "supportsImages" | "supportsTools" | "thinkingLevels" | "defaultEffort"
  | "contextWindowSource" | "maxOutputTokensSource" | "cost" | "pricing">;

/** A limit on a bundled model cannot create a route or replace the native model. */
export type PiDeviceCatalogEntry = PiDeviceModel | { readonly modelId: string; readonly contextWindowMax: number };

export function deviceModelSnapshot(model: PiDeviceModel): PiDeviceModel {
  const { modelId, displayName, contextWindow, maxOutputTokens, contextWindowMax, supportsImages, supportsTools,
    thinkingLevels, defaultEffort, contextWindowSource, maxOutputTokensSource, cost, pricing } = model;
  return { modelId, displayName, contextWindow, maxOutputTokens, contextWindowMax, supportsImages, supportsTools,
    thinkingLevels, defaultEffort, contextWindowSource, maxOutputTokensSource, cost, pricing };
}

export function nativePiDeviceAccounts() {
  return createPiDeviceAccounts(openAICompletionsApi());
}

/**
 * Kept closure-free for the managed extension. Only the service can initiate
 * login. The worker can use or refresh the exact grant leased to its route.
 */
export function createPiDeviceAccounts(completions?: ProviderStreams) {
  const routes = [
    { id: "minimax-cn-plan", provider: "minimax-cn", name: "MiniMax Plan (China)", domain: "minimaxi.com",
      clientSetting: "JOKO_MINIMAX_CN_OAUTH_CLIENT_ID", api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic" },
    { id: "minimax-plan", provider: "minimax", name: "MiniMax Plan (Global)", domain: "minimax.io",
      clientSetting: "JOKO_MINIMAX_OAUTH_CLIENT_ID", api: "anthropic-messages", baseUrl: "https://api.minimax.io/anthropic" },
    { id: "nous-portal", provider: undefined, name: "Nous Portal", domain: "nousresearch.com",
      clientSetting: "JOKO_NOUS_OAUTH_CLIENT_ID", api: "openai-completions", baseUrl: "https://inference-api.nousresearch.com/v1" }
  ] as const;
  type Route = typeof routes[number];
  const byId = (id: string) => routes.find(route => route.id === id);
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  function required(value: unknown, limit = 16_384): string {
    if (typeof value !== "string" || !value || value.length > limit || /[^\x21-\x7e]/u.test(value)) {
      throw new Error("Invalid device authorization data.");
    }
    return value;
  }
  const clientIdValid = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9._~-]{4,128}$/u.test(value);

  function source(route: Route, clientId: string, grantId: string) {
    const portal = route.id === "nous-portal";
    const endpoint = portal ? "https://portal.nousresearch.com/api/oauth" : "https://api." + route.domain + "/oauth";
    return { flow: "device_code", providerId: route.id, clientId, grantId,
      authorizationUrl: endpoint + (portal ? "/device/code" : "/code"), tokenUrl: endpoint + "/token" };
  }

  function grant(id: string, credential: unknown) {
    const route = byId(id);
    if (!route || !object(credential) || credential.type !== "oauth" || !object(credential.deviceSource)) return undefined;
    const stored = credential.deviceSource;
    if (!clientIdValid(stored.clientId) || typeof stored.grantId !== "string" || !/^[0-9a-f-]{36}$/u.test(stored.grantId)) return undefined;
    const expected = source(route, stored.clientId, stored.grantId);
    return Object.entries(expected).every(([key, value]) => stored[key] === value) ? expected : undefined;
  }

  function assertRefresh(id: string, current: unknown, next: unknown): void {
    const previous = grant(id, current);
    const updated = grant(id, next);
    if (!previous || !updated || previous.grantId !== updated.grantId || previous.clientId !== updated.clientId) {
      throw new Error("The leased device authorization changed.");
    }
  }

  async function read(response: Response) {
    if (!response.body) throw new Error("Empty device authorization response.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "", size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 64 * 1024) throw new Error("Oversized device authorization response.");
        text += decoder.decode(value, { stream: true });
      }
      const body: unknown = JSON.parse(text + decoder.decode());
      if (!object(body)) throw new Error("Invalid device authorization response.");
      return body;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async function post(url: string, params: Record<string, string>, signal: AbortSignal, refreshHeader?: string) {
    signal.throwIfAborted();
    const request = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", credentials: "omit", signal: request,
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json",
          ...(refreshHeader ? { "x-nous-refresh-token": refreshHeader } : {}) },
        body: new URLSearchParams(params).toString()
      });
      const body = await read(response);
      request.throwIfAborted();
      return { ok: response.ok, body, retryAfter: response.headers.get("retry-after") };
    } catch {
      signal.throwIfAborted();
      // Neither provider response bodies nor request parameters belong in diagnostics.
      throw new Error("Device authorization request failed.");
    }
  }

  function expiry(raw: unknown) {
    const n = typeof raw === "string" && /^\d+$/u.test(raw) ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid device authorization lifetime.");
    const expires = n > 1e12 ? n : n > 1e9 ? n * 1000 : Date.now() + n * 1000;
    if (expires <= Date.now()) throw new Error("Device authorization expired.");
    return expires;
  }

  function tokens(body: Record<string, unknown>, deviceSource: ReturnType<typeof source>, previous?: string): Credential {
    if (body.error !== undefined || (body.status !== undefined && body.status !== "success")) throw new Error("Device authorization was denied.");
    const portal = deviceSource.providerId === "nous-portal";
    if (portal && body.scope !== undefined && (typeof body.scope !== "string" || !body.scope.split(" ").includes("inference:invoke"))) {
      throw new Error("Device authorization does not permit inference.");
    }
    return { type: "oauth", access: required(body.access_token), refresh: required(body.refresh_token ?? previous),
      expires: expiry(portal ? body.expires_in : body.expired_in), deviceSource };
  }

  function verificationUrl(route: Route, body: Record<string, unknown>) {
    const link = new URL(required(body.verification_uri_complete ?? body.verification_uri ?? body.verification_url, 4096));
    if (link.protocol !== "https:" || link.username || link.password || link.port || link.hash
      || [...link.searchParams.keys()].some(key => /^(?:access_token|refresh_token|id_token|client_secret|password|authorization)$/iu.test(key))
      || !(route.id === "nous-portal" ? ["portal."] : ["", "api.", "www.", "account.", "platform."])
        .some(prefix => link.hostname === prefix + route.domain)) {
      throw new Error("Invalid device authorization host.");
    }
    return link.href;
  }

  async function delay(ms: number, signal: AbortSignal) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
      function cancel() { clearTimeout(timer); reject(signal.reason); }
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  type Owner = {
    readonly credential: () => unknown;
    readonly clientId?: string;
    readonly catalog?: {
      readonly list: (grantId: string) => readonly PiDeviceCatalogEntry[];
      readonly prepare: (credential: Credential, signal: AbortSignal) => Promise<() => void>;
    };
  };
  function auth(route: Route, owner?: Owner): OAuth {
    const portal = route.id === "nous-portal";
    return {
      name: route.name,
      async login({ signal, prompt, notify }) {
        if (!owner) throw new Error("Start sign-in on the service.");
        signal.throwIfAborted();
        const clientId = owner.clientId?.trim() || (await prompt({ type: "text",
          message: "Enter your registered public OAuth client ID for this region. Registration is required. Do not enter a key or another app’s ID. / 请输入本人在该地区登记的公开 OAuth 客户端 ID。需先登记，请勿填写密钥或其他应用的 ID。" })).trim();
        if (!clientIdValid(clientId)) throw new Error("A registered public OAuth client ID is required.");
        const deviceSource = source(route, clientId, crypto.randomUUID());
        const state = crypto.randomUUID();
        const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url");
        const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
        const { ok, body } = await post(deviceSource.authorizationUrl, portal
          ? { client_id: clientId, scope: "inference:invoke" }
          : { client_id: clientId, response_type: "code", state, code_challenge_method: "S256",
              code_challenge: challenge, scope: "group_id profile model.completion" }, signal);
        if (!ok || body.error !== undefined || (body.state !== undefined && body.state !== state)) throw new Error("Device authorization failed.");
        const userCode = required(body.user_code, 256);
        const deviceCode = required(body.device_code ?? (portal ? undefined : userCode), 2048);
        const end = expiry(portal ? body.expires_in : body.expired_in);
        let interval = typeof body.interval === "number" && Number.isFinite(body.interval) && body.interval > 0
          ? Math.min(end - Date.now(), portal ? Math.max(1_000, body.interval * 1_000) : Math.max(2_000, body.interval))
          : portal ? 5_000 : 2_000;
        notify({ type: "device_code", userCode, verificationUri: verificationUrl(route, body),
          expiresInSeconds: (end - Date.now()) / 1000, intervalSeconds: interval / 1000 });
        while (Date.now() < end) {
          await delay(Math.min(interval, end - Date.now(), 2_147_483_647), signal);
          if (Date.now() >= end) break;
          const poll = await post(deviceSource.tokenUrl, portal
            ? { client_id: clientId, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode }
            : { client_id: clientId, grant_type: "urn:ietf:params:oauth:grant-type:user_code", user_code: deviceCode, code_verifier: verifier }, signal);
          if (Date.now() >= end) break;
          if (poll.body.state !== undefined && poll.body.state !== state) throw new Error("Device authorization state changed.");
          if (poll.body.error === "slow_down" || poll.body.error === "authorization_pending" || (poll.ok && poll.body.status === "pending")) {
            if (poll.body.error === "slow_down") interval += 5_000;
            const retry = poll.retryAfter;
            if (retry) {
              const time = /^\d+$/u.test(retry) ? Number(retry) * 1_000 : Date.parse(retry) - Date.now();
              if (Number.isFinite(time)) interval = Math.max(interval, time);
            }
            continue;
          }
          if (!poll.ok) throw new Error("Device authorization was denied.");
          return tokens(poll.body, deviceSource);
        }
        throw new Error("Device authorization expired.");
      },
      async refresh(credential, signal) {
        const stored = grant(route.id, credential);
        if (!stored) throw new Error("Unknown device authorization source.");
        const refresh = required(credential.refresh);
        const { ok, body } = await post(stored.tokenUrl, { client_id: stored.clientId, grant_type: "refresh_token",
          ...(portal ? { scope: "inference:invoke" } : { refresh_token: refresh }) }, signal, portal ? refresh : undefined);
        if (!ok) throw new Error("Device authorization refresh failed.");
        return tokens(body, stored, credential.refresh);
      },
      async toAuth(credential) {
        if (!grant(route.id, credential)) throw new Error("Unknown device authorization source.");
        return { headers: { Authorization: "Bearer " + required(credential.access) } };
      }
    };
  }

  function isChinaPlanModel(providerId: string, modelId: string): boolean {
    return providerId === "minimax-cn-plan" && (modelId === "MiniMax-M2.7" || modelId === "MiniMax-M2.7-highspeed");
  }

  function discovered(route: Route, rows: readonly PiDeviceCatalogEntry[]): Model[] {
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    return rows.filter((row): row is PiDeviceModel => "displayName" in row
      && (route.id === "nous-portal" || route.id === "minimax-cn-plan" && row.modelId === "DeepSeek-Flash"))
      .map(row => {
        const reasoning = row.thinkingLevels.length > 0;
        return { type: "chat", id: row.modelId, name: row.displayName, api: route.api, provider: route.id, baseUrl: route.baseUrl,
          contextWindow: row.contextWindow, maxTokens: row.maxOutputTokens, input: row.supportsImages ? ["text", "image"] : ["text"],
          reasoning, thinkingLevelMap: Object.fromEntries(levels.map(level => [level, row.thinkingLevels.includes(level) ? level : null])),
          ...(reasoning && route.id === "minimax-cn-plan" ? { compat: { forceAdaptiveThinking: true } } : {}),
          cost: { input: row.cost.input ?? 0, output: row.cost.output ?? 0, cacheRead: row.cost.cacheRead ?? 0, cacheWrite: row.cost.cacheWrite ?? 0 },
          deviceModel: row } satisfies Model & { deviceModel: PiDeviceModel };
      });
  }

  function provider(id: string, base: Provider | undefined,
    options: { owner: Owner } | { modelIds: readonly string[]; models?: readonly PiDeviceModel[] }): Provider | undefined {
    const route = byId(id);
    const streams = route?.id === "nous-portal" ? completions : base;
    if (!route || !streams || base?.id !== route.provider) return undefined;
    const baseUrl = route.baseUrl;
    const models = (base?.getModels() ?? []).filter(model => model.provider === route.provider
      && model.api === "anthropic-messages" && model.baseUrl === baseUrl && !model.headers).map((model): Model => {
      const metered = isChinaPlanModel(route.id, model.id)
        && model.contextWindow === 204_800 && model.input.length === 1 && model.input[0] === "text";
      return { ...model, provider: id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(metered ? { contextWindow: 1_000_000, maxTokens: 524_288, input: ["text", "image"] } : {}) };
    });
    if (!models.length && route.id !== "nous-portal") return undefined;
    const catalog = "owner" in options ? options.owner.catalog : undefined;
    const getModels = () => {
      const current = "owner" in options ? grant(id, options.owner.credential()) : undefined;
      if ("owner" in options && !current) return [];
      const extra = "owner" in options ? catalog?.list(current!.grantId) : options.models;
      const scoped = models.map(model => {
        if (!isChinaPlanModel(route.id, model.id)) return model;
        const ceiling = extra?.find(row => row.modelId === model.id)?.contextWindowMax;
        return ceiling !== undefined && Number.isSafeInteger(ceiling) && ceiling > 0 && ceiling < model.contextWindow
          ? { ...model, contextWindow: ceiling } : model;
      });
      const known = [...scoped, ...discovered(route, extra ?? []).filter(row => !models.some(seed => seed.id === row.id))];
      return "owner" in options ? known : known.filter(model => options.modelIds.includes(model.id));
    };
    function checked(model: Model) {
      const known = getModels().find(candidate => candidate.id === model.id);
      if (!known || model.provider !== id || model.baseUrl !== baseUrl || model.api !== known.api) {
        throw new Error("Invalid device account model route.");
      }
      return known;
    }
    return {
      id, name: route.name, baseUrl, auth: { oauth: auth(route, "owner" in options ? options.owner : undefined) }, getModels,
      ...(catalog ? { refreshModels: async (context: Parameters<NonNullable<Provider["refreshModels"]>>[0]) => {
        if (!context.allowNetwork) return;
        if (context.credential?.type !== "oauth" || !grant(id, context.credential)
          || context.baseUrl && context.baseUrl !== route.baseUrl) throw new Error("Unverified device model source.");
        const update = await catalog.prepare(context.credential, context.signal);
        context.signal.throwIfAborted();
        if (!await context.publish({ update })) throw new Error("Device model source changed.");
      } } : {}),
      stream: (model, context, streamOptions) => streams.stream(checked(model), context, streamOptions),
      streamSimple: (model, context, streamOptions) => streams.streamSimple(checked(model), context, streamOptions)
    };
  }
  return { routes, byId, provider, grant, assertRefresh, isChinaPlanModel };
}

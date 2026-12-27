import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

type Provider = ReturnType<ModelRuntime["getProviders"]>[number];
type Model = ReturnType<Provider["getModels"]>[number];
type OAuth = NonNullable<Provider["auth"]["oauth"]>;
type Credential = Parameters<OAuth["toAuth"]>[0];

/**
 * Kept closure-free for the managed extension. Only the service can initiate
 * login. The worker can use or refresh the exact grant leased to its route.
 */
export function createPiDeviceAccounts() {
  const routes = [
    { id: "minimax-cn-plan", provider: "minimax-cn", name: "MiniMax Plan (China)", domain: "minimaxi.com",
      clientSetting: "JOKO_MINIMAX_CN_OAUTH_CLIENT_ID" },
    { id: "minimax-plan", provider: "minimax", name: "MiniMax Plan (Global)", domain: "minimax.io",
      clientSetting: "JOKO_MINIMAX_OAUTH_CLIENT_ID" }
  ] as const;
  type Route = typeof routes[number];
  const byId = (id: string) => routes.find(route => route.id === id);
  const endpoint = (route: Route) => "https://api." + route.domain;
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
    return { flow: "device_code", providerId: route.id, clientId, grantId,
      authorizationUrl: endpoint(route) + "/oauth/code", tokenUrl: endpoint(route) + "/oauth/token" };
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

  async function post(url: string, params: Record<string, string>, signal: AbortSignal) {
    signal.throwIfAborted();
    const request = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", credentials: "omit", signal: request,
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams(params).toString()
      });
      const body = await read(response);
      request.throwIfAborted();
      return { ok: response.ok, body };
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
    return { type: "oauth", access: required(body.access_token), refresh: required(body.refresh_token ?? previous),
      expires: expiry(body.expired_in), deviceSource };
  }

  function verificationUrl(route: Route, body: Record<string, unknown>) {
    const link = new URL(required(body.verification_uri_complete ?? body.verification_uri ?? body.verification_url, 4096));
    if (link.protocol !== "https:" || link.username || link.password || link.port || link.hash
      || [...link.searchParams.keys()].some(key => /^(?:access_token|refresh_token|id_token|client_secret|password|authorization)$/iu.test(key))
      || !["", "api.", "www.", "account.", "platform."].some(prefix => link.hostname === prefix + route.domain)) {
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

  type Owner = { readonly credential: () => unknown; readonly clientId?: string };
  function auth(route: Route, owner?: Owner): OAuth {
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
        const { ok, body } = await post(deviceSource.authorizationUrl, { client_id: clientId, response_type: "code",
          state, code_challenge_method: "S256", code_challenge: challenge, scope: "group_id profile model.completion" }, signal);
        if (!ok || body.error !== undefined || (body.state !== undefined && body.state !== state)) throw new Error("Device authorization failed.");
        const userCode = required(body.user_code, 256);
        const deviceCode = required(body.device_code ?? userCode, 2048);
        const end = expiry(body.expired_in);
        let interval = typeof body.interval === "number" && Number.isFinite(body.interval)
          ? Math.min(60_000, Math.max(2_000, body.interval)) : 2_000;
        notify({ type: "device_code", userCode, verificationUri: verificationUrl(route, body),
          expiresInSeconds: (end - Date.now()) / 1000, intervalSeconds: interval / 1000 });
        while (Date.now() < end) {
          await delay(Math.min(interval, end - Date.now()), signal);
          if (Date.now() >= end) break;
          const poll = await post(deviceSource.tokenUrl, { client_id: clientId,
            grant_type: "urn:ietf:params:oauth:grant-type:user_code", user_code: deviceCode, code_verifier: verifier }, signal);
          if (Date.now() >= end) break;
          if (poll.body.state !== undefined && poll.body.state !== state) throw new Error("Device authorization state changed.");
          if (poll.body.error === "slow_down") { interval = Math.min(60_000, interval + 5_000); continue; }
          if (poll.body.error === "authorization_pending" || (poll.ok && poll.body.status === "pending")) continue;
          if (!poll.ok) throw new Error("Device authorization was denied.");
          return tokens(poll.body, deviceSource);
        }
        throw new Error("Device authorization expired.");
      },
      async refresh(credential, signal) {
        const stored = grant(route.id, credential);
        if (!stored) throw new Error("Unknown device authorization source.");
        const { ok, body } = await post(stored.tokenUrl, { client_id: stored.clientId, grant_type: "refresh_token",
          refresh_token: required(credential.refresh) }, signal);
        if (!ok) throw new Error("Device authorization refresh failed.");
        return tokens(body, stored, credential.refresh);
      },
      async toAuth(credential) {
        if (!grant(route.id, credential)) throw new Error("Unknown device authorization source.");
        return { headers: { Authorization: "Bearer " + required(credential.access) } };
      }
    };
  }

  function provider(id: string, base: Provider | undefined, options: { owner: Owner } | { modelIds: readonly string[] }): Provider | undefined {
    const route = byId(id);
    if (!route || !base || base.id !== route.provider) return undefined;
    const baseUrl = endpoint(route) + "/anthropic";
    const models = base.getModels().filter(model => model.provider === route.provider
      && model.api === "anthropic-messages" && model.baseUrl === baseUrl && !model.headers).map((model): Model => {
      const legacy = route.id === "minimax-cn-plan" && (model.id === "MiniMax-M2.7" || model.id === "MiniMax-M2.7-highspeed")
        && model.contextWindow === 204_800 && model.input.length === 1 && model.input[0] === "text";
      return { ...model, provider: id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(legacy ? { contextWindow: 1_000_000, maxTokens: 524_288, input: ["text", "image"] } : {}) };
    });
    if (!models.length) return undefined;
    const getModels = () => "owner" in options
      ? grant(id, options.owner.credential()) ? models : []
      : models.filter(model => options.modelIds.includes(model.id));
    function checked(model: Model) {
      const known = getModels().find(candidate => candidate.id === model.id);
      if (!known || model.provider !== id || model.baseUrl !== baseUrl || model.api !== known.api) {
        throw new Error("Invalid device account model route.");
      }
      return known;
    }
    return {
      id, name: route.name, baseUrl, auth: { oauth: auth(route, "owner" in options ? options.owner : undefined) }, getModels,
      stream: (model, context, streamOptions) => base.stream(checked(model), context, streamOptions),
      streamSimple: (model, context, streamOptions) => base.streamSimple(checked(model), context, streamOptions)
    };
  }
  return { routes, byId, provider, grant, assertRefresh };
}

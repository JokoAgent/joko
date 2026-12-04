import { describe, expect, it, vi } from "vitest";
import {
  ClaudeCodeOAuthAccount,
  type ClaudeCodeCredentialPort
} from "./oauth-account.js";

describe("ClaudeCodeOAuthAccount secret projection", () => {
  it("derives pairing-scoped equality from the authenticated account and organization UUIDs and retires replaced proofs", async () => {
    const originalUuid = "12345678-9abc-4def-8012-3456789abcde", org = "23456789-abcd-4efa-8123-456789abcdef";
    let subject: string | undefined = originalUuid, revision = 1, profileCalls = 0;
    const login = (token: string) => JSON.stringify({ format: 1, type: "oauth", accessToken: token, refreshToken: "test-refresh", expiresAt: 1_000_000,
      scopes: ["user:inference", "user:profile"], subscriptionType: "team", rateLimitTier: null });
    let serialized = login("first-access");
    const owner = new ClaudeCodeOAuthAccount({ now: () => 1_000, fetch: async (url, init) => {
      if (url.toString() === "https://platform.claude.com/v1/oauth/token") {
        return Response.json({ access_token: "refreshed-access", refresh_token: "refreshed-token", expires_in: 3600, scope: "user:inference user:profile" });
      }
      expect(url.toString()).toBe("https://api.anthropic.com/api/oauth/profile");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + JSON.parse(serialized).accessToken); profileCalls++;
      return Response.json({ account: { uuid: subject, email: "private@example.org" }, organization: { uuid: org, organization_type: "claude_team" } });
    }, credentials: { fingerprintRevision: () => String(revision), readSerialized: async () => serialized,
      compareAndSet: async input => { if (serialized !== input.expected) return false; serialized = input.value; revision++; return true; },
      restoreExact: async () => false, deleteExact: async () => false } });
    try {
      const capture = () => owner.captureSubscriptionFingerprint("pair");
      const first = await capture(); expect(first?.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
      const request = new AbortController(), retained = await owner.captureSubscriptionFingerprint("pair", request.signal);
      request.abort(); expect(() => retained!.assertCurrent()).not.toThrow();
      expect((await capture())?.fingerprint).toBe(first?.fingerprint); expect(profileCalls).toBe(1);
      expect((await owner.captureSubscriptionFingerprint("another-pair"))?.fingerprint).not.toBe(first?.fingerprint);
      expect(serialized).not.toContain(originalUuid); expect(serialized).not.toContain("private@example.org");
      expect((await owner.readAccount(true)).authenticated).toBe(true);
      await vi.waitFor(() => expect(JSON.parse(serialized)).toMatchObject({ accessToken: "refreshed-access", subscriptionPrincipal: expect.any(String) }));
      expect(() => first!.assertCurrent()).toThrow();
      const refreshed = await capture(); expect(refreshed?.fingerprint).toBe(first?.fingerprint);
      subject = "3456789a-bcde-4fab-8234-56789abcdef0"; serialized = login("other-member"); revision++;
      expect(() => refreshed!.assertCurrent()).toThrow(); expect((await capture())?.fingerprint).not.toBe(first?.fingerprint);
      subject = undefined; serialized = login("no-subject"); revision++;
      expect(await capture()).toBeUndefined();
    } finally { await owner.dispose(); }
  });
  it("retains every observed token for the lifetime of the account owner", async () => {
    let serialized: string | undefined;
    const credentials: ClaudeCodeCredentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async () => false,
      restoreExact: async () => false,
      deleteExact: async () => false
    };
    const account = new ClaudeCodeOAuthAccount({
      credentials,
      now: () => 1_000,
      expiryMarginMs: 60_000
    });

    for (let index = 0; index < 80; index += 1) {
      serialized = JSON.stringify({
        format: 1,
        type: "oauth",
        accessToken: `access-${index}`,
        refreshToken: `refresh-${index}`,
        expiresAt: 1_000_000,
        scopes: ["user:inference"],
        subscriptionType: null,
        rateLimitTier: null
      });
      await account.readAccount(false);
    }

    expect(account.redactionValues()).toContain("access-0");
    expect(account.redactionValues()).toContain("refresh-0");
    expect(account.redactionValues()).toContain("access-79");
    expect(account.redactionValues()).toContain("refresh-79");
  });

  it("commits rotated tokens across a metadata-only compare-and-set conflict", async () => {
    const original = {
      format: 1,
      type: "oauth",
      accessToken: "access-before-refresh",
      refreshToken: "refresh-before-refresh",
      expiresAt: 2_000_000,
      scopes: ["user:inference"],
      subscriptionPrincipal: "a".repeat(64),
      subscriptionType: null,
      rateLimitTier: null
    } as const;
    let serialized: string | undefined = JSON.stringify(original);
    let injectMetadataConflict = true;
    const credentials: ClaudeCodeCredentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async (input) => {
        if (injectMetadataConflict) {
          injectMetadataConflict = false;
          serialized = JSON.stringify({
            ...original,
            subscriptionType: "max",
            rateLimitTier: "default_max"
          });
          return false;
        }
        if (serialized !== input.expected) return false;
        serialized = input.value;
        return true;
      },
      restoreExact: async () => false,
      deleteExact: async () => false
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString().includes("/v1/oauth/token")) {
        return new Response(JSON.stringify({
          access_token: "access-after-refresh",
          refresh_token: "refresh-after-refresh",
          expires_in: 3_600,
          scope: "user:inference"
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response("", { status: 503 });
    }) as unknown as typeof fetch;
    const account = new ClaudeCodeOAuthAccount({
      credentials,
      fetch: fetchImpl,
      now: () => 1_000,
      expiryMarginMs: 60_000
    });

    const identity = await account.readUsageIdentity();
    const snapshot = await account.readAccount(true);
    const stored = JSON.parse(serialized ?? "null") as Record<string, unknown>;

    expect(snapshot.authenticationState).toBe("authenticated");
    expect(stored["accessToken"]).toBe("access-after-refresh");
    expect(stored["refreshToken"]).toBe("refresh-after-refresh");
    expect(stored["subscriptionType"]).toBe("max");
    expect(stored["rateLimitTier"]).toBe("default_max");
    expect(stored["subscriptionPrincipal"]).toBe(original.subscriptionPrincipal);
    expect(await account.readUsageIdentity()).toBe(identity);
  });

  it("adopts the current credential when another account owner refreshed first", async () => {
    const original = { format: 1, type: "oauth", accessToken: "fixture-expired", refreshToken: "fixture-original-refresh",
      expiresAt: 999, scopes: ["user:inference"], subscriptionPrincipal: "b".repeat(64), subscriptionType: null, rateLimitTier: null };
    const newer = { ...original, accessToken: "fixture-current", refreshToken: "fixture-current-refresh", expiresAt: 2_000_000 };
    let serialized = JSON.stringify(original);
    const compareAndSet = vi.fn(async () => false);
    const account = new ClaudeCodeOAuthAccount({ credentials: {
      readSerialized: async () => serialized, compareAndSet, deleteExact: async () => false, restoreExact: async () => false
    }, now: () => 1_000, fetch: async () => {
      serialized = JSON.stringify(newer);
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    } });
    expect(await account.readAccount(true)).toMatchObject({ authenticated: true, authenticationState: "authenticated" });
    expect(compareAndSet).not.toHaveBeenCalled();
    const current = await account.runtimeAuthorization();
    try { expect(current?.environment["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(newer.accessToken); }
    finally { current?.release(); await account.dispose(); }
  });

  it("does not finish replacement quiescence before an entered credential mutation settles", async () => {
    const casEntered = deferred<void>();
    const releaseCas = deferred<void>();
    let serialized: string | undefined = JSON.stringify({
      format: 1,
      type: "oauth",
      accessToken: "access-before-quiesce",
      refreshToken: "refresh-before-quiesce",
      expiresAt: 2_000_000,
      scopes: ["user:inference"],
      subscriptionType: null,
      rateLimitTier: null
    });
    const credentials: ClaudeCodeCredentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async (input) => {
        casEntered.resolve(undefined);
        await releaseCas.promise;
        if (serialized !== input.expected) return false;
        serialized = input.value;
        return true;
      },
      restoreExact: async () => false,
      deleteExact: async () => false
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      access_token: "access-after-quiesce",
      refresh_token: "refresh-after-quiesce",
      expires_in: 3_600,
      scope: "user:inference"
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })) as unknown as typeof fetch;
    const account = new ClaudeCodeOAuthAccount({
      credentials,
      fetch: fetchImpl,
      now: () => 1_000,
      expiryMarginMs: 60_000
    });

    const refreshing = account.readAccount(true);
    await casEntered.promise;
    let quiesced = false;
    const quiescing = account.quiesceForReplacement().then(() => { quiesced = true; });
    await Promise.resolve();

    expect(quiesced).toBe(false);
    releaseCas.resolve(undefined);
    await Promise.all([refreshing, quiescing]);
    expect(quiesced).toBe(true);
    expect(await refreshing).toMatchObject({ authenticated: false });
  });

  it("rejects a browser authorization without inference scope before credential commit", async () => {
    let serialized: string | undefined;
    const compareAndSet = vi.fn(async () => false);
    const credentials: ClaudeCodeCredentialPort = {
      readSerialized: async () => serialized,
      compareAndSet,
      restoreExact: async () => false,
      deleteExact: async () => false
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      access_token: "access-without-inference",
      refresh_token: "refresh-without-inference",
      expires_in: 3_600,
      scope: "user:profile"
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })) as unknown as typeof fetch;
    const account = new ClaudeCodeOAuthAccount({ credentials, fetch: fetchImpl });
    const login = await account.beginLogin();
    const authorization = new URL(login.url);
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    callback.searchParams.set("code", "authorization-code");

    await fetch(callback);
    const observation = account.readLoginOutcome(login.loginId);
    await account.dispose();

    expect(observation).toEqual({
      outcome: "error",
      failureReason: "not_a_subscription"
    });
    expect(serialized).toBeUndefined();
    expect(compareAndSet).not.toHaveBeenCalled();
  });
});

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

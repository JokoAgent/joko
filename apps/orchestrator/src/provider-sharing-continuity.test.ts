import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isTransientProviderShareRefreshError,
  PROVIDER_SHARE_AUTHORITY_GRACE_MS,
  ProviderShareAuthorityContinuity,
} from "./provider-sharing-continuity.js";

describe("ProviderShareAuthorityContinuity", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deducts actual suspension once across a slow confirmation and never restores exhausted authority", () => {
    let wall = 10_000, mono = 100, suspended = 0;
    const time = new ProviderShareAuthorityContinuity(vi.fn(), { wall: () => wall, mono: () => mono, suspendedMs: () => suspended });
    try {
      time.confirm("original", time.now());
      wall += 20_000; mono += 20_000;
      const start = time.now();
      wall += 600_000; mono += 600_000; suspended += 590_000;
      expect(time.confirm("second", start)).toBe(110_000);
      expect(time.remainingMs("original")).toBe(90_000);
      wall -= 200_000; mono += 90_000;
      expect(time.remainingMs("original")).toBe(0);
      expect(time.remainingMs("second")).toBe(20_000);
      suspended += 90_000;
      expect(time.remainingMs("original")).toBe(0);
      wall += 999_000;
      expect(time.remainingMs("second")).toBe(0);
    } finally { time.stop(); }
  });

  it("tracks bounded grace using both wall and monotonic clocks without double-deducting or resurrecting on clock rollback", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const expired = vi.fn();
    const continuity = new ProviderShareAuthorityContinuity(expired, {
      wall: () => wall,
      mono: () => mono,
    });
    try {
      const start = continuity.now();
      wall += 45_000;
      mono += 45_000;
      const initialRemaining = continuity.confirm("join-1", start);
      expect(initialRemaining).toBe(PROVIDER_SHARE_AUTHORITY_GRACE_MS - 45_000);
      expect(continuity.remainingMs("join-1")).toBe(75_000);

      // Advance 74_999ms: still within grace
      wall += 74_999;
      mono += 74_999;
      expect(continuity.remainingMs("join-1")).toBe(1);
      expect(continuity.expiredIds().has("join-1")).toBe(false);

      // Advance 1ms: latched expired
      wall += 1;
      mono += 1;
      expect(continuity.remainingMs("join-1")).toBe(0);
      expect(continuity.expiredIds().has("join-1")).toBe(true);

      // Backward wall-clock jump must NOT revive an already-latched share
      wall -= 500_000;
      expect(continuity.remainingMs("join-1")).toBe(0);
      expect(continuity.expiredIds().has("join-1")).toBe(true);
    } finally {
      continuity.stop();
    }
  });

  it("expires immediately when a confirmation request already exceeded the grace window or wall clock jumps forward", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const continuity = new ProviderShareAuthorityContinuity(vi.fn(), {
      wall: () => wall,
      mono: () => mono,
    });
    try {
      const staleStart = continuity.now();
      wall += PROVIDER_SHARE_AUTHORITY_GRACE_MS + 1;
      mono += PROVIDER_SHARE_AUTHORITY_GRACE_MS + 1;
      expect(continuity.confirm("stale-join", staleStart)).toBe(0);
      expect(continuity.remainingMs("stale-join")).toBe(0);

      const freshStart = continuity.now();
      expect(continuity.confirm("jump-join", freshStart)).toBe(PROVIDER_SHARE_AUTHORITY_GRACE_MS);
      // Forward wall-clock jump alone expires budget even when monotonic barely advances
      wall += PROVIDER_SHARE_AUTHORITY_GRACE_MS;
      mono += 5;
      expect(continuity.remainingMs("jump-join")).toBe(0);
      expect(continuity.expiredIds().has("jump-join")).toBe(true);
    } finally {
      continuity.stop();
    }
  });

  it("notifies listeners via bounded expiry timer when grace elapses", async () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const continuity = new ProviderShareAuthorityContinuity(expired, undefined, 5_000);
    try {
      continuity.confirm("join-timer", continuity.now());
      await vi.advanceTimersByTimeAsync(4_999);
      expect(expired).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(expired).toHaveBeenCalledTimes(1);
      expect(continuity.remainingMs("join-timer")).toBe(0);
    } finally {
      continuity.stop();
    }
  });

  it("classifies transient refresh failures distinctly from auth and validation rejections", () => {
    expect(isTransientProviderShareRefreshError(new ConnectError("offline", Code.Unavailable))).toBe(true);
    expect(isTransientProviderShareRefreshError(new ConnectError("timeout", Code.DeadlineExceeded))).toBe(true);
    expect(isTransientProviderShareRefreshError(new ConnectError("rate limit", Code.ResourceExhausted))).toBe(true);
    expect(isTransientProviderShareRefreshError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientProviderShareRefreshError(new Error("socket", { cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(isTransientProviderShareRefreshError({ status: 503 })).toBe(true);
    expect(isTransientProviderShareRefreshError({ statusCode: 429 })).toBe(true);

    expect(isTransientProviderShareRefreshError(new ConnectError("revoked", Code.PermissionDenied))).toBe(false);
    expect(isTransientProviderShareRefreshError(new ConnectError("expired", Code.Unauthenticated))).toBe(false);
    expect(isTransientProviderShareRefreshError(new ConnectError("invalid", Code.InvalidArgument))).toBe(false);
    expect(isTransientProviderShareRefreshError(new ConnectError("precondition", Code.FailedPrecondition))).toBe(false);
    expect(isTransientProviderShareRefreshError({ status: 401 })).toBe(false);
    expect(isTransientProviderShareRefreshError({ status: 403 })).toBe(false);
  });
});

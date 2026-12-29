import { create } from "@bufbuild/protobuf";
import { DecideDesktopLocalAgentAccessResponseSchema, ListDesktopLocalAgentsResponseSchema, LocalAgentAccessDecision } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { LocalAgentReviewOwner } from "./local-agent-review.js";

afterEach(() => vi.useRealTimers());

function fixture() {
  const owner = new LocalAgentReviewOwner();
  const request = { requestId: "original", requestModelRoutes: false, expiresAtUnixMs: BigInt(Date.now() + 30_000),
    application: { clientId: "example.client", displayName: "Example", version: "1.1" } };
  const list = () => create(ListDesktopLocalAgentsResponseSchema, { requests: [request] });
  const rpc = {
    listDesktopLocalAgents: vi.fn(async () => list()),
    decideDesktopLocalAgentAccess: vi.fn(async () => create(DecideDesktopLocalAgentAccessResponseSchema))
  };
  const abort = new AbortController();
  const publish = vi.fn<(nonce: string) => void>();
  const current = vi.fn();
  const review = () => owner.review("main", request.requestId, rpc, abort.signal, current, publish);
  return { owner, request, rpc, abort, publish, current, review };
}

const once = { decision: LocalAgentAccessDecision.ONCE, createVisibleSessions: true };
const always = { decision: LocalAgentAccessDecision.ALWAYS, createVisibleSessions: false };
const deny = { decision: LocalAgentAccessDecision.DENY, createVisibleSessions: false };

it.each([once, always, deny])("checks the original pending application twice and consumes the focused decision once (%s)", async choice => {
  const f = fixture();
  const review = f.review();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
  const nonce = f.publish.mock.calls[0]![0];
  expect(f.owner.answer("other", nonce, choice)).toBe(false);
  expect(f.owner.answer("main", f.request.requestId, choice)).toBe(false);
  expect(f.rpc.decideDesktopLocalAgentAccess).not.toHaveBeenCalled();
  expect(f.owner.answer("main", nonce, choice)).toBe(true);
  expect(f.owner.answer("main", nonce, undefined)).toBe(false);
  await review;
  expect(f.rpc.listDesktopLocalAgents).toHaveBeenCalledTimes(2);
  expect(f.rpc.decideDesktopLocalAgentAccess).toHaveBeenCalledExactlyOnceWith(
    { requestId: "original", ...choice }, { signal: f.abort.signal });
});

it.each([true, { ...once, decision: 987 }, { ...once, createVisibleSessions: "true" }, { ...deny, createVisibleSessions: true }])(
  "refuses malformed answers without leaving the document blocked (%s)", async choice => {
    const f = fixture();
    const review = f.review();
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
    expect(f.owner.answer("main", f.publish.mock.calls[0]![0], choice)).toBe(false);
    await review;
    expect(f.rpc.decideDesktopLocalAgentAccess).not.toHaveBeenCalled();
  });

it("acknowledges the model scope from the original application review", async () => {
  const f = fixture();
  f.request.requestModelRoutes = true;
  const review = f.review();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
  f.owner.answer("main", f.publish.mock.calls[0]![0], { ...once, requestId: "forged", allowModelRoutes: false });
  await review;
  expect(f.rpc.decideDesktopLocalAgentAccess).toHaveBeenCalledExactlyOnceWith(
    { requestId: "original", ...once, allowModelRoutes: true }, { signal: f.abort.signal });
});

it.each(["changed", "version", "model scope", "cancelled", "lost focus", "replaced"])("does not commit an answer when the application or document has %s", async reason => {
  const f = fixture();
  const review = f.review();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
  if (reason === "changed") f.request.application.clientId = "different.client";
  if (reason === "version") f.request.application.version = "1.2";
  if (reason === "model scope") f.request.requestModelRoutes = true;
  if (reason === "cancelled") f.rpc.listDesktopLocalAgents.mockResolvedValue(create(ListDesktopLocalAgentsResponseSchema));
  if (reason === "lost focus") f.current.mockImplementation(() => { throw new Error("Unfocused"); });
  if (reason === "replaced") f.request.expiresAtUnixMs += 1n;
  f.owner.answer("main", f.publish.mock.calls[0]![0], always);
  await expect(review).rejects.toThrow();
  expect(f.rpc.decideDesktopLocalAgentAccess).not.toHaveBeenCalled();
});

it.each(["timeout", "dismiss", "navigation"])("retires the prompt on %s and refuses concurrent and late answers", async reason => {
  vi.useFakeTimers();
  const f = fixture();
  const review = f.review();
  await vi.advanceTimersByTimeAsync(0);
  const nonce = f.publish.mock.calls[0]![0];
  await expect(f.review()).rejects.toThrow(/reviewed/u);
  if (reason === "timeout") await vi.advanceTimersByTimeAsync(30_000);
  else if (reason === "dismiss") expect(f.owner.answer("main", nonce, undefined)).toBe(true);
  else f.abort.abort();
  await review;
  expect(f.owner.answer("main", nonce, once)).toBe(false);
  expect(f.rpc.decideDesktopLocalAgentAccess).not.toHaveBeenCalled();
});

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { DesktopSetupCredentialNoticeSchema, SetupCredentialTransferKind as Kind } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopSetupCredentialNotices } from "../src/setup-credential-notices.js";

function fixture() {
  const navigate = vi.fn(), notify = vi.fn(), prompt = vi.fn();
  const status = { focused: false, private: false, live: true };
  const notices = new DesktopSetupCredentialNotices({
    current: () => status.live, focused: () => status.focused, privateScreen: () => status.private, chinese: () => false,
    navigate, notify, prompt
  });
  const row = (kind = Kind.MCP) => {
    const transferId = randomUUID();
    return create(DesktopSetupCredentialNoticeSchema, { transferId, kind, confirmationCode: "E0C29B18",
      requesterDeviceName: "Second\ncomputer", expiresAt: timestampFromMs(Date.now() + 10_000) });
  };
  return { row, notify, navigate, prompt, notices, status };
}

afterEach(() => vi.useRealTimers());

it("notifies only the unfocused owner once per pending review and opens the original settings without approving", () => {
  const { row, notify, navigate, prompt, notices } = fixture();
  const first = row(), second = row(Kind.PROVIDER);
  notices.update([first, second]); notices.update([first, second]);
  expect(prompt).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(2);
  const [a, b] = notify.mock.calls.map(args => args[0]);
  expect(a.body).toContain(first.confirmationCode);
  expect(a.body).not.toContain(first.transferId);
  expect(a.body).not.toContain("\n");
  expect(navigate).not.toHaveBeenCalled();
  notices.update([second]);
  expect(a.signal.aborted).toBe(true);
  a.open(); b.open(); b.open();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("providers");
  notices.clear();
});

it("suppresses private-screen notices, cancels existing ones on entry, and rejects late callbacks", () => {
  const { row, notify, navigate, prompt, notices, status } = fixture();
  const first = row(), second = row(Kind.PLUGIN);
  notices.update([first]);
  status.private = true;
  notices.hide();
  notices.update([first, second]);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(prompt).not.toHaveBeenCalled();
  const original = notify.mock.calls[0]![0];
  expect(original.signal.aborted).toBe(true);
  status.private = false;
  notices.update([first, second]); original.open();
  expect(navigate).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(1);
  notices.clear();
});

it("keeps a focused review in the original window and retires it at expiry or authority loss", () => {
  vi.useFakeTimers();
  const { row, notify, navigate, prompt, notices, status } = fixture();
  status.focused = true;
  const first = row(Kind.BUILTIN);
  notices.update([first, ...["incorrect", "00123aBc", "ABCDEFGH", "01234", "AABBCCDD0", "0123\nABC"].map(confirmationCode =>
    ({ ...row(), confirmationCode })), row(Kind.UNSPECIFIED)]);
  expect(notify).not.toHaveBeenCalled();
  expect(prompt).toHaveBeenCalledTimes(1);
  const original = prompt.mock.calls[0]![0];
  vi.advanceTimersByTime(10_001);
  expect(original.signal.aborted).toBe(true);
  original.open();
  notices.update([row(Kind.PLUGIN)]);
  status.live = false;
  prompt.mock.calls[1]![0].open();
  notices.update([]);
  expect(prompt.mock.calls[1]![0].signal.aborted).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
});

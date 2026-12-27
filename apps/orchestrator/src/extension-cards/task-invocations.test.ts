import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { ExtensionTaskInvocations } from "./task-invocations.js";

it("counts only accepted invocations and scopes task usage to the original live installation and usage generation", () => {
  const store = new OperationalStore(":memory:");
  try {
    let now = 0;
    const ledger = new ExtensionTaskInvocations(store, () => now);
    const subject = { extensionId: "extension_0123456789abcdef0123456789abcdef", packageName: "@sample/plugin" };
    const accepted = ledger.begin("instance", subject);
    expect(() => ledger.begin("instance", subject, accepted.id)).toThrow("invocation");
    expect(store.readExtensionUsage(subject).callsLast7Days).toBe(0n);
    accepted.accept();
    accepted.accept();
    const child = ledger.begin("instance", subject, accepted.id);
    expect(child.id).toBe(accepted.id);
    child.assertCurrent(); child.accept();
    expect(store.readExtensionUsage(subject).callsLast7Days).toBe(1n);
    expect(() => ledger.begin("replacement", subject, accepted.id)).toThrow("invocation");
    expect(() => ledger.begin("instance", { ...subject, packageName: "@sample/other" }, accepted.id)).toThrow("invocation");
    expect(() => ledger.begin("instance", { ...subject, extensionId: "other" }, accepted.id)).toThrow("invocation");
    now += 600_000;
    expect(() => child.assertCurrent()).toThrow("invocation");
    expect(() => ledger.begin("instance", subject, accepted.id)).toThrow("invocation");
    const fresh = ledger.begin("instance", subject);
    fresh.accept();
    const pending = ledger.begin("instance", subject);
    const linked = ledger.begin("instance", subject, fresh.id);
    expect(store.clearExtensionUsage(subject, 0n)).toBe(true);
    expect(() => linked.assertCurrent()).toThrow("invocation");
    pending.accept();
    expect(() => ledger.begin("instance", subject, pending.id)).toThrow("invocation");
    expect(store.readExtensionUsage(subject).callsLast7Days).toBe(0n);
  } finally { store.close(); }
});

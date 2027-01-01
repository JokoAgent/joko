import { expect, it, vi } from "vitest";
import { orderedGroups, setGroupPinned } from "./PartnerGroupPins.js";

it("pins newest first per device profile and applies concurrent updates without losing another group", async () => {
  const saved = new Map<string, string>();
  let previous = Promise.resolve();
  const owner = { navigator: { locks: { request: (_key: string, operation: () => Promise<void>) => previous = previous.then(operation) } },
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    dispatchEvent: () => true } as unknown as Window;
  const profile = { id: "profile", serverId: "server", deviceId: "device", origin: "https://local.example" };
  const clock = vi.spyOn(Date, "now").mockReturnValue(1234);
  try {
    await Promise.all([setGroupPinned(profile, "a", true, { owner }), setGroupPinned(profile, "b", true, { owner })]);
    await setGroupPinned(profile, "a", true, { owner });
    const pins: [string, number][] = JSON.parse([...saved.values()][0]!);
    expect(pins).toEqual([["a", 1234], ["b", 1235]]);
    expect(orderedGroups(["c", "a", "b", "d"], new Map(pins), id => id)).toEqual(["b", "a", "c", "d"]);
    await setGroupPinned({ ...profile, deviceId: "another" }, "c", true, { owner });
    await setGroupPinned(profile, "a", false, { owner });
    expect([...saved.values()].map(raw => JSON.parse(raw))).toEqual([[["b", 1235]], [["c", 1234]]]);
  } finally { clock.mockRestore(); }
});

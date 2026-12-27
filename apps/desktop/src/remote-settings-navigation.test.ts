import { expect, it, vi } from "vitest";
import { RemoteSettingsNavigation } from "./remote-settings-navigation.js";

it("requires a single claimed, mounted settings page on the original control and document with no retry on timeout", async () => {
  vi.useFakeTimers();
  try {
    const owner = new RemoteSettingsNavigation();
    const publish = vi.fn();
    const abort = new AbortController();
    const input = { document: "original", signal: abort.signal, current: () => true, publish,
      link: "joko://settings-link/general?device=node" };
    const pending = owner.open(input);
    const id = publish.mock.calls[0]![0];
    expect(owner.claim("replacement", id)).toBe(false);
    expect(owner.finish(input.document, id, true)).toBe(false);
    expect(owner.claim(input.document, id)).toBe(true);
    expect(owner.claim(input.document, id)).toBe(false);
    expect(await owner.open(input)).toBe(false);
    expect(owner.finish("replacement", id, true)).toBe(false);
    expect(owner.finish(input.document, id, true)).toBe(true);
    expect(await pending).toBe(true);
    expect(owner.finish(input.document, id, true)).toBe(false);
    expect(publish).toHaveBeenCalledExactlyOnceWith(id, input.link);
    for (const reason of ["timeout", "revoked", "aborted"]) {
      let valid = true;
      publish.mockClear();
      const open = owner.open({ ...input, current: () => valid });
      const next = publish.mock.calls[0]![0];
      expect(owner.claim(input.document, next)).toBe(true);
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(8_000);
      if (reason === "aborted") abort.abort();
      if (reason === "revoked") valid = false;
      expect(owner.finish(input.document, next, true)).toBe(false);
      expect(await open).toBe(false);
      expect(publish.mock.calls).toEqual([[next, input.link], [next]]);
    }
  } finally { vi.useRealTimers(); }
});

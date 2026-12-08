import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "undici";
import { RealtimeVoiceSession } from "./realtime-session.js";

describe("RealtimeVoiceSession graceful WebSocket close", () => {
  it("sends a 1000 close frame before aborting the transport signal", async () => {
    const order: string[] = [];
    const listeners = new Map<string, Set<(event?: unknown) => void>>();
    const emit = (type: string, event?: unknown) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    };
    const fakeSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      addEventListener(type: string, fn: (event?: unknown) => void, options?: { once?: boolean }) {
        const set = listeners.get(type) ?? new Set();
        listeners.set(type, set);
        if (options?.once) {
          const wrapped = (event?: unknown) => {
            set.delete(wrapped);
            fn(event);
          };
          set.add(wrapped);
        } else {
          set.add(fn);
        }
      },
      removeEventListener(type: string, fn: (event?: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      send(raw: string) {
        const parsed = JSON.parse(raw) as { type?: string };
        if (parsed.type === "session.update") {
          queueMicrotask(() => emit("message", { data: JSON.stringify({ type: "session.updated" }) }));
        }
      },
      close(code?: number) {
        order.push(`socket.close(${code ?? "none"})`);
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => emit("close", { code: code ?? 1005 }));
      }
    };

    let dialSignal: AbortSignal | undefined;
    const session = new RealtimeVoiceSession(
      { url: "wss://realtime.example/v1/realtime", headers: {}, protocol: "openai-realtime", modelId: "gpt-realtime" },
      "alloy",
      "Be concise.",
      () => undefined,
      () => undefined,
      async (_binding, signal) => {
        dialSignal = signal;
        signal.addEventListener("abort", () => order.push("signal.abort"), { once: true });
        queueMicrotask(() => emit("open"));
        return fakeSocket as unknown as WebSocket;
      }
    );

    await session.open("conversation");
    expect(dialSignal?.aborted).toBe(false);
    session.close();
    expect(() => session.check()).toThrow("realtime_unavailable");
    expect(order[0]).toBe("socket.close(1000)");
    await vi.waitFor(() => expect(order).toEqual(["socket.close(1000)", "signal.abort"]));
  });
});

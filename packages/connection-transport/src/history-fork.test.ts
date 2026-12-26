import { createRouterTransport } from "@connectrpc/connect";
import { SessionService } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { readHistoryForkSource } from "./history-fork.js";

const anchor = { expectedGeneration: 4n, messageId: "message", eventId: "done" };
const location = { sessionId: "original", ...anchor };

describe("retained history fork selection", () => {
  it.each(["current", "older-node", "guest", "archived", "hidden", "stale", "changed-task",
    "wrong-event", "wrong-message", "old-anchor", "missing-model", "mixed-speed"])("checks the complete response (%s)", async mode => {
    const transport = createRouterTransport(router => router.service(SessionService, {
      getSession(request) {
        expect(request).toMatchObject({ sessionId: location.sessionId, historyForkAnchor: anchor });
        expect(request.messageRewindOperationId).toBeUndefined();
        const session = { sessionId: mode === "changed-task" ? "another" : location.sessionId,
          nativeBinding: { runtimeGeneration: mode === "stale" ? 5n : anchor.expectedGeneration },
          historyForkSourceAllowed: mode !== "guest", archived: mode === "archived", hidden: mode === "hidden" };
        if (mode === "older-node") return { session };
        return { session, historyForkAnchor: { messageId: mode === "wrong-message" ? "other" : anchor.messageId,
          eventId: mode === "wrong-event" ? "other" : anchor.eventId,
          expectedGeneration: mode === "old-anchor" ? 3n : anchor.expectedGeneration },
          historyForkSource: { backendId: "first", model: { model: { providerId: "service", modelId: mode === "missing-model" ? "" : "text" },
            effortId: "high", fastMode: mode === "mixed-speed", ultrafastMode: true } } };
      }
    }));
    const hint = await readHistoryForkSource(transport, location, new AbortController().signal);
    if (mode === "current") expect(hint).toEqual({ backendId: "first", providerId: "service",
      modelId: "text", effortId: "high", fastMode: "ultrafast" });
    else expect(hint).toBeUndefined();
  });
});

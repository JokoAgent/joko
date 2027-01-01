import { describe, expect, it, vi } from "vitest";
import {
  emptyMobileComposerDraft,
  insertMobileStructuredClipboardText,
  mobileComposerInput,
  mobileComposerDraftsEqual
} from "./mobile-composer-document";
import { enrichMobileComposerRouteReferences } from "./mobile-composer-route-enrichment";

describe("mobile composer task-link enrichment", () => {
  it("resolves every pending atom once, skips explicit labels, and preserves the final caret", async () => {
    const inserted = insertMobileStructuredClipboardText(
      emptyMobileComposerDraft(),
      { start: 0, end: 0 },
      "#/tasks/one [Explicit](#/tasks/two) #/tasks/three?message=message-three #/projects/mobile D:\\repo\\src\\main.ts",
      (index) => `route-${index}`,
      { workspacePath: {
        workspaceId: "workspace-one",
        serverPathDisplay: "D:\\repo",
        resolutions: [{
          candidateRelativePath: "src/main.ts",
          relativePath: "src/main.ts",
          directory: false
        }]
      } }
    );
    const resolver = vi.fn(async (target: { readonly kind: "session" | "message" | "project" }) =>
      target.kind === "session" ? "Task One"
        : target.kind === "project" ? "Mobile Project" : "Resolved message body");

    const enriched = await enrichMobileComposerRouteReferences(
      inserted.draft,
      inserted.selection,
      inserted.insertedAtomIds,
      resolver
    );

    expect(resolver).toHaveBeenCalledTimes(3);
    expect(enriched.draft.text).toBe(
      "[Task One](#/tasks/one) [Explicit](#/tasks/two) #/tasks/three?message=message-three [Mobile Project](#/projects/mobile) @src/main.ts"
    );
    expect(enriched.draft.atoms).toMatchObject([
      { atomId: "route-0", displayText: "Task One", serialized: "[Task One](#/tasks/one)" },
      { atomId: "route-1", displayText: "Explicit", serialized: "[Explicit](#/tasks/two)" },
      { atomId: "route-2", displayText: "Resolved message body", serialized: "#/tasks/three?message=message-three" },
      { atomId: "route-3", routeKind: "project", displayText: "Mobile Project", serialized: "[Mobile Project](#/projects/mobile)" },
      {
        atomId: "route-4", routeKind: "path", workspaceId: "workspace-one",
        relativePath: "src/main.ts", displayText: "src/main.ts", serialized: "@src/main.ts"
      }
    ]);
    expect(enriched.selection).toEqual({
      start: enriched.draft.text.length,
      end: enriched.draft.text.length
    });
  });

  it("hydrates a public task title and binds only an exact owner message to the authoritative input range", async () => {
    const task = "joko://task/other?server=node";
    const href = "joko://task/current?message=m&event=e&server=node";
    const original = "#/tasks/current?message=m&event=e";
    const foreign = href.replace("server=node", "server=peer");
    const inserted = insertMobileStructuredClipboardText(emptyMobileComposerDraft(), { start: 0, end: 0 },
      "📚 " + task + "， [text](" + href + ") " + foreign + "。", index => "paste-" + index,
      { messageOwner: { serverId: "node", sessionId: "current", profileId: "profile" } });
    expect(inserted.insertedAtomIds).toHaveLength(3);
    const resolved = await enrichMobileComposerRouteReferences(inserted.draft, inserted.selection, inserted.insertedAtomIds,
      async target => target.href === task ? "Other task" : target.href === original ? "[Text] @user" : undefined);
    expect(resolved.draft.atoms).toMatchObject([
      { href: task, displayText: "Other task" },
      { href: original, displayText: "Text ＠user", referenceMessage: true },
      { href: foreign, serialized: foreign }
    ]);
    const input = mobileComposerInput(resolved.draft);
    const body = input.parts[0]!.content.value as string;
    expect(body).toBe("📚 [Other task](" + task + ")， " + original + " " + foreign + "。");
    const start = body.indexOf(original);
    expect(input.messageReferences).toMatchObject([{ start, end: start + original.length, sourceSessionId: "current",
      messageId: "m", eventId: "e" }]);
    expect(resolved.selection.end).toBe(body.length);
  });

  it("retains public wire links without body authority outside the same ordinary task", () => {
    const href = "joko://task/current?message=m&event=e&server=node";
    for (const value of [href, href.replace("current", "other"), href + "&profile=foreign", href.replace("&event=e", ""),
      href.replace("&server=node", "")]) {
      const result = insertMobileStructuredClipboardText(emptyMobileComposerDraft(), { start: 0, end: 0 },
        value, () => "link", value === href ? {} : { messageOwner: { sessionId: "current", serverId: "node", profileId: "local" } });
      expect(result.draft.atoms).toMatchObject([{ href: value, serialized: value }]);
      expect(mobileComposerInput(result.draft).messageReferences).toEqual([]);
    }
  });

  it("keeps the immediate sanitized links when resolution fails", async () => {
    const inserted = insertMobileStructuredClipboardText(
      emptyMobileComposerDraft(),
      { start: 0, end: 0 },
      "https://user:pass@example.test/?token=secret#/tasks/one",
      () => "route"
    );
    const enriched = await enrichMobileComposerRouteReferences(
      inserted.draft,
      inserted.selection,
      inserted.insertedAtomIds,
      async () => { throw new Error("offline"); }
    );
    expect(mobileComposerDraftsEqual(enriched.draft, inserted.draft)).toBe(true);
    expect(JSON.stringify(enriched.draft)).not.toContain("secret");
    expect(JSON.stringify(enriched.draft)).not.toContain("user:pass");
  });
});

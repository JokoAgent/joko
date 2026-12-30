import { RuntimeCommandInputMode, RuntimeCommandSource } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { fromProtoRuntimeCommand, toProtoRuntimeCommand } from "./proto-mapper.js";

import {
  materializedRuntimeCommands,
  normalizeRuntimeCommands,
  runtimeCommandsObservation,
  sameRuntimeCommands
} from "./runtime-command-state.js";

describe("runtime command state", () => {
  it("redacts, sorts, and deterministically deduplicates Backend observations", () => {
    const commands = normalizeRuntimeCommands([
      { name: "zeta", description: "https://example.test?token=secret-value", source: "skill", inputMode: "text", path: "z/SKILL.md", loaded: true },
      { name: "alpha", description: "second", source: "prompt", inputMode: "text", path: "a.md", loaded: false },
      { name: "alpha", description: "first", source: "prompt", inputMode: "text", path: "a.md", loaded: true }
    ]);

    expect(commands).toEqual([
      { name: "alpha", description: "first", source: "prompt", inputMode: "text", path: "a.md", loaded: true },
      expect.objectContaining({ name: "zeta", source: "skill", inputMode: "text", loaded: true })
    ]);
    expect(commands[1]?.description).not.toContain("secret-value");
    expect(sameRuntimeCommands(commands, normalizeRuntimeCommands([...commands].reverse()))).toBe(true);
  });

  it("preserves the original plugin command version through observation, events and v1 without exporting its path", () => {
    const extensionResource = { discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: "9007199254740993", sessionGeneration: 5 };
    const source = { name: "inspect", description: "", source: "extension" as const, inputMode: "text" as const,
      resourceId: "bundle", path: "/private/bundle/tool.ts", loaded: true, extensionResource };
    const observed = runtimeCommandsObservation(5, [source], 15);
    const restored = materializedRuntimeCommands(JSON.parse(JSON.stringify(observed)))!;
    expect(restored.commands).toEqual([source]);
    const wire = toProtoRuntimeCommand(restored.commands[0]!, "task");
    expect(wire).not.toHaveProperty("path");
    expect(wire.extensionResource).toMatchObject({ resourceVersion: 9007199254740993n, sessionGeneration: 5n });
    const { path: _privatePath, ...visible } = source;
    expect(fromProtoRuntimeCommand(wire)).toEqual(visible);
    for (const change of [{ resourceVersion: "9" }, { sessionGeneration: 6 }, { discoveredRevision: "sha256:" + "b".repeat(64) }]) {
      expect(sameRuntimeCommands([source], [{ ...source, extensionResource: { ...extensionResource, ...change } }])).toBe(false);
    }
    for (const change of [{ loaded: false }, { source: "skill" as const }, { resourceId: "" },
      { extensionResource: { ...extensionResource, resourceVersion: "0" } }, { extensionResource: { ...extensionResource, sessionGeneration: 0 } },
      { extensionResource: { ...extensionResource, discoveredRevision: "/private" } }]) {
      expect(() => normalizeRuntimeCommands([{ ...source, ...change }])).toThrow();
    }
  });

  it("fails closed for malformed persisted catalogs", () => {
    expect(() => normalizeRuntimeCommands([
      { name: "/forged", description: "", source: "prompt", inputMode: "text", loaded: true }
    ])).toThrow(/invalid invocation name/u);
    expect(materializedRuntimeCommands({
      format: 1,
      generation: 1,
      observedAt: 1,
      commands: [{ name: "bad name", description: "", source: "prompt", inputMode: "text", loaded: true }]
    })).toBeUndefined();
    expect(runtimeCommandsObservation(2, [
      { name: "review", description: "Review", source: "extension", inputMode: "text", loaded: true }
    ], 10)).toMatchObject({ format: 1, generation: 2, observedAt: 10 });
  });

  it("keeps exact Resource ownership in command identity and equality", () => {
    const commands = normalizeRuntimeCommands([
      { name: "navigate", description: "First", source: "extension", inputMode: "text", path: "extension.ts", resourceId: "resource-a", loaded: true },
      { name: "navigate", description: "Second", source: "extension", inputMode: "text", path: "extension.ts", resourceId: "resource-b", loaded: true }
    ]);

    expect(commands).toHaveLength(2);
    expect(commands.map((command) => command.resourceId)).toEqual(["resource-a", "resource-b"]);
    expect(sameRuntimeCommands(commands, commands.map((command, index) => index === 0
      ? { ...command, resourceId: "resource-changed" }
      : command))).toBe(false);
  });

  it("round-trips a Backend text command through the saved v1 catalog and client projection", () => {
    const command = { name: "compact", description: "Compact the conversation context.", source: "backend" as const,
      inputMode: "text" as const, loaded: true };
    const observation = runtimeCommandsObservation(2, [command], 10);
    const restored = materializedRuntimeCommands(observation)?.commands[0];
    expect(restored).toEqual(command);
    const wire = toProtoRuntimeCommand(restored!, "claude-task");
    expect(wire).toMatchObject({ sessionId: "claude-task", source: RuntimeCommandSource.BACKEND,
      inputMode: RuntimeCommandInputMode.TEXT, resourceId: "" });
    expect(fromProtoRuntimeCommand(wire)).toEqual(command);
  });

  it("retains explicit Resource invocation mode and rejects missing or unbound modes", () => {
    const command = { name: "report", description: "Report", source: "skill" as const,
      resourceId: "approved-report", loaded: true, inputMode: "resource_mention" as const };
    expect(runtimeCommandsObservation(2, [command], 10).commands).toEqual([command]);
    expect(sameRuntimeCommands([command], [{ ...command, inputMode: "text" }])).toBe(false);
    for (const candidate of [{ ...command, inputMode: undefined }, { ...command, inputMode: "unknown" },
      { ...command, resourceId: undefined }, { ...command, loaded: false }]) {
      expect(materializedRuntimeCommands({ format: 1, generation: 2, observedAt: 10, commands: [candidate] })).toBeUndefined();
    }
  });

  it.each(["plugin_creator", "skill_creator"] as const)("retains the exact %s bundle through observation and v1 projection", (id) => {
    const digest = "a".repeat(64);
    const revision = `sha256:${digest}`;
    const command = { name: "creator", description: "Author a package", source: "skill" as const, loaded: true,
      resourceId: `builtin:${id}:${digest}`, inputMode: "resource_mention" as const, builtinSkill: { id, revision } };
    const restored = materializedRuntimeCommands(runtimeCommandsObservation(2, [command]))!.commands[0]!;
    const wire = toProtoRuntimeCommand(restored, "authoring");
    expect(wire.builtinSkill?.id).toBe(id === "plugin_creator" ? id : undefined);
    expect(wire.skillCreatorRevision).toBe(id === "skill_creator" ? revision : undefined);
    expect(fromProtoRuntimeCommand(wire)).toEqual(command);
    expect(sameRuntimeCommands([command], [{ ...command, builtinSkill: undefined }])).toBe(false);
    expect(() => normalizeRuntimeCommands([{ ...command, resourceId: "user-skill" }])).toThrow("invalid shipped Skill identity");
  });
});

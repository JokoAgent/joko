import { expect, it } from "vitest";
import { publicProviderModelReference } from "@joko/contracts";
import { publicModelReferenceForAlias } from "@joko/local-model-runtime";
import { readBaseModelDisplay } from "./model-catalog-base-display.js";

it("projects only explicit public display metadata and quarantines invalid siblings or an excluded identity", () => {
  const id = "qwen/qwen3.5-4b";
  expect(readBaseModelDisplay({})).toEqual({ values: {}, partial: false });
  expect(readBaseModelDisplay({ [id]: {} })).toEqual({ values: { [id]: {} }, partial: false });
  expect(readBaseModelDisplay({ [id]: { name: "Study model", contextWindow: 12_288, officialDocs: "https://example.test/owner-only" },
    "xd/auto": { name: "Excluded" }, "openai/gpt-6.2-sol": { description: "An explicit note" } })).toEqual({
    partial: true, values: { [id]: { name: "Study model" }, "openai/gpt-6.2-sol": { description: "An explicit note" } }
  });
  expect(readBaseModelDisplay({ [id]: { name: "Invalid entry", arbitraryEndpoint: "https://example.test" } })).toEqual({ partial: true });
  expect(readBaseModelDisplay({ [id]: { supportsImageInput: false } })).toEqual({ partial: true });
  expect(readBaseModelDisplay({ "openai/gpt-6.2-sol": { name: "Native", efforts: ["high", "persistent"], defaultEffort: "persistent" } }))
    .toEqual({ partial: true, values: { "openai/gpt-6.2-sol": { name: "Native" } } });
});

it("resolves the declared route and Backend before using only an exact unique public alias", () => {
  expect(publicProviderModelReference("moonshot-kimi-code", "k3", "pi")).toBe("moonshotai/kimi-k3");
  expect(publicProviderModelReference("moonshot-kimi-code", "k3", "acp")).toBeUndefined();
  expect(publicProviderModelReference("openai", "chatgpt/gpt-6.2-sol[1m]", "codex")).toBe("openai/gpt-6.2-sol");
  expect(publicProviderModelReference("anthropic", "claude-sonnet-5-5-20260925", "claude-code")).toBe("anthropic/claude-sonnet-5-5");
  expect(publicProviderModelReference("anthropic", "sonnet", "claude-code")).toBe("anthropic/claude-sonnet-5-6");
  expect(publicProviderModelReference("anthropic", "opus", "codex")).toBe("anthropic/claude-opus-5-6");
  expect(publicProviderModelReference("anthropic", "claude-opus-5-5", "codex")).toBe("anthropic/claude-opus-5-5");
  expect(publicProviderModelReference("anthropic", "sonnet", "acp")).toBeUndefined();
  expect(publicProviderModelReference("private", "sonnet", "claude-code")).toBeUndefined();
  expect(publicModelReferenceForAlias("k3")).toBeUndefined();
  expect(publicModelReferenceForAlias("kimi-k3")).toBe("moonshotai/kimi-k3");
  expect(publicModelReferenceForAlias("arbitrary-kimi-k3")).toBeUndefined();
  expect(publicModelReferenceForAlias("qwen/qwen3.5-4b")).toBe("qwen/qwen3.5-4b");
});

import { describe, expect, it } from "vitest";
import { parseNativeModelUsage, parseNativeUsageRequests } from "@joko/core";
import { NativeQueryUsage } from "./native-query-usage.js";

const model = (inputTokens: number, outputTokens: number, costUSD: number) =>
  ({ inputTokens, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD });
const assistant = (id: string, name: string, input: number, output: number) => ({ message: {
  id, model: name, usage: { input_tokens: input, output_tokens: output }
} });

describe("native Query accounting", () => {
  it.each([
    { name: "opening cache omitted", start: {}, delta: { cache_creation_input_tokens: 4 }, write: 4 },
    { name: "final cache write omitted", start: { cache_creation_input_tokens: 3 }, delta: {}, write: 3 },
    { name: "write unknown throughout", start: {}, delta: {}, write: undefined }
  ])("corrects a child estimate against the resolved counters with $name", ({ start, delta, write }) => {
    const query = new NativeQueryUsage(true);
    const message = { id: "request", model: "child", usage: { input_tokens: 100, output_tokens: 0, ...start } };
    const calls: number[] = [];
    const emit = (event: unknown) => query.observeStream({ parent_tool_use_id: "agent", event }, {
      fastMode: false, requestedAt: () => 55, onChildRequest: (_tool, _request, prompt) => calls.push(prompt)
    });
    emit({ type: "message_start", message });
    query.observeAssistant({ parent_tool_use_id: "agent", message });
    emit({ type: "message_delta", usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 90, ...delta } });
    emit({ type: "message_stop" });
    expect(calls).toEqual(write === undefined ? [] : [92 + write]);
    const result = query.observeResult({ modelUsage: { child: { ...model(2, 7, 0.02),
      cacheReadInputTokens: 90, cacheCreationInputTokens: write } } });
    if (write === undefined) expect(result?.nativeAccounting?.requests).toBeUndefined();
    else expect(result?.nativeAccounting?.requests).toMatchObject([
      { inputTokens: 2, outputTokens: 7, cacheReadTokens: 90, cacheWriteTokens: write, requestedAt: 55 }
    ]);
  });

  it.each(["wrong model", "wrong child", "different input", "different split", "different speed", "later result", "multiple dispatches",
    "output regression", "different read", "different write", "same request"])(
    "accepts a correction only for the original assistant estimate (%s)", mode => {
      const query = new NativeQueryUsage(true);
      const promptEstimate = { inputTokens: 32, cacheReadTokens: 1, cacheWriteTokens: 5, cacheWrite1hTokens: 3 };
      const frame = { parent_tool_use_id: "agent", message: { id: "request", model: "child", usage: {
        input_tokens: 32, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 5,
        cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 2 }, speed: "standard"
      } } };
      query.observeAssistant(frame);
      if (mode === "later result") query.observeResult({});
      const receipt = { requestId: "request", modelId: mode === "wrong model" ? "other" : "child", fastMode: mode === "different speed",
        requestedAt: 111, inputTokens: 0, outputTokens: mode === "output regression" ? 1 : 4, cacheReadTokens: 30, cacheWriteTokens: 4,
        cacheWrite1hTokens: 4, totalTokens: mode === "output regression" ? 35 : 38,
        ...(mode === "multiple dispatches" ? {} : { promptEstimate: {
          ...promptEstimate, ...({
            "different input": { inputTokens: 33 }, "different split": { cacheWrite1hTokens: 0 },
            "different read": { cacheReadTokens: 0 }, "different write": { cacheWriteTokens: 6 }
          } as Record<string, Partial<typeof promptEstimate>>)[mode]
        } })
      };
      const correct = mode === "same request";
      expect(query.observeManagedChild(mode === "wrong child" ? "sibling" : "agent", receipt)).toBe(correct);
      query.observeAssistant(frame);
      if (correct) expect(query.observeManagedChild("agent", receipt)).toBe(false);
      const result = query.observeResult({ modelUsage: { child: { ...model(0, 4, 0.02), cacheReadInputTokens: 30, cacheCreationInputTokens: 4 } } });
      if (correct) {
        expect(result).toMatchObject({ totalTokens: 38, cost: 0.02, nativeAccounting: { requests: [
          { inputTokens: 0, outputTokens: 4, cacheReadTokens: 30, cacheWriteTokens: 4, requestedAt: 111 }
        ] } });
        expect(result!.nativeAccounting!.requests![0]).not.toHaveProperty("promptEstimate");
      } else expect(result?.nativeAccounting?.requests).toBeUndefined();
    });

  it.each([
    { name: "cache hit", start: [120, 0, 0], final: [4, 110, 6], expected: [4, 110, 6] },
    { name: "fully cached", start: [120, 0, 0], final: [0, 120, 0], expected: [0, 120, 0] },
    { name: "partial delta", start: [120, 3, 5], final: [0], expected: [120, 3, 5] },
    { name: "missing initial counters", start: [], final: [2, 20, 1], expected: [2, 20, 1] },
    { name: "write correction", start: [120, 0, 6], final: [3, 100, 4], expected: [3, 100, 4] }
  ])("reconciles an estimated prompt once on a closed child stream ($name)", ({ start, final, expected }) => {
    const query = new NativeQueryUsage(true);
    const calls: number[][] = [];
    const emit = (event: unknown) => query.observeStream({ parent_tool_use_id: "agent", event }, {
      fastMode: false, requestedAt: () => 55, onChildRequest: (_tool, _request, prompt, output) => calls.push([prompt, output])
    });
    const frame = ([input_tokens, cache_read_input_tokens, cache_creation_input_tokens]: number[], output_tokens: number) =>
      ({ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens });
    const message = { id: "request", model: "child", usage: frame(start, 0) };
    emit({ type: "message_start", message });
    emit({ type: "message_delta", usage: { output_tokens: 2 } });
    emit({ type: "message_delta", usage: frame(final, 8) });
    emit({ type: "message_start", message });
    emit({ type: "message_delta", usage: { input_tokens: start[0] } });
    emit({ type: "message_delta", usage: frame(final, 8) });
    emit({ type: "message_stop" });
    const [input, read, write] = expected as [number, number, number];
    expect(calls).toEqual([[input + read + write, 8]]);
    const result = query.observeResult({ modelUsage: { child: { ...model(input, 8, 0.02),
      cacheReadInputTokens: read, cacheCreationInputTokens: write } } })!;
    const counts = { inputTokens: input, outputTokens: 8, cacheReadTokens: read, cacheWriteTokens: write, totalTokens: input + read + write + 8 };
    expect(result).toMatchObject({ ...counts, cost: 0.02, nativeAccounting: { tokensComplete: true, costComplete: true,
      requests: [{ ...counts, requestId: "request", requestedAt: 55 }] } });
  });

  it.each([undefined, {}, { root: model(0, 0, 0) }])("preserves the prior cumulative totals across an empty gateway result (%j)", modelUsage => {
    const query = new NativeQueryUsage(true);
    expect(query.observeResult({ modelUsage: { root: model(80, 20, 1) }, total_cost_usd: 1 }))
      .toMatchObject({ totalTokens: 100, cost: 1 });
    expect(query.observeResult({ usage: { input_tokens: 0, output_tokens: 0 }, modelUsage, total_cost_usd: 0 }, true)).toBeUndefined();
    expect(query.observeResult({ modelUsage: { root: model(100, 30, 1.3) }, total_cost_usd: 1.3 }))
      .toMatchObject({ totalTokens: 130, cost: 1.3, nativeAccounting: { models: [{ modelId: "root", totalTokens: 130, cost: 1.3 }] } });
  });

  it("keeps an independently observed child request when the empty parent reports zeros", () => {
    const query = new NativeQueryUsage(true);
    query.observeResult({ modelUsage: { root: model(80, 20, 1) }, total_cost_usd: 1 });
    query.observeAssistant(assistant("child-request", "child", 3, 4));
    expect(query.observeResult({ usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 }, true))
      .toMatchObject({ totalTokens: 107, nativeAccounting: { tokensComplete: false } });
  });

  it("counts cache reads and writes once in the closed request, model partition and Query total", () => {
    const query = new NativeQueryUsage(true);
    const context = { fastMode: false, requestedAt: () => 100 };
    query.observeStream({ event: { type: "message_start", message: { id: "cached", model: "root",
      usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }
    } } }, context);
    query.observeStream({ event: { type: "message_delta", usage: {
      input_tokens: null, output_tokens: 5, cache_read_input_tokens: null, cache_creation_input_tokens: null
    } } }, context);
    query.observeStream({ event: { type: "message_stop" } }, context);
    const result = query.observeResult({ modelUsage: { root: { ...model(10, 5, 0), cacheReadInputTokens: 1000, cacheCreationInputTokens: 200 } } })!;
    const counts = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1000, cacheWriteTokens: 200, totalTokens: 1215 };
    expect(result).toMatchObject(counts);
    const models = parseNativeModelUsage(result.nativeAccounting?.models, result);
    expect(models).toMatchObject([{ ...counts, modelId: "root" }]);
    expect(parseNativeUsageRequests(result.nativeAccounting?.requests, models!)).toMatchObject([{ ...counts, requestId: "cached" }]);
  });

  it.each([undefined, null, 0])("reports cache completeness and reference pricing only for observed counts (%s)", (cache) => {
    const query = new NativeQueryUsage(true);
    const context = { fastMode: false, requestedAt: () => 100 };
    query.observeStream({ event: { type: "message_start", message: { id: "cache-counts", model: "root",
      usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: cache, cache_creation_input_tokens: cache }
    } } }, context);
    query.observeStream({ event: { type: "message_delta", usage: { output_tokens: 5 } } }, context);
    query.observeStream({ event: { type: "message_stop" } }, context);
    const result = query.observeResult({ total_cost_usd: 0.02, modelUsage: { root: { ...model(10, 5, 0.02),
      cacheReadInputTokens: cache, cacheCreationInputTokens: cache } } })!;
    const complete = cache === 0;
    expect(result).toMatchObject({ totalTokens: 15, cost: 0.02,
      nativeAccounting: { tokensComplete: complete, costComplete: complete,
        models: [{ modelId: "root", tokensComplete: complete, costComplete: complete }] } });
    if (complete) expect(result.nativeAccounting?.requests).toMatchObject([{ requestId: "cache-counts", cacheWrite1hTokens: 0 }]);
    else expect(result.nativeAccounting?.requests).toBeUndefined();
  });

  it("uses complete native model counters despite assistant frames that omit cache fields", () => {
    const query = new NativeQueryUsage(true);
    for (const turn of [1, 2, 3]) {
      query.observeAssistant(assistant(`limited-${turn}`, "root", 10, 5));
      const costs = turn / 50;
      const result = query.observeResult({ total_cost_usd: costs, modelUsage: { root: {
        ...model(10 * turn, 5 * turn, costs), cacheReadInputTokens: 100 * turn, cacheCreationInputTokens: 20 * turn
      } } });
      expect(result).toMatchObject({ totalTokens: 135 * turn, cacheReadTokens: 100 * turn, cacheWriteTokens: 20 * turn,
        cost: costs, nativeAccounting: { tokensComplete: true, costComplete: true,
          models: [{ modelId: "root", cost: costs, tokensComplete: true, costComplete: true }] } });
    }
  });

  it("joins closed root and child requests to actual models, uses final streamed output, and deduplicates cumulative replays", () => {
    const query = new NativeQueryUsage(true);
    const close = (id: string, name: string, input: number, output: number, parent: string | null, fastMode: boolean, cache = false) => {
      const usage = { input_tokens: input, output_tokens: 0, cache_read_input_tokens: cache ? 2 : 0,
        cache_creation_input_tokens: cache ? 3 : 0,
        ...(cache ? { cache_creation: { ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 } } : {}) };
      const emit = (event: unknown) => query.observeStream({ type: "stream_event", parent_tool_use_id: parent, event }, { fastMode, requestedAt: () => 100 });
      emit({ type: "message_start", message: { id, model: name, usage } });
      query.observeAssistant({ message: { id, model: name, usage: { ...usage, output_tokens: 1 } } });
      emit({ type: "message_delta", usage: { output_tokens: output } }); emit({ type: "message_stop" });
    };
    close("root-request", "root", 10, 5, null, false, true);
    close("child-request", "child", 2, 1, "owned-tool", true);
    const native = { modelUsage: { "root[1m]": { ...model(10, 5, 0), cacheReadInputTokens: 2, cacheCreationInputTokens: 3 }, child: model(2, 1, 0) }, total_cost_usd: 0 };
    const first = query.observeResult(native)!;
    expect(first).toMatchObject({ inputTokens: 12, outputTokens: 6, cacheReadTokens: 2, cacheWriteTokens: 3, totalTokens: 23 });
    expect(first.nativeAccounting?.requests).toEqual([
      { requestId: "root-request", modelId: "root[1m]", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 3,
        totalTokens: 20, fastMode: false, requestedAt: 100, cacheWrite1hTokens: 1 },
      { requestId: "child-request", modelId: "child", inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
        totalTokens: 3, fastMode: true, requestedAt: 100, cacheWrite1hTokens: 0 }
    ]);
    close("root-request", "root", 10, 5, null, false, true);
    expect(query.observeResult(native)).toEqual(first);
    close("later-request", "root", 10, 7, null, true, true);
    const later = query.observeResult({ modelUsage: { "root[1m]": { ...model(20, 12, 0), cacheReadInputTokens: 4, cacheCreationInputTokens: 6 }, child: model(2, 1, 0) }, total_cost_usd: 0 })!;
    expect(later).toMatchObject({ inputTokens: 22, outputTokens: 13, totalTokens: 45, nativeAccounting: { tokensComplete: true } });
    expect(later.nativeAccounting?.requests).toHaveLength(3);
  });

  it("keeps unclosed, cross-result, ambiguous and unobserved Fast requests out of reference pricing", () => {
    for (const kind of ["unclosed", "cross-result", "ambiguous", "unknown-fast"] as const) {
      const query = new NativeQueryUsage(false);
      const emit = (event: unknown) => query.observeStream({ event, parent_tool_use_id: null }, { requestedAt: () => 0,
        ...(kind === "unknown-fast" ? {} : { fastMode: false }) });
      emit({ type: "message_start", message: { id: "current", model: "root", usage: {
        input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0
      } } });
      if (kind === "cross-result") query.observeResult({ modelUsage: { root: model(1000, 500, 0) }, total_cost_usd: 0 });
      emit({ type: "message_delta", usage: { output_tokens: 5 } });
      if (kind !== "unclosed") emit({ type: "message_stop" });
      const models = kind === "ambiguous" ? { "root[1m]": model(10, 5, 0), "root[2m]": model(10, 5, 0) } : { root: model(1010, 505, 0) };
      expect(query.observeResult({ modelUsage: models, total_cost_usd: 0 })?.nativeAccounting?.requests).toBeUndefined();
    }
  });

  it.each([
    { speed: "standard", requestedFast: true, observedFast: false },
    { speed: "fast", requestedFast: false, observedFast: true },
    { speed: "unknown", requestedFast: false, observedFast: undefined },
    { speed: "standard", requestedFast: false, tier: "priority", observedFast: undefined }
  ])("uses the request's observed $speed speed and keeps unsupported tiers unpriced", ({ speed, requestedFast, tier, observedFast }) => {
    const query = new NativeQueryUsage(true), context = { fastMode: requestedFast, requestedAt: () => 0 };
    const emit = (event: unknown) => query.observeStream({ event }, context);
    emit({ type: "message_start", message: { id: "request", model: "root", usage: { input_tokens: 10, output_tokens: 0,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed, service_tier: tier } } });
    emit({ type: "message_delta", usage: { output_tokens: 5 } }); emit({ type: "message_stop" });
    const usage = query.observeResult({ modelUsage: { root: model(10, 5, 0) }, total_cost_usd: 0 })!;
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    if (observedFast === undefined) expect(usage.nativeAccounting?.requests).toBeUndefined();
    else expect(usage.nativeAccounting?.requests).toEqual([expect.objectContaining({ fastMode: observedFast, requestedAt: 0 })]);
  });

  it("keeps missing native model cost in an unattributed remainder instead of charging a later model baseline twice", () => {
    const query = new NativeQueryUsage(true);
    const first = query.observeResult({ modelUsage: { root: model(10, 5, 0.02), child: { ...model(2, 1, 0), costUSD: undefined } }, total_cost_usd: 0.03 })!;
    expect(first.nativeAccounting?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelId: "root", cost: 0.02, costComplete: true }),
      expect.objectContaining({ modelId: "child", cost: 0, costComplete: false })
    ]));
    query.observeResult({ modelUsage: { root: model(20, 10, 0.03), child: model(2, 1, 0.01) }, total_cost_usd: 0.04 });
    const last = query.observeResult({ modelUsage: { root: model(20, 10, 0.03), child: model(4, 2, 0.02) }, total_cost_usd: 0.05 })!;
    expect(last.cost).toBe(0.05);
    expect(last.nativeAccounting?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelId: "root", inputTokens: 20, outputTokens: 10, cost: 0.03 }),
      expect.objectContaining({ modelId: "child", inputTokens: 4, outputTokens: 2, cost: 0.01 })
    ]));
  });

  it("keeps fresh inclusive counters monotonic and duplicate results independent of request replays", () => {
    const query = new NativeQueryUsage(true);
    const first = { modelUsage: { root: model(10, 5, 0.02), child: model(2, 1, 0.01) }, total_cost_usd: 0.03 };
    const observed = query.observeResult(first)!;
    expect(observed).toMatchObject({ inputTokens: 12, outputTokens: 6, totalTokens: 18, cost: 0.03,
      nativeAccounting: { tokensComplete: true, costComplete: true, costEstimated: true } });
    expect(observed.nativeAccounting?.models).toEqual([
      { modelId: "root", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, cost: 0.02, tokensComplete: true, costComplete: true },
      { modelId: "child", inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, cost: 0.01, tokensComplete: true, costComplete: true }
    ]);
    expect(query.observeResult(first)).toEqual(observed);
    expect(query.observeResult({ modelUsage: { root: model(20, 10, 0.04), child: model(2, 1, 0.01) }, total_cost_usd: 0.05 }))
      .toMatchObject({ totalTokens: 33, cost: 0.05 });
  });

  it("uses only current root and child requests on resume and gives reopened Queries independent identities", () => {
    const query = new NativeQueryUsage(false);
    const root = assistant("root-reply", "root", 10, 5), child = assistant("child-reply", "child", 2, 1);
    for (const frame of [root, root, child, child]) query.observeAssistant(frame);
    expect(query.observeResult({ modelUsage: { root: model(1010, 505, 2.02), child: model(1002, 501, 1.01) }, total_cost_usd: 3.03 }))
      .toMatchObject({ inputTokens: 12, outputTokens: 6, totalTokens: 18, cost: 0,
        nativeAccounting: { tokensComplete: false, costComplete: false, costEstimated: true } });
    query.observeAssistant(assistant("later-reply", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(1020, 510, 2.04), child: model(1002, 501, 1.01) }, total_cost_usd: 3.05 }))
      .toMatchObject({ totalTokens: 33, cost: 0, nativeAccounting: { tokensComplete: true, costComplete: false } });
    const reopened = new NativeQueryUsage(false);
    expect(reopened.sourceId).not.toBe(query.sourceId);
    reopened.observeAssistant(root);
    expect(reopened.observeResult({ modelUsage: { root: model(1030, 515, 2.06) }, total_cost_usd: 3.07 }))
      .toMatchObject({ totalTokens: 15, cost: 0, nativeAccounting: { sourceId: reopened.sourceId } });
  });

  it("does not swallow saved counters when no inclusive current contribution is proved", () => {
    const query = new NativeQueryUsage(false);
    expect(query.observeResult({ modelUsage: { root: model(1000, 500, 2) }, total_cost_usd: 2 })).toBeUndefined();
    const other = new NativeQueryUsage(false);
    expect(other.observeResult({ usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: { root: model(1010, 505, 2.02) }, total_cost_usd: 2.02 }))
      .toMatchObject({ totalTokens: 15, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });
  });

  it("accepts first resumed native money only when independent requests prove the entire cumulative snapshot", () => {
    const query = new NativeQueryUsage(false);
    query.observeAssistant(assistant("reply", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(10, 5, 0.02) }, total_cost_usd: 0.02 }))
      .toMatchObject({ totalTokens: 15, cost: 0.02, nativeAccounting: { tokensComplete: true, costComplete: true } });
  });

  it("does not count already observed first-turn output again when native settlement lags", () => {
    const fresh = new NativeQueryUsage(true);
    fresh.observeAssistant(assistant("fresh-first", "root", 10, 5));
    expect(fresh.observeResult({ modelUsage: { root: model(10, 0, 0.01) }, total_cost_usd: 0.01 }))
      .toMatchObject({ totalTokens: 15, outputTokens: 5, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });
    fresh.observeAssistant(assistant("fresh-second", "root", 10, 5));
    expect(fresh.observeResult({ modelUsage: { root: model(20, 10, 0.04) }, total_cost_usd: 0.04 }))
      .toMatchObject({ totalTokens: 30, outputTokens: 10, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });

    const query = new NativeQueryUsage(false);
    query.observeAssistant(assistant("first", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(1010, 500, 2.01) }, total_cost_usd: 2.01 }))
      .toMatchObject({ totalTokens: 15, cost: 0 });
    query.observeAssistant(assistant("second", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(1020, 510, 2.04) }, total_cost_usd: 2.04 }))
      .toMatchObject({ totalTokens: 30, outputTokens: 10, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });
    query.observeAssistant(assistant("third", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(1030, 515, 2.06) }, total_cost_usd: 2.06 }))
      .toMatchObject({ totalTokens: 45, cost: 0, nativeAccounting: { costComplete: false } });
    query.observeAssistant(assistant("fourth", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(1040, 520, 2.08) }, total_cost_usd: 2.08 }))
      .toMatchObject({ totalTokens: 60, cost: 0.02, nativeAccounting: { tokensComplete: true, costComplete: true } });
  });

  it("rebases rollback and missing result metadata without charging an unproven prefix", () => {
    const query = new NativeQueryUsage(false);
    query.observeAssistant(assistant("first", "root", 10, 5));
    query.observeResult({ modelUsage: { root: model(1000, 500, 2) }, total_cost_usd: 2 });
    query.observeAssistant(assistant("reset", "root", 20, 10));
    expect(query.observeResult({ modelUsage: { root: model(20, 10, 0.04) }, total_cost_usd: 0.04 }))
      .toMatchObject({ totalTokens: 45, cost: 0, nativeAccounting: { costComplete: false } });
    query.observeAssistant(assistant("missing", "root", 10, 5));
    expect(query.observeResult({ usage: { input_tokens: 10, output_tokens: 5 } }))
      .toMatchObject({ totalTokens: 60, nativeAccounting: { tokensComplete: false, costComplete: false } });
    query.observeAssistant(assistant("after-missing", "root", 10, 5));
    expect(query.observeResult({ modelUsage: { root: model(40, 20, 0.08) }, total_cost_usd: 0.08 }))
      .toMatchObject({ totalTokens: 75, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });
  });

  it("owns an observed native model key once across exact and context variant buckets", () => {
    for (const modelUsage of [
      { "root[1m]": model(1010, 505, 2.02) },
      { root: model(1010, 505, 2.02), "root[1m]": model(2000, 1000, 4) },
      { "root[1m]": model(1010, 505, 2.02), "root[2m]": model(2000, 1000, 4) }
    ]) {
      const query = new NativeQueryUsage(false);
      query.observeAssistant(assistant("current-root", "root", 10, 5));
      expect(query.observeResult({ modelUsage, total_cost_usd: 6.02 })).toMatchObject({ totalTokens: 15, cost: 0,
        nativeAccounting: { tokensComplete: false, costComplete: false } });
    }
  });

  it("treats an empty model snapshot as partial when the current main-loop usage is known", () => {
    const query = new NativeQueryUsage(false);
    expect(query.observeResult({ modelUsage: {}, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 2 }))
      .toMatchObject({ totalTokens: 15, cost: 0, nativeAccounting: { tokensComplete: false, costComplete: false } });
  });

  it.each([
    { label: "one-hour writes only", split: { ephemeral_1h_input_tokens: 250 }, oneHour: 250 },
    { label: "mixed writes", split: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 50 }, oneHour: 200 },
    { label: "inconsistent total", split: { ephemeral_1h_input_tokens: 250, ephemeral_5m_input_tokens: 50 }, oneHour: undefined },
    { label: "partial one-hour count", split: { ephemeral_1h_input_tokens: 200 }, oneHour: undefined },
    { label: "missing one-hour count", split: { ephemeral_5m_input_tokens: 50 }, oneHour: undefined }
  ])("keeps only a proven cache split on the original request without changing native cost: $label", ({ split, oneHour }) => {
    const query = new NativeQueryUsage(true);
    const emit = (event: unknown) => query.observeStream({ type: "stream_event", parent_tool_use_id: null, event },
      { fastMode: false, requestedAt: () => 100 });
    emit({ type: "message_start", message: { id: "original", model: "root", usage: {
      input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 250, cache_creation: split
    } } });
    emit({ type: "message_delta", usage: { output_tokens: 12 } });
    emit({ type: "message_stop" });
    const result = query.observeResult({ total_cost_usd: 0.023, modelUsage: {
      "root[1m]": { ...model(10, 12, 0.023), cacheReadInputTokens: 100, cacheCreationInputTokens: 250 }
    } })!;
    const counts = { inputTokens: 10, outputTokens: 12, cacheReadTokens: 100, cacheWriteTokens: 250, totalTokens: 372 };
    expect(result).toMatchObject({ ...counts, cost: 0.023, nativeAccounting: { tokensComplete: true, costComplete: true } });
    const models = parseNativeModelUsage(result.nativeAccounting?.models, result);
    expect(models).toMatchObject([{ ...counts, modelId: "root[1m]", cost: 0.023, costComplete: true }]);
    expect(parseNativeUsageRequests(result.nativeAccounting?.requests, models!)).toStrictEqual([{
      ...counts, requestId: "original", modelId: "root[1m]", fastMode: false, requestedAt: 100,
      ...(oneHour === undefined ? {} : { cacheWrite1hTokens: oneHour })
    }]);
  });

  it.each([
    { label: "omits ephemeral_1h_input_tokens", deltaCache: { ephemeral_5m_input_tokens: 50 } },
    { label: "zeros ephemeral_1h_input_tokens and ephemeral_5m_input_tokens", deltaCache: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } },
    { label: "sends an empty cache_creation object", deltaCache: {} }
  ])("preserves ephemeral_1h_input_tokens across SSE message_delta when delta $label", ({ deltaCache }) => {
    const query = new NativeQueryUsage(true);
    const context = { fastMode: false, requestedAt: () => 100 };
    query.observeStream({
      event: {
        type: "message_start",
        message: {
          id: "req-1h",
          model: "root",
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 250,
            cache_creation: {
              ephemeral_1h_input_tokens: 200,
              ephemeral_5m_input_tokens: 50
            }
          }
        }
      }
    }, context);
    query.observeStream({
      event: {
        type: "message_delta",
        usage: {
          output_tokens: 12,
          cache_creation: deltaCache
        }
      }
    }, context);
    query.observeStream({ event: { type: "message_stop" } }, context);
    const result = query.observeResult({
      modelUsage: {
        root: { ...model(10, 12, 0), cacheReadInputTokens: 100, cacheCreationInputTokens: 250 }
      },
      total_cost_usd: 0
    })!;
    expect(result.nativeAccounting?.requests).toEqual([
      expect.objectContaining({
        requestId: "req-1h",
        cacheWriteTokens: 250,
        cacheWrite1hTokens: 200
      })
    ]);
  });

  it("rejects malformed cache_creation subfields from reference pricing", () => {
    const query = new NativeQueryUsage(true);
    const context = { fastMode: false, requestedAt: () => 100 };
    query.observeStream({
      event: {
        type: "message_start",
        message: {
          id: "req-bad-cache",
          model: "root",
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 10,
            cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 }
          }
        }
      }
    }, context);
    query.observeStream({
      event: {
        type: "message_delta",
        usage: { output_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: -1 } }
      }
    }, context);
    query.observeStream({ event: { type: "message_stop" } }, context);
    const result = query.observeResult({
      modelUsage: { root: { ...model(10, 5, 0), cacheCreationInputTokens: 10 } },
      total_cost_usd: 0
    });
    expect(result?.nativeAccounting?.requests).toBeUndefined();
  });
});

#!/usr/bin/env node
import { parseArgs } from "node:util";
import { evaluationPlan, evaluationReport, freezeHardTasks, oracleGate, pairedSummary, shouldStop } from "./standalone-evaluation.js";
import { readTaskInput, writeStandaloneJson } from "./standalone-files.js";

const executable = import.meta.main ? "joko-eval" : "joko-orchestrator eval";
const usage = [
  "plan --manifest FILE --output FILE [--paired | --scheduled]",
  "report --manifest FILE --results FILE",
  "should-stop --manifest FILE --results FILE",
  "paired-summary --results FILE",
  "freeze-hard-30 --historical FILE",
  "oracle-gate --manifest FILE --results FILE"
].map(arguments_ => executable + " " + arguments_).join("\n");

async function inputFile(path: string | undefined, flag: string): Promise<unknown> {
  if (!path) throw new Error("Missing --" + flag);
  const contents = await readTaskInput(path);
  try { return JSON.parse(contents); }
  catch { throw new Error("Invalid JSON in --" + flag); }
}

export async function runStandaloneEvaluation([command, ...args]: string[]): Promise<void> {
  if (!command || command === "--help" || args.includes("--help")) {
    process.stdout.write(usage + "\n");
    return;
  }
  const file = { type: "string" } as const;
  let result: unknown;
  switch (command) {
    case "plan": {
      const { values } = parseArgs({ args, options: { manifest: file, output: file, paired: { type: "boolean" }, scheduled: { type: "boolean" } } });
      if (!values.output || (values.paired && values.scheduled)) throw new Error(usage);
      const plan = evaluationPlan(await inputFile(values.manifest, "manifest"), values.paired ? "paired" : values.scheduled ? "scheduled" : "plain");
      await writeStandaloneJson(values.output, plan);
      result = { ok: true, output: values.output, manifestDigest: plan.manifestDigest, cellCount: plan.cells.length };
      break;
    }
    case "paired-summary": {
      const { values } = parseArgs({ args, options: { results: file } });
      result = pairedSummary(await inputFile(values.results, "results"));
      break;
    }
    case "report":
    case "should-stop":
    case "oracle-gate": {
      const { values } = parseArgs({ args, options: { manifest: file, results: file } });
      const manifest = await inputFile(values.manifest, "manifest");
      const results = await inputFile(values.results, "results");
      if (command === "should-stop") {
        const decision = shouldStop(manifest, results);
        result = decision;
        if (decision.stop) process.exitCode = 1;
      } else {
        result = command === "report" ? evaluationReport(manifest, results) : oracleGate(manifest, results);
      }
      break;
    }
    case "freeze-hard-30": {
      const { values } = parseArgs({ args, options: { historical: file } });
      result = freezeHardTasks(await inputFile(values.historical, "historical"));
      break;
    }
    default: throw new Error(usage);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

if (import.meta.main) {
  runStandaloneEvaluation(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  });
}

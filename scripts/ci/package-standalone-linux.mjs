import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const repository = fileURLToPath(new URL("../..", import.meta.url));
const { values } = parseArgs({ options: { runtime: { type: "string" }, output: { type: "string" } } });
if (process.platform !== "linux" || process.arch !== "x64" || !values.runtime || !values.output) {
  throw new Error("Use --runtime and --output to package the staged Linux x64 CLI on Linux x64.");
}
const runtime = await realpath(values.runtime);
const output = resolve(values.output);
const manifestPath = join(runtime, "dist", "standalone-manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.schemaVersion !== 1 || manifest.platform !== "linux-x64" || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u.test(manifest.version)) {
  throw new Error("The staged runtime has no valid Linux x64 standalone manifest.");
}
const commands = { "joko-orchestrator": "./dist/main.js", "joko-eval": "./dist/standalone-evaluation-cli.js" };
const hashFile = async (path) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};
async function verifyCommands(root) {
  for (const [command, entry] of Object.entries(commands)) {
    if (manifest.commands?.[command]?.path !== entry || await hashFile(join(root, entry)) !== manifest.commands[command].sha256) {
      throw new Error(`The standalone manifest does not match ${command}.`);
    }
  }
}
await verifyCommands(runtime);
const git = async (...args) => (await run("git", args, { cwd: repository, timeout: 10_000 })).stdout.trim();
const [commit, tree, epoch, trackedChanges] = await Promise.all([git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}"),
  git("show", "-s", "--format=%ct", "HEAD"), git("status", "--porcelain", "--untracked-files=no")]);
if (!/^\d+$/u.test(epoch)) throw new Error("Invalid source commit timestamp.");

const temporary = await mkdtemp(join(tmpdir(), "joko-standalone-package-"));
const extra = join(temporary, "extra");
const bin = join(extra, "bin");
const profiles = join(extra, "profiles");
const archive = `joko-orchestrator-${manifest.version}-linux-x64.tar.gz`;
const release = join(temporary, "release");
const smokeEnvironment = { PATH: process.env.PATH, LANG: "C.UTF-8" };
const example = "profiles/pi.example.json";
const model = "gpt-4.1-mini";
try {
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(profiles, { recursive: true }), mkdir(release)]);
  const node = await realpath(process.execPath);
  await copyFile(node, join(bin, "node"));
  await chmod(join(bin, "node"), 0o755);
  await copyFile(join(dirname(dirname(node)), "LICENSE"), join(extra, "NODE-LICENSE"));
  for (const [command, entry] of Object.entries(commands)) {
    const wrapper = `#!/bin/sh\nset -eu\npackage_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$package_root/bin/node" "$package_root/${entry.slice(2)}" "$@"\n`;
    await writeFile(join(bin, command), wrapper, { mode: 0o755, flag: "wx" });
  }
  await run(node, [join(runtime, commands["joko-orchestrator"]), "profile", "generate", "--manifest", manifestPath,
    "--backend", "pi", "--provider", "example", "--base-url", "https://api.openai.com/v1", "--api", "openai-completions",
    "--api-key-env-var", "OPENAI_API_KEY", "--model", model, "--context-limit", "32768", "--max-output-tokens", "4096",
    "--output", join(extra, example)], { cwd: temporary, env: smokeEnvironment, timeout: 30_000 });
  await writeFile(join(extra, "README.txt"), `Joko standalone CLI for Linux x64\n\n` +
    `Extract this archive and run bin/joko-orchestrator --help or bin/joko-eval --help.\n` +
    `Validate the example with bin/joko-orchestrator profile validate --profile ${example} --model ${model}.\n` +
    `Set OPENAI_API_KEY to run the example. Adjust the endpoint and model for your provider before starting paid tasks.\n`);
  await run("tar", ["--create", "--gzip", "--file", join(release, archive), "--sort=name", "--numeric-owner", "--owner=0", "--group=0",
    `--mtime=@${epoch}`, "--transform=s,^,joko-orchestrator/,", "-C", runtime, "package.json", "dist", "node_modules",
    "-C", extra, "bin", "profiles", "NODE-LICENSE", "README.txt"], { timeout: 240_000 });
  const provenance = { schemaVersion: 1, product: "joko-orchestrator", platform: "linux-x64", version: manifest.version,
    sourceCommit: commit, sourceTree: tree, sourceHasTrackedChanges: trackedChanges.length > 0,
    nodeVersion: process.version, nodeSha256: await hashFile(node), standaloneManifestSha256: await hashFile(manifestPath), archive };
  await writeFile(join(release, "release-manifest.json"), JSON.stringify(provenance, null, 2) + "\n");
  const sums = await Promise.all([archive, "release-manifest.json"].map(async name => `${await hashFile(join(release, name))}  ${name}`));
  await writeFile(join(release, "SHA256SUMS"), sums.join("\n") + "\n");
  await run("sha256sum", ["--strict", "--check", "SHA256SUMS"], { cwd: release, timeout: 60_000 });

  const installed = join(temporary, "installed");
  await mkdir(installed);
  await run("tar", ["--extract", "--gzip", "--file", join(release, archive), "--no-same-owner", "-C", installed], { timeout: 180_000 });
  const app = join(installed, "joko-orchestrator");
  await verifyCommands(app);
  if (await hashFile(join(app, "bin", "node")) !== provenance.nodeSha256
    || await hashFile(join(app, "dist", "standalone-manifest.json")) !== provenance.standaloneManifestSha256) {
    throw new Error("The extracted CLI runtime differs from its manifest.");
  }
  const smoke = async (command, args) => run(join(app, "bin", command), args, { cwd: temporary, env: smokeEnvironment, timeout: 30_000 });
  await smoke("joko-orchestrator", ["--help"]);
  await smoke("joko-eval", ["--help"]);
  await smoke("joko-orchestrator", ["profile", "validate", "--profile", join(app, example), "--model", model, "--bundle-dir", app]);
  await mkdir(output, { recursive: true });
  for (const name of [archive, "release-manifest.json", "SHA256SUMS"]) await copyFile(join(release, name), join(output, name));
  console.log(JSON.stringify({ archive: join(output, archive), provenance, exampleValidated: true }));
} finally {
  await rm(temporary, { recursive: true, force: true });
}

import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { pnpmInvocation } from './pnpm-invocation.mjs';

const execute = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const run = async (file, args, cwd) => {
  const result = await execute(file, args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.stdout.trim();
};

export async function inspectSource(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw new Error('The source must be a canonical directory.');
  const git = args => run('git', args, directory);
  if (await git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('The source contains edited tracked files.');
  return { sourceCommit: await git(['rev-parse', 'HEAD']), sourceTree: await git(['rev-parse', 'HEAD^{tree}']) };
}

/** Follow the configured remote branch; no release, tag or commit is selected. */
export async function checkoutSource(directory, source) {
  if (typeof source.repository !== 'string' || typeof source.ref !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/.test(source.ref)) throw new Error('Invalid Linkspan source branch.');
  await mkdir(directory, { recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw new Error('The source cache must be a canonical directory.');
  const git = args => run('git', ['-c', 'core.logAllRefUpdates=false', ...args], directory);
  const initialized = await lstat(join(directory, '.git')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!initialized) {
    await git(['init', '--quiet']);
    await git(['remote', 'add', 'origin', source.repository]);
  } else {
    if (await git(['remote', 'get-url', 'origin']) !== source.repository) throw new Error('The source cache belongs to another remote.');
    if (await git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('The source cache contains edited tracked files.');
  }
  const fetchArgs = ['fetch', '--quiet', '--depth=1', 'origin', `refs/heads/${source.ref}`];
  try {
    await git(fetchArgs);
  } catch (error) {
    if (typeof error?.stderr !== 'string' || !/^fatal: expected flush after ref listing\r?$/mu.test(error.stderr)) throw error;
    console.warn('Git did not finish reading the Linkspan remote refs. Retrying the same fetch once.');
    await delay(1_000);
    await git(fetchArgs);
  }
  await git(['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
  return { sourceCommit: await git(['rev-parse', 'HEAD']), sourceTree: await git(['rev-parse', 'HEAD^{tree}']) };
}

export async function verifySourcePackages(directory, identity) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  if (manifest.sourceCommit !== identity.sourceCommit || manifest.sourceTree !== identity.sourceTree
    || !Array.isArray(manifest.packages) || manifest.packages.length < 1 || manifest.packages.length > 128) throw new Error('The prepared packages do not match the selected source.');
  const names = new Set();
  for (const item of manifest.packages) {
    if (!/^@jokoagent\/linkspan-[a-z-]+$/.test(item.name) || item.directory !== item.name.slice('@jokoagent/linkspan-'.length) || names.has(item.name)) throw new Error('Invalid source package directory.');
    names.add(item.name);
    const path = join(directory, item.directory), info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('A source package must be a regular directory.');
    const receipt = JSON.parse(await readFile(join(path, 'dist', 'source-build.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
    if (pkg.name !== item.name || receipt.name !== item.name || receipt.sourceCommit !== identity.sourceCommit || receipt.sourceTree !== identity.sourceTree) throw new Error('A source package receipt differs from the selected source.');
  }
  return manifest;
}

export async function refreshSourceDependencies(root, pnpm, { lockfileOnly = false } = {}) {
  await pnpm(['update', '--recursive', '--no-save', ...(lockfileOnly ? ['--lockfile-only', '--ignore-scripts'] : []), '@jokoagent/linkspan-*'], root);
  // Selected updates can leave optional peers in a partial importer context.
  // Resolve the declared workspace graph exactly as the lockfile workflow does,
  // without running lifecycle effects or discarding any source changes.
  await pnpm(['install', '--lockfile-only', '--ignore-scripts'], root);
}

export async function buildSourceConsumers(checkout, destination, pnpm) {
  const args = ['build:consumers', destination];
  try {
    await pnpm(args, checkout);
  } catch (error) {
    const stderr = error?.stderr;
    if (typeof stderr !== 'string') throw error;
    const rustToolchainDnsFailure = /Command failed: rustup toolchain install \S+/u.test(stderr)
      && /https:\/\/static\.rust-lang\.org\/dist\/channel-rust-\S+.*dns error:/iu.test(stderr);
    const responseBodyReset = /^TypeError: terminated\r?\n[ \t]+at Fetch\.onAborted \(node:internal\/deps\/undici\/[^\r\n]+(?:\r?\n[ \t]+at [^\r\n]+)*\r?\n[ \t]+\[cause\]: Error: read ECONNRESET\r?$/mu;
    const browserLog = stderr.replace(/\r+\n/gu, '\n');
    const fixedArchiveUnavailable = /^Error: The fixed WASM build tool could not be fetched\.$/mu.test(browserLog)
      && /^[ \t]+at downloadFixedArchive \(file:\/\/\/[^\n]+\/packages\/iroh-wasm\/scripts\/toolchains\.mjs:\d+:\d+\)$/mu.test(browserLog);
    const fixedLicenseUnavailable = /^Error: The fixed upstream license could not be read for [A-Za-z0-9_-]+@[A-Za-z0-9.+-]+$/mu.test(browserLog)
      && /^[ \t]+at collectRustNotices \(file:\/\/\/[^\n]+\/packages\/iroh-wasm\/scripts\/notices\.mjs:\d+:\d+\)$/mu.test(browserLog);
    const browserRuntimeDownloadFailure = /^Error: Command failed: .+ build:browser-runtimes$/mu.test(browserLog)
      && (/^\[TypeError: fetch failed\] \{\n[ \t]+\[cause\]: Error: read ECONNRESET$/mu.test(browserLog)
        || responseBodyReset.test(browserLog) || fixedArchiveUnavailable || fixedLicenseUnavailable);
    if (!(rustToolchainDnsFailure || browserRuntimeDownloadFailure)
      || !(await readdir(destination).then(entries => entries.length === 0, () => false))) throw error;
    console.warn(rustToolchainDnsFailure
      ? 'The fixed Rust download could not resolve its official host. Retrying the same Linkspan build once.'
      : 'A Linkspan browser runtime download did not complete. Retrying the same build once.');
    await delay(1_000);
    await pnpm(args, checkout);
  }
}

export async function prepareLinkspan(root = repositoryRoot, { sourceDirectory, lockfileOnly } = {}) {
  const source = JSON.parse(await readFile(join(root, 'linkspan.json'), 'utf8'));
  const runtime = join(root, '.runtime');
  await mkdir(runtime, { recursive: true });
  if (resolve(await realpath(runtime)).toLowerCase() !== resolve(runtime).toLowerCase()) throw new Error('The build cache must not be linked.');
  const checkout = sourceDirectory ? resolve(root, sourceDirectory) : join(runtime, 'linkspan-source');
  const packages = join(runtime, 'linkspan-packages');
  const identity = sourceDirectory ? await inspectSource(checkout) : await checkoutSource(checkout, source);
  const manager = await pnpmInvocation();
  const pnpm = (args, cwd) => run(manager.executable, [...manager.arguments, ...args], cwd);
  let prepared;
  try { prepared = await verifySourcePackages(packages, identity); } catch { /* Rebuild the selected remote source. */ }
  if (!prepared) {
    await pnpm(['install', '--frozen-lockfile'], checkout);
    const next = await mkdtemp(join(runtime, 'linkspan-packages-next-'));
    if (!/^linkspan-packages-next-[A-Za-z0-9]+$/u.test(relative(runtime, next))) throw new Error('Unsafe package staging target.');
    let published = false;
    try {
      await buildSourceConsumers(checkout, next, pnpm);
      prepared = await verifySourcePackages(next, identity);
      const prior = await lstat(packages).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (prior) {
        if (!prior.isDirectory() || prior.isSymbolicLink() || resolve(await realpath(packages)).toLowerCase() !== resolve(packages).toLowerCase()) throw new Error('The package cache must be a canonical directory.');
        const suffix = relative(runtime, packages);
        if (suffix !== 'linkspan-packages' || isAbsolute(suffix)) throw new Error('Unsafe package cache target.');
        await rm(packages, { recursive: true });
      }
      await rename(next, packages);
      published = true;
    } finally {
      if (!published) await rm(next, { recursive: true, force: true });
    }
  }
  // Only these source dependencies are re-resolved. The other dependency
  // requirements remain those of the workspace and its ordinary lockfile.
  await refreshSourceDependencies(root, pnpm, { lockfileOnly });
  await writeFile(join(runtime, 'linkspan-source.json'), JSON.stringify({ directory: checkout }, null, 2) + '\n');
  console.log(`Prepared Linkspan from ${sourceDirectory ? checkout : `remote ${source.ref}`} (${identity.sourceCommit}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'source-directory': { type: 'string' }, 'lockfile-only': { type: 'boolean' } } });
  await prepareLinkspan(repositoryRoot, { sourceDirectory: values['source-directory'], lockfileOnly: values['lockfile-only'] });
}

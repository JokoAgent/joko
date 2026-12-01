import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCOPES = ["apps/web/src", "apps/mobile/src", "apps/desktop/src"] as const;
const CHECKED_EXTENSIONS = new Set([
  ".cjs", ".cts", ".js", ".mjs", ".mts", ".ts", ".tsx"
]);
const GENERATED_DIRECTORIES = new Set(["build", "coverage", "dist", "node_modules", "out", "release"]);
const IMPORT_SPECIFIER_PATTERN = /(?:(?:\bfrom\s*|\bimport\s*(?:type\s*)?\(\s*|\bimport\s*|(?<!\.)\brequire\s*\(\s*)["']([^"']+)["'])/gu;
const BACKEND_RELATIVE_ESCAPE_PATTERN = /(?:^|\/)(?:packages\/(?:store|adapter-[^/]+)|apps\/orchestrator)(?:\/|$)/u;
const FORBIDDEN_CLIENT_BACKEND_PACKAGE_PATTERN = /^@joko\/(?:store|orchestrator|adapter-[^/]+)(?:\/|$)/u;

export interface SourcePolicyCheckOptions {
  readonly workspaceRoot: string;
}

export function checkSourcePolicy(options: SourcePolicyCheckOptions): readonly string[] {
  const workspaceRoot = resolve(options.workspaceRoot);
  const files = discoverCheckedFiles(workspaceRoot);
  const errors: string[] = [];

  for (const path of files) {
    const displayed = displayPath(workspaceRoot, path);
    const normalized = displayed.replaceAll("\\", "/");
    if (normalized.startsWith("apps/web/src/")) {
      errors.push(...webImportErrors(displayed, readFileSync(path, "utf8")));
    } else if (normalized.startsWith("apps/mobile/src/") || normalized.startsWith("apps/desktop/src/")) {
      errors.push(...clientBackendImportErrors(displayed, readFileSync(path, "utf8")));
    }
  }

  return errors;
}

function discoverCheckedFiles(workspaceRoot: string): readonly string[] {
  const selected = new Set<string>();
  for (const scope of SCOPES) {
    const root = resolve(workspaceRoot, scope);
    if (!existsSync(root)) continue;
    for (const match of globSync(`${scope}/**/*`, { cwd: workspaceRoot })) {
      const path = resolve(workspaceRoot, match);
      if (skippedGeneratedPath(workspaceRoot, path) || !statSync(path).isFile()) continue;
      if (CHECKED_EXTENSIONS.has(extname(path).toLocaleLowerCase("en-US"))) selected.add(path);
    }
  }
  return [...selected].sort((left, right) => left.localeCompare(right, "en"));
}

function skippedGeneratedPath(workspaceRoot: string, path: string): boolean {
  return relative(workspaceRoot, path).split(/[\\/]/u).some((segment) => GENERATED_DIRECTORIES.has(segment));
}

function webImportErrors(displayedPath: string, source: string): readonly string[] {
  const errors: string[] = [];
  for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (specifier === undefined) continue;
    if (specifier.startsWith("@joko/")
      && specifier !== "@joko/contracts"
      && specifier !== "@joko/contracts/server-access"
      && specifier !== "@joko/connection-transport"
      && specifier !== "@joko/connection-transport/trust"
      && specifier !== "@joko/connection-transport/device-authorization"
      && specifier !== "@joko/connection-transport/entries"
      && specifier !== "@joko/connection-transport/server-access"
      && !specifier.startsWith("@joko/brand-assets/")) {
      errors.push(`${displayedPath}: Web UI may import only generated contracts or inert brand assets from workspace packages (found ${specifier})`);
    } else if (specifier.startsWith(".") && BACKEND_RELATIVE_ESCAPE_PATTERN.test(specifier.replaceAll("\\", "/"))) {
      errors.push(`${displayedPath}: Web UI must not import backend implementation files via relative path (found ${specifier})`);
    }
  }
  return errors;
}

function clientBackendImportErrors(displayedPath: string, source: string): readonly string[] {
  const errors: string[] = [];
  for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (specifier === undefined) continue;
    if (FORBIDDEN_CLIENT_BACKEND_PACKAGE_PATTERN.test(specifier)) {
      errors.push(`${displayedPath}: Client UI/host source must not directly import backend package ${specifier}`);
    } else if (specifier.startsWith(".") && BACKEND_RELATIVE_ESCAPE_PATTERN.test(specifier.replaceAll("\\", "/"))) {
      errors.push(`${displayedPath}: Client UI/host source must not import backend implementation files via relative path (found ${specifier})`);
    }
  }
  return errors;
}

function displayPath(workspaceRoot: string, path: string): string {
  return relative(workspaceRoot, path) || path;
}

function runCli(): void {
  const errors = checkSourcePolicy({ workspaceRoot: resolve(fileURLToPath(new URL("..", import.meta.url))) });
  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Source policy boundaries are valid.\n");
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && resolve(entryPath) === fileURLToPath(import.meta.url)) runCli();

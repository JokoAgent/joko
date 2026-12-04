import { globSync, lstatSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { BACKEND_ONLY_THIRD_PARTY_DEPENDENCIES, WORKSPACE_DEPENDENCY_ALLOWLIST } from "./check-boundaries.js";

const CLIENTS = ["web", "mobile", "desktop"] as const;
const CHECKED_EXTENSIONS = new Set([
  ".cjs", ".cts", ".connjs", ".js", ".jsx", ".mjs", ".mts", ".richjs", ".ts", ".tsx"
]);
const GENERATED_DIRECTORIES = new Set(["build", "coverage", "dist", "node_modules", "out", "release"]);
const WEB_IMPORTS = new Set([
  "@joko/contracts", "@joko/contracts/server-access", "@joko/connection-transport", "@joko/connection-transport/trust",
  "@joko/connection-transport/device-authorization", "@joko/connection-transport/entries", "@joko/connection-transport/server-access"
]);

export interface SourcePolicyCheckOptions {
  readonly workspaceRoot: string;
}

export function checkSourcePolicy(options: SourcePolicyCheckOptions): readonly string[] {
  const workspaceRoot = resolve(options.workspaceRoot);
  const assetRoot = resolve(workspaceRoot, "packages/brand-assets");
  const buildObserverTest = resolve(workspaceRoot, "apps/mobile/src/android-build-observer.test.mjs");
  const buildObserver = resolve(workspaceRoot, "scripts/ci/android-build-observer.mjs");
  const errors: string[] = [];
  for (const client of CLIENTS) {
    const app = `apps/${client}`;
    const clientRoot = resolve(workspaceRoot, app);
    const allowed = WORKSPACE_DEPENDENCY_ALLOWLIST[`@joko/${client}`]!;
    for (const path of discoverCheckedFiles(workspaceRoot, app)) {
      const displayed = relative(workspaceRoot, path);
      for (const specifier of importSpecifiers(path)) {
        const segments = specifier.split("/");
        const packageName = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
        if (specifier.startsWith("@joko/") && packageName !== undefined && (!allowed.has(packageName)
          || client === "web" && !WEB_IMPORTS.has(specifier) && !specifier.startsWith("@joko/brand-assets/"))) {
          errors.push(client === "web"
            ? `${displayed}: Web UI may import only generated contracts or inert brand assets from workspace packages (found ${specifier})`
            : `${displayed}: Client UI/host source must not directly import backend package ${specifier}`);
        } else if (packageName !== undefined && BACKEND_ONLY_THIRD_PARTY_DEPENDENCIES.has(packageName)) {
          errors.push(`${displayed}: Client UI/host source must not import backend dependency ${specifier}`);
        } else if (specifier.startsWith(".")) {
          const target = resolve(dirname(path), specifier.replaceAll("\\", "/").split(/[?#]/u, 1)[0]!);
          if (!inside(clientRoot, target) && !(allowed.has("@joko/brand-assets") && inside(assetRoot, target))
            && !(path === buildObserverTest && target === buildObserver)) {
            errors.push(`${displayed}: ${client === "web" ? "Web UI" : "Client UI/host source"} must not import backend implementation files via relative path (found ${specifier})`);
          }
        }
      }
    }
  }
  return errors;
}

function discoverCheckedFiles(workspaceRoot: string, app: string): readonly string[] {
  const selected = new Set<string>();
  if (!lstatSync(resolve(workspaceRoot, app), { throwIfNoEntry: false })?.isDirectory()) return [];
  for (const pattern of [`${app}/*`, `${app}/src/**/*`, `${app}/public/**/*`]) {
    const parent = pattern.slice(0, pattern.indexOf("/*"));
    if (!lstatSync(resolve(workspaceRoot, parent), { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const match of globSync(pattern, { cwd: workspaceRoot, exclude: entry => GENERATED_DIRECTORIES.has(entry.split(/[\\/]/u).at(-1) ?? "") })) {
      const path = resolve(workspaceRoot, match);
      if (CHECKED_EXTENSIONS.has(extname(path).toLowerCase()) && lstatSync(path, { throwIfNoEntry: false })?.isFile()) selected.add(path);
    }
  }
  return [...selected].sort((left, right) => left.localeCompare(right, "en"));
}

function inside(root: string, target: string): boolean {
  const child = relative(root, target);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function importSpecifiers(path: string): readonly string[] {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    let value: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) value = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) value = node.moduleReference.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) value = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      value = node.arguments[0];
    }
    if (value !== undefined && ts.isStringLiteralLike(value)) specifiers.push(value.text);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return specifiers;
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

const { readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { ModuleKind, ScriptTarget, transpileModule } = require("typescript");

// Main and Vitest load the typed ESM source normally. Convert tsc's emitted
// module to CommonJS only for the self-contained sandbox preload.
function inlinePreloadContract(preload, contract) {
  const wallpaper = readFileSync(resolve(__dirname, "../../../packages/contracts/src/wallpaper-playlist.ts"), "utf8");
  const assembled = inlineModule(preload, contract, "native-task-status-contract", "./native-task-status-contract.js");
  return inlineModule(assembled, wallpaper, "wallpaper-playlist", "@joko/contracts/wallpaper-playlist");
}

function inlineModule(preload, contract, name, specifier) {
  const request = `require("${specifier}")`;
  const commonJsContract = transpileModule(contract, {
    fileName: name + ".ts",
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2023, removeComments: true }
  }).outputText;
  if (/\brequire\(/u.test(commonJsContract)) throw new Error(`The ${name} contract must be self-contained.`);
  const start = `/* ${name}:start */`, end = `/* ${name}:end */`;
  const expression = `${start}(() => { const module = { exports: {} }; const exports = module.exports;\n${commonJsContract}\nreturn module.exports; })()${end}`;
  if (preload.split(request).length === 2) return preload.replace(request, () => expression);
  // Incremental tsc may leave an already inlined preload while updating only
  // the contract module. Refresh that exact region on every build.
  if (preload.split(start).length === 2 && preload.split(end).length === 2 && !preload.includes(request)) {
    const begin = preload.indexOf(start), finish = preload.indexOf(end) + end.length;
    if (finish > begin) return preload.slice(0, begin) + expression + preload.slice(finish);
  }
  throw new Error(`The preload must include exactly one ${name} contract.`);
}

module.exports = { inlinePreloadContract };
if (require.main === module) {
  const root = resolve(__dirname, "..", "dist");
  const path = resolve(root, "preload.cjs");
  writeFileSync(path, inlinePreloadContract(readFileSync(path, "utf8"), readFileSync(resolve(root, "native-task-status-contract.js"), "utf8")));
}

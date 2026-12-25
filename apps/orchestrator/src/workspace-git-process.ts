// A workspace is selected by the registered root, never by the process which
// happened to launch the service (for example a Git hook with another index).
const repositoryOverride = /^GIT_(?:CONFIG(?:_|$)|(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|QUARANTINE_PATH)$)/iu;

export function workspaceGitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (repositoryOverride.test(name)) delete env[name];
  return {
    ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_EXTERNAL_DIFF: "",
    GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C"
  };
}

// Keep machine-readable patches identical across bulk, file, hunk and history
// reads even if a repository normally prints colored or nested submodule logs.
export function workspaceGitArguments(args: readonly string[]): readonly string[] {
  const [command, ...rest] = args;
  if (!command) return args;
  const patch = command === "diff" || command === "diff-tree" || command === "show";
  const flags = patch ? ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"]
    : command === "log" ? ["--no-ext-diff", "--no-textconv", "--no-color"] : [];
  const end = rest.indexOf("--");
  const options = end === -1 ? rest : rest.slice(0, end);
  return [
    "-c", "core.fsmonitor=false", "-c", "core.useBuiltinFSMonitor=false", command,
    ...flags.filter(flag => !options.includes(flag)), ...rest
  ];
}

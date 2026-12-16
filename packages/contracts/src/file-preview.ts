/** Shared filename eligibility for bounded text reading and content search. */
export const textFileExtensions = [
  ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java",
  ".c", ".cpp", ".cc", ".cxx", ".h", ".hpp", ".hh", ".cs", ".rb", ".php",
  ".swift", ".kt", ".kts", ".scala", ".groovy", ".coffee",
  ".sol", ".lua", ".dart", ".r", ".pl", ".pm", ".ex", ".exs", ".elm",
  ".clj", ".cljs", ".cljc", ".fs", ".fsi", ".fsx", ".ml", ".mli",
  ".hs", ".erl", ".hrl", ".zig", ".nim", ".vim", ".applescript",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".bat", ".cmd",
  ".html", ".htm", ".xhtml", ".css", ".scss", ".sass", ".less", ".styl",
  ".vue", ".svelte", ".astro", ".svg",
  ".json", ".json5", ".jsonc", ".jsonl", ".ndjson", ".geojson",
  ".yaml", ".yml", ".xml", ".toml", ".ini", ".conf", ".cfg", ".properties",
  ".plist", ".tf", ".tfvars", ".hcl", ".gradle", ".cmake", ".mk", ".mak",
  ".lock", ".csv", ".tsv",
  ".md", ".markdown", ".mdx", ".rst", ".tex", ".bib", ".cls", ".sty",
  ".adoc", ".asciidoc", ".org", ".txt", ".text", ".log", ".diff", ".patch",
  ".srt", ".vtt", ".po", ".pot",
  ".mmd", ".mermaid", ".drawio", ".dio",
  ".sln", ".csproj", ".vbproj", ".fsproj", ".gemspec", ".podspec", ".cabal",
  ".vbhtml", ".vb", ".csx", ".cake", ".linq", ".props", ".targets",
  ".slnx", ".slnf", ".config", ".resx", ".settings", ".manifest", ".nuspec",
  ".runsettings", ".globalconfig", ".http", ".rest", ".xaml", ".axaml", ".resw",
  ".rdlc", ".rdl", ".pubxml", ".ruleset", ".dotsettings", ".testsettings", ".filters",
  ".graphqls", ".psd1", ".ps1xml", ".psql", ".bicep", ".fbs", ".thrift", ".capnp", ".avsc",
  ".csproj.user", ".fsproj.user", ".vbproj.user", ".razor", ".cshtml",
  ".sql", ".graphql", ".proto", ".dockerfile", ".rss", ".atom",
  ".gitignore", ".gitattributes", ".gitconfig", ".gitmodules", ".gitkeep",
  ".dockerignore", ".eslintignore", ".prettierignore", ".npmignore",
  ".editorconfig", ".env", ".env.local", ".env.development", ".env.production", ".env.example",
  ".prettierrc", ".eslintrc", ".babelrc", ".npmrc", ".yarnrc",
  ".stylelintrc", ".huskyrc", ".lintstagedrc", ".browserslistrc",
  ".nvmrc", ".node-version", ".python-version", ".ruby-version", ".tool-versions",
  ".mdown", ".mkd", ".gql", ".sc", ".makefile"
] as const;

export const textFileNames = [
  "dockerfile", "makefile", "gemfile", "rakefile", "procfile", "vagrantfile", "jenkinsfile", "cmakelists",
  "authors", "changelog", "contributors", "copying", "license", "notice", "readme", "todo"
] as const;

const compoundExtensions = [
  ".env.example", ".env.local", ".env.development", ".env.production",
  ".csproj.user", ".fsproj.user", ".vbproj.user"
];
const supportedExtensions = new Set<string>(textFileExtensions);
const supportedNames = new Set<string>(textFileNames);

function fileBasename(value: string): string {
  return value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1).toLowerCase();
}

/** Accept filenames as given; URL query/fragment and whitespace are not stripped. */
export function filePreviewExtension(value: string): string {
  const name = fileBasename(value);
  for (const extension of compoundExtensions) if (name.endsWith(extension)) return extension;
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot);
}

export function fileNameSupportsTextPreview(value: string): boolean {
  return supportedExtensions.has(filePreviewExtension(value)) || supportedNames.has(fileBasename(value));
}

export const SPREADSHEET_PREVIEW_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const SPREADSHEET_PREVIEW_MAX_ROWS = 2_000;
export const SPREADSHEET_PREVIEW_MAX_COLUMNS = 100;

export function isXlsxSpreadsheetPath(value: string): boolean {
  return filePreviewExtension(value) === ".xlsx";
}

export function isDrawioFilePath(value: string): boolean {
  return /\.(?:drawio(?:\.svg)?|dio)$/iu.test(fileBasename(value));
}

export function isHtmlFilePath(value: string): boolean {
  const extension = filePreviewExtension(value);
  return extension === ".html" || extension === ".htm" || extension === ".xhtml";
}

export function isHtmlMediaType(value: string | undefined): boolean {
  const normalized = value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return normalized === "text/html" || normalized === "application/xhtml+xml";
}

export function delimitedSeparatorForPath(value: string): "," | "\t" | null {
  const extension = filePreviewExtension(value);
  if (extension === ".csv") return ",";
  if (extension === ".tsv") return "\t";
  return null;
}

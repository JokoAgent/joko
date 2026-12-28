import { base64Encode } from "@bufbuild/protobuf/wire";
import { ProjectArtworkKind, type GetProjectArtworkResponse } from "./gen/joko/v1/service_pb.js";

// Public names only. A symbol is never an import path, URL or SVG payload.
export const projectSymbols = [
  "Folder", "FolderOpen", "Code", "CodeXml", "Terminal", "SquareTerminal", "Braces", "FileCode",
  "Files", "GitBranch", "Github", "Globe", "Monitor", "Smartphone", "Tablet", "Server",
  "Database", "Cloud", "Box", "Package", "Layers", "LayoutGrid", "AppWindow", "PanelsTopLeft",
  "Rocket", "Sparkles", "Lightbulb", "FlaskConical", "Microscope", "Atom", "Cpu", "CircuitBoard",
  "Bug", "Wrench", "Hammer", "Settings", "Palette", "Paintbrush", "PenTool", "Pencil",
  "Camera", "Image", "Film", "Music", "Headphones", "Gamepad2", "BookOpen", "GraduationCap",
  "NotebookPen", "Briefcase", "Building2", "ShoppingBag", "ShoppingCart", "CreditCard", "ChartNoAxesCombined", "ChartPie",
  "TrendingUp", "Heart", "Leaf", "Sprout", "Mountain", "Sun", "Moon", "Star",
  "Zap", "Shield", "Lock", "KeyRound", "Users", "MessageCircle", "Mail", "Calendar",
  "CheckCheck", "Target", "Compass", "MapPin", "Coffee"
] as const;
export type ProjectSymbol = typeof projectSymbols[number];

export const projectTagColors = [
  "red", "orange", "yellow", "green", "blue", "purple", "gray", "pink", "coral", "teal", "indigo", "white"
] as const;
export const projectIconTints = ["peach", "apricot", "butter", "lime", "mint", "aqua", "sky", "periwinkle", "lilac", "orchid", "sakura", "rosy"] as const;
export const projectIconGradients = ["gradient-sunset", "gradient-glow", "gradient-grape", "gradient-ocean", "gradient-forest",
  "gradient-lime", "gradient-rainbow", "gradient-holo", "gradient-polar", "gradient-tropic"] as const;
export const projectIconColors = ["default", ...projectTagColors, ...projectIconTints, ...projectIconGradients] as const;
export type ProjectIconColor = typeof projectIconColors[number];
export const projectIconInputLimit = 300_000;

// Resolve decoration through the existing task-tag palette on each client.
export const projectTints = {
  peach: "coral", apricot: "orange", butter: "yellow", lime: "green", mint: "teal", aqua: "blue",
  sky: "blue", periwinkle: "indigo", lilac: "purple", orchid: "purple", sakura: "pink", rosy: "red"
} as const;
export const projectGradients = {
  "gradient-sunset": ["orange", "pink"], "gradient-glow": ["yellow", "coral", "pink"], "gradient-grape": ["purple", "indigo"],
  "gradient-ocean": ["blue", "teal"], "gradient-forest": ["green", "teal"], "gradient-lime": ["yellow", "green"],
  "gradient-rainbow": ["red", "orange", "green", "blue"], "gradient-holo": ["teal", "blue", "purple", "pink"],
  "gradient-polar": ["teal", "indigo", "purple", "pink"], "gradient-tropic": ["yellow", "green", "teal"]
} as const;

export type ProjectIcon =
  | { kind: "symbol"; name: ProjectSymbol; color: ProjectIconColor }
  | { kind: "text"; text: string; color: ProjectIconColor }
  | { kind: "emoji"; emoji: string }
  | { kind: "image"; format: "png" | "jpeg" | "webp"; url: string };

const emojiUnit = String.raw`\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?`;
const singleEmoji = new RegExp(
  "^(" + emojiUnit + "(?:\\u200D" + emojiUnit + ")*(?:[\\u{E0020}-\\u{E007E}]+\\u{E007F})?|\\p{Regional_Indicator}{2}|[0-9#*]\\uFE0F?\\u20E3)$", "u"
);

// Structural check only. The service must still decode, validate and re-encode every image.
export function parseProjectIcon(value: unknown): ProjectIcon | undefined {
  if (typeof value !== "string" || !value || value.length > projectIconInputLimit) return;
  if (value.startsWith("data:")) {
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(value);
    if (!match || match[2]!.length % 4 !== 0) return;
    return { kind: "image", format: match[1] as "png" | "jpeg" | "webp", url: value };
  }
  if (value.length > 80) return;
  if (value.length <= 32 && singleEmoji.test(value)) return { kind: "emoji", emoji: value };
  const parts = value.split(":");
  if (parts.length > 3 || !parts[1]) return;
  const color = projectIconColors.find(item => item === (parts[2] ?? "default"));
  if (!color) return;
  if (parts[0] === "symbol") {
    const name = projectSymbols.find(item => item === parts[1]);
    if (name) return { kind: "symbol", name, color };
  }
  if (parts[0] === "text" && !color.startsWith("gradient-") && /^[\p{L}\p{N}]{1,2}$/u.test(parts[1])) {
    return { kind: "text", text: parts[1], color };
  }
}

export type ProjectArtworkPreview = { readonly kind: "none" } | {
  readonly kind: "local" | "website" | "github";
  readonly image: string;
  readonly source: string;
  readonly candidate: boolean;
};

export function projectInitialsIcon(name: string): string {
  const normalized = name.normalize("NFKC").trim();
  const words = normalized.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").match(/[\p{L}\p{N}]+/gu) ?? [];
  const [first, next] = Array.from(words[0] ?? "P");
  const last = words.length > 1 ? Array.from(words.at(-1)!)[0]
    : /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(first!) ? next : "";
  const letters = Array.from((first! + (last ?? "")).toUpperCase()).filter(char => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join("");
  let slot = 0;
  for (const char of normalized.toLowerCase() || "project") slot = (31 * slot + char.codePointAt(0)!) % (projectTagColors.length - 1);
  return "text:" + (letters || "P") + ":" + projectTagColors[slot];
}

/** Validate the response for this project and this lookup, before displaying even the source text. */
export function readProjectArtwork(targetId: string, revision: bigint, online: boolean,
  reply: GetProjectArtworkResponse): ProjectArtworkPreview {
  if (!targetId || revision < 1n || reply.targetId !== targetId || reply.targetRevision?.value !== revision) {
    throw new Error("The project changed. Refresh its settings.");
  }
  return parseProjectArtwork(online, reply);
}

export function parseProjectArtwork(online: boolean,
  { png, kind, candidate, source }: Pick<GetProjectArtworkResponse, "png" | "kind" | "candidate" | "source">): ProjectArtworkPreview {
  if (kind === ProjectArtworkKind.NONE && !candidate && !png.length && !source) return { kind: "none" };
  const local = kind === ProjectArtworkKind.LOCAL;
  const website = kind === ProjectArtworkKind.WEBSITE;
  const github = kind === ProjectArtworkKind.GITHUB;
  if ((!local && (!online || !github && !website)) || candidate !== github || !source || source.length > 2048
    || /[\p{C}\p{Zl}\p{Zp}]/u.test(source)
    || local && (/[\\:?#]/u.test(source) || source.split("/").some(part => !part || part.startsWith(".")))
    || website && !/^https:\/\/(?:[\w.-]+|\[[a-f0-9:.]+\])$/iu.test(source)
    || github && !/^https:\/\/github\.com\/[\w.-]+$/iu.test(source)
    || png.length < 57 || png.length > 48 * 1024
    || ![0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130].every((v, i) => png[png.length - 12 + i] === v)
    || ![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 96, 0, 0, 0, 96].every((v, i) => png[i] === v)) {
    throw new Error("Invalid project artwork.");
  }
  return { kind: local ? "local" : github ? "github" : "website", source, candidate,
    image: "data:image/png;base64," + base64Encode(png) };
}

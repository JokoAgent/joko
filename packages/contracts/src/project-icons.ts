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

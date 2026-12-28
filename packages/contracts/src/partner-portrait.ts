// The custom portrait ID encodes each choice in field order.
const prefix = "portrait-";
const pins = ["none", "bars", "bow", "star", "heart", "daisy", "moon", "clover", "cloud", "wing", "diamond", "gamepad", "crane",
  "bolt", "paw", "bandage", "butterfly", "leaf", "circle", "ribbon", "square", "jelly", "eclipse", "iris", "sail", "leafDuo", "rays"] as const;
const colors = ["cherry", "white", "graphite", "lemon", "coral", "lilac", "blue", "green", "pink", "orange", "navy", "sand",
  "ice", "peacock", "berry", "violet"] as const;
const eyes = ["teal", "violet", "apricot", "blue", "pink", "emerald", "red", "slate", "gold", "aqua", "olive", "brown"] as const;
export const portraitChoices = {
  fringe: ["swept", "parted"],
  hair: ["snow", "lilac", "ink", "peach", "mint", "honey", "sky", "ash", "cocoa", "rose", "indigo", "silver", "copper", "sage", "plum", "cream"],
  eyes,
  left: pins,
  right: pins,
  accent: colors,
  glasses: ["none", "candy", "gold", "optic", "pirate", "clown"],
  blush: ["soft", "stripes", "freckles", "hearts", "none"],
  ears: ["none", "cat"],
  tuft: ["curl", "none", "loop"],
  otherEye: ["match", ...eyes],
  head: ["none", "kitten", "octopus"],
  bridge: ["none", "arc", "veil", "comet"],
  gearColor: colors,
  rightColor: colors,
  effect: ["none", "dizzy", "cash", "love", "shine"],
  frameColor: ["cherry", "rose", "amber", "champagne", "mocha", "ink", "silver", "navy", "blue", "jade", "violet", "plum"]
} as const;

export type PortraitField = keyof typeof portraitChoices;
export type PartnerPortrait = { readonly [K in PortraitField]: (typeof portraitChoices)[K][number] };
export const portraitFields = Object.keys(portraitChoices) as PortraitField[];
const base: PartnerPortrait = {
  fringe: "swept", hair: "mint", eyes: "blue", left: "crane", right: "none", accent: "navy", glasses: "none", blush: "soft",
  ears: "none", tuft: "curl", otherEye: "match", rightColor: "lemon", head: "none", bridge: "none", gearColor: "navy", effect: "none",
  frameColor: "cherry"
};
const looks = [
  ["mint-crane", "Mint Crane", "薄荷纸鹤", {}],
  ["peach", "Peach", "桃花", { fringe: "parted", hair: "peach", eyes: "red", left: "daisy", accent: "white", ears: "cat" }],
  ["nightfall", "Nightfall", "夜航星", { hair: "ink", eyes: "gold", ears: "cat", left: "rays", accent: "lemon", tuft: "loop" }],
  ["moonstone", "Moonstone", "月光石", { hair: "lilac", eyes: "violet", left: "none", right: "bow", rightColor: "navy" }],
  ["skipper", "Skipper", "小船长", { hair: "silver", eyes: "teal", left: "bars", accent: "graphite", tuft: "none", fringe: "parted", glasses: "pirate" }],
  ["berry-pop", "Berry Pop", "草莓糖", { hair: "silver", left: "bow", glasses: "candy" }],
  ["night-ops", "Night Ops", "夜巡", { hair: "silver", eyes: "teal", left: "bars", accent: "graphite", tuft: "none", fringe: "parted", glasses: "optic" }],
  ["crush", "Crush", "心动", { hair: "peach", eyes: "pink", left: "heart", accent: "berry", glasses: "candy", effect: "love" }],
  ["starstruck", "Starstruck", "追星", { hair: "indigo", eyes: "gold", left: "star", accent: "lemon", tuft: "loop", glasses: "candy", effect: "shine" }],
  ["dizzy", "Dizzy", "晕乎乎", { hair: "sky", left: "rays", accent: "lemon", glasses: "candy", effect: "dizzy" }],
  ["payday", "Payday", "财迷", { hair: "ink", eyes: "gold", left: "bow", accent: "cherry", tuft: "loop", glasses: "candy", effect: "cash" }],
  ["disguise", "Disguise", "假胡子", { hair: "silver", left: "bow", glasses: "clown" }],
  ["scarlet", "Scarlet", "绯红缎带", { hair: "ink", eyes: "gold", ears: "cat", left: "rays", accent: "lemon", tuft: "loop", bridge: "veil", gearColor: "cherry" }],
  ["catnap", "Catnap", "午睡时间", { hair: "sky", left: "bars", head: "kitten" }],
  ["sea-salt", "Sea Salt", "海盐汽水", { hair: "silver", left: "bow", glasses: "gold", frameColor: "champagne" }],
  ["june", "June", "初夏", { hair: "sage", eyes: "olive", left: "wing", accent: "berry", tuft: "none", bridge: "arc", gearColor: "green", rightColor: "white" }],
  ["bubblegum", "Bubblegum", "莓果泡泡", { hair: "sky", left: "bars", head: "octopus", gearColor: "pink" }],
  ["earl-grey", "Earl Grey", "红茶", { hair: "cocoa", eyes: "brown", left: "daisy", accent: "white", fringe: "parted", tuft: "none" }],
  ["galaxy", "Galaxy", "星河", { hair: "indigo", eyes: "aqua", left: "none", bridge: "comet", gearColor: "violet", tuft: "none" }],
  ["sakura", "Sakura", "薄樱", { hair: "rose", eyes: "pink", left: "butterfly", accent: "berry", rightColor: "white", ears: "cat", tuft: "none" }]
] as const satisfies readonly (readonly [string, string, string, Partial<PartnerPortrait>])[];

export const portraitLooks = looks.map(([id, en, zh]) => ({ id, en, zh }));
export const portraitQuickPicks = portraitLooks.slice(0, 4);
const presets = new Map<string, PartnerPortrait>(looks.map(([id, , , parts]) => [id, { ...base, ...parts }]));

function encodeParts(value: PartnerPortrait): string {
  return prefix + portraitFields.map(field => {
    const index = (portraitChoices[field] as readonly string[]).indexOf(value[field]);
    if (index < 0 || index >= 36) throw new RangeError("Invalid portrait choice");
    return index.toString(36);
  }).join("");
}

const presetIds = new Map([...presets].map(([id, parts]) => [encodeParts(parts), id]));

export function encodePartnerPortrait(value: PartnerPortrait): string {
  const parts = encodeParts(value);
  return presetIds.get(parts) ?? parts;
}

export function decodePartnerPortrait(id: string): PartnerPortrait | undefined {
  const preset = presets.get(id);
  if (preset) return { ...preset };
  if (id.length !== prefix.length + portraitFields.length || !id.startsWith(prefix) || !/^[a-z0-9]+$/u.test(id.slice(prefix.length))) return;
  const value = { ...base };
  for (const [index, field] of portraitFields.entries()) {
    const slot = Number.parseInt(id[prefix.length + index]!, 36);
    const choice = portraitChoices[field][slot];
    if (choice === undefined) return;
    Object.assign(value, { [field]: choice });
  }
  return presetIds.has(id) ? undefined : value;
}

export function partnerAvatarAvailable(id: string): boolean {
  return !!decodePartnerPortrait(id);
}

export function portraitHasLenses(glasses: PartnerPortrait["glasses"]): boolean {
  return glasses === "candy" || glasses === "gold" || glasses === "clown";
}

export function canTintPortraitFrame(value: PartnerPortrait): boolean {
  return (value.glasses === "candy" || value.glasses === "gold") && value.effect !== "cash";
}

// A headpiece sits over the ears, tuft and band. Retain the covered choices
// until the owner removes the headpiece or directly chooses a different layer.
export function changePortraitChoice(value: PartnerPortrait, field: PortraitField, choice: string): PartnerPortrait {
  if (!(portraitChoices[field] as readonly string[]).includes(choice)) throw new RangeError("Unknown portrait option");
  const next = { ...value, [field]: choice };
  if (field === "glasses" && choice === "none") next.effect = "none";
  if (field === "effect" && choice !== "none" && !portraitHasLenses(value.glasses)) next.glasses = "candy";
  if ((field === "bridge" || field === "ears" || field === "tuft") && choice !== "none") next.head = "none";
  return next;
}

const accentColors: Record<PartnerPortrait["hair"], PartnerPortrait["accent"][]> = {
  mint: ["navy", "peacock", "berry", "violet"], cream: ["cherry", "green", "navy"], silver: ["berry", "blue", "graphite", "navy"],
  snow: ["blue", "peacock", "navy", "berry"], rose: ["berry", "navy", "violet"], lilac: ["violet", "navy", "peacock"],
  sky: ["blue", "navy", "berry"], peach: ["berry", "navy", "peacock"], sage: ["berry", "green", "navy"],
  honey: ["cherry", "graphite", "blue"], ash: ["navy", "graphite", "berry"], cocoa: ["lemon", "white", "ice"],
  copper: ["white", "navy", "lemon"], ink: ["ice", "lemon", "white", "coral"], plum: ["white", "lemon", "ice"], indigo: ["pink", "lemon", "ice", "white"]
};

/** Balance variety against the last few looks and nearby partners. */
export function shufflePartnerPortrait(
  current: PartnerPortrait, locked: ReadonlySet<PortraitField>, nearby: readonly string[] = [], random: () => number = Math.random
): PartnerPortrait {
  const others = [current, ...nearby.slice(0, 100).map(decodePartnerPortrait).filter(x => x !== undefined)];
  const value = { ...current };
  const pick = <F extends PortraitField>(field: F, options: readonly PartnerPortrait[F][]): PartnerPortrait[F] => {
    if (locked.has(field)) return current[field];
    const counts = options.map(option => others.filter(item => item[field] === option).length);
    const min = Math.min(...counts);
    const best = options.filter((_, i) => counts[i] === min);
    return best[Math.floor(random() * best.length)]!;
  };
  value.fringe = pick("fringe", portraitChoices.fringe);
  value.hair = pick("hair", portraitChoices.hair);
  value.eyes = pick("eyes", eyes);
  value.left = pick("left", pins.filter(id => id !== "none" && (!locked.has("right") || id !== value.right)));
  if (!locked.has("glasses")) {
    if (locked.has("effect") && value.effect !== "none") value.glasses = pick("glasses", ["candy", "gold", "clown"]);
    else value.glasses = random() < .28 ? pick("glasses", ["candy", "gold", "optic", "pirate", "clown"]) : "none";
  }
  // Only draw the bonus after selecting a frame that can show both lenses.
  if (!locked.has("effect")) value.effect = portraitHasLenses(value.glasses) && random() < .05
    ? pick("effect", ["dizzy", "cash", "love", "shine"]) : "none";
  if (canTintPortraitFrame(value)) value.frameColor = pick("frameColor", portraitChoices.frameColor);
  if (!locked.has("blush")) value.blush = random() < .7 ? "soft" : pick("blush", ["soft", "stripes", "freckles", "hearts"]);
  if (!locked.has("otherEye")) value.otherEye = random() < .06 ? pick("otherEye", eyes.filter(id => id !== value.eyes)) : "match";
  const pinned = (["ears", "bridge", "tuft"] as const).some(key => locked.has(key) && value[key] !== "none");
  if (!locked.has("head")) value.head = pinned || random() >= .24 ? "none" : pick("head", ["kitten", "octopus"]);
  if (!locked.has("ears")) value.ears = value.head === "none" && random() < .34 ? "cat" : "none";
  if (!locked.has("bridge")) value.bridge = value.head === "none" && random() < .17 ? pick("bridge", ["arc", "veil", "comet"]) : "none";
  if (!locked.has("tuft")) value.tuft = random() < .5 ? pick("tuft", ["curl", "loop"]) : "none";
  if (!locked.has("right")) {
    const side = locked.has("left") ? pins : (["bars", "bow", "star", "heart", "diamond", "leaf", "rays"] as const);
    value.right = value.head === "none" && value.bridge === "none" && random() < .35
      ? pick("right", side.filter(id => id !== "none" && id !== value.left)) : "none";
  }
  const palette = accentColors[value.hair];
  if (!locked.has("accent")) value.accent = palette[Math.floor(random() * palette.length)]!;
  const bright = ["ice", "lemon", "white", "pink", "coral"].includes(value.accent);
  if (!locked.has("rightColor")) value.rightColor = bright ? value.accent === "lemon" ? "white" : "lemon" : random() < .5 ? "white" : "lemon";
  if (!locked.has("gearColor")) value.gearColor = value.accent;
  return value;
}

import {
  canTintPortraitFrame, changePortraitChoice, decodePartnerPortrait, encodePartnerPortrait, partnerAvatarAvailable, PARTNER_PORTRAIT_VERSION, portraitHasLenses,
  shufflePartnerPortrait, type PartnerPortrait, type PortraitField
} from "./partner-portrait.js";

export const portraitTabs = {
  hair: ["fringe", "tuft", "ears", "hair"],
  face: ["eyes", "otherEye", "blush", "glasses", "frameColor", "effect"],
  clips: ["left", "right"],
  gear: ["head", "bridge"],
  colors: ["accent", "rightColor", "gearColor"]
} as const satisfies Record<string, readonly PortraitField[]>;
export type PortraitTab = keyof typeof portraitTabs;

const styles: readonly [name: string, zh: string, changes: Partial<PartnerPortrait> | string][] = [
  ["Nightfall", "夜航星", { hair: "ink", eyes: "gold", ears: "cat", left: "rays", accent: "lemon", tuft: "loop" }],
  ["Skipper", "小船长", { hair: "silver", eyes: "teal", left: "bars", accent: "graphite", tuft: "none", fringe: "parted", glasses: "pirate" }],
  ["Berry Pop", "草莓糖", { hair: "silver", left: "bow", glasses: "candy" }],
  ["Night Ops", "夜巡", { hair: "silver", eyes: "teal", left: "bars", accent: "graphite", tuft: "none", fringe: "parted", glasses: "optic" }],
  ["Crush", "心动", { hair: "peach", eyes: "pink", left: "heart", accent: "berry", glasses: "candy", effect: "love" }],
  ["Starstruck", "追星", { hair: "indigo", eyes: "gold", left: "star", accent: "lemon", tuft: "loop", glasses: "candy", effect: "shine" }],
  ["Dizzy", "晕乎乎", { hair: "sky", left: "rays", accent: "lemon", glasses: "candy", effect: "dizzy" }],
  ["Payday", "财迷", { hair: "ink", eyes: "gold", left: "bow", accent: "cherry", tuft: "loop", glasses: "candy", effect: "cash" }],
  ["Disguise", "假胡子", { hair: "silver", left: "bow", glasses: "clown" }],
  ["Mint Crane", "薄荷纸鹤", "orbit"], ["Peach", "桃花", "spark"], ["Moonstone", "月光石", "wave"],
  ["Scarlet", "绯红缎带", { hair: "ink", eyes: "gold", ears: "cat", left: "rays", accent: "lemon", tuft: "loop", bridge: "veil", gearColor: "cherry" }],
  ["Catnap", "午睡时间", { hair: "sky", left: "bars", head: "kitten" }],
  ["Sea Salt", "海盐汽水", { hair: "silver", left: "bow", glasses: "gold", frameColor: "champagne" }],
  ["June", "初夏", { hair: "sage", eyes: "olive", left: "wing", accent: "berry", tuft: "none", bridge: "arc", gearColor: "green", rightColor: "white" }],
  ["Bubblegum", "莓果泡泡", { hair: "sky", left: "bars", head: "octopus", gearColor: "pink" }],
  ["Earl Grey", "红茶", { hair: "cocoa", eyes: "brown", left: "daisy", accent: "white", fringe: "parted", tuft: "none" }],
  ["Galaxy", "星河", { hair: "indigo", eyes: "aqua", left: "none", bridge: "comet", gearColor: "violet", tuft: "none" }],
  ["Sakura", "薄樱", { hair: "rose", eyes: "pink", left: "butterfly", accent: "berry", rightColor: "white", ears: "cat", tuft: "none" }]
];

export const portraitLooks = styles.map(([en, zh, changes]) => ({
  en, zh, id: typeof changes === "string" ? changes : encodePartnerPortrait({ ...decodePartnerPortrait("orbit")!, ...changes })
}));

/** Choose a stable first suggestion only when starting a new invitation. */
export function suggestPartnerAvatar(directory: { readonly avatarPortraitVersion?: number; readonly avatarPresets: readonly string[] },
  nearby: readonly string[]): string | undefined {
  const first = directory.avatarPresets[0];
  if (directory.avatarPortraitVersion !== PARTNER_PORTRAIT_VERSION) return first;
  const used = new Set(nearby);
  const primary = directory.avatarPresets.find(id => !used.has(id));
  if (primary) return primary;
  const next = portraitLooks.find(look => !used.has(look.id) && partnerAvatarAvailable(look.id, directory));
  if (next) return next.id;
  const current = decodePartnerPortrait(first ?? "orbit") ?? decodePartnerPortrait("orbit")!;
  return encodePartnerPortrait(shufflePartnerPortrait(current, new Set(), nearby));
}

type Selection = { readonly id: string; readonly locked: ReadonlySet<PortraitField> };
export interface PortraitEditor extends Selection {
  readonly original: string;
  readonly history: readonly Selection[];
  readonly tab: PortraitTab;
}
export function openPortraitEditor(preset: string | undefined): PortraitEditor {
  const original = preset && decodePartnerPortrait(preset) ? preset : "orbit";
  return { id: original, original, tab: "face", locked: new Set(), history: [] };
}

type Action =
  | { type: "choose"; field: PortraitField; choice: string }
  | { type: "look"; id: string }
  | { type: "tab"; tab: PortraitTab }
  | { type: "lock"; field: PortraitField }
  | { type: "undo" | "reset" };

export function editPartnerPortrait(state: PortraitEditor, action: Action): PortraitEditor {
  if (action.type === "tab") return { ...state, tab: action.tab };
  if (action.type === "lock") {
    const locked = new Set(state.locked);
    if (locked.has(action.field)) locked.delete(action.field); else locked.add(action.field);
    return { ...state, locked };
  }
  if (action.type === "undo") {
    const last = state.history.at(-1);
    return last ? { ...state, ...last, history: state.history.slice(0, -1) } : state;
  }
  let id = state.original;
  if (action.type === "choose") {
    const current = decodePartnerPortrait(state.id)!;
    if (current[action.field] === action.choice) return state;
    id = encodePartnerPortrait(changePortraitChoice(current, action.field, action.choice));
  }
  if (action.type === "look") id = action.id;
  const locked = action.type === "reset" ? new Set<PortraitField>() : state.locked;
  if (!decodePartnerPortrait(id) || id === state.id && locked.size === state.locked.size) return state;
  return { ...state, id, locked, history: [...state.history.slice(-63), { id: state.id, locked: state.locked }] };
}

// Other partners affect invitation suggestions only. A fixed roster must never
// keep a frame or lens out of every subsequent shuffle.
export function shufflePortraitEditor(state: PortraitEditor): string {
  return encodePartnerPortrait(shufflePartnerPortrait(decodePartnerPortrait(state.id)!, state.locked,
    state.history.slice(-3).map(item => item.id)));
}

export function visiblePortraitFields(tab: PortraitTab, value: PartnerPortrait): readonly PortraitField[] {
  return portraitTabs[tab].filter(key => {
    if (key === "frameColor") return canTintPortraitFrame(value);
    return key !== "effect" || value.glasses === "none" || portraitHasLenses(value.glasses);
  });
}

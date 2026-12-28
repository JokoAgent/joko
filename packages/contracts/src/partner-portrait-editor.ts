import {
  canTintPortraitFrame, changePortraitChoice, decodePartnerPortrait, encodePartnerPortrait, portraitLooks, portraitHasLenses,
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

// Distinguish the parts visible in both poses, ignoring hidden controls.
function suggestionKey(id: string): string {
  const look = decodePartnerPortrait(id)!;
  const uncovered = look.head === "none";
  return JSON.stringify([look.hair, look.fringe, look.eyes, look.left, look.right, look.glasses, look.head,
    uncovered && look.tuft, uncovered && look.ears, uncovered && look.bridge]);
}

export function suggestPartnerAvatar(nearby: readonly string[]): string {
  const used = new Set(nearby.map(suggestionKey));
  const next = portraitLooks.find(look => !used.has(suggestionKey(look.id)));
  if (next) return next.id;
  let current = decodePartnerPortrait(nearby[0]!)!;
  for (let attempt = 0; attempt < 8; attempt++) {
    current = shufflePartnerPortrait(current, new Set(), nearby);
    const id = encodePartnerPortrait(current);
    if (!used.has(suggestionKey(id))) return id;
  }
  return encodePartnerPortrait(current);
}

type Selection = { readonly id: string; readonly locked: ReadonlySet<PortraitField> };
export interface PortraitEditor extends Selection {
  readonly original: string;
  readonly history: readonly Selection[];
  readonly tab: PortraitTab;
}
export function openPortraitEditor(preset: string | undefined): PortraitEditor {
  const original = preset ?? portraitLooks[0]!.id;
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

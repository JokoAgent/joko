import { describe, expect, it, vi } from "vitest";
import {
  changePortraitChoice, decodePartnerPortrait, encodePartnerPortrait, partnerAvatarAvailable, portraitLooks, portraitQuickPicks,
  portraitChoices, portraitFields, portraitHasLenses, shufflePartnerPortrait, type PartnerPortrait, type PortraitField
} from "./partner-portrait.js";
import {
  editPartnerPortrait, openPortraitEditor, shufflePortraitEditor, suggestPartnerAvatar, visiblePortraitFields
} from "./partner-portrait-editor.js";
import { partnerPortraitMessages } from "./partner-portrait-messages.js";
import { partnerPortraitSvg, portraitSwatch } from "./partner-portrait-svg.js";

const base = decodePartnerPortrait("mint-crane")!;
function drawing(id: string, close: boolean): string {
  return partnerPortraitSvg(id, close).replaceAll(id + "-" + Number(close) + "-", "");
}

function only(...free: PortraitField[]) {
  return new Set(portraitFields.filter(key => !free.includes(key)));
}

describe("Partner portraits", () => {
  it("round trips custom looks and rejects unknown or duplicate identifiers", () => {
    const id = "portrait-1b320a1000000a300";
    const value = { ...base, fringe: "parted", hair: "silver", left: "bow", glasses: "candy" } as const;
    expect(encodePartnerPortrait(value)).toBe(id);
    expect(decodePartnerPortrait(id)).toEqual(value);
    expect(partnerAvatarAvailable(id)).toBe(true);
    expect(encodePartnerPortrait({ ...value, fringe: "swept" })).toBe("berry-pop");
    expect(decodePartnerPortrait("portrait-0b320a1000000a300")).toBeUndefined();
    for (const bad of [id + "0", id.slice(1), id.toUpperCase(), id.slice(0, -1) + "z", "constructor", "__proto__", "<svg/>"]) {
      expect(decodePartnerPortrait(bad)).toBeUndefined();
      expect(partnerAvatarAvailable(bad)).toBe(false);
    }
    for (const field of portraitFields) for (const choice of portraitChoices[field]) {
      const updated = changePortraitChoice(value, field, choice);
      const encoded = encodePartnerPortrait(updated);
      expect(encoded).toMatch(/^[a-z][a-z0-9-]{0,31}$/u);
      expect(partnerAvatarAvailable(encoded)).toBe(true);
      expect(decodePartnerPortrait(encoded)).toEqual(updated);
      for (const locale of ["en", "zh-CN"]) {
        expect(partnerPortraitMessages(locale).choice(field, choice)).not.toBe(choice);
      }
    }
    expect(() => changePortraitChoice(value, "eyes", "invisible")).toThrow(RangeError);
  });

  it("uses the same names in the quick picks, gallery and saved portraits", () => {
    expect(portraitQuickPicks.map(item => item.id)).toEqual(["mint-crane", "peach", "nightfall", "moonstone"]);
    for (const look of portraitLooks) {
      const { id, en, zh } = look;
      expect(encodePartnerPortrait(decodePartnerPortrait(id)!)).toBe(id);
      expect(partnerPortraitMessages("en").name(look)).toBe(en);
      expect(partnerPortraitMessages("zh-CN").name(look)).toBe(zh);
    }
  });

  it("uses every distinct gallery look before shuffling and ignores covered differences", () => {
    expect(suggestPartnerAvatar([encodePartnerPortrait({ ...base, frameColor: "ink" })])).toBe("peach");
    const invited: string[] = [];
    for (let i = 0; i < 32; i++) invited.push(suggestPartnerAvatar(invited));
    expect(invited.slice(0, portraitLooks.length)).toEqual(portraitLooks.map(item => item.id));
    expect(new Set(invited).size).toBe(invited.length);
    for (const close of [false, true]) {
      const drawings = invited.map(id => drawing(id, close));
      expect(new Set(drawings).size).toBe(invited.length);
    }
  });

  it("offers a new owner an unused preset before custom combinations", () => {
    expect(suggestPartnerAvatar(["mint-crane"])).toBe("peach");
    expect(suggestPartnerAvatar(portraitQuickPicks.map(item => item.id))).toBe("skipper");
    expect(new Set(portraitLooks.map(item => item.id)).size).toBe(20);
    for (const { id } of portraitLooks) {
      expect(partnerAvatarAvailable(id)).toBe(true);
      const profile = partnerPortraitSvg(id);
      const close = partnerPortraitSvg(id, true);
      expect(profile).not.toEqual(close);
      expect(partnerPortraitSvg(id)).toEqual(profile);
      for (const art of [profile, close]) {
        const ids = [...art.matchAll(/ id="([^"]+)"/gu)].map(match => match[1]);
        expect(new Set(ids).size).toBe(ids.length);
        for (const [, ref] of art.matchAll(/url\(#([^)]+)\)/gu)) expect(ids).toContain(ref);
        expect(art).not.toMatch(/<script|<image|href=|undefined|NaN/iu);
      }
    }
  });

  it("draws eyewear first, then gives compatible frames a five percent lens roll", () => {
    const roll = (...values: number[]) => {
      const random = vi.fn(() => {
        if (!values.length) throw new Error("Unexpected extra draw");
        return values.shift()!;
      });
      const value = shufflePartnerPortrait(base, only("glasses", "effect"), [], random);
      expect(values).toEqual([]);
      return [value.glasses, value.effect];
    };
    expect(roll(.28)).toEqual(["none", "none"]);
    expect(roll(.279, .49)).toEqual(["optic", "none"]);
    expect(roll(.1, .69)).toEqual(["pirate", "none"]);
    for (const [index, frame] of [[.1, "candy"], [.3, "gold"], [.9, "clown"]] as const) {
      expect(roll(.1, index, .05)).toEqual([frame, "none"]);
      for (const [i, effect] of ["dizzy", "cash", "love", "shine"].entries()) {
        expect(roll(.1, index, .049, i / 4)).toEqual([frame, effect]);
      }
    }
  });

  it("tints both poses independently of lens artwork and restores the tint after removing dollars", () => {
    const art = (item: PartnerPortrait, close: boolean) => drawing(encodePartnerPortrait(item), close);
    for (const glasses of ["candy", "gold"] as const) {
      const value = { ...base, glasses };
      expect(visiblePortraitFields("face", value)).toContain("frameColor");
      for (const close of [false, true]) {
        const seen = new Set<string>();
        const cash = new Set<string>();
        for (const frameColor of portraitChoices.frameColor) {
          const tinted = { ...value, frameColor };
          const locked = { ...tinted, effect: "cash" } as const;
          expect(visiblePortraitFields("face", locked)).not.toContain("frameColor");
          const frame = art(changePortraitChoice(locked, "effect", "none"), close);
          expect(frame).toContain(portraitSwatch("frameColor", frameColor));
          seen.add(frame);
          cash.add(art(locked, close));
        }
        expect(seen.size).toBe(portraitChoices.frameColor.length);
        expect(cash.size).toBe(1);
      }
    }
  });

  it("respects locked choices and keeps generated IDs valid without comparing drawings", () => {
    let seed = 126;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    let current = base;
    for (let i = 0; i < 250; i++) {
      const locked = new Set(portraitFields.filter(() => random() < .32));
      const next = shufflePartnerPortrait(current, locked, portraitLooks.map(item => item.id), random);
      for (const key of locked) expect(next[key]).toBe(current[key]);
      expect(decodePartnerPortrait(encodePartnerPortrait(next))).toEqual(next);
      if (next.effect !== "none") expect(portraitHasLenses(next.glasses)).toBe(true);
      if (next.head !== "none") expect([next.ears, next.bridge]).toEqual(["none", "none"]);
      if (next.left !== "none") expect(next.right).not.toBe(next.left);
      current = next;
    }
  });

  it("keeps locked parts across shuffles and restores the selection and locks on undo", () => {
    const initial = openPortraitEditor("nightfall");
    const chosen = editPartnerPortrait(initial, { type: "choose", field: "effect", choice: "love" });
    expect(decodePartnerPortrait(chosen.id)).toMatchObject({ glasses: "candy", effect: "love" });
    const locked = editPartnerPortrait(chosen, { type: "lock", field: "effect" });
    const id = shufflePortraitEditor(locked);
    expect(decodePartnerPortrait(id)).toMatchObject({ effect: "love" });
    const next = editPartnerPortrait(locked, { type: "look", id });
    expect(editPartnerPortrait(next, { type: "undo" })).toEqual(locked);
    expect(editPartnerPortrait(next, { type: "reset" })).toMatchObject({ id: "nightfall", locked: new Set() });
  });
});

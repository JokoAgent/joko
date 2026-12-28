import { describe, expect, it } from "vitest";
import { mobilePartnerCreationDraft, validateMobilePartnerCreationDraft } from "./mobile-partner-creation";
import { creationSnapshot } from "./test/mobile-partner-creation";

describe("Partner creation draft", () => {
  it("chooses a distinct advertised avatar on both generations and preserves an explicitly repeated choice", () => {
    for (const avatarPortraitVersion of [undefined, 1]) {
      const current = { ...creationSnapshot, options: { ...creationSnapshot.options, avatarPortraitVersion },
        names: [{ partnerId: "ada", displayName: "Ada", avatarPreset: "orbit" }] };
      const draft = mobilePartnerCreationDraft(current)!;
      expect(draft.avatar).toBe("spark");
      expect(validateMobilePartnerCreationDraft(current, { ...draft, displayName: "Beryl", avatar: "orbit" }).avatar).toBe("orbit");
    }
  });
  it("starts enabled for independent capability settings and retains an inherited disabled policy", () => {
    const base = { ...creationSnapshot, options: { ...creationSnapshot.options, defaultCapabilities: undefined } };
    expect(mobilePartnerCreationDraft(base)?.capabilities.inputHandoff).toBe(true);
    const defaults = { ...creationSnapshot.options.defaultCapabilities!, inputHandoff: false };
    const inherited = { ...creationSnapshot, options: { ...creationSnapshot.options, defaultCapabilities: defaults } };
    expect(mobilePartnerCreationDraft(inherited)?.capabilities.inputHandoff).toBe(false);
  });
  it("validates the complete creation fields, name collision and fresh capabilities without a synthetic Partner", () => {
    const initial = mobilePartnerCreationDraft(creationSnapshot)!;
    const draft = { ...initial, displayName: "N".repeat(200), avatar: { base64: "/9j/2w==" } };
    expect(validateMobilePartnerCreationDraft(creationSnapshot, draft)).toMatchObject({ displayName: draft.displayName, avatar: draft.avatar });
    expect(() => validateMobilePartnerCreationDraft(creationSnapshot, { ...draft, displayName: "Ａｄａ" })).toThrow(/already/u);
    expect(() => validateMobilePartnerCreationDraft(creationSnapshot, { ...draft, displayName: "N".repeat(201) })).toThrow(/200/u);
    expect(() => validateMobilePartnerCreationDraft(creationSnapshot, { ...draft, templateId: "missing" })).toThrow(/template/u);
    expect(() => validateMobilePartnerCreationDraft(creationSnapshot, { ...draft, avatar: { base64: "bad" } })).toThrow(/avatar/u);
    expect(() => validateMobilePartnerCreationDraft({ ...creationSnapshot, backends: [] }, draft)).toThrow(/Backend/u);
  });

  it("does not create without real models and requires the selected Backend for inherited defaults", () => {
    expect(mobilePartnerCreationDraft({ ...creationSnapshot, backends: [] })).toBeUndefined();
    const draft = { ...mobilePartnerCreationDraft(creationSnapshot)!, displayName: "Nova", usesDirectoryDefaults: false };
    expect(() => validateMobilePartnerCreationDraft(creationSnapshot, { ...draft, capabilities: { ...draft.capabilities,
      modelChain: [{ ...draft.capabilities.modelChain[0]!, effort: "missing" }] } })).toThrow(/no longer/u);
    expect(() => validateMobilePartnerCreationDraft({ ...creationSnapshot, options: { ...creationSnapshot.options,
      defaultCapabilities: { ...draft.capabilities, modelChain: [{ ...draft.capabilities.modelChain[0]!, backendId: "other" }] } } },
    { ...draft, usesDirectoryDefaults: true })).toThrow(/no longer/u);
  });
});

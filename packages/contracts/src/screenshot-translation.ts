/** Translation targets are independent of the application's display languages. */
export const screenshotLanguages = [
  "zh-CN", "zh-TW", "en", "ja", "ko", "fr", "de", "es", "pt", "it", "pt-PT", "pt-BR", "ru", "ar", "hi", "th",
  "vi", "id", "ms", "tr", "nl", "pl", "uk", "sv", "da", "fi", "nb", "el", "he", "cs", "ro", "hu"
] as const;
export type ScreenshotLanguage = typeof screenshotLanguages[number];
export type ScreenshotTranslation = ScreenshotLanguage | "ui";
export function isScreenshotLanguage(value: unknown): value is ScreenshotLanguage {
  return typeof value === "string" && (screenshotLanguages as readonly string[]).includes(value);
}
export function screenshotLanguageLabel(language: ScreenshotLanguage, locale: string) {
  const script = language === "zh-CN" ? "zh-Hans" : language === "zh-TW" ? "zh-Hant" : language;
  return new Intl.DisplayNames([locale], { type: "language" }).of(script) ?? language;
}
export function screenshotTranslationMenu(preference: ScreenshotTranslation, locale: "en" | "zh-CN") {
  const language = preference === "ui" ? locale : preference;
  const follow = locale === "zh-CN" ? "跟随界面语言" : "Use app language";
  return { preference, language, choices: [
    { id: "ui", label: `${follow} (${screenshotLanguageLabel(locale, locale)})` },
    ...screenshotLanguages.map(id => ({ id, label: screenshotLanguageLabel(id, locale) }))
  ] };
}

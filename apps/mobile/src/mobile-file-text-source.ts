export const mobileFileTextLineCharacters = 4_096;

export function normalizeMobileFileText(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

/** The Host already bounded the preview. Limit layout cost per native row, keeping every supplied line. */
export function mobileFileTextSource(text: string): {
  readonly lines: readonly string[];
  readonly shortenedLines: boolean;
  readonly normalizedText: string;
} {
  const normalizedText = normalizeMobileFileText(text);
  const lines = normalizedText === "" ? [] : normalizedText.split("\n");
  let shortenedLines = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length <= mobileFileTextLineCharacters) continue;
    const last = line.charCodeAt(mobileFileTextLineCharacters - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? mobileFileTextLineCharacters - 1 : mobileFileTextLineCharacters;
    lines[index] = line.slice(0, end);
    shortenedLines = true;
  }
  return { lines, normalizedText, shortenedLines };
}

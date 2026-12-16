export const REVIEW_FINDINGS_MARKER_INSTRUCTION =
  'On the final line of your response, output `<review-findings count="N"/>` on its own line, where N is the exact number of actionable findings listed above (0 when no changes are needed). This line is machine-readable only; do not mention it anywhere else.';

const MARKER_PATTERN = /<review-findings\s+count\s*=\s*["']?(\d{1,4})["']?\s*\/?>/giu;

export interface ParsedReviewResult {
  readonly text: string;
  readonly findingsCount: number | null;
}

export function splitReviewFindingsMarker(raw: string): ParsedReviewResult {
  let findingsCount: number | null = null;
  for (const match of raw.matchAll(MARKER_PATTERN)) {
    const value = Number.parseInt(match[1] ?? "", 10);
    findingsCount = Number.isSafeInteger(value) && value >= 0 && value <= 9999 ? value : null;
  }
  const text = raw
    .replace(MARKER_PATTERN, "")
    .replace(/[ \t]+$/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return { text, findingsCount };
}

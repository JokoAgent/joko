import type { RefinementRequest, RefinementResult, VoiceRefiner } from "./types.js";

const QUIET_MS = 2_000;
const CHUNK_LIMIT = 600;
const hasWords = /[\p{L}\p{N}]/u;

function sentences(text: string): number {
  return text.split(/[。！？!?]+|\.(?=\s|$)/u).filter(part => hasWords.test(part)).length;
}

function firstChunk(text: string): string {
  if (text.length <= CHUNK_LIMIT) return text;
  const head = text.slice(0, CHUNK_LIMIT);
  for (const boundary of [/[。！？!?]+|\.(?=\s)/gu, /[，,；;：:、]/gu, /\s+/gu]) {
    const last = [...head.matchAll(boundary)].at(-1);
    if (last && last.index >= CHUNK_LIMIT / 2) return head.slice(0, last.index + last[0].length).trimEnd();
  }
  return head.replace(/[\uD800-\uDBFF]$/u, "");
}

function tail(previous: string, raw: string): string {
  const trimmed = raw.trim();
  if (!/[。！？!?，,；;：:…]["”’'）】》」』]*$/u.test(previous)) return trimmed;
  const words = trimmed.replace(/^[。！？!?，,；;：:、\s]+/u, "");
  return hasWords.test(words) ? words : trimmed;
}

function join(previous: string, value: string, raw: string): string {
  let next = value.trim();
  if (!previous || !next) return previous || next;
  // A model can echo its context. Retain repetitions that the speaker actually said.
  for (let size = Math.min(64, previous.length, next.length - 1); size >= 4; size--) {
    const overlap = next.slice(0, size);
    if (!previous.endsWith(overlap) || !hasWords.test(overlap)) continue;
    if (!raw.trimStart().startsWith(overlap) && hasWords.test(next.slice(size))) next = next.slice(size).trimStart();
    break;
  }
  const separator = /^\s*\n/u.test(raw) ? "\n"
    : /^\s/u.test(raw) && /[A-Za-z0-9,.;:!?)%]$/u.test(previous) && /^[A-Za-z0-9("'[]/u.test(next) ? " " : "";
  return previous + separator + next;
}

function context(previous: string): { precedingText?: string } {
  if (!previous) return {};
  const recent = previous.slice(-240).replace(/^[\uDC00-\uDFFF]/u, "");
  return { precedingText: recent.split(/(?<=[。！？!?])|\n/u).filter(Boolean).slice(-2).join(" ").trim() };
}

interface Segment {
  readonly rawEnd: number;
  readonly outputEnd: number;
}

/** Only this run owns these offsets. ASR can replace any suffix, even after a stable event. */
export class PauseRefinement {
  private raw = "";
  private output = "";
  private readonly segments: Segment[] = [];
  private attempted = "";
  private quietSince = 0;
  private pending?: { readonly prefix: string; readonly abort: AbortController; readonly done: Promise<void> };

  constructor(private readonly refiner: VoiceRefiner, private readonly runId: string, private readonly locale?: string) {}

  voiced(now: number): void {
    this.quietSince = now;
  }

  observe(raw: string, now: number): void {
    if (this.raw === raw) return;
    this.quietSince = now;
    const matches = (prefix: string) => raw.startsWith(prefix) && !(
      /[a-z0-9]$/iu.test(prefix) && /^[a-z0-9]/iu.test(raw.slice(prefix.length))
      && !/[a-z0-9]/iu.test(this.raw.charAt(prefix.length))
    );
    if (this.pending && !matches(this.pending.prefix)) this.abortPending();
    while (this.segments.length && !matches(this.raw.slice(0, this.offset))) this.segments.pop();
    this.output = this.output.slice(0, this.segments.at(-1)?.outputEnd ?? 0);
    if (!matches(this.attempted)) this.attempted = raw.slice(0, this.offset);
    this.raw = raw;
  }

  private get offset(): number { return this.segments.at(-1)?.rawEnd ?? 0; }

  draft(): string {
    const remaining = this.raw.slice(this.offset);
    return join(this.output, tail(this.output, remaining), remaining);
  }

  check(now: number, publish: () => void): void {
    if (this.pending || now - this.quietSince < QUIET_MS || !this.raw || this.attempted === this.raw) return;
    if (sentences(this.raw) <= sentences(this.attempted) || !hasWords.test(this.raw.slice(this.attempted.length))) return;
    const remaining = this.raw.slice(this.offset);
    const text = firstChunk(tail(this.output, remaining));
    if (!text) return;
    const prefix = this.raw.slice(0, this.offset + remaining.indexOf(text) + text.length);
    if (prefix === this.attempted) return;
    this.attempted = prefix;
    const abort = new AbortController();
    const done = Promise.resolve().then(async () => {
      if (abort.signal.aborted) return;
      const result = await this.refiner.refine({
        runId: this.runId, text, signal: abort.signal, onPreview: () => undefined,
        ...(this.locale === undefined ? {} : { locale: this.locale }), ...context(this.output)
      });
      if (abort.signal.aborted || this.pending?.abort !== abort) return;
      if (result.accepted ? result.basedOnText !== text || !result.refinedText.trim() : result.reason !== "unchanged") return;
      this.output = result.accepted ? join(this.output, result.refinedText, remaining)
        : this.output + prefix.slice(this.offset);
      this.segments.push({ rawEnd: prefix.length, outputEnd: this.output.length });
      publish();
    }).catch(() => {
      // Speculative failure leaves the raw draft and the final pass available.
    }).finally(() => {
      if (this.pending?.abort === abort) delete this.pending;
    });
    this.pending = { prefix, abort, done };
  }

  async finish(request: RefinementRequest): Promise<RefinementResult> {
    if (this.pending) await this.pending.done;
    if (request.signal.aborted) return { accepted: false, reason: "unavailable" };
    if (!this.offset && request.text.length <= CHUNK_LIMIT) return this.refiner.refine(request);
    let remaining = request.text.slice(this.offset);
    let output = this.output;
    while (remaining.trim() && !request.signal.aborted) {
      const text = firstChunk(tail(output, remaining));
      const before = output;
      const raw = remaining.slice(0, remaining.indexOf(text) + text.length);
      let refined: string | undefined;
      try {
        const result = await this.refiner.refine({
          ...request, text, ...context(before),
          onPreview: preview => request.onPreview(join(before, preview, raw))
        });
        if (result.accepted && result.basedOnText === text && result.refinedText.trim()) refined = result.refinedText;
      } catch {
        // Keep this chunk verbatim if the route failed after earlier chunks were accepted.
      }
      output = refined === undefined ? before + raw : join(before, refined, raw);
      remaining = remaining.slice(raw.length);
    }
    return output === request.text ? { accepted: false, reason: "unchanged" }
      : { accepted: true, basedOnText: request.text, refinedText: output };
  }

  clear(): void {
    this.abortPending();
    this.segments.length = 0;
    this.attempted = this.raw = this.output = "";
  }

  private abortPending(): void {
    this.pending?.abort.abort();
    delete this.pending;
  }
}

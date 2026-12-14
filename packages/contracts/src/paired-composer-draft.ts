import { create, equals, toBinary } from "@bufbuild/protobuf";
import { ComposerDraftFileSchema, ComposerDraftSpanSchema, PairedComposerDraftSchema,
  type ComposerDraftFile, type PairedComposerDraft } from "./gen/joko/v1/composer_draft_pb.js";
import { isTaskMessageReferenceAnchor } from "./message-reference.js";

export const pairedDraftFileCount = 20;
export const pairedDraftFileBytes = 20 * 1024 * 1024;
export const pairedDraftWireBytes = pairedDraftFileBytes + 1024 * 1024;
export const pairedDraftAnnotationMaxStrokes = 256;
export const pairedDraftAnnotationMaxPoints = 8_192;

const fileNameControlRe = /[\\/:\u0000-\u001f\u007f]/u;
const mediaTypeRe = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u;
const fileQuoteSourcePathInvalidRe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const loneSurrogateRe = /[\uD800-\uDFFF]/u;
const routeControlRe = /[\u0000-\u001f\u007f]/u;
const sensitiveRouteQueryKeyRe = /(?:auth|credential|password|secret|token|api[-_]?key|code)/iu;

function encodePairedDraftRouteIdentity(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function sanitizePairedDraftRouteReferenceLabel(value: string): string {
  return value
    .replace(/\\([\[\]])/gu, "$1")
    .replace(/[\[\]]/gu, " ")
    .replace(/@/gu, "＠")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
}

/** Validate canonical task/project route hrefs accepted losslessly by both Web and Mobile editors. */
export function isValidPairedDraftRouteReferenceHref(kind: "session" | "project", targetId: string, href: string): boolean {
  if (!isValidDraftSessionId(targetId) || !href || href.length > 4_096
    || routeControlRe.test(href) || loneSurrogateRe.test(href)) return false;
  let base = "";
  let hash = href;
  if (!href.startsWith("#")) {
    let url: URL;
    try { url = new URL(href); }
    catch { return false; }
    if (url.protocol !== "https:" && url.protocol !== "http:"
      && !(url.protocol === "joko:" && url.hostname.toLocaleLowerCase() === "app")) return false;
    if (url.username !== "" || url.password !== "") return false;
    for (const [key, value] of url.searchParams.entries()) {
      if (routeControlRe.test(key) || routeControlRe.test(value) || sensitiveRouteQueryKeyRe.test(key)) return false;
    }
    hash = url.hash;
    url.hash = "";
    base = url.toString().replace(/\(/gu, "%28").replace(/\)/gu, "%29");
  }
  const expectedRoute = `#/${kind === "project" ? "projects" : "tasks"}/${encodePairedDraftRouteIdentity(targetId)}`;
  return hash === expectedRoute && `${base}${expectedRoute}` === href;
}

export function isValidPairedDraftFileQuotePath(value: string, allowLiteralBackslash = false): boolean {
  if (!value || value.length > 2048 || value.startsWith("/") || !allowLiteralBackslash && value.includes("\\")
    || /^[A-Za-z]:/u.test(value) || fileQuoteSourcePathInvalidRe.test(value) || loneSurrogateRe.test(value)) {
    return false;
  }
  const segments = value.split("/");
  return !segments.some(segment => segment.trim() === "" || segment === "." || segment === "..");
}

export function isAnnotatablePairedDraftImageMediaType(mediaType: string): boolean {
  return mediaTypeRe.test(mediaType) && mediaType.length <= 127
    && mediaType.startsWith("image/") && mediaType !== "image/gif" && mediaType !== "image/svg+xml";
}

function isValidDraftFileName(name: string): boolean {
  return Boolean(name.trim()) && name === name.trim() && name !== "." && name !== ".."
    && name.length <= 255 && !fileNameControlRe.test(name) && !loneSurrogateRe.test(name);
}

function isValidDraftSessionId(value: string): boolean {
  return value.length > 0 && value.length <= 1024 && value === value.trim()
    && !/[\s\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
}

function isValidDraftResourceIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && value === value.trim()
    && !/[\u0000-\u001f\u007f\u2028\u2029\uD800-\uDFFF]/u.test(value);
}

export function appendPairedDraftText(body: PairedComposerDraft, text: string): void {
  if (!text) return;
  const last = body.spans.at(-1)?.value;
  if (last?.case === "text") last.value += text;
  else body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "text", value: text } }));
}

export class LocalOnlyDraft extends Error {}

export function pairedDraftSessionMentionToken(label: string): string {
  if (!label || label.length > 256 || label.trim() !== label || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(label)) {
    throw new LocalOnlyDraft("This reference cannot be transferred in full.");
  }
  return `@${label}`;
}

export function pairedDraftWorkspaceMentionToken({ label, directory, lineRange }: {
  readonly label: string;
  readonly directory: boolean;
  readonly lineRange?: { readonly startLine: number; readonly endLine: number };
}): string {
  const token = pairedDraftSessionMentionToken(label);
  if (lineRange === undefined) return directory ? `${token}/` : token;
  const { startLine, endLine } = lineRange;
  if (directory || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine > 0xffff_ffff) throw new LocalOnlyDraft("This workspace line range cannot be transferred in full.");
  return `${token}:${startLine}–${endLine}`;
}

export function pairedDraftPlainText(body: PairedComposerDraft): string {
  return body.spans.map(({ value }) => {
    if (value.case !== "text") throw new LocalOnlyDraft("This reference is not in ordinary text.");
    return value.value;
  }).join("");
}

export function pairedDraftHasIndexedMentions(body: PairedComposerDraft): boolean {
  return [body.sessionMentions, body.artifactMentions, body.workspaceMentions, body.resourceMentions]
    .some(mentions => mentions.some(mention => mention.textSpanIndex !== undefined));
}

export function pairedDraftHasLiteralFileQuotePaths(body: PairedComposerDraft): boolean {
  return body.spans.some(({ value }) => value.case === "fileQuote" && value.value.sourcePath.includes("\\"));
}

export function pairedDraftHasLiteralWorkspaceMentionPaths(body: PairedComposerDraft): boolean {
  return body.workspaceMentions.some(mention => mention.relativePath.includes("\\"));
}

export function pairedDraftHasPartnerQuotes(body: PairedComposerDraft): boolean {
  return body.replyQuote !== undefined || body.todoQuote !== undefined;
}

export function pairedDraftHasRouteReferences(body: PairedComposerDraft): boolean {
  return body.spans.some(({ value }) => value.case === "routeReference");
}

export function pairedDraftInlineMentions(body: PairedComposerDraft) {
  return [
    ...body.sessionMentions.map(value => ({ kind: "session" as const, value })),
    ...body.artifactMentions.map(value => ({ kind: "artifact" as const, value })),
    ...body.workspaceMentions.map(value => ({ kind: "workspace" as const, value })),
    ...body.resourceMentions.map(value => ({ kind: "resource" as const, value }))
  ].sort((left, right) => (left.value.textSpanIndex ?? 0) - (right.value.textSpanIndex ?? 0)
    || left.value.start - right.value.start);
}

export function composerDraftFileDigest(file: ComposerDraftFile, digest: (bytes: Uint8Array) => string): string {
  return digest(toBinary(ComposerDraftFileSchema, file, { writeUnknownFields: false }));
}

export function checkPairedDraftRoundTrip(expected?: PairedComposerDraft, actual?: PairedComposerDraft): void {
  if (actual === expected || actual && expected && equals(PairedComposerDraftSchema, actual, expected)) return;
  throw new LocalOnlyDraft("The receiving editor cannot preserve this draft.");
}

export function pairedDraftBytes(sessionId: string | undefined, body: PairedComposerDraft): Uint8Array {
  const invalid = () => new LocalOnlyDraft("This draft cannot be transferred in full.");
  if (!body.spans.length && !body.files.length && !body.replyQuote && !body.todoQuote
    || body.spans.length > 1024 || body.files.length > pairedDraftFileCount) throw invalid();
  let chars = 0, references = 0, bytes = 0;
  for (const { value } of body.spans) {
    if (value.case === "reference") {
      const ref = value.value;
      // Whole-message chips stay strictly within the owning task; copied selections may come from any authorized task on this node.
      if (++references > 32 || !isTaskMessageReferenceAnchor(ref)
        || (ref.excerpt === undefined
          ? (sessionId === undefined || ref.sourceSessionId !== sessionId || ref.role !== "")
          : (ref.label !== ref.role || !ref.excerpt.trim() || ref.excerpt.length > 4000
            || loneSurrogateRe.test(ref.excerpt) || ref.role !== "assistant" && ref.role !== "user"))
        || !ref.label.trim() || ref.label.length > 256 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(ref.label)) throw invalid();
      chars += (ref.excerpt ?? ref.label).length;
    } else if (value.case === "fileQuote") {
      const fq = value.value;
      if (++references > 32 || !isValidDraftSessionId(fq.sourceSessionId)
        || !isValidPairedDraftFileQuotePath(fq.sourcePath, true)
        || !fq.excerpt.trim() || fq.excerpt.length > 4000 || loneSurrogateRe.test(fq.excerpt)) throw invalid();
      if (fq.endLine !== undefined && fq.startLine === undefined) throw invalid();
      if (fq.startLine !== undefined && (!Number.isSafeInteger(fq.startLine) || fq.startLine < 1)) throw invalid();
      if (fq.endLine !== undefined && (!Number.isSafeInteger(fq.endLine) || fq.endLine < (fq.startLine ?? 1))) throw invalid();
      chars += fq.excerpt.length;
    } else if (value.case === "routeReference") {
      const rr = value.value;
      if (++references > 32) throw invalid();
      if (rr.kind === "path") {
        if (sessionId === undefined || !isValidDraftSessionId(rr.targetId) || !rr.directory
          || rr.relativePath.length > 500 || !isValidPairedDraftFileQuotePath(rr.relativePath, false)
          || rr.href !== "" || rr.display !== "" || rr.serialized !== "") throw invalid();
        chars += rr.relativePath.length + 2;
      } else if (rr.kind === "session" || rr.kind === "project") {
        const display = sanitizePairedDraftRouteReferenceLabel(rr.display);
        if (!isValidPairedDraftRouteReferenceHref(rr.kind, rr.targetId, rr.href)
          || rr.relativePath !== "" || rr.directory
          || display === "" || display !== rr.display || loneSurrogateRe.test(rr.display) || routeControlRe.test(rr.display)
          || (rr.serialized !== rr.href && rr.serialized !== `[${display}](${rr.href})`)) throw invalid();
        chars += rr.serialized.length;
      } else throw invalid();
    } else if ((value.case === "text" || value.case === "pastedText") && value.value.length && !loneSurrogateRe.test(value.value)) {
      chars += value.value.length;
    } else throw invalid();
  }
  if (body.replyQuote !== undefined) {
    const rq = body.replyQuote;
    if (sessionId === undefined || rq.generation < 1n || rq.generation > BigInt(Number.MAX_SAFE_INTEGER)
      || !isValidDraftSessionId(rq.eventId) || rq.eventId.length > 256
      || !isValidDraftSessionId(rq.messageId) || rq.messageId.length > 256
      || (rq.role !== "user" && rq.role !== "assistant")
      || rq.excerpt.length > 280 || loneSurrogateRe.test(rq.excerpt)) throw invalid();
    chars += rq.excerpt.length;
  }
  if (body.todoQuote !== undefined) {
    const tq = body.todoQuote;
    if (sessionId === undefined || !isValidDraftSessionId(tq.partnerId) || tq.partnerId.length > 256
      || !isValidDraftSessionId(tq.todoId) || tq.todoId.length > 256
      || tq.revision < 1n || tq.revision > BigInt(Number.MAX_SAFE_INTEGER)
      || tq.title.length === 0 || tq.title.length > 300 || loneSurrogateRe.test(tq.title)) throw invalid();
    chars += tq.title.length;
  }
  if (body.voiceDictation === false) throw invalid();
  if (body.voiceDictation === true && !body.spans.some(span => (span.value.case === "text" || span.value.case === "pastedText") && span.value.value.trim() !== "")) {
    throw invalid();
  }
  if (chars > 256 * 1024) throw invalid();
  const mentions = [body.sessionMentions, body.artifactMentions, body.workspaceMentions, body.resourceMentions];
  if (mentions.some(list => list.length > 0)) {
    if (mentions.reduce((total, list) => total + list.length, 0) > 32) throw invalid();
    for (const list of mentions) {
      for (let index = 1; index < list.length; index += 1) {
        const previous = list[index - 1]!, item = list[index]!;
        const previousSpan = previous.textSpanIndex ?? 0, span = item.textSpanIndex ?? 0;
        if (span < previousSpan || span === previousSpan && item.start < previous.end) throw invalid();
      }
    }
    const mixed = body.spans.some(span => span.value.case !== "text");
    const plain = mixed ? "" : pairedDraftPlainText(body).trim();
    let previousSpan: number | undefined, end = 0;
    for (const mention of pairedDraftInlineMentions(body)) {
      switch (mention.kind) {
        case "session":
          if (!isValidDraftSessionId(mention.value.sessionId)) throw invalid();
          break;
        case "artifact":
          if (!isValidDraftSessionId(mention.value.sourceSessionId) || !isValidDraftSessionId(mention.value.artifactId)) throw invalid();
          break;
        case "workspace":
          if (!isValidDraftSessionId(mention.value.workspaceId) || !isValidPairedDraftFileQuotePath(mention.value.relativePath, true)) throw invalid();
          break;
        case "resource": {
          const { resourceId, discoveredRevision, resourceVersion, runtimeGeneration } = mention.value;
          if (sessionId === undefined || !isValidDraftResourceIdentity(resourceId) || !isValidDraftResourceIdentity(discoveredRevision)
            || resourceVersion < 1n || resourceVersion > 18446744073709551615n
            || runtimeGeneration < 1n || runtimeGeneration > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
          break;
        }
      }
      const { value } = mention;
      const { textSpanIndex } = value;
      if (mixed !== (textSpanIndex !== undefined) || textSpanIndex !== undefined && !Number.isSafeInteger(textSpanIndex)) throw invalid();
      const span = textSpanIndex === undefined ? undefined : body.spans[textSpanIndex]?.value;
      if (textSpanIndex !== undefined && span?.case !== "text") throw invalid();
      const text = span?.case === "text" ? span.value : plain;
      if (textSpanIndex !== previousSpan) end = 0;
      const token = mention.kind === "workspace" ? pairedDraftWorkspaceMentionToken(mention.value) : pairedDraftSessionMentionToken(value.label);
      if (!Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)
        || value.start < end || value.end <= value.start || value.end > text.length
        || text.slice(value.start, value.end) !== token) throw invalid();
      end = value.end;
      previousSpan = textSpanIndex;
    }
  }
  for (const file of body.files) {
    bytes += file.data.byteLength;
    if (!file.data.length || bytes > pairedDraftFileBytes || !isValidDraftFileName(file.name)
      || !mediaTypeRe.test(file.mediaType) || file.mediaType.length > 127) throw invalid();
    if (file.annotation !== undefined) {
      const ann = file.annotation;
      bytes += ann.sourceData.byteLength;
      if (bytes > pairedDraftFileBytes || !ann.sourceData.length
        || (file.mediaType !== "image/png" && file.mediaType !== "image/jpeg")
        || !isValidDraftFileName(ann.sourceName)
        || !isAnnotatablePairedDraftImageMediaType(ann.sourceMediaType)
        || ann.strokes.length < 1 || ann.strokes.length > pairedDraftAnnotationMaxStrokes) throw invalid();
      let pointCount = 0;
      for (const stroke of ann.strokes) {
        if (stroke.points.length < 1) throw invalid();
        pointCount += stroke.points.length;
        if (pointCount > pairedDraftAnnotationMaxPoints) throw invalid();
        for (const point of stroke.points) {
          if (!Number.isFinite(point.x) || !Number.isFinite(point.y)
            || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) throw invalid();
        }
      }
    }
  }
  const wire = toBinary(PairedComposerDraftSchema, body, { writeUnknownFields: false });
  if (wire.length > pairedDraftWireBytes) throw invalid();
  return wire;
}

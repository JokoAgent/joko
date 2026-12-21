import { PartnerTaskOutputReadiness, type PartnerTaskOutput } from "./gen/joko/v1/partner_pb.js";

const deliverables = new Set((
  "avif bmp gif heic heif ico jpeg jpg png svg tif tiff webp " +
  "csv doc docx epub glb gltf key m4a mov mp3 mp4 numbers ods odp odt pages pdf ppt pptx rtf stl tsv wav webm xls xlsx zip"
).split(" "));
const supporting = new Set([".preview", ".previews", ".tmp", "_preview", "_previews", "preview", "previews", "temp", "tmp"]);
const genericPages = new Set(["index.htm", "index.html", "index.xhtml", "preview.html"]);

/** A glance is a selection of deliverables, separate from the complete task file inventory. */
export function isPartnerGlanceFile(path: string): boolean {
  const parts = path.toLowerCase().split(/[\\/]/u);
  const name = parts.pop() ?? "";
  if (parts.some(part => supporting.has(part))) return false;
  const extension = /\.([^.]+)$/u.exec(name)?.[1];
  if (extension === "html" || extension === "htm" || extension === "xhtml") return !genericPages.has(name);
  return extension !== undefined && deliverables.has(extension);
}

export function partnerGlanceFiles(outputs: readonly PartnerTaskOutput[]) {
  return outputs.filter(row => row.readiness === PartnerTaskOutputReadiness.READY && row.completedAt
    && row.sessionGeneration > 0n && row.sessionId && row.sourceId && row.sourceRevision)
    .sort((a, b) => Number(b.completedAt!.seconds - a.completedAt!.seconds) || b.completedAt!.nanos - a.completedAt!.nanos)
    .flatMap(output => output.files.filter(file => isPartnerGlanceFile(file.path)).map(file => ({ output, file })))
    .slice(0, 30);
}

/** Confirm the clicked file against the current selection, including its original execution and binding. */
export function confirmPartnerGlanceFile(rows: readonly PartnerTaskOutput[], source: PartnerTaskOutput, path: string): void {
  const matches = partnerGlanceFiles(rows).filter(({ output, file }) => output.sourceKind === source.sourceKind
    && output.sourceId === source.sourceId && file.path === path);
  const latest = matches[0]?.output;
  if (matches.length !== 1 || !latest || latest.parentSessionId !== source.parentSessionId || latest.sessionId !== source.sessionId
    || latest.sessionGeneration !== source.sessionGeneration || latest.execution !== source.execution
    || latest.sourceRevision?.value !== source.sourceRevision?.value || latest.completedAt?.seconds !== source.completedAt?.seconds
    || latest.completedAt?.nanos !== source.completedAt?.nanos || latest.runIds.length !== source.runIds.length
    || latest.runIds.some((id, index) => source.runIds[index] !== id)) throw new Error("The output source changed.");
}

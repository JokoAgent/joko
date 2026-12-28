interface Range { start: number; end: number; type: string }

/** Accept only the bounded, single-video progressive file produced by the capture renderer. */
export function validCaptureMp4(data: Buffer, size: { width: number; height: number }) {
  const boxes = (parent: Range) => {
    const list: Range[] = [];
    let offset = parent.start;
    while (offset < parent.end) {
      if (parent.end - offset < 8 || list.length >= 64) return [];
      const length = data.readUInt32BE(offset);
      if (length < 8 || length > parent.end - offset) return [];
      list.push({ start: offset + 8, end: offset + length, type: data.toString("latin1", offset + 4, offset + 8) });
      offset += length;
    }
    return list;
  };
  const top = boxes({ start: 0, end: data.length, type: "" });
  const [type, movie, body] = top;
  if (top.length !== 3 || type?.type !== "ftyp" || type.end < type.start + 8 || movie?.type !== "moov"
    || body?.type !== "mdat" || body.start === body.end) return false;
  const entries = boxes(movie);
  if (!entries.some(entry => entry.type === "mvhd")) return false;
  let videos = 0, audio = 0;
  for (const track of entries.filter(entry => entry.type === "trak")) {
    const fields = boxes(track);
    const header = fields.find(entry => entry.type === "tkhd"), media = fields.find(entry => entry.type === "mdia");
    if (!media || !header || header.end - header.start < 84) return false;
    const metadata = boxes(media);
    const handler = metadata.find(entry => entry.type === "hdlr");
    const info = metadata.find(entry => entry.type === "minf");
    if (!handler || handler.end - handler.start < 12 || !info) return false;
    const kind = data.toString("latin1", handler.start + 8, handler.start + 12);
    if (kind === "vide") {
      if (++videos > 1 || data.readUInt32BE(header.end - 8) !== size.width * 65536
        || data.readUInt32BE(header.end - 4) !== size.height * 65536) return false;
    } else if (kind !== "soun" || ++audio > 1) return false;
    const table = boxes(info).find(entry => entry.type === "stbl");
    if (!table) return false;
    const columns = boxes(table);
    const offsets = columns.find(entry => entry.type === "stco"), sizes = columns.find(entry => entry.type === "stsz");
    if (!offsets || !sizes || offsets.end - offsets.start < 12 || sizes.end - sizes.start < 16
      || !columns.some(entry => entry.type === "stsd") || !columns.some(entry => entry.type === "stts")) return false;
    const samples = data.readUInt32BE(offsets.start + 4);
    if (!samples || samples > 64000 || data.readUInt32BE(sizes.start + 8) !== samples
      || offsets.end - offsets.start !== samples * 4 + 8 || sizes.end - sizes.start !== samples * 4 + 12) return false;
    for (let i = 0; i < samples; i++) {
      const offset = data.readUInt32BE(offsets.start + 8 + i * 4), length = data.readUInt32BE(sizes.start + 12 + i * 4);
      if (length === 0 || offset < body.start || offset + length > body.end) return false;
    }
  }
  return videos === 1;
}

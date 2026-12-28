export const WALLPAPER_VIDEO_MAXIMUM_BYTES = 100 * 1024 * 1024;

type Box = { name: string; from: number; to: number };

/** Read the movie's display dimensions without invoking a codec in Main.
 * Both fast-start and ordinary files are accepted. Chromium decodes the
 * selected local file inside the sandbox and reports unsupported codecs. */
export function wallpaperVideoSize(bytes: Uint8Array) {
  if (bytes.length > WALLPAPER_VIDEO_MAXIMUM_BYTES || bytes.length < 24) return;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.toString("latin1", 4, 8) !== "ftyp") return;
  let budget = 8192;
  const read = ({ from, to }: Box): Box[] => {
    const boxes: Box[] = [];
    while (from < to) {
      if (--budget < 0 || from + 8 > to) return [];
      const name = data.toString("latin1", from + 4, from + 8);
      let size = data.readUInt32BE(from), header = 8;
      if (size === 1) {
        header = 16;
        if (from + header > to || data.readUInt32BE(from + 8) !== 0) return [];
        size = data.readUInt32BE(from + 12);
      } else if (size === 0) size = to - from;
      if (size < header || from + size > to) return [];
      boxes.push({ name, from: from + header, to: from + size });
      from += size;
    }
    return boxes;
  };
  const top = read({ name: "", from: 0, to: data.length });
  const type = top[0], movies = top.filter(box => box.name === "moov");
  if (!type || type.to - type.from < 8 || movies.length !== 1 || !top.some(box => box.name === "mdat" && box.to > box.from)) return;
  const tracks = read(movies[0]!);
  if (!tracks.some(box => box.name === "mvhd")) return;
  for (const track of tracks.filter(box => box.name === "trak")) {
    const fields = read(track);
    const header = fields.find(box => box.name === "tkhd"), media = fields.find(box => box.name === "mdia");
    if (!media || !header || header.to - header.from < 84) continue;
    const metadata = read(media), handler = metadata.find(box => box.name === "hdlr");
    const info = metadata.find(box => box.name === "minf");
    if (!handler || handler.to - handler.from < 12 || !info || data.toString("latin1", handler.from + 8, handler.from + 12) !== "vide") continue;
    const table = read(info).find(box => box.name === "stbl");
    if (!table || !read(table).some(box => box.name === "stsd" && box.to - box.from >= 16)) continue;
    const width = Math.round(data.readUInt32BE(header.to - 8) / 65536), height = Math.round(data.readUInt32BE(header.to - 4) / 65536);
    if (width && height && width <= 8192 && height <= 8192 && width * height <= 40_000_000) return { width, height };
  }
  return undefined;
}

export function videoRange(header: string, size: number) {
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/u.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : undefined;
}

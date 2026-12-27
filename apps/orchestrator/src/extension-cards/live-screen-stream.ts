// Installed as literal JavaScript in the extension's existing isolated Chromium
// context. No video decoder, plugin bytes or mutable stream state cross leases.
export const LIVE_SCREEN_STREAM = String.raw`() => {
  const leases = new Map();
  const maximumPixels = 16 * 1024 * 1024;
  const fail = () => { throw new Error("Invalid virtual screen frame."); };
  const bytesOf = (value, limit) => {
    if (typeof value !== "string" || !value || value.length > Math.ceil(limit / 3) * 4) fail();
    const binary = atob(value);
    if (binary.length > limit || btoa(binary) !== value) fail();
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const validSize = (w, h) => Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0
    && w <= 16384 && h <= 16384 && w * h <= maximumPixels;
  const avcConfig = bytes => {
    if (bytes.length < 7 || bytes[0] !== 1 || (bytes[4] & 3) === 2) fail();
    let position = 6;
    const parameterSets = (count, type) => {
      if (!count) fail();
      for (let i = 0; i < count; i++) {
        const length = bytes[position] * 256 + bytes[position + 1];
        position += 2;
        if (!length || position + length > bytes.length || (bytes[position] & 31) !== type) fail();
        position += length;
      }
    };
    parameterSets(bytes[5] & 31, 7);
    parameterSets(bytes[position++], 8);
    return { codec: "avc1." + [...bytes.subarray(1, 4)].map(b => b.toString(16).padStart(2, "0")).join(""),
      description: bytes, optimizeForLatency: true };
  };
  const start = ({ sessionId, screenId, leaseId, fps, quality }, screen) => {
    // Let Chromium pick a compatible decoder for the original surface. With
    // no size hints some hardware decoders silently return empty small frames.
    const dimensions = validSize(screen?.width, screen?.height) ? { codedWidth: screen.width, codedHeight: screen.height } : {};
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) fail();
    let decoder, config, pending, sequence, timestamp = 0, rotation = 0;
    let waiting = true, request = true, sent = false, disposed = false;
    const reset = () => {
      const current = decoder;
      decoder = undefined;
      waiting = request = true;
      sent = false;
      pending = sequence = undefined;
      if (current && current.state !== "closed") current.close();
    };
    const configure = () => {
      reset();
      if (!config || disposed) return;
      const current = new VideoDecoder({
        error: () => { if (decoder === current) reset(); },
        output: frame => {
          try {
            if (disposed || decoder !== current || waiting) return;
            const w = frame.displayWidth, h = frame.displayHeight;
            if (!validSize(w, h)) { reset(); return; }
            const scale = quality === "saver" ? Math.min(1, 960 / Math.max(w, h)) : 1;
            const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
            const cw = rotation % 2 ? height : width, ch = rotation % 2 ? width : height;
            if (cw !== canvas.width || ch !== canvas.height) { canvas.width = cw; canvas.height = ch; }
            context.setTransform(1, 0, 0, 1, cw / 2, ch / 2);
            context.rotate(rotation * Math.PI / 2);
            context.drawImage(frame, -width / 2, -height / 2, width, height);
            pending = { rotation };
          } catch { reset(); }
          finally { frame.close(); }
        }
      });
      decoder = current;
      current.configure(config);
    };
    const take = () => {
      if (!pending) return null;
      const orientation = pending.rotation;
      pending = undefined;
      const uri = canvas.toDataURL("image/jpeg", quality === "hd" ? 0.94 : quality === "saver" ? 0.60 : 0.82);
      if (!uri.startsWith("data:image/jpeg;base64,")) fail();
      return { mediaType: "image/jpeg", base64: uri.slice(uri.indexOf(",") + 1), rotation: orientation, upright: true };
    };
    const accept = frame => {
      if (frame === null) return take();
      if (!frame || typeof frame !== "object") fail();
      if (frame.rotation !== undefined) {
        if (!Number.isInteger(frame.rotation) || frame.rotation < 0 || frame.rotation > 3) fail();
        if (rotation !== frame.rotation) { rotation = frame.rotation; reset(); }
      }
      if (frame.kind === "screen") return null;
      if (frame.mediaType === "image/png" || frame.mediaType === "image/jpeg") {
        if (decoder || config) { reset(); config = undefined; }
        request = false;
        return { mediaType: frame.mediaType, base64: frame.base64, rotation };
      }
      if (frame.mediaType !== "video/avc") fail();
      if (frame.kind === "description") {
        config = { ...dimensions, ...avcConfig(bytesOf(frame.base64, 65536)) };
        configure();
        return null;
      }
      if (frame.kind !== "key" && frame.kind !== "delta") fail();
      const key = frame.kind === "key";
      if (frame.sequence !== undefined && (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0)) fail();
      if (!config || !key && (waiting || !decoder || decoder.decodeQueueSize >= 8 ||
        sequence !== undefined && frame.sequence !== sequence + 1)) {
        if (!waiting) reset();
        request = true;
        return null;
      }
      if (!decoder) configure();
      const bytes = bytesOf(frame.base64, 8 * 1024 * 1024);
      if (key) { waiting = request = sent = false; }
      sequence = frame.sequence;
      try {
        decoder.decode(new EncodedVideoChunk({ type: frame.kind, timestamp, data: bytes }));
        timestamp += Math.round(1000000 / (fps || 10));
      } catch { reset(); }
      return take();
    };
    return {
      async read(handler, control, signal) {
        const args = { sessionId, screenId, leaseId, fps, quality, keyframe: request, signal };
        if (request && !sent && control) {
          sent = true;
          await control(args);
          signal.throwIfAborted();
          if (disposed) fail();
        }
        const frame = await handler(args);
        signal.throwIfAborted();
        if (disposed) fail();
        return accept(frame);
      },
      dispose() { disposed = true; reset(); config = undefined; canvas.width = canvas.height = 1; }
    };
  };
  return async (type, input, handler, control, signal) => {
    const leaseId = input.leaseId;
    if (type === "frame") {
      const stream = leases.get(leaseId);
      if (!stream) fail();
      return stream.read(handler, control, signal);
    }
    if (type === "close") {
      leases.get(leaseId)?.dispose();
      leases.delete(leaseId);
    }
    const result = await handler({ ...input, signal });
    signal.throwIfAborted();
    if (type === "open") {
      if (leases.has(leaseId) || leases.size >= 16) fail();
      leases.set(leaseId, start(input, result));
    }
    return result;
  };
}`;

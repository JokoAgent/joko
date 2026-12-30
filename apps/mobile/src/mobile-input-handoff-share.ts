import { base64Decode, base64Encode } from "@bufbuild/protobuf/wire";
import { parseInputHandoffPicture, type InputHandoffPrivatePicture } from "@joko/contracts";
import type { File } from "expo-file-system";
import { inspectMobileImageOutputBytes } from "./mobile-image-output-format";

const cacheName = "joko-input-handoff-qr";
const keepMs = 120_000;
let sharing = false;

function remove(file: File): void {
  try { if (file.exists) file.delete(); }
  catch { /* Retry leftover files on the next explicit share. */ }
}

/** Only an explicit owner action may hand the displayed QR image to the OS. */
export async function shareMobileInputHandoffQr(
  picture: InputHandoffPrivatePicture, isCurrent: () => boolean, pausedByChooser: () => boolean
): Promise<boolean> {
  if (sharing) return false;
  sharing = true;
  let temporary: File | undefined;
  let bytes: Uint8Array | undefined, written: Uint8Array | undefined;
  try {
    if (!isCurrent() || "accountVerification" in picture) return false;
    const original = parseInputHandoffPicture(picture);
    if (!original.qr) return false;
    const samePicture = () => !("accountVerification" in picture)
      && picture.mime === original.mime && picture.data === original.data
      && picture.width === original.width && picture.height === original.height
      && picture.qr?.text === original.qr?.text && picture.qr?.url === original.qr?.url;
    const current = () => isCurrent() && samePicture();
    bytes = base64Decode(original.data);
    if (base64Encode(bytes) !== original.data) return false;
    inspectMobileImageOutputBytes(bytes, original.mime, original);

    const [{ Directory, File, Paths }, { randomUUID }, share] = await Promise.all([
      import("expo-file-system"), import("expo-crypto"), import("expo-sharing")
    ]);
    if (!current() || !await share.isAvailableAsync() || !current()) return false;
    const directory = new Directory(Paths.cache, cacheName);
    directory.create({ intermediates: true, idempotent: true });
    const file = new File(directory, `qr-${randomUUID()}.jpg`);
    if (file.exists) return false;
    for (const previous of directory.list()) {
      if (previous instanceof File && /^qr-[a-f0-9-]{36}\.jpg$/iu.test(previous.name)) remove(previous);
    }
    if (!current()) return false;
    file.create();
    temporary = file;
    file.write(bytes);
    if (!current() || file.size !== bytes.length) return false;
    written = await file.bytes();
    if (written.length !== bytes.length || !bytes.every((value, i) => value === written![i]) || !current()) return false;
    await share.shareAsync(file.uri, { mimeType: original.mime, UTI: "public.jpeg" });
    // The chooser itself can suspend the panel. Only the exact JPEG already
    // handed to the OS may survive this pause for a delayed recipient read.
    if (!samePicture() || (!isCurrent() && !pausedByChooser())) return false;
    setTimeout(() => remove(file), keepMs);
    temporary = undefined;
    return true;
  } catch {
    return false;
  } finally {
    bytes?.fill(0);
    written?.fill(0);
    if (temporary) remove(temporary);
    sharing = false;
  }
}

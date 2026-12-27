import * as Clipboard from "expo-clipboard";
import { MobileFilesClipboard } from "./mobile-files-clipboard";

// Files, Timeline and group attachments must serialize the same native clipboard effect.
export const filesClipboard = new MobileFilesClipboard(text => Clipboard.setStringAsync(text));

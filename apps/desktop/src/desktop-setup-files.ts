import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { atomicWritePrivateFile, readPrivateFile } from "@joko/device-peer/private-files";

export function desktopSetupKey(scope: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}
export function desktopSetupReceiptPath(path: string, key: string): string {
  return join(dirname(path), "setup-settings-receipts", `${key}.json`);
}
export async function readDesktopSettingsJson(path: string, maximumBytes?: number): Promise<unknown> {
  const bytes = await readPrivateFile(path, maximumBytes);
  if (bytes === undefined) return undefined;
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  finally { bytes.fill(0); }
}
export async function writeDesktopSettingsJson(path: string, value: unknown, beforePublish?: () => void, maximumBytes?: number): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  try { await atomicWritePrivateFile(path, bytes, beforePublish, maximumBytes); }
  finally { bytes.fill(0); }
}

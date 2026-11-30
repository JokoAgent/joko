import { Code, ConnectError } from "@connectrpc/connect";

export function checkSetupSettingsSize(bytes: number) {
  if (bytes > 64 * 1024) throw new ConnectError("The settings group exceeds 64 KiB.", Code.ResourceExhausted);
}

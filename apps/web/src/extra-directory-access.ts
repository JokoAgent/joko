import { capabilityNames, supportedExtraDirectoryAccessModes } from "@joko/contracts";
import { validProjectPath } from "@joko/connection-transport";
import type { BackendView, ExtraDirectoryView } from "./model.js";

export function validExtraDirectoryPath(path: string): boolean {
  const native = /^[a-z]:[\\/]/iu.test(path) ? path.replaceAll("/", "\\") : path;
  return validProjectPath(native) && native !== "/" && !/^[a-z]:\\$/iu.test(native);
}

export function extraDirectoryAccessChoices(backend: BackendView | undefined): readonly ExtraDirectoryView["access"][] {
  const modes = supportedExtraDirectoryAccessModes(backend?.capabilities.get(capabilityNames.workspaceExtraDirs));
  return modes.map(mode => mode === "read_only" ? "readOnly" : "readWrite");
}

import * as contract from "@joko/contracts";
import { z } from "zod";

export const standalonePermissionMode = z.enum(["ask", "acceptEdits", "auto", "bypassPermissions"]);
export type StandalonePermissionMode = z.infer<typeof standalonePermissionMode>;

export function standaloneSupportedPermissionModes(backendId: string): readonly StandalonePermissionMode[] {
  if (backendId === "claude-code") return ["ask", "acceptEdits", "auto", "bypassPermissions"];
  if (backendId === "codex" || backendId === "pi") return ["ask", "auto", "bypassPermissions"];
  return ["ask"];
}

export function toContractPermissionMode(mode: StandalonePermissionMode): contract.PermissionMode {
  switch (mode) {
    case "ask": return contract.PermissionMode.ASK;
    case "acceptEdits": return contract.PermissionMode.ACCEPT_EDITS;
    case "auto": return contract.PermissionMode.AUTO;
    case "bypassPermissions": return contract.PermissionMode.BYPASS_PERMISSIONS;
  }
}

export function validateStandalonePermissionConfig(input: {
  backendId: string;
  permissionMode?: StandalonePermissionMode | undefined;
  planMode?: boolean | undefined;
  containerSandbox?: boolean | undefined;
  unsafeAllowUnsandboxedBypass?: boolean | undefined;
}): StandalonePermissionMode {
  const effective = input.permissionMode ?? "ask";
  const supported = standaloneSupportedPermissionModes(input.backendId);
  if (!supported.includes(effective)) {
    throw new Error(`Permission mode ${effective} is not supported by the ${input.backendId} Backend.`);
  }
  if (input.planMode === true && input.permissionMode !== undefined && input.permissionMode !== "ask") {
    throw new Error("Standalone Plan mode requires the ask permission mode.");
  }
  if (input.unsafeAllowUnsandboxedBypass === true && effective !== "bypassPermissions") {
    throw new Error("unsafeAllowUnsandboxedBypass requires permissionMode bypassPermissions.");
  }
  return effective;
}

export function assertSafeStandaloneBypassPolicy(input: {
  permissionMode: StandalonePermissionMode;
  containerSandbox?: boolean | undefined;
  unsafeAllowUnsandboxedBypass?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  if (input.permissionMode !== "bypassPermissions") return;
  const env = input.env ?? process.env;
  if (
    input.containerSandbox !== true
    && input.unsafeAllowUnsandboxedBypass !== true
    && env.JOKO_STANDALONE_ALLOW_UNSANDBOXED_BYPASS !== "1"
    && env.CINDY_HEADLESS_ALLOW_UNSANDBOXED_BYPASS !== "1"
  ) {
    throw new Error(
      "permissionMode bypassPermissions requires containerSandbox=true; set unsafeAllowUnsandboxedBypass=true or JOKO_STANDALONE_ALLOW_UNSANDBOXED_BYPASS=1 only in a controlled environment."
    );
  }
}

export function assertSafeStandalonePermissionExecution(input: {
  permissionMode: StandalonePermissionMode;
  containerSandbox?: boolean | undefined;
  unsafeAllowUnsandboxedBypass?: boolean | undefined;
  trustWorkspace: boolean;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  if (input.permissionMode === "bypassPermissions" && !input.trustWorkspace) {
    throw new Error("Full-access bypassPermissions requires --trust-workspace.");
  }
  assertSafeStandaloneBypassPolicy(input);
}

export function standaloneSecuritySummary(input: {
  permissionMode: StandalonePermissionMode;
  containerSandbox?: boolean | undefined;
}) {
  const isolated = input.containerSandbox === true;
  return {
    permissionMode: input.permissionMode,
    containerSandbox: isolated,
    safeForUntrustedWorkloads: input.permissionMode !== "bypassPermissions" || isolated
  } as const;
}

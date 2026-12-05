export const PRIVATE_MEMORY_RESULT = "[private memory result withheld]";

export function isPrivateMemoryToolName(toolName: string): boolean {
  return toolName.startsWith("mcp__joko_memory__memory_");
}

export function privatePiToolInput(toolName: string): string | undefined {
  if (isPrivateMemoryToolName(toolName)) return "[private memory payload withheld]";
  if (toolName === "remote_host_execute" || toolName === "mcp__joko-remote-host-tools__remote_host_execute") {
    return "[remote execution command and input withheld]";
  }
  if (toolName === "vision" || toolName === "vision-locate" || toolName === "mcp__joko-vision-bridge__vision"
    || toolName === "mcp__joko-vision-bridge__vision-locate") {
    return "[vision image path and focus withheld]";
  }
  return undefined;
}

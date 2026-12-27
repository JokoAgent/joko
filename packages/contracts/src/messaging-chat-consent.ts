const permissionOrder = ["ask", "acceptEdits", "auto", "bypassPermissions"] as const;
type Mode = typeof permissionOrder[number];
type Policy = { readonly permissionMode?: Mode; readonly memberLimit?: number };

export function messagingChatConsent(previous: Policy, next: Policy, inherited: Mode) {
  const before = previous.permissionMode ?? inherited;
  const after = next.permissionMode ?? inherited;
  const full = next.permissionMode === "bypassPermissions" && previous.permissionMode !== next.permissionMode;
  return {
    permissionMode: full || permissionOrder.indexOf(after) > permissionOrder.indexOf(before) ? after : undefined,
    unlimited: next.memberLimit === 0 && previous.memberLimit !== 0
  };
}

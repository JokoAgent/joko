/** Quoting makes whitespace-only and padded POSIX names visible in a picker. */
export function sshLabel(value: string): string {
  return value.trim() === value ? value : JSON.stringify(value);
}

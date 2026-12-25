/** Public Operation errors survive reconnect and can be replayed in another locale. */
const restoreMessages = {
  WORKTREE_IN_USE: [
    "Another task is using this worktree. Close the other task before restoring it.",
    "其他任务正在使用此工作树。请先关闭占用它的任务，再恢复。"
  ],
  WORKTREE_REFERENCES_UNVERIFIED: [
    "Could not verify which tasks use this worktree. Check access to the project folders and try again.",
    "无法确认哪些任务正在使用此工作树。请检查项目目录的访问权限后重试。"
  ],
  WORKTREE_STATE_CHANGED: [
    "The archived worktree or its branch has changed. Check the original checkout before trying again.",
    "归档工作树或其分支已变化。请先检查原检出目录，再重试。"
  ],
  WORKTREE_RESTORE_GIT_FAILED: [
    "Git could not restore this worktree. Check the repository and available disk space, then try again.",
    "Git 无法恢复此工作树。请检查仓库和可用磁盘空间后重试。"
  ]
} as const;

export type WorktreeRestoreFailureCode = keyof typeof restoreMessages;

export function worktreeRestoreMessage(code: WorktreeRestoreFailureCode, locale = "en"): string {
  return restoreMessages[code][locale === "zh-CN" ? 1 : 0];
}

/** Some notifications retain only the public text. Never translate arbitrary Git output. */
export function localizeWorktreeRestoreMessage(message: string, locale: string): string {
  if (locale !== "zh-CN") return message;
  return Object.values(restoreMessages).find(([original]) => original === message)?.[1] ?? message;
}

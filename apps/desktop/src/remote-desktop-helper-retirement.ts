import type { ChildProcessWithoutNullStreams } from "node:child_process";

export async function waitForRemoteDesktopHelperRetirement(stopped: Promise<void>, errorCode: string): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([stopped, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(errorCode)), 3_500);
      deadline.unref?.();
    })]);
  } finally {
    clearTimeout(deadline);
  }
}

export function stopRemoteDesktopCaptureHelper(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise(resolve => {
    const hardStop = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* Wait for close. */ } }, 1_500);
    hardStop.unref?.();
    child.once("close", () => { clearTimeout(hardStop); resolve(); });
    try { child.stdin.destroy(); } catch { /* The process still needs to stop. */ }
    try { child.kill("SIGTERM"); } catch { /* Wait for close. */ }
  });
}

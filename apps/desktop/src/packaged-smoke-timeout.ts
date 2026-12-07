export function readPackagedSmokeTimeout(
  value: string | undefined,
  scope: string,
  platform: NodeJS.Platform = process.platform,
  githubActions = process.env["GITHUB_ACTIONS"] === "true"
): number | undefined {
  let maximum = 180_000;
  if (scope === "full") {
    if (platform === "darwin") maximum = githubActions ? 300_000 : 240_000;
    else if (platform === "win32") maximum = 240_000;
  }
  const timeoutMs = Number(value);
  return Number.isSafeInteger(timeoutMs) && timeoutMs >= 60_000 && timeoutMs <= maximum
    ? timeoutMs
    : undefined;
}

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";

export async function captureCollaboration(page: Page, name: string, state: Record<string, string | number | boolean>): Promise<void> {
  if (process.env.RUNNER_TEMP === undefined) return;
  const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "collaboration");
  await mkdir(directory, { recursive: true });
  const screenshot = await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, timeout: 5_000,
    mask: [page.getByLabel(/Pairing code|配对码|密码/iu), page.locator("input[type=password]")] });
  await writeFile(join(directory, `${name}.json`), JSON.stringify({ sourceCommit: process.env.GITHUB_SHA,
    ...state, screenshotSha256: createHash("sha256").update(screenshot).digest("hex") }, null, 2) + "\n");
}

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { LaunchOptions } from "playwright-core";

const directory = process.env.JOKO_ORCA_SESSION;
if (directory && (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux")) {
  throw new Error("Screen reader observations require the isolated Linux desktop.");
}

export function readerLaunch(executablePath: string): LaunchOptions {
  return directory ? { executablePath, headless: false, args: ["--force-renderer-accessibility=complete"] }
    : { executablePath, headless: true };
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();

// Each action gets a new observation window. Never print the desktop transcript or the workspace path.
export async function withAnnouncement(label: string, terms: string[], action: () => Promise<void>): Promise<void> {
  if (!directory) return action();
  const marker = join(directory, "active");
  const id = randomUUID(), events = join(directory, id);
  await writeFile(events, "", { flag: "wx", mode: 0o600 });
  await writeFile(marker, id);
  let missing = terms, fragments = 0, frames = 0;
  try {
    await action();
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      await delay(100);
      const lines = (await readFile(events, "utf8")).split("\n").slice(0, -1);
      const records = lines.map(line => JSON.parse(line) as [number, string | null]);
      const text = records.flatMap(([, message]) => message === null ? [] : [message]);
      const spoken = ` ${normalize(text.join(" "))} `;
      missing = terms.filter(term => !spoken.includes(` ${normalize(term)} `));
      fragments = text.length;
      const lastMessage = records.findLastIndex(([, message]) => message !== null);
      frames = lastMessage < 0 ? 0 : records.length - lastMessage - 1;
      if (!missing.length && frames >= 3 && Date.now() - records.at(-1)![0] > 450) {
        console.info(`Orca ${label}: ${terms.join(", ")} verified, ${fragments} speech fragments, ${frames} voiced frames after the final fragment`);
        return;
      }
    }
    throw new Error(`Orca ${label}: missing [${missing.join(", ")}], ${fragments} speech fragments, ${frames} voiced frames`);
  } finally { await writeFile(marker, ""); }
}

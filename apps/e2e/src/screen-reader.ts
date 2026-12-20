import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { LaunchOptions, Locator } from "playwright-core";

const directory = process.env.JOKO_ORCA_SESSION;
if (directory && (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux"
  || !/^:\d+(?:\.\d+)?$/u.test(process.env.DISPLAY ?? "") || !process.env.DBUS_SESSION_BUS_ADDRESS)) {
  throw new Error("Screen reader observations require the isolated Linux desktop.");
}

export function readerLaunch(executablePath: string): LaunchOptions {
  return directory ? { executablePath, headless: false, args: ["--force-renderer-accessibility=complete"] }
    : { executablePath, headless: true };
}

const execute = promisify(execFile);
const key = (name: "shift+Tab" | "Control_L" | "Insert+a" | "Tab" | "Right") => execute("xdotool", ["key", name], { timeout: 3_000 });

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();

export function announcementDeadline(pressedAt: number) {
  let deadline = pressedAt + 45_000;
  return (lastSpeech: number, missing: readonly string[], frames: number) => {
    // Orca may queue another fragment during playback. Its frame count
    // starts at zero, but the previous playback window is still valid.
    if (!missing.length && frames >= 3) {
      deadline = Math.min(pressedAt + 90_000, Math.max(deadline, lastSpeech + 45_000));
    }
    return deadline;
  };
}

// Each action gets a new observation window. Never print the desktop transcript or the workspace path.
export async function withAnnouncement(label: string, terms: string[], target: Locator, fromRadio?: Locator): Promise<void> {
  if (!directory) return fromRadio ? fromRadio.press("ArrowRight") : target.focus();
  const page = target.page();
  await page.bringToFront();
  const focused = (locator: Locator) => locator.evaluate(element => document.hasFocus() && document.activeElement === element);
  if (!fromRadio) {
    // Programmatic focus can be coalesced with the preceding mouse or page
    // change. Start one tab stop back and enter through the desktop keyboard.
    await target.focus();
    await key("shift+Tab");
    if (await focused(target)) throw new Error(`Orca ${label}: Shift+Tab did not leave the target`);
  } else if (!await focused(fromRadio)) throw new Error(`Orca ${label}: the original radio lost focus`);
  const marker = join(directory, "active");
  const id = randomUUID(), events = join(directory, id);
  // Drain previous speech into a separate file. Its words and audio can
  // never count towards the announcement for this keystroke.
  const prior = randomUUID(), settling = join(directory, prior);
  await writeFile(settling, "", { flag: "wx", mode: 0o600 });
  await writeFile(marker, prior);
  let missing = terms, fragments = 0, frames = 0;
  try {
    // Interrupt only the previous utterance using Orca's normal stop key.
    // Never interrupt the target announcement or reuse its predecessor.
    await key("Control_L");
    // Orca treats a native radio group as browse content on Tab. Switch
    // to focus mode on the checked radio so Right operates the group.
    // The mode announcement belongs to the preceding window, too.
    if (fromRadio) await key("Insert+a");
    const started = Date.now();
    for (;;) {
      await delay(100);
      const lines = (await readFile(settling, "utf8")).split("\n");
      const last = lines.at(-2);
      if (Date.now() - (last ? Number(JSON.parse(last)[0]) : started) > 800) break;
      if (Date.now() - started > 25_000) {
        const messages = lines.slice(0, -1).filter(line => JSON.parse(line)[1] !== null).length;
        throw new Error(`Orca ${label}: previous speech did not settle (${messages} fragments, ${lines.length - 1 - messages} voiced frames)`);
      }
    }
    if (await focused(target) || (fromRadio && !await focused(fromRadio))) throw new Error(`Orca ${label}: focus moved before the keystroke`);
    await writeFile(events, "", { flag: "wx", mode: 0o600 });
    await writeFile(marker, id);
    await key(fromRadio ? "Right" : "Tab");
    const pressedAt = Date.now();
    // XTest returns when the key is queued. AT-SPI and Chromium can process
    // it later. Wait for this single action without injecting another one.
    const focusDeadline = Date.now() + 3_000;
    while (!await focused(target)) {
      if (Date.now() >= focusDeadline) throw new Error(`Orca ${label}: keyboard did not focus the original target`);
      await delay(50);
    }
    // Orca may speak long absolute paths after the driver has queued their
    // text. Keep the deadline for missing words and give confirmed, audible
    // speech a bounded playback window measured from its final fragment.
    let lastEvent = pressedAt, lastSpeech = pressedAt;
    const deadline = announcementDeadline(pressedAt);
    for (;;) {
      const now = Date.now();
      if (now >= deadline(lastSpeech, missing, frames) || now - lastEvent >= 20_000) break;
      await delay(100);
      const lines = (await readFile(events, "utf8")).split("\n").slice(0, -1);
      const records = lines.map(line => JSON.parse(line) as [number, string | null]);
      const text = records.flatMap(([, message]) => message === null ? [] : [message]);
      const spoken = ` ${normalize(text.join(" "))} `;
      missing = terms.filter(term => !spoken.includes(` ${normalize(term)} `));
      fragments = text.length;
      const lastMessage = records.findLastIndex(([, message]) => message !== null);
      if (lastMessage >= 0) {
        lastSpeech = records[lastMessage]![0];
        lastEvent = records.at(-1)![0];
      }
      frames = lastMessage < 0 ? 0 : records.length - lastMessage - 1;
      if (!missing.length && frames >= 3 && Date.now() - lastEvent > 450) {
        if (!await focused(target)) throw new Error(`Orca ${label}: focus changed during speech`);
        console.info(`Orca ${label}: ${terms.join(", ")} verified, ${fragments} speech fragments, ${frames} voiced frames after the final fragment`);
        return;
      }
    }
    throw new Error(`Orca ${label}: missing [${missing.join(", ")}], ${fragments} speech fragments, ${frames} voiced frames, last speech at ${lastSpeech - pressedAt} ms, last event at ${lastEvent - pressedAt} ms, waited ${Date.now() - pressedAt} ms`);
  } finally { await writeFile(marker, ""); }
}

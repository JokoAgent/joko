import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "playwright-core";
import { expect } from "vitest";
import { waitFor } from "./fixture.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { preparePairedCredential } from "./setup-paired-credential.js";

const run = promisify(execFile);
const daemon = async (...args: string[]) => (await run("dunstctl", args, { timeout: 5_000 })).stdout.trim();

export async function verifyPackagedCredentialNotification(application: ElectronApplication, page: Page,
  source: Parameters<typeof preparePairedCredential>[0]) {
  const pid = process.env.JOKO_TEST_NOTIFICATION_DAEMON;
  if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux" || !pid || !process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Missing the isolated system notification service.");
  }
  const owner = await run("dbus-send", ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus",
    "org.freedesktop.DBus.GetConnectionUnixProcessID", "string:org.freedesktop.Notifications"], { timeout: 5_000 });
  expect(owner.stdout.trim().endsWith(`uint32 ${pid}`)).toBe(true);
  expect(await application.evaluate(({ Notification }) => Notification.isSupported())).toBe(true);
  const win = await application.browserWindow(page);
  const documentOrigin = await page.evaluate(() => performance.timeOrigin);
  const destination = await RealPiSystemFixture.start();
  try {
    const transfer = await preparePairedCredential(source, destination);
    await win.evaluate(window => window.minimize());
    await waitFor(() => win.evaluate(window => !window.isFocused() && window.isMinimized()), Boolean, "the original minimized Desktop");
    expect(await daemon("count", "displayed")).toBe("0");
    // Match only the freedesktop notification call on the job's private bus.
    // No raw D-Bus messages or credential values are copied to the test log.
    const monitor = spawn("stdbuf", ["-oL", "dbus-monitor", "--session", "type='method_call',interface='org.freedesktop.Notifications'"],
      { stdio: ["ignore", "pipe", "ignore"] });
    const output = createInterface({ input: monitor.stdout });
    let ready = false, calls = 0, title = false, body = false, leaked = false;
    output.on("line", line => {
      if (line.includes("member=GetCapabilities")) ready = true;
      if (line.includes("member=Notify")) calls++;
      if (line.includes("Review a credential transfer")) title = true;
      if (line.includes(transfer.deviceName) && line.includes(transfer.code)) body = true;
      if (transfer.containsSecret(line)) leaked = true;
    });
    try {
      await waitFor(async () => {
        await run("dbus-send", ["--session", "--print-reply", "--dest=org.freedesktop.Notifications", "/org/freedesktop/Notifications",
          "org.freedesktop.Notifications.GetCapabilities"], { timeout: 5_000 });
        return ready;
      }, Boolean, "the private notification monitor", 10_000);
      await transfer.checkPending();
      await waitFor(async () => ({ calls, title, body, displayed: await daemon("count", "displayed") }),
        result => result.calls === 1 && result.title && result.body && result.displayed === "1", "one system popup with the original device and code", 30_000);
      expect(await win.evaluate(window => window.isFocused())).toBe(false);
      await daemon("action", "0");
      await waitFor(() => win.evaluate(window => window.isFocused() && window.isVisible() && !window.isMinimized()), Boolean, "original Desktop focus");
      const review = page.getByRole("region", { name: "MCP credential transfer requests" }).locator("article");
      await review.getByText(transfer.displayName, { exact: true }).waitFor();
      await review.getByText(transfer.endpoint, { exact: true }).waitFor();
      const text = await review.innerText();
      expect(text.includes(transfer.code) && text.includes(transfer.deviceName) && !transfer.containsSecret(text)).toBe(true);
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentOrigin);
      await transfer.checkPending();
      await review.getByRole("button", { name: "Approve transfer", exact: true }).click();
      await review.waitFor({ state: "detached" });
      await transfer.verifyReceipt();
      await waitFor(() => daemon("count", "displayed"), value => value === "0", "the retired system notification");
      expect({ calls, leaked }).toEqual({ calls: 1, leaked: false });
      console.info("Original system notification, device, transfer code, focused review, explicit approval and sealed replay verified.");
    } finally { output.close(); monitor.kill(); }
  } finally { await win.dispose(); await destination.close({ removeRoot: true }); }
}

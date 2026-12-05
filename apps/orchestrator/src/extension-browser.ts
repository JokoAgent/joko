import { chromium, type Browser } from "playwright-core";

/** Extension renderer assets come from host-fulfilled routes. Its network APIs use the host bridge. */
export function launchExtensionBrowser(executablePath: string): Promise<Browser> {
  return chromium.launch({
    executablePath,
    headless: true,
    chromiumSandbox: true,
    ignoreDefaultArgs: ["--disable-site-isolation-trials"],
    args: [
      "--site-per-process",
      "--proxy-server=http://joko-extension-offline.invalid:80",
      "--proxy-bypass-list=<-loopback>",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic"
    ],
    timeout: 15_000
  });
}

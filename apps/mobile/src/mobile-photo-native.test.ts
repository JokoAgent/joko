import { expect, it, vi } from "vitest";
import { MobileAttachmentCamera } from "./mobile-attachment-camera";
import { MobileAttachmentFiles } from "./mobile-attachment-files";
import { MobilePhotoLibrary } from "./mobile-photo-library";

const { openSettings, notification } = vi.hoisted(() => ({
  openSettings: vi.fn(async () => undefined),
  notification: vi.fn(() => { throw new Error("Missing PushNotificationIOS"); })
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Linking: { openSettings },
  get PushNotificationIOS() { return notification(); }
}));
vi.mock("expo-file-system", () => ({ Paths: { document: { uri: "file:///CoreSimulator/Devices/one/" } } }));

it("probes group photo access and the simulator camera without initializing unrelated native modules", async () => {
  const files = new MobileAttachmentFiles();
  const library = new MobilePhotoLibrary(files);
  await expect(library.directlyBrowsable()).resolves.toBe(true);
  expect(openSettings).not.toHaveBeenCalled();
  await library.openSettings();
  expect(openSettings).toHaveBeenCalledOnce();
  await expect(new MobileAttachmentCamera(files).captureAndStage("paired", [], {
    images: true, files: false, maximumItems: 1, maximumBytes: 1024, imageMediaTypes: ["image/jpeg"], fileMediaTypes: []
  }, () => "unused")).rejects.toThrow("The camera is unavailable on this device.");
  expect(notification).not.toHaveBeenCalled();
});

import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";

export interface WatchVoiceStatus {
  readonly supported: boolean;
  readonly paired: boolean;
  readonly watchAppInstalled: boolean;
  readonly reachable: boolean;
  readonly activationState: "notActivated" | "inactive" | "activated";
}

export interface WatchVoiceNativeBinding {
  activate(): Promise<WatchVoiceStatus>;
  getStatus(): Promise<WatchVoiceStatus>;
  sendEvent(payload: Record<string, unknown>): Promise<boolean>;
  updateApplicationContext(payload: Record<string, unknown>): Promise<boolean>;
  sendAudioFrame(base64Frame: string): Promise<boolean>;
  addListener(event: "reachability", listener: (status: WatchVoiceStatus) => void): { remove(): void };
  addListener(event: "command", listener: (payload: Record<string, unknown>) => void): { remove(): void };
  addListener(event: "audioFrame", listener: (payload: { readonly base64Frame?: string }) => void): { remove(): void };
}

let cachedBinding: WatchVoiceNativeBinding | null | undefined;

export function mobileWatchVoice(): WatchVoiceNativeBinding | null {
  if (Platform.OS !== "ios") return null;
  if (cachedBinding !== undefined) return cachedBinding;
  try {
    const mod = requireOptionalNativeModule<WatchVoiceNativeBinding>("JokoWatchVoice");
    cachedBinding = typeof mod?.activate === "function" ? mod : null;
  } catch {
    cachedBinding = null;
  }
  return cachedBinding;
}

export function resetMobileWatchVoiceCacheForTests(): void {
  cachedBinding = undefined;
}

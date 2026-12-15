import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform, type AppStateStatus } from "react-native";
type Sub = { remove(): void };
export interface CarRow { id: string; name: string; avatarText?: string; hostName?: string; hostOnline?: string }
export interface CarPlayCaptions {
  liveDraft: string;
  items: { id: string; kind: string; text: string; handoffState?: string; failed?: string; time?: string }[];
}
export interface CarPlayBinding {
  readonly enabled: boolean;
  prepareOrdinaryCredentials?(): Promise<boolean>;
  prepareConnectionCredentials(): Promise<boolean>;
  markReady(): Promise<void>;
  microphoneGranted(): Promise<boolean>;
  getPhoneAppState?(): AppStateStatus;
  getConnection(): Promise<{ connected: boolean; active: boolean }>;
  attach(scope: string): Promise<void>; detach(scope: string): Promise<void>;
  configure(scope: string, rows: CarRow[], selected: string, reason: string): Promise<void>;
  update(scope: string, state: string): Promise<void>; setMuted(scope: string, muted: boolean): Promise<void>;
  setTranscript(scope: string, payload: CarPlayCaptions): Promise<void>;
  addListener(name: "connection", listener: (event: { connected: boolean; active: boolean }) => void): Sub;
  addListener(name: "command", listener: (event: { scope: string; action: string }) => void): Sub;
  addListener(name: "protectedData", listener: () => void): Sub;
  addListener(name: "phoneAppState", listener: (event: { state: AppStateStatus }) => void): Sub;
}
function nativeModule(): CarPlayBinding | undefined {
  if (Platform.OS !== "ios") return;
  if (typeof requireOptionalNativeModule !== "function") return;
  return requireOptionalNativeModule<CarPlayBinding>("JokoCarPlay") ?? undefined;
}
export function mobileCarPlay(): CarPlayBinding | undefined {
  const module = nativeModule();
  return module?.enabled ? module : undefined;
}
let ordinaryCredentialsRestored = false;
export async function restoreOrdinaryCredentialProtection() {
  if (ordinaryCredentialsRestored) return;
  const native = nativeModule();
  if (!native?.prepareOrdinaryCredentials || native.enabled) return;
  if (!await native.prepareOrdinaryCredentials()) throw new Error("Unlock the phone to read the paired credential.");
  ordinaryCredentialsRestored = true;
}

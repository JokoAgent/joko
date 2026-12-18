import type { VoiceInputCapabilityProfile, VoiceInputSession } from "./gen/joko/v1/voice_pb.js";

export interface DesktopLocalAsrStatus {
  readonly supported: boolean;
  readonly state: "missing" | "downloading" | "ready" | "failed";
  readonly received: number;
  readonly total: number;
  readonly error?: "network" | "disk" | "checksum";
}

/** This capability is local to a trusted Desktop document. The only paths,
 * model IDs and download origins are constants owned by the main process. */
export interface DesktopLocalAsrApi {
  status(): Promise<DesktopLocalAsrStatus>;
  download(): Promise<DesktopLocalAsrStatus>;
  cancelDownload(): Promise<void>;
  capabilities(profileId: string): Promise<VoiceInputCapabilityProfile>;
  start(profileId: string, requestId: string, locale?: string, retryOfVoiceInputId?: string): Promise<VoiceInputSession>;
  append(profileId: string, id: string, sequence: bigint, pcm: Uint8Array, durationMs: number, voiced: boolean): Promise<VoiceInputSession>;
  stop(profileId: string, id: string, sequence: bigint): Promise<VoiceInputSession>;
  cancel(profileId: string, id: string): Promise<VoiceInputSession>;
  read(profileId: string, id: string): Promise<VoiceInputSession>;
}

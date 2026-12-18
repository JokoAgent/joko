import { VoiceInputTargetCategory } from "./gen/joko/v1/service_pb.js";

export const VOICE_INPUT_TARGETS = Object.freeze({
  code_editor: VoiceInputTargetCategory.CODE_EDITOR,
  terminal: VoiceInputTargetCategory.TERMINAL,
  chat: VoiceInputTargetCategory.CHAT,
  email: VoiceInputTargetCategory.EMAIL,
  document: VoiceInputTargetCategory.DOCUMENT,
  browser: VoiceInputTargetCategory.BROWSER
});

export type VoiceInputTarget = keyof typeof VOICE_INPUT_TARGETS;

export function voiceInputTarget(value: VoiceInputTargetCategory): VoiceInputTarget | undefined {
  return (Object.keys(VOICE_INPUT_TARGETS) as VoiceInputTarget[]).find(key => VOICE_INPUT_TARGETS[key] === value);
}

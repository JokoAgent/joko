import {
  expandedMobileComposerSelection,
  normalizeMobileComposerDraft,
  replaceMobileComposerRange,
  type MobileComposerAtom,
  type MobileComposerDraft,
  type MobileComposerMention,
  type MobileComposerSelection,
  type MobileComposerSlashCommandMark
} from "./mobile-composer-document";
import { isMobileVoiceInsertionIntact, type MobileVoiceDraftInsertion } from "./mobile-voice-input";

export interface MobileVoiceDraftInsertionContext {
  readonly insertion: MobileVoiceDraftInsertion;
  readonly draftOwnerKey: string;
  readonly rollbackText: string;
  readonly rollbackMentions: readonly (MobileComposerMention & {
    readonly relativeStart: number;
    readonly relativeEnd: number;
  })[];
  readonly rollbackAtoms: readonly (MobileComposerAtom & {
    readonly relativeStart: number;
    readonly relativeEnd: number;
  })[];
  readonly rollbackSlashCommands: readonly (MobileComposerSlashCommandMark & {
    readonly relativeStart: number;
    readonly relativeEnd: number;
  })[];
  readonly transcriptPrefix: string;
  readonly transcriptSuffix: string;
  readonly rollbackVoiceDictation?: true;
  readonly persisted: boolean;
}

export interface MobileVoiceDraftMutation {
  readonly context?: MobileVoiceDraftInsertionContext;
  readonly draft?: MobileComposerDraft;
  readonly selection?: MobileComposerSelection;
}

export function applyMobileVoiceTranscript(
  current: MobileComposerDraft,
  selection: MobileComposerSelection,
  context: MobileVoiceDraftInsertionContext | undefined,
  transcript: string,
  persist: boolean,
  draftOwnerKey: string
): MobileVoiceDraftMutation {
  const text = transcript.trim();
  if (!text) return context === undefined ? {} : { context };
  if (context !== undefined) {
    if (context.draftOwnerKey !== draftOwnerKey || !isMobileVoiceInsertionIntact(current.text, context.insertion)) return {};
    const replacement = `${context.transcriptPrefix}${text}${context.transcriptSuffix}`;
    const result = replaceMobileComposerRange(
      current,
      { start: context.insertion.start, end: context.insertion.end },
      replacement
    );
    return {
      context: {
        ...context,
        insertion: {
          start: context.insertion.start,
          end: context.insertion.start + replacement.length,
          text: replacement
        },
        persisted: context.persisted || persist
      },
      draft: normalizeMobileComposerDraft({ ...result.draft, voiceDictation: true }),
      selection: result.selection
    };
  }

  const range = expandedMobileComposerSelection(current, selection);
  const quoteBefore = current.atoms.find((atom) => (atom.kind === "quote" || atom.kind === "file-quote") && atom.end === range.start);
  const quoteAfter = current.atoms.find((atom) => (atom.kind === "quote" || atom.kind === "file-quote") && atom.start === range.end);
  const transcriptPrefix = range.start === range.end && quoteBefore?.end === current.text.length ? "\n\n" : "";
  const transcriptSuffix = range.start === range.end && quoteAfter?.start === 0 ? "\n\n" : "";
  const replacement = `${transcriptPrefix}${text}${transcriptSuffix}`;
  const result = replaceMobileComposerRange(current, range, replacement);
  const start = range.start;
  const end = range.end;
  const rollbackMentions = current.mentions.filter((mention) => mention.start < end && mention.end > start)
    .map((mention) => ({
      ...mention,
      relativeStart: mention.start - start,
      relativeEnd: mention.end - start
    }));
  const rollbackAtoms = current.atoms.filter((atom) => atom.start < end && atom.end > start)
    .map((atom) => ({
      ...atom,
      relativeStart: atom.start - start,
      relativeEnd: atom.end - start
    }));
  const rollbackSlashCommands = current.slashCommands.filter((mark) => mark.start < end && mark.end > start)
    .map((mark) => ({
      ...mark,
      relativeStart: mark.start - start,
      relativeEnd: mark.end - start
    }));
  return {
    context: {
      insertion: { start, end: start + replacement.length, text: replacement },
      draftOwnerKey,
      rollbackText: current.text.slice(start, end),
      rollbackMentions,
      rollbackAtoms,
      rollbackSlashCommands,
      transcriptPrefix,
      transcriptSuffix,
      ...(current.voiceDictation === true ? { rollbackVoiceDictation: true as const } : {}),
      persisted: persist
    },
    draft: normalizeMobileComposerDraft({ ...result.draft, voiceDictation: true }),
    selection: result.selection
  };
}

export function rollbackMobileVoiceTranscript(
  current: MobileComposerDraft,
  context: MobileVoiceDraftInsertionContext
): { readonly draft: MobileComposerDraft; readonly selection: MobileComposerSelection } | undefined {
  if (!isMobileVoiceInsertionIntact(current.text, context.insertion)) return undefined;
  const restored = replaceMobileComposerRange(
    current,
    { start: context.insertion.start, end: context.insertion.end },
    context.rollbackText
  );
  const restoredMentions = context.rollbackMentions.map((mention) => {
    const { relativeStart, relativeEnd, ...value } = mention;
    return {
      ...value,
      start: context.insertion.start + relativeStart,
      end: context.insertion.start + relativeEnd
    } as MobileComposerMention;
  });
  const restoredAtoms = context.rollbackAtoms.map((atom) => {
    const { relativeStart, relativeEnd, ...value } = atom;
    return {
      ...value,
      start: context.insertion.start + relativeStart,
      end: context.insertion.start + relativeEnd
    } as MobileComposerAtom;
  });
  const restoredSlashCommands = context.rollbackSlashCommands.map((mark) => {
    const { relativeStart, relativeEnd, ...value } = mark;
    return {
      ...value,
      start: context.insertion.start + relativeStart,
      end: context.insertion.start + relativeEnd
    } as MobileComposerSlashCommandMark;
  });
  const { voiceDictation: _previousVoiceDictation, ...restoredBase } = restored.draft;
  return {
    draft: normalizeMobileComposerDraft({
      ...restoredBase,
      ...(context.rollbackVoiceDictation === true ? { voiceDictation: true as const } : {}),
      mentions: [...restored.draft.mentions, ...restoredMentions]
        .sort((left, right) => left.start - right.start || left.end - right.end),
      atoms: [...restored.draft.atoms, ...restoredAtoms]
        .sort((left, right) => left.start - right.start || left.end - right.end),
      slashCommands: [...restored.draft.slashCommands, ...restoredSlashCommands]
        .sort((left, right) => left.start - right.start || left.end - right.end)
    }),
    selection: restored.selection
  };
}

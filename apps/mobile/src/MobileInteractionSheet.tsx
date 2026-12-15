import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  PermissionDecisionKind,
  PermissionRisk,
  PlanReviewDecisionKind,
  type Interaction,
  type QuestionField
} from "@joko/contracts";
import { mobileInteractionDrafts } from "./storage";
import {
  mobileInteractionDraftIdentity,
  mobileInteractionDraftIdentityKey
} from "./interaction-draft-store";
import {
  clampMobileQuestionIndex,
  initialMobileInteractionDraft,
  mobileInteractionAuthorityKey,
  mobileInteractionKindLabel,
  mobileInteractionTitle,
  mobilePermissionDecisionDanger,
  mobilePermissionDecisionLabel,
  mobilePermissionDecisionNeedsConfirmation,
  mobilePermissionDecisions,
  mobilePermissionDetails,
  mobilePermissionRiskLabel,
  mobilePlanDecisionLabel,
  mobilePlanStepStateLabel,
  mobileQuestionCanSubmit,
  mobileQuestionFieldError,
  mobileQuestionProgress,
  setMobileQuestionOther,
  toggleMobileQuestionChoice,
  type MobileInteractionDraft,
  type MobileInteractionSubmission,
  type MobileQuestionAnswerDraft,
  type MobileQuestionAnswers
} from "./mobile-interactions";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobileVoiceTransport } from "./mobile-voice-input";
import { MobileQuestionTextInput } from "./MobileQuestionTextInput";
import { splitQuestionReferences } from "@joko/contracts";
import { MAXIMUM_EDITABLE_PLAN_LENGTH } from "@joko/core/events";
import { clipBareHttpAutolinkText } from "./mobile-markdown-url-boundary";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";
import { MobileCautionStrip } from "./MobileCautionStrip";

export interface MobileInteractionSheetColors {
  readonly background: string;
  readonly surface: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly accent: string;
  readonly negative: string;
  readonly brandBackground: string;
}

export function MobileInteractionSheet({
  visible,
  profileId,
  interactions,
  selectedId,
  busy,
  colors,
  locale,
  onSelect,
  onMinimize,
  onResolve,
  onDismiss,
  responseReceipt,
  onError,
  allowPlanEdit = false,
  voiceTransport,
  speakerFilter,
  onOpenReference
}: {
  readonly visible: boolean;
  readonly profileId?: string;
  readonly interactions: readonly Interaction[];
  readonly selectedId?: string;
  readonly busy: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onSelect: (interactionId: string) => void;
  readonly onMinimize: () => void;
  readonly onResolve: (interaction: Interaction, submission: MobileInteractionSubmission) => Promise<boolean>;
  readonly onDismiss: (interaction: Interaction) => Promise<boolean>;
  readonly responseReceipt?: { readonly operationId: string; readonly state: "accepted" | "unknown";
    readonly check: (interaction: Interaction, operationId: string) => Promise<boolean> };
  readonly onError: (message: string) => void;
  readonly allowPlanEdit?: boolean;
  readonly voiceTransport?: MobileVoiceTransport;
  readonly speakerFilter?: boolean;
  readonly onOpenReference?: (interactionId: string, href: string) => void;
}) {
  const interaction = interactions.find((candidate) => candidate.interactionId === selectedId) ?? interactions[0];
  const interactionIndex = interaction === undefined ? -1 : interactions.indexOf(interaction);
  const validation = useMemo(() => validateForDisplay(interaction, locale), [interaction, locale]);
  const authorityKey = interaction === undefined ? undefined : `${profileId ?? ""}\u001f${displayAuthorityKey(interaction)}`;
  const authorityRef = useRef(authorityKey);
  authorityRef.current = authorityKey;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const identity = useMemo(() => mobileInteractionDraftIdentity(profileId, interaction), [
    profileId,
    interaction?.interactionId,
    interaction?.sessionId,
    interaction?.generation,
    interaction?.version?.revision?.value,
    interaction?.request.case
  ]);
  const identityKey = identity === undefined ? undefined : mobileInteractionDraftIdentityKey(identity);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const mountedRef = useRef(true);
  const [draft, setDraft] = useState<MobileInteractionDraft | undefined>(validation.initialDraft);
  const [loadedKey, setLoadedKey] = useState<string | undefined>(identity === undefined ? undefined : identityKey);
  const [draftReady, setDraftReady] = useState(identity === undefined || mobileInteractionDrafts.readSync(identity) !== null);
  const [settling, setSettling] = useState(false);
  const [responseError, setResponseError] = useState<{ authority: string | undefined; text: string }>();
  const keyboard = useMobileKeyboardState();
  const safeArea = useSafeAreaInsets();

  useEffect(() => mobileInteractionDrafts.subscribeErrors((failedIdentity, error) => {
    if (!mountedRef.current || identityKey === undefined
      || mobileInteractionDraftIdentityKey(failedIdentity) !== identityKey) return;
    onError(error.message);
  }), [identityKey, onError]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setSettling(false);
    setResponseError(undefined);
  }, [authorityKey]);

  useEffect(() => {
    if (identity === undefined) {
      setDraft(validation.initialDraft);
      setLoadedKey(undefined);
      setDraftReady(true);
      return;
    }
    let current = true;
    const key = mobileInteractionDraftIdentityKey(identity);
    const cached = mobileInteractionDrafts.readSync(identity);
    setDraft(cached ?? validation.initialDraft);
    setLoadedKey(key);
    setDraftReady(cached !== null);
    void mobileInteractionDrafts.read(identity).then((stored) => {
      if (!current || !mountedRef.current || identityRef.current === undefined
        || mobileInteractionDraftIdentityKey(identityRef.current) !== key) return;
      setDraft(stored ?? validation.initialDraft);
      setLoadedKey(key);
      setDraftReady(true);
    }).catch((error) => {
      if (!current || !mountedRef.current || identityRef.current === undefined
        || mobileInteractionDraftIdentityKey(identityRef.current) !== key) return;
      setDraft(validation.initialDraft);
      setLoadedKey(key);
      setDraftReady(true);
      onError(errorText(error, locale));
    });
    return () => {
      current = false;
      void mobileInteractionDrafts.flush(identity).catch(() => undefined);
    };
  }, [identityKey, validation.initialDraft, validation.error, onError]);

  if (!interaction) return null;
  const ready = identity === undefined || loadedKey === identityKey && draftReady;
  const disabled = busy || settling || !ready;
  const responseDisabled = disabled || responseReceipt !== undefined;

  const updateDraft = (next: MobileInteractionDraft): void => {
    setDraft(next);
    if (!identity) return;
    try { mobileInteractionDrafts.save(identity, next); }
    catch (error) { onError(errorText(error, locale)); }
  };

  const settle = async (submission: MobileInteractionSubmission): Promise<void> => {
    if (responseDisabled || !visibleRef.current || !mountedRef.current || authorityRef.current !== authorityKey) return;
    const currentAuthorityKey = authorityKey;
    setSettling(true);
    setResponseError(undefined);
    onError("");
    try {
      const completed = await onResolve(interaction, submission);
      if (!completed) return;
      if (identity) await mobileInteractionDrafts.clear(identity);
      if (mountedRef.current && authorityRef.current === currentAuthorityKey) setDraft(validation.initialDraft);
    } catch (error) {
      if (mountedRef.current && authorityRef.current === currentAuthorityKey) {
        const text = errorText(error, locale);
        setResponseError({ authority: currentAuthorityKey, text });
        onError(text);
      }
    } finally {
      if (mountedRef.current && authorityRef.current === currentAuthorityKey) setSettling(false);
    }
  };

  const checkResponse = async (): Promise<void> => {
    if (!responseReceipt || busy || settling || !visibleRef.current || authorityRef.current !== authorityKey) return;
    setSettling(true);
    setResponseError(undefined);
    try {
      const confirmed = await responseReceipt.check(interaction, responseReceipt.operationId);
      if (confirmed) return;
      if (mountedRef.current && authorityRef.current === authorityKey) {
        setResponseError({ authority: authorityKey, text: mobileMessage(locale, "interaction.responseUnconfirmed") });
      }
    } catch (error) {
      if (mountedRef.current && authorityRef.current === authorityKey) {
        setResponseError({ authority: authorityKey, text: errorText(error, locale) });
      }
    } finally {
      if (mountedRef.current && authorityRef.current === authorityKey) setSettling(false);
    }
  };

  const dismiss = (): void => {
    if (responseDisabled) return;
    Alert.alert(
      mobileMessage(locale, "interaction.dismissTitle"),
      mobileMessage(locale, "interaction.dismissBody"),
      [
        { text: mobileMessage(locale, "interaction.keep"), style: "cancel" },
        { text: mobileMessage(locale, "common.dismiss"), style: "destructive", onPress: () => {
          if (!visibleRef.current || !mountedRef.current || authorityRef.current !== authorityKey) return;
          const currentAuthorityKey = authorityKey;
          setSettling(true);
          setResponseError(undefined);
          onError("");
          void onDismiss(interaction).then(async (completed) => {
            if (!completed) return;
            if (identity) await mobileInteractionDrafts.clear(identity);
            if (mountedRef.current && authorityRef.current === currentAuthorityKey) setDraft(validation.initialDraft);
          }).catch((error) => {
            if (mountedRef.current && authorityRef.current === currentAuthorityKey) {
              const text = errorText(error, locale);
              setResponseError({ authority: currentAuthorityKey, text });
              onError(text);
            }
          }).finally(() => {
            if (mountedRef.current && authorityRef.current === currentAuthorityKey) setSettling(false);
          });
        } }
      ]
    );
  };

  return <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={onMinimize}>
    <MobileKeyboardAvoidingView keyboard={keyboard} consumedBottomInset={safeArea.bottom}
      behavior={Platform.OS === "android" ? "height" : undefined} style={sheetStyles.modalRoot}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "interaction.minimize")} onPress={onMinimize}
        style={sheetStyles.backdrop} />
      <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]}
        style={[sheetStyles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        {interaction.request.case === "permission" && highRiskPermission(interaction.request.value.risk) && <MobileCautionStrip color={colors.negative} />}
        <View style={sheetStyles.header}>
          <View style={sheetStyles.headerText}>
            <Text style={[sheetStyles.eyebrow, { color: colors.muted }]}>
              {mobileMessage(locale, "interaction.requestPosition", {
                kind: mobileInteractionKindLabel(interaction, locale),
                index: interactionIndex + 1,
                count: interactions.length
              })}
            </Text>
            <Text accessibilityRole="header" style={[sheetStyles.title, { color: colors.ink }]}>
              {mobileInteractionTitle(interaction, locale)}
            </Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "interaction.minimize")} onPress={onMinimize}
            style={sheetStyles.iconButton}>
            <Text style={[sheetStyles.iconText, { color: colors.accent }]}>—</Text>
          </Pressable>
        </View>
        {interactions.length > 1 && <View style={sheetStyles.requestNavigation}>
          <SheetButton label={mobileMessage(locale, "interaction.previous")} colors={colors} quiet disabled={interactionIndex <= 0 || disabled}
            onPress={() => onSelect(interactions[interactionIndex - 1]!.interactionId)} />
          <SheetButton label={mobileMessage(locale, "interaction.next")} colors={colors} quiet disabled={interactionIndex >= interactions.length - 1 || disabled}
            onPress={() => onSelect(interactions[interactionIndex + 1]!.interactionId)} />
        </View>}
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={sheetStyles.content}>
          {responseError && responseError.authority === authorityKey && <Text accessibilityRole="alert"
            style={[sheetStyles.error, { color: colors.negative }]}>{responseError.text}</Text>}
          {responseReceipt && <View style={sheetStyles.detailCard}>
            <Text style={[sheetStyles.body, { color: colors.ink }]}>{mobileMessage(locale,
              responseReceipt.state === "unknown" ? "task.operationUnknown" : "task.awaitingResult")} · {responseReceipt.operationId}</Text>
            <SheetButton label={mobileMessage(locale, "receipt.check")} colors={colors} quiet disabled={busy || settling || !visible}
              onPress={() => void checkResponse()} />
          </View>}
          {validation.error !== undefined
            ? <Text accessibilityRole="alert" style={[sheetStyles.error, { color: colors.negative }]}>{validation.error}</Text>
            : !ready
              ? <Text style={[sheetStyles.body, { color: colors.muted }]}>{mobileMessage(locale, "interaction.restoring")}</Text>
              : interaction.request.case === "permission"
                ? <PermissionRequest key={`${authorityKey}:${visible}`} interaction={interaction} disabled={responseDisabled || !visible}
                  colors={colors} locale={locale} onResolve={decision => void settle({ kind: "permission", decision })} />
                : interaction.request.case === "question" && draft?.kind === "question"
                  ? <QuestionRequest interaction={interaction} draft={draft} disabled={responseDisabled || !visible} colors={colors} locale={locale}
                    ownerKey={identityKey ?? authorityKey ?? interaction.interactionId} voiceTransport={voiceTransport} speakerFilter={speakerFilter}
                    onError={onError} onOpenReference={onOpenReference}
                    onDraft={updateDraft} onResolve={(answers) => void settle({ kind: "question", answers })} />
                  : interaction.request.case === "planReview" && draft?.kind === "plan"
                    ? <PlanRequest interaction={interaction} draft={draft} disabled={responseDisabled} colors={colors} locale={locale}
                      allowPlanEdit={allowPlanEdit} onDraft={updateDraft} onResolve={(submission) => void settle(submission)} />
                    : <Text accessibilityRole="alert" style={[sheetStyles.error, { color: colors.negative }]}>{mobileMessage(locale, "interaction.draftMismatch")}</Text>}
        </ScrollView>
        <View style={[sheetStyles.footer, { borderColor: colors.border }]}>
          <SheetButton label={mobileMessage(locale, "interaction.dismiss")} colors={colors} quiet danger disabled={responseDisabled} onPress={dismiss} />
          <SheetButton label={mobileMessage(locale, "interaction.minimizeShort")} colors={colors} quiet disabled={settling} onPress={onMinimize} />
        </View>
      </SafeAreaView>
    </MobileKeyboardAvoidingView>
  </Modal>;
}

function PermissionRequest({ interaction, disabled, colors, locale, onResolve }: {
  readonly interaction: Interaction;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onResolve: (decision: PermissionDecisionKind) => void;
}) {
  const [armedDecision, setArmedDecision] = useState<PermissionDecisionKind>();
  const submittedConfirmation = useRef(false);
  if (interaction.request.case !== "permission") return null;
  const request = interaction.request.value;
  const riskDanger = highRiskPermission(request.risk);
  const details = mobilePermissionDetails(request.subject, locale);
  return <View style={sheetStyles.sectionStack}>
    <View style={[sheetStyles.riskPill, { backgroundColor: riskDanger ? colors.negative : colors.brandBackground }]}>
      <Text style={[sheetStyles.riskText, { color: riskDanger ? "#fff" : colors.ink }]}>{mobilePermissionRiskLabel(request.risk, locale)}</Text>
    </View>
    {request.explanation.trim() !== "" && <Text selectable style={[sheetStyles.body, { color: colors.ink }]}>{request.explanation}</Text>}
    {request.sharedProviderTrust && request.sharedProviderTrust.ownerName.trim() !== "" && request.sharedProviderTrust.providerName.trim() !== "" && <View
      style={[sheetStyles.detailCard, { borderColor: colors.border, backgroundColor: colors.background }]}>
      <Text style={[sheetStyles.detailLabel, { color: colors.accent }]}>
        {mobileMessage(locale, "interaction.sharedProviderTrustTitle", {
          owner: request.sharedProviderTrust.ownerName,
          provider: request.sharedProviderTrust.providerName
        })}
      </Text>
      <Text style={[sheetStyles.body, { color: colors.ink }]}>
        {mobileMessage(locale, "interaction.sharedProviderTrustBody")}
      </Text>
    </View>}
    {details.length > 0 && <View style={[sheetStyles.detailCard, { borderColor: colors.border, backgroundColor: colors.background }]}>
      {details.map((detail, index) => <View key={`${detail.label}:${index}`} style={sheetStyles.detailRow}>
        <Text style={[sheetStyles.detailLabel, { color: colors.muted }]}>{detail.label}</Text>
        <Text selectable style={[sheetStyles.detailValue, { color: detail.redacted ? colors.muted : colors.ink }]}>{detail.value}</Text>
      </View>)}
    </View>}
    <View style={sheetStyles.decisionStack}>
      {armedDecision === undefined ? mobilePermissionDecisions(interaction).map((decision) => <SheetButton key={decision} label={mobilePermissionDecisionLabel(decision, locale)}
        colors={colors} disabled={disabled} danger={mobilePermissionDecisionDanger(decision)}
        quiet={decision === PermissionDecisionKind.DENY_ONCE || decision === PermissionDecisionKind.DENY_FOR_SESSION}
        onPress={() => {
          if (!mobilePermissionDecisionNeedsConfirmation(interaction, decision)) { onResolve(decision); return; }
          submittedConfirmation.current = false;
          setArmedDecision(decision);
        }} />) : <>
        <Text accessibilityRole="alert" style={[sheetStyles.body, { color: colors.negative }]}>
          {mobileMessage(locale, "interaction.highRiskTitle", { risk: mobilePermissionRiskLabel(request.risk, locale) })}
        </Text>
        <Text style={[sheetStyles.body, { color: colors.ink }]}>{mobileMessage(locale, "interaction.highRiskBody")}</Text>
        <SheetButton label={mobileMessage(locale, "common.cancel")} colors={colors} quiet disabled={disabled}
          onPress={() => setArmedDecision(undefined)} />
        <SheetButton label={mobilePermissionDecisionLabel(armedDecision, locale)} colors={colors} danger disabled={disabled}
          onPress={() => {
            if (submittedConfirmation.current) return;
            submittedConfirmation.current = true;
            setArmedDecision(undefined);
            onResolve(armedDecision);
          }} />
      </>}
    </View>
  </View>;
}

function QuestionRequest({ interaction, draft, disabled, colors, locale, ownerKey, voiceTransport, speakerFilter, onError, onOpenReference, onDraft, onResolve }: {
  readonly interaction: Interaction;
  readonly draft: Extract<MobileInteractionDraft, { readonly kind: "question" }>;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onDraft: (draft: MobileInteractionDraft) => void;
  readonly onResolve: (answers: MobileQuestionAnswers) => void;
  readonly ownerKey: string;
  readonly voiceTransport?: MobileVoiceTransport;
  readonly speakerFilter?: boolean;
  readonly onError: (message: string) => void;
  readonly onOpenReference?: (interactionId: string, href: string) => void;
}) {
  if (interaction.request.case !== "question") return null;
  const request = interaction.request.value;
  const index = clampMobileQuestionIndex(draft.fieldIndex, request.fields.length);
  const field = request.fields[index]!;
  const answer = draft.answers[field.fieldId];
  const fieldError = mobileQuestionFieldError(field, answer, locale);
  const canSubmit = mobileQuestionCanSubmit(interaction, draft.answers);
  const progress = mobileQuestionProgress(request.fields, draft);
  const pending = (other: QuestionField, position: number) => position !== index && !Object.hasOwn(progress, other.fieldId);
  const later = request.fields.findIndex((other, position) => position > index && pending(other, position));
  const nextIndex = later >= 0 ? later : request.fields.findIndex(pending);
  const updateAnswer = (next: MobileQuestionAnswerDraft | undefined): void => {
    const answers = { ...draft.answers };
    if (next === undefined) delete answers[field.fieldId];
    else answers[field.fieldId] = next;
    const updatedProgress = { ...progress };
    delete updatedProgress[field.fieldId];
    onDraft({ ...draft, fieldIndex: index, answers, progress: updatedProgress });
  };
  const go = (fieldIndex: number): void => onDraft({ ...draft, progress, fieldIndex: clampMobileQuestionIndex(fieldIndex, request.fields.length) });
  const advance = (skip: boolean): void => {
    const answers = { ...draft.answers };
    if (skip) delete answers[field.fieldId];
    onDraft({ ...draft, answers, fieldIndex: nextIndex < 0 ? index : nextIndex,
      progress: { ...progress, [field.fieldId]: answers[field.fieldId] === undefined ? "skipped" : "confirmed" } });
    if (!skip && nextIndex < 0 && canSubmit) onResolve(answers);
  };
  return <View style={sheetStyles.sectionStack}>
    {request.prompt.trim() !== "" && <QuestionReferenceText text={request.prompt} color={colors.ink} accent={colors.accent} onOpen={onOpenReference && (href => onOpenReference(interaction.interactionId, href))} />}
    <Text style={[sheetStyles.eyebrow, { color: colors.muted }]}>{mobileMessage(locale, "interaction.questionPosition", {
      index: index + 1,
      count: request.fields.length
    })}</Text>
    <View style={[sheetStyles.questionCard, { borderColor: colors.border, backgroundColor: colors.background }]}>
      <QuestionReferenceText text={`${field.label || field.fieldId}${field.required ? " *" : ""}`} color={colors.ink} accent={colors.accent} onOpen={onOpenReference && (href => onOpenReference(interaction.interactionId, href))} />
      {field.description.trim() !== "" && <QuestionReferenceText text={field.description} color={colors.muted} accent={colors.accent} onOpen={onOpenReference && (href => onOpenReference(interaction.interactionId, href))} />}
      <QuestionFieldInput key={field.fieldId} field={field} answer={answer} disabled={disabled} colors={colors} locale={locale} onChange={updateAnswer}
        ownerKey={`${ownerKey}:${field.fieldId}`} voiceTransport={voiceTransport} speakerFilter={speakerFilter}
        onError={onError} onOpenReference={onOpenReference && (href => onOpenReference(interaction.interactionId, href))} />
      {fieldError !== undefined && <Text accessibilityRole="alert" style={[sheetStyles.fieldError, { color: colors.negative }]}>{fieldError}</Text>}
    </View>
    <View style={sheetStyles.requestNavigation}>
      <SheetButton label={mobileMessage(locale, "common.back")} colors={colors} quiet disabled={disabled || index === 0} onPress={() => go(index - 1)} />
      {!field.required && <SheetButton label={mobileMessage(locale, "common.skip")} colors={colors} quiet disabled={disabled} onPress={() => advance(true)} />}
      <SheetButton label={mobileMessage(locale, nextIndex < 0 ? "interaction.submitAnswers" : "common.continue")} colors={colors}
        disabled={disabled || fieldError !== undefined || nextIndex < 0 && !canSubmit} onPress={() => advance(false)} />
    </View>
  </View>;
}

function QuestionFieldInput({ field, answer, disabled, colors, locale, ownerKey, voiceTransport, speakerFilter, onError, onOpenReference, onChange }: {
  readonly field: QuestionField;
  readonly answer: MobileQuestionAnswerDraft | undefined;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onChange: (answer: MobileQuestionAnswerDraft | undefined) => void;
  readonly ownerKey: string;
  readonly voiceTransport?: MobileVoiceTransport;
  readonly speakerFilter?: boolean;
  readonly onError: (message: string) => void;
  readonly onOpenReference?: (href: string) => void;
}) {
  const input = field.input;
  if (input.case === "text") return <MobileQuestionTextInput ownerKey={ownerKey} transport={voiceTransport} speakerFilter={speakerFilter}
    colors={colors} locale={locale} onError={onError} label={field.label || field.fieldId}
    multiline={input.value.multiline} enabled={!disabled} value={answer?.kind === "text" ? answer.value : ""}
    placeholder={input.value.placeholder || mobileMessage(locale, "interaction.answerPlaceholder")}
    onChange={(value) => onChange({ kind: "text", value })}
    style={[sheetStyles.textInput, input.value.multiline && sheetStyles.multilineInput,
      { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />;
  if (input.case === "boolean") return <View style={sheetStyles.choiceStack}>
    <ChoiceRow label={mobileMessage(locale, "common.yes")} selected={answer?.kind === "boolean" && answer.value} disabled={disabled} colors={colors} locale={locale}
      role="radio" onPress={() => onChange({ kind: "boolean", value: true })} />
    <ChoiceRow label={mobileMessage(locale, "common.no")} selected={answer?.kind === "boolean" && !answer.value} disabled={disabled} colors={colors} locale={locale}
      role="radio" onPress={() => onChange({ kind: "boolean", value: false })} />
  </View>;
  if (input.case === "singleChoice") {
    const other = answer?.kind === "single" && answer.selection.kind === "other" ? answer.selection.text : "";
    return <View style={sheetStyles.choiceStack}>
      {input.value.choices.map((choice) => <ChoiceRow key={choice.choiceId} label={choice.label || choice.choiceId}
        description={choice.description} role="radio" disabled={disabled} onOpenReference={onOpenReference}
        selected={answer?.kind === "single" && answer.selection.kind === "choice" && answer.selection.choiceId === choice.choiceId}
        colors={colors} locale={locale} onPress={() => onChange(toggleMobileQuestionChoice(field, answer, choice.choiceId))} />)}
      {input.value.allowOther && <View style={sheetStyles.otherStack}>
        <ChoiceRow label={mobileMessage(locale, "common.other")} role="radio" disabled={disabled}
          selected={answer?.kind === "single" && answer.selection.kind === "other"}
          colors={colors} locale={locale} onPress={() => onChange(setMobileQuestionOther(field, answer, other))} />
        <MobileQuestionTextInput ownerKey={`${ownerKey}:other`} transport={voiceTransport} speakerFilter={speakerFilter}
          colors={colors} locale={locale} onError={onError}
          label={mobileMessage(locale, "interaction.otherLabel", { field: field.label || field.fieldId })} enabled={!disabled}
          value={other} placeholder={mobileMessage(locale, "interaction.otherPlaceholder")}
          onFocus={() => onChange(setMobileQuestionOther(field, answer, other))}
          onChange={(value) => onChange(setMobileQuestionOther(field, answer, value))}
          style={[sheetStyles.textInput, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />
      </View>}
    </View>;
  }
  if (input.case === "multipleChoice") {
    const selected = answer?.kind === "multiple" ? answer.choiceIds : [];
    const other = answer?.kind === "multiple" ? answer.otherText ?? "" : "";
    const maximum = input.value.maximumSelections === 0 ? undefined : input.value.maximumSelections;
    const atMaximum = maximum !== undefined && selected.length + (answer?.kind === "multiple" && answer.otherText !== undefined ? 1 : 0) >= maximum;
    const minimum = Math.max(field.required ? 1 : 0, input.value.minimumSelections);
    return <View style={sheetStyles.choiceStack}>
      {input.value.choices.map((choice) => {
        const checked = selected.includes(choice.choiceId);
        return <ChoiceRow key={choice.choiceId} label={choice.label || choice.choiceId} description={choice.description} onOpenReference={onOpenReference}
          role="checkbox" selected={checked} disabled={disabled || atMaximum && !checked} colors={colors} locale={locale}
          onPress={() => onChange(toggleMobileQuestionChoice(field, answer, choice.choiceId))} />;
      })}
      {input.value.allowOther && <View style={sheetStyles.otherStack}>
        <MobileQuestionTextInput ownerKey={`${ownerKey}:other`} transport={voiceTransport} speakerFilter={speakerFilter}
          colors={colors} locale={locale} onError={onError}
          label={mobileMessage(locale, "interaction.otherLabel", { field: field.label || field.fieldId })} enabled={!disabled && (!atMaximum || other !== "")}
          value={other} placeholder={mobileMessage(locale, "interaction.addOtherPlaceholder")}
          onChange={(value) => onChange(setMobileQuestionOther(field, answer, value))}
          style={[sheetStyles.textInput, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />
      </View>}
      <Text style={[sheetStyles.caption, { color: colors.muted }]}>
        {mobileMessage(locale, "interaction.selectionBounds", {
          minimum,
          maximum: maximum === undefined ? "" : mobileMessage(locale, "interaction.selectionMaximum", { maximum })
        })}
      </Text>
    </View>;
  }
  return null;
}

function PlanRequest({ interaction, draft, disabled, colors, locale, allowPlanEdit, onDraft, onResolve }: {
  readonly interaction: Interaction;
  readonly draft: Extract<MobileInteractionDraft, { readonly kind: "plan" }>;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly allowPlanEdit: boolean;
  readonly onDraft: (draft: MobileInteractionDraft) => void;
  readonly onResolve: (submission: Extract<MobileInteractionSubmission, { readonly kind: "plan" }>) => void;
}) {
  if (interaction.request.case !== "planReview") return null;
  const request = interaction.request.value;
  const canEdit = allowPlanEdit && request.editable && request.markdown.trim() !== ""
    && request.markdown.length <= MAXIMUM_EDITABLE_PLAN_LENGTH && request.allowedDecisions.includes(PlanReviewDecisionKind.EXECUTE);
  const editedPlan = canEdit ? draft.editedPlan : undefined;
  return <View style={sheetStyles.sectionStack}>
    {editedPlan === undefined
      ? <Text selectable style={[sheetStyles.planText, { color: colors.ink, backgroundColor: colors.background, borderColor: colors.border }]}>
          {request.markdown || mobileMessage(locale, "interaction.noPlan")}
        </Text>
      : <TextInput accessibilityLabel={mobileMessage(locale, "interaction.plan.editedText")} multiline autoFocus
          editable={!disabled} value={editedPlan} maxLength={MAXIMUM_EDITABLE_PLAN_LENGTH}
          onChangeText={(text) => onDraft({ ...draft, editedPlan: text })}
          style={[sheetStyles.textInput, sheetStyles.multilineInput, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />}
    {canEdit && <SheetButton label={mobileMessage(locale, editedPlan === undefined ? "interaction.plan.edit" : "interaction.plan.useOriginal")}
      colors={colors} disabled={disabled} quiet onPress={() => onDraft(editedPlan === undefined
        ? { ...draft, editedPlan: request.markdown } : { kind: "plan", feedback: draft.feedback })} />}
    {request.steps.length > 0 && <View style={sheetStyles.stepStack}>
      {request.steps.map((step, index) => <View key={step.stepId} style={[sheetStyles.stepCard, { borderColor: colors.border }]}>
        <Text style={[sheetStyles.questionLabel, { color: colors.ink }]}>{index + 1}. {step.title || step.stepId}</Text>
        <Text style={[sheetStyles.eyebrow, { color: colors.muted }]}>{mobilePlanStepStateLabel(step.state, locale)}</Text>
        {step.description.trim() !== "" && <Text style={[sheetStyles.caption, { color: colors.muted }]}>{step.description}</Text>}
      </View>)}
    </View>}
    <View style={sheetStyles.otherStack}>
      <Text style={[sheetStyles.questionLabel, { color: colors.ink }]}>{mobileMessage(locale, "interaction.feedback")}</Text>
      <TextInput accessibilityLabel={mobileMessage(locale, "interaction.planFeedback")} multiline editable={!disabled} value={draft.feedback}
        placeholder={mobileMessage(locale, "interaction.planPlaceholder")} placeholderTextColor={colors.muted}
        onChangeText={(feedback) => onDraft({ ...draft, feedback })}
        style={[sheetStyles.textInput, sheetStyles.multilineInput,
          { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />
    </View>
    <View style={sheetStyles.decisionStack}>
      {request.allowedDecisions.map((decision) => {
        const approvedText = decision === PlanReviewDecisionKind.EXECUTE && editedPlan !== request.markdown ? editedPlan : undefined;
        return <SheetButton key={decision}
          label={approvedText === undefined ? mobilePlanDecisionLabel(decision, locale) : mobileMessage(locale, "interaction.plan.executeEdited")}
          colors={colors} disabled={disabled || decision === PlanReviewDecisionKind.REFINE && draft.feedback.trim() === ""
            || approvedText !== undefined && approvedText.trim() === ""}
          quiet={decision === PlanReviewDecisionKind.STAY_IN_PLAN_MODE}
          onPress={() => onResolve({ kind: "plan", decision, feedback: draft.feedback,
            ...(approvedText === undefined ? {} : { editedPlan: approvedText }) })} />;
      })}
    </View>
  </View>;
}

const RECOMMENDED_PREFIX_RE = /^\s*(?:\(recommended\)|（推荐）|（推薦）)\s*(.+)$/iu;
const RECOMMENDED_SUFFIX_RE = /^(.+?)\s*(?:\(recommended\)|（推荐）|（推薦）)\s*$/iu;

export function parseMobileChoiceRecommendation(rawLabel: string): {
  readonly displayLabel: string;
  readonly recommended: boolean;
} {
  const prefixMatch = RECOMMENDED_PREFIX_RE.exec(rawLabel);
  if (prefixMatch && prefixMatch[1]?.trim()) {
    return { displayLabel: prefixMatch[1].trim(), recommended: true };
  }
  const suffixMatch = RECOMMENDED_SUFFIX_RE.exec(rawLabel);
  if (suffixMatch && suffixMatch[1]?.trim()) {
    return { displayLabel: suffixMatch[1].trim(), recommended: true };
  }
  return { displayLabel: rawLabel, recommended: false };
}

function ChoiceRow({ label, description, selected, disabled, role, colors, locale, onOpenReference, onPress }: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly role: "radio" | "checkbox";
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onPress: () => void;
  readonly onOpenReference?: (href: string) => void;
}) {
  const parsed = useMemo(() => parseMobileChoiceRecommendation(label), [label]);
  const recommendedText = mobileMessage(locale, "interaction.recommended");
  const accessibleLabel = parsed.recommended ? `${parsed.displayLabel} (${recommendedText})` : parsed.displayLabel;
  return <Pressable accessibilityRole={role} accessibilityLabel={accessibleLabel} accessibilityState={{ checked: selected, disabled }} disabled={disabled}
    onPress={onPress} style={[sheetStyles.choiceRow, disabled && sheetStyles.disabled, { borderColor: selected ? colors.accent : colors.border }]}>
    <View style={[sheetStyles.choiceMark, role === "radio" && sheetStyles.radioMark, {
      borderColor: selected ? colors.accent : colors.border, backgroundColor: selected && role === "checkbox" ? colors.accent : colors.surface
    }]}>
      {selected && (role === "radio" ? <View style={[sheetStyles.radioDot, { backgroundColor: colors.accent }]} />
        : <Text style={sheetStyles.choiceCheck}>✓</Text>)}
    </View>
    <View style={sheetStyles.flex}>
      <View style={sheetStyles.choiceTitleRow}>
        <QuestionReferenceText text={parsed.displayLabel} color={colors.ink} accent={colors.accent} onOpen={onOpenReference} />
        {parsed.recommended && (
          <View testID="interaction.recommendedBadge" style={[sheetStyles.recommendedBadge, { borderColor: colors.border, backgroundColor: colors.surface }]}>
            <Text style={[sheetStyles.recommendedBadgeText, { color: colors.muted }]}>{recommendedText}</Text>
          </View>
        )}
      </View>
      {description !== undefined && description.trim() !== "" && <QuestionReferenceText text={description} color={colors.muted} accent={colors.accent} onOpen={onOpenReference} />}
    </View>
  </Pressable>;
}

function QuestionReferenceText({ text, color, accent, onOpen }: { readonly text: string; readonly color: string; readonly accent: string; readonly onOpen?: (href: string) => void }) {
  return <Text selectable style={[sheetStyles.body, { color }]}>{splitQuestionReferences(text, (raw, prefix) => clipBareHttpAutolinkText(raw, { prefix })).map((part, index) =>
    part.href && onOpen ? <Text key={index} accessibilityRole="link" style={{ color: accent, textDecorationLine: "underline" }}
      onPress={event => { event.stopPropagation(); onOpen(part.href!); }}>{part.text}</Text> : <Text key={index}>{part.text}</Text>)}</Text>;
}

function SheetButton({ label, colors, onPress, disabled, quiet, danger }: {
  readonly label: string;
  readonly colors: MobileInteractionSheetColors;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly quiet?: boolean;
  readonly danger?: boolean;
}) {
  const background = disabled ? colors.border : quiet ? colors.surface : danger ? colors.negative : colors.accent;
  const foreground = disabled ? colors.muted : danger && !quiet ? "#fff" : quiet ? (danger ? colors.negative : colors.accent) : mobileAccentInk;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled}
    onPress={onPress} style={[sheetStyles.button, quiet && { borderWidth: 1, borderColor: danger ? colors.negative : colors.border }, { backgroundColor: background }]}>
    <Text style={[sheetStyles.buttonText, { color: foreground }]}>{label}</Text>
  </Pressable>;
}

function validateForDisplay(
  interaction: Interaction | undefined,
  locale: MobileSupportedLocale
): { readonly initialDraft?: MobileInteractionDraft; readonly error?: string } {
  if (!interaction) return {};
  try { return { initialDraft: initialMobileInteractionDraft(interaction) }; }
  catch (error) { return { error: errorText(error, locale) }; }
}

function displayAuthorityKey(interaction: Interaction): string {
  try { return mobileInteractionAuthorityKey(interaction); }
  catch {
    return [interaction.sessionId, interaction.backendId, interaction.targetId, interaction.interactionId,
      interaction.kind.toString(10), interaction.request.case, interaction.generation.toString(10),
      interaction.version?.generation.toString(10) ?? "0",
      interaction.version?.revision?.value.toString(10) ?? "0"].join("\u001f");
  }
}

function errorText(error: unknown, locale: MobileSupportedLocale): string {
  return error instanceof Error ? error.message : mobileMessage(locale, "interaction.updateError");
}

function highRiskPermission(risk: PermissionRisk): boolean {
  return risk !== PermissionRisk.READ_ONLY && risk !== PermissionRisk.LOW && risk !== PermissionRisk.MEDIUM;
}

const sheetStyles = StyleSheet.create({
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  backdrop: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.42)" },
  sheet: { maxHeight: "94%", borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet, overflow: "hidden" },
  header: { minHeight: 76, paddingHorizontal: 18, paddingVertical: 14, flexDirection: "row", alignItems: "center", gap: 12 },
  headerText: { flex: 1, gap: 3 },
  eyebrow: { fontSize: 12, lineHeight: 17, fontWeight: "700", textTransform: "uppercase" },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  iconText: { fontSize: 26, lineHeight: 30, fontWeight: "700" },
  requestNavigation: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8, paddingHorizontal: 18, paddingBottom: 8 },
  content: { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 22 },
  sectionStack: { gap: 14 },
  body: { fontSize: 15, lineHeight: 22 },
  caption: { fontSize: 13, lineHeight: 18 },
  error: { fontSize: 15, lineHeight: 22, paddingVertical: 14 },
  fieldError: { fontSize: 13, lineHeight: 18 },
  riskPill: { alignSelf: "flex-start", borderRadius: 0, paddingHorizontal: 11, paddingVertical: 6 },
  riskText: { fontSize: 12, lineHeight: 16, fontWeight: "700" },
  detailCard: { borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 13, paddingVertical: 8, gap: 4 },
  detailRow: { minHeight: 44, paddingVertical: 7, flexDirection: "row", alignItems: "flex-start", gap: 12 },
  detailLabel: { width: 104, fontSize: 13, lineHeight: 19, fontWeight: "600" },
  detailValue: { flex: 1, fontSize: 14, lineHeight: 20 },
  decisionStack: { gap: 9 },
  questionCard: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 14, gap: 10 },
  questionLabel: { fontSize: 16, lineHeight: 22, fontWeight: "700" },
  textInput: { minHeight: 48, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 13, paddingVertical: 10, fontSize: 16, lineHeight: 22 },
  multilineInput: { minHeight: 112, textAlignVertical: "top" },
  choiceStack: { gap: 8 },
  choiceRow: { minHeight: 52, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 10, flexDirection: "row", alignItems: "flex-start", gap: 10 },
  choiceMark: { width: 24, height: 24, borderWidth: 1, borderRadius: 0, alignItems: "center", justifyContent: "center" },
  radioMark: { borderRadius: 12 },
  radioDot: { width: 12, height: 12, borderRadius: 6 },
  choiceCheck: { color: mobileAccentInk, fontSize: 16, lineHeight: 18, fontWeight: "800" },
  choiceLabel: { fontSize: 15, lineHeight: 21, fontWeight: "600" },
  choiceTitleRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  recommendedBadge: { borderWidth: 1, borderRadius: 0, paddingHorizontal: 6, paddingVertical: 2 },
  recommendedBadgeText: { fontSize: 11, lineHeight: 15, fontWeight: "600" },
  otherStack: { gap: 8 },
  planText: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 14, fontSize: 15, lineHeight: 22 },
  stepStack: { gap: 8 },
  stepCard: { borderWidth: 1, borderRadius: mobileRadius.control, padding: 12, gap: 4 },
  footer: { minHeight: 64, borderTopWidth: 1, paddingHorizontal: 18, paddingVertical: 10, flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8 },
  button: { minHeight: 44, borderRadius: mobileRadius.control, paddingHorizontal: 16, paddingVertical: 10, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 14, lineHeight: 20, fontWeight: "700" },
  flex: { flex: 1 },
  disabled: { opacity: 0.55 }
});

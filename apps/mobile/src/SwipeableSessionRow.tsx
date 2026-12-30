import { Animated, PanResponder, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useEffect, useId, useMemo, useRef, type ReactNode } from "react";
import { isWorkerHistory, type Session } from "@joko/contracts";
import { resolveSwipeRelease, shouldClaimHorizontalSwipe, type SwipeRowRegistry } from "./home-navigation";
import { useReducedMotion } from "./MobileDrawer";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

export interface SwipeableSessionRowProps {
  readonly session: Session;
  readonly registry: SwipeRowRegistry;
  readonly colors: { readonly surface: string; readonly ink: string; readonly accent: string; readonly negative: string };
  readonly locale: MobileSupportedLocale;
  readonly onTogglePin: (session: Session) => void;
  readonly onMarkRead?: (session: Session) => void;
  readonly onArchive: (session: Session) => void;
  readonly onShowOptions: (session: Session) => void;
  readonly inbox?: {
    readonly scope: string;
    readonly offline: boolean;
    readonly primary?: { readonly label: "taskInbox.done" | "taskInbox.reopen"; readonly disabled: boolean; readonly press: () => void };
    readonly snooze?: { readonly label: "taskInbox.snooze" | "taskInbox.wake"; readonly press: () => void };
  };
  readonly disabled?: boolean;
  readonly children: ReactNode;
}

const PIN_OFFSET = 92;
const READ_AND_PIN_OFFSET = 164;
const OPTIONS_OFFSET = -164;

export function SwipeableSessionRow({
  session,
  registry,
  colors,
  locale,
  onTogglePin,
  onMarkRead,
  onArchive,
  onShowOptions,
  inbox,
  disabled = false,
  children
}: SwipeableSessionRowProps) {
  const rowWidth = useRef(0);
  const reducedMotion = useReducedMotion();
  const translateX = useRef(new Animated.Value(0)).current;
  const rowKey = useId() + ":" + session.sessionId;
  const leftDisabled = disabled || inbox?.offline === true && !onMarkRead;
  const primary = inbox?.primary;
  const hasPrimary = !inbox || session.archived || !!primary;
  const hasSecondary = !inbox || !session.archived && primary?.label !== "taskInbox.reopen";
  const primaryDisabled = disabled || !hasPrimary || isWorkerHistory(session) || (primary?.disabled ?? inbox?.offline === true);
  const primaryLabel = primary?.label ?? (session.archived ? "home.swipe.restoreTask" : "home.swipe.archiveTask");
  const secondaryLabel = inbox?.snooze?.label ?? "home.swipe.options";
  // A swipe (and the ensuing spring) belongs to the exact action the user started.
  const owner = useMemo(() => Symbol(), [rowKey, registry, session.backendId, session.targetId, session.nativeBinding?.runtimeGeneration,
    session.version?.revision?.value, session.inboxCompletion?.retentionKey, session.pinned, disabled, primaryDisabled,
    inbox?.scope, inbox?.offline, primaryLabel, secondaryLabel, onMarkRead !== undefined]);
  const latest = useRef<symbol | undefined>(owner);
  const started = useRef<{ owner: symbol; read?: () => void; armed?: "mark-read" | "archive" } | undefined>(undefined);
  latest.current = owner;

  const animateTo = (value: number, onComplete?: () => void): void => {
    translateX.stopAnimation();
    if (reducedMotion) {
      translateX.setValue(value);
      onComplete?.();
      return;
    }
    Animated.spring(translateX, {
      damping: 24,
      mass: 0.7,
      stiffness: 260,
      toValue: value,
      useNativeDriver: true
    }).start(({ finished }) => { if (finished) onComplete?.(); });
  };
  const close = (): void => {
    started.current = undefined;
    animateTo(0, () => registry.onRowClose(rowKey));
  };
  const commit = (action: () => void): void => {
    if (latest.current !== owner || disabled) return;
    animateTo(0, () => {
      registry.onRowClose(rowKey);
      if (latest.current === owner) action();
    });
  };
  const submitPrimary = () => {
    if (primaryDisabled) return close();
    commit(primary ? primary.press : () => onArchive(session));
  };

  useEffect(() => {
    latest.current = owner;
    return () => { if (latest.current === owner) latest.current = undefined; };
  }, [owner]);
  useEffect(() => () => {
    translateX.stopAnimation();
    registry.onRowClose(rowKey);
  }, [registry, rowKey, translateX]);
  useEffect(() => {
    if (!disabled) return;
    translateX.stopAnimation();
    translateX.setValue(0);
    registry.onRowClose(rowKey);
  }, [disabled, registry, rowKey, translateX]);

  const panResponder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => rowWidth.current > 0 && !disabled && (!leftDisabled || gesture.dx < 0) && shouldClaimHorizontalSwipe(gesture.dx, gesture.dy),
    onPanResponderGrant: () => {
      if (!rowWidth.current || latest.current !== owner || disabled) return;
      started.current = { owner, read: onMarkRead && (() => onMarkRead(session)) };
      registry.onRowOpen(rowKey, close);
    },
    onPanResponderMove: (_event, gesture) => {
      const drag = started.current, width = rowWidth.current;
      if (!drag || drag.owner !== owner || latest.current !== owner) return;
      if (Platform.OS === "ios") {
        const next = resolveSwipeRelease(gesture.dx, width, drag.armed);
        drag.armed = next === "mark-read" || next === "archive" ? next : undefined;
      }
      translateX.setValue(Math.max(-width, Math.min(leftDisabled ? 0 : width, gesture.dx)));
    },
    onPanResponderRelease: (_event, gesture) => {
      const drag = started.current;
      started.current = undefined;
      if (drag?.owner !== owner || latest.current !== owner || disabled || leftDisabled && gesture.dx > 0) return close();
      switch (resolveSwipeRelease(gesture.dx, rowWidth.current, drag.armed)) {
        case "mark-read":
          if (drag.read) commit(drag.read);
          else close();
          break;
        case "archive":
          submitPrimary();
          break;
        case "reveal-pin":
          animateTo(onMarkRead === undefined || inbox?.offline ? PIN_OFFSET : READ_AND_PIN_OFFSET);
          break;
        case "reveal-options":
          animateTo(hasPrimary && hasSecondary ? OPTIONS_OFFSET : -PIN_OFFSET);
          break;
        default:
          close();
      }
    },
    onPanResponderTerminate: close
  }), [owner, disabled, leftDisabled, inbox?.offline, primary, primaryDisabled, hasPrimary, hasSecondary, onArchive, onMarkRead,
    reducedMotion, registry, rowKey, session, translateX]);

  return <View style={styles.shell} onLayout={({ nativeEvent: { layout } }) => {
    const width = Number.isFinite(layout.width) && layout.width > 0 ? layout.width : 0;
    if (rowWidth.current === width) return;
    started.current = undefined;
    rowWidth.current = width;
    translateX.stopAnimation();
    translateX.setValue(0);
    registry.onRowClose(rowKey);
  }}>
    {(!inbox?.offline || onMarkRead) && <View style={styles.leftActions}>
      {onMarkRead !== undefined && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.markTaskRead")}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => commit(() => onMarkRead(session))}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.surface }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, { color: colors.ink }]}>{mobileMessage(locale, "home.markTaskRead")}</Text>
      </Pressable>}
      {!inbox?.offline && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale,
        session.pinned ? "home.swipe.unpinTask" : "home.swipe.pinTask")}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => commit(() => onTogglePin(session))}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.accent }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, styles.darkText]}>{mobileMessage(locale,
          session.pinned ? "common.unpin" : "common.pin")}</Text>
      </Pressable>}
    </View>}
    <View style={styles.rightActions}>
      {hasSecondary && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, secondaryLabel)}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => commit(inbox?.snooze?.press ?? (() => onShowOptions(session)))}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.surface }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, { color: colors.ink }]}>{mobileMessage(locale, inbox?.snooze?.label ?? "common.more")}</Text>
      </Pressable>}
      {hasPrimary && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, primaryLabel)}
        accessibilityState={{ disabled: primaryDisabled }} disabled={primaryDisabled} onPress={submitPrimary}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: primary ? colors.accent : colors.negative }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, primary ? styles.darkText : styles.lightText]}>{mobileMessage(locale,
          primary?.label ?? (session.archived ? "common.restore" : "common.archive"))}</Text>
      </Pressable>}
    </View>
    <Animated.View {...panResponder.panHandlers} style={{ transform: [{ translateX }] }}>
      {children}
    </Animated.View>
  </View>;
}

const styles = StyleSheet.create({
  shell: { position: "relative", overflow: "hidden" },
  leftActions: { ...StyleSheet.absoluteFill, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12 },
  rightActions: { ...StyleSheet.absoluteFill, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8, paddingRight: 12 },
  actionButton: { width: 70, height: 52, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.78, transform: [{ translateY: 1 }] },
  actionText: { fontSize: 12, fontWeight: "700", textAlign: "center" },
  darkText: { color: mobileAccentInk },
  lightText: { color: "#fff" }
});

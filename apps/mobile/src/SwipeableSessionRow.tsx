import { Animated, PanResponder, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Session } from "@joko/contracts";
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
  disabled = false,
  children
}: SwipeableSessionRowProps) {
  const { width } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  const translateX = useRef(new Animated.Value(0)).current;
  const markReadOnRelease = useRef<(() => void) | undefined>(undefined);
  const rowKey = session.sessionId;
  const archiveDisabled = disabled || (session.archived && session.collaborationWorker === true);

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
  const close = (): void => animateTo(0, () => registry.onRowClose(rowKey));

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
    onMoveShouldSetPanResponder: (_event, gesture) => !disabled && shouldClaimHorizontalSwipe(gesture.dx, gesture.dy),
    onPanResponderGrant: () => {
      markReadOnRelease.current = onMarkRead === undefined ? undefined : () => onMarkRead(session);
      registry.onRowOpen(rowKey, close);
    },
    onPanResponderMove: (_event, gesture) => translateX.setValue(Math.max(-width, Math.min(width, gesture.dx))),
    onPanResponderRelease: (_event, gesture) => {
      const markRead = markReadOnRelease.current;
      markReadOnRelease.current = undefined;
      switch (resolveSwipeRelease(gesture.dx, width)) {
        case "pin":
          animateTo(0, () => {
            registry.onRowClose(rowKey);
            if (markRead) markRead();
            else onTogglePin(session);
          });
          break;
        case "archive":
          if (archiveDisabled) close();
          else animateTo(0, () => { registry.onRowClose(rowKey); onArchive(session); });
          break;
        case "reveal-pin":
          animateTo(onMarkRead === undefined ? PIN_OFFSET : READ_AND_PIN_OFFSET);
          break;
        case "reveal-options":
          animateTo(OPTIONS_OFFSET);
          break;
        default:
          close();
      }
    },
    onPanResponderTerminate: () => { markReadOnRelease.current = undefined; close(); }
  }), [archiveDisabled, disabled, onArchive, onMarkRead, onTogglePin, reducedMotion, registry, rowKey, session, translateX, width]);

  return <View style={styles.shell}>
    <View style={styles.leftActions}>
      {onMarkRead !== undefined && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.markTaskRead")}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => animateTo(0, () => { registry.onRowClose(rowKey); onMarkRead(session); })}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.surface }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, { color: colors.ink }]}>{mobileMessage(locale, "home.markTaskRead")}</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale,
        session.pinned ? "home.swipe.unpinTask" : "home.swipe.pinTask")}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => animateTo(0, () => { registry.onRowClose(rowKey); onTogglePin(session); })}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.accent }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, styles.darkText]}>{mobileMessage(locale,
          session.pinned ? "common.unpin" : "common.pin")}</Text>
      </Pressable>
    </View>
    <View style={styles.rightActions}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.swipe.options")}
        accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => animateTo(0, () => { registry.onRowClose(rowKey); onShowOptions(session); })}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.surface }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, { color: colors.ink }]}>{mobileMessage(locale, "common.more")}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale,
        session.archived ? "home.swipe.restoreTask" : "home.swipe.archiveTask")}
        accessibilityState={{ disabled: archiveDisabled }}
        disabled={archiveDisabled}
        onPress={() => animateTo(0, () => { registry.onRowClose(rowKey); onArchive(session); })}
        style={({ pressed }) => [styles.actionButton, { backgroundColor: colors.negative }, pressed && styles.pressed]}>
        <Text style={[styles.actionText, styles.lightText]}>{mobileMessage(locale,
          session.archived ? "common.restore" : "common.archive")}</Text>
      </Pressable>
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

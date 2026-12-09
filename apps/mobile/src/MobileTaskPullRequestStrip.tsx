import { useMemo } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  CodeHostPullRequestState,
  type CodeHostPullRequestProjection
} from "@joko/contracts";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileRadius } from "./mobile-surface-style";
import {
  projectMobileTaskPullRequests,
  type MobileProjectedTaskPullRequest
} from "./mobile-task-pull-requests";

export { projectMobileTaskPullRequests, type MobileProjectedTaskPullRequest } from "./mobile-task-pull-requests";

export interface MobileTaskPullRequestStripColors {
  readonly surface: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly accent: string;
  readonly negative: string;
  readonly positive?: string;
  readonly dark?: boolean;
}

function pullRequestIndicatorColor(
  item: MobileProjectedTaskPullRequest,
  colors: MobileTaskPullRequestStripColors
): string {
  if (item.state === CodeHostPullRequestState.MERGED) return colors.dark ? "#ba68c8" : "#8e24aa";
  if (item.state === CodeHostPullRequestState.CLOSED) return colors.negative;
  if (item.draft) return colors.muted;
  return colors.positive ?? (colors.dark ? "#66bb6a" : "#2e7d32");
}

export function MobileTaskPullRequestStrip({
  pullRequests,
  colors,
  locale,
  onOpenError
}: {
  readonly pullRequests: readonly CodeHostPullRequestProjection[] | undefined;
  readonly colors: MobileTaskPullRequestStripColors;
  readonly locale: MobileSupportedLocale;
  readonly onOpenError?: (error: unknown) => void;
}) {
  const items = useMemo(() => projectMobileTaskPullRequests(pullRequests), [pullRequests]);
  if (items.length === 0) return null;

  const openColor = colors.positive ?? (colors.dark ? "#66bb6a" : "#2e7d32");

  return (
    <View testID="task.pullRequests" style={styles.container}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.scrollContent}
      >
        {items.map((item) => {
          const stateColor = pullRequestIndicatorColor(item, colors);
          const stateLabel = item.state === CodeHostPullRequestState.MERGED
            ? mobileMessage(locale, "task.pullRequestMerged")
            : item.state === CodeHostPullRequestState.CLOSED
              ? mobileMessage(locale, "task.pullRequestClosed")
              : item.draft
                ? mobileMessage(locale, "task.pullRequestDraft")
                : mobileMessage(locale, "task.pullRequestOpen");
          return (
            <Pressable
              key={item.referenceKey}
              testID={`task.pullRequest.${item.referenceKey}`}
              accessibilityRole="link"
              accessibilityLabel={`${item.shortCode} · ${stateLabel} · ${item.title}`}
              onPress={() => {
                void Linking.openURL(item.webUrl).catch((error) => onOpenError?.(error));
              }}
              style={[
                styles.chip,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border
                }
              ]}
            >
              <View style={styles.chipRow}>
                <View accessible={false} style={[styles.pip, { backgroundColor: stateColor }]} />
                <Text style={[styles.code, { color: colors.muted }]} numberOfLines={1}>
                  {item.shortCode}
                </Text>
                <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>
                  {item.title}
                </Text>
              </View>
              {item.checks !== undefined && (
                <View accessible={false} style={[styles.checksTrack, { backgroundColor: colors.border }]}>
                  {item.checks.passed + item.checks.skipped > 0 && (
                    <View
                      style={{
                        flex: item.checks.passed + item.checks.skipped,
                        backgroundColor: openColor
                      }}
                    />
                  )}
                  {item.checks.pending > 0 && (
                    <View
                      style={{
                        flex: item.checks.pending,
                        backgroundColor: colors.accent
                      }}
                    />
                  )}
                  {item.checks.failed > 0 && (
                    <View
                      style={{
                        flex: item.checks.failed,
                        backgroundColor: colors.negative
                      }}
                    />
                  )}
                </View>
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingVertical: 4
  },
  scrollContent: {
    paddingHorizontal: 12,
    gap: 8,
    alignItems: "center"
  },
  chip: {
    minHeight: 44,
    maxWidth: 260,
    borderWidth: 1,
    borderRadius: mobileRadius.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
    justifyContent: "center",
    gap: 4
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  pip: {
    width: 7,
    height: 7,
    borderRadius: mobileRadius.pip
  },
  code: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  title: {
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600"
  },
  checksTrack: {
    height: 3,
    borderRadius: 0,
    flexDirection: "row",
    overflow: "hidden"
  }
});

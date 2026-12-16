import type { JSX } from "react";
import {
  SessionContextBreakdownCategoryKey,
  type SessionContextBreakdown
} from "@joko/contracts";
import type { MessageKey } from "../i18n.js";
import type { Translator } from "./types.js";
import { formatTokenCount } from "./ContextCapacityRing.js";

export interface ContextBreakdownSectionProps {
  readonly breakdown?: SessionContextBreakdown;
  readonly loading: boolean;
  readonly onJumpToMessage?: (eventId: string) => void;
  readonly t: Translator;
}

const CATEGORY_META: Readonly<Record<number, { readonly labelKey: MessageKey; readonly colorVar: string }>> = {
  [SessionContextBreakdownCategoryKey.USER]: {
    labelKey: "context.breakdown.categoryUser",
    colorVar: "var(--text)"
  },
  [SessionContextBreakdownCategoryKey.ASSISTANT]: {
    labelKey: "context.breakdown.categoryAssistant",
    colorVar: "var(--text-soft)"
  },
  [SessionContextBreakdownCategoryKey.TOOLS]: {
    labelKey: "context.breakdown.categoryTools",
    colorVar: "var(--accent)"
  },
  [SessionContextBreakdownCategoryKey.MEDIA]: {
    labelKey: "context.breakdown.categoryMedia",
    colorVar: "var(--blue)"
  },
  [SessionContextBreakdownCategoryKey.UNATTRIBUTED]: {
    labelKey: "context.breakdown.categoryUnattributed",
    colorVar: "var(--text-faint)"
  }
};

function numericTokens(value: bigint): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export function ContextBreakdownSection({
  breakdown,
  loading,
  onJumpToMessage,
  t
}: ContextBreakdownSectionProps): JSX.Element {
  if (loading && breakdown === undefined) {
    return (
      <div className="context-breakdown" data-testid="context-breakdown-section">
        <div className="context-breakdown__header">
          <h4 className="context-breakdown__title">{t("context.breakdown.title")}</h4>
          <span className="context-breakdown__badge">{t("context.breakdown.estimated")}</span>
        </div>
        <p className="context-breakdown__empty" role="status">{t("context.breakdown.loading")}</p>
      </div>
    );
  }

  if (breakdown === undefined || (numericTokens(breakdown.totalBasisTokens) <= 0 && breakdown.topItems.length === 0)) {
    return (
      <div className="context-breakdown" data-testid="context-breakdown-section">
        <div className="context-breakdown__header">
          <h4 className="context-breakdown__title">{t("context.breakdown.title")}</h4>
          <span className="context-breakdown__badge">{t("context.breakdown.estimated")}</span>
        </div>
        <p className="context-breakdown__empty">{t("context.breakdown.empty")}</p>
      </div>
    );
  }

  const activeCategories = breakdown.categories.filter(category => numericTokens(category.estimatedTokens) > 0);

  return (
    <div className="context-breakdown" data-testid="context-breakdown-section">
      <div className="context-breakdown__header">
        <h4 className="context-breakdown__title">{t("context.breakdown.title")}</h4>
        <span className="context-breakdown__badge">{t("context.breakdown.estimated")}</span>
      </div>

      {activeCategories.length > 0 && (
        <div
          role="figure"
          aria-label={t("context.breakdown.title")}
          className="context-breakdown__bar"
        >
          {activeCategories.map((category) => {
            const meta = CATEGORY_META[category.key] ?? {
              labelKey: "context.breakdown.title" as MessageKey,
              colorVar: "var(--text-faint)"
            };
            const tokens = numericTokens(category.estimatedTokens);
            const pct = Math.round(category.share * 100);
            return (
              <div
                key={category.key}
                className="context-breakdown__segment"
                style={{
                  width: `${Math.max(1, category.share * 100)}%`,
                  backgroundColor: meta.colorVar
                }}
                title={`${t(meta.labelKey)}: ~${formatTokenCount(tokens)} (${pct}%)`}
              />
            );
          })}
        </div>
      )}

      {activeCategories.length > 0 && (
        <div className="context-breakdown__legend">
          {activeCategories.map((category) => {
            const meta = CATEGORY_META[category.key] ?? {
              labelKey: "context.breakdown.title" as MessageKey,
              colorVar: "var(--text-faint)"
            };
            const tokens = numericTokens(category.estimatedTokens);
            const pct = Math.round(category.share * 100);
            return (
              <div key={category.key} className="context-breakdown__legend-row">
                <span className="context-breakdown__legend-name">
                  <span
                    className="context-breakdown__swatch"
                    style={{ backgroundColor: meta.colorVar }}
                    aria-hidden="true"
                  />
                  <span>{t(meta.labelKey)}</span>
                </span>
                <span className="context-breakdown__legend-value">
                  ~{formatTokenCount(tokens)} ({pct}%)
                </span>
              </div>
            );
          })}
        </div>
      )}

      {breakdown.topItems.length > 0 && (
        <div className="context-breakdown__top">
          <div className="context-breakdown__top-heading">{t("context.breakdown.topItems")}</div>
          <div className="context-breakdown__top-list">
            {breakdown.topItems.map((item, index) => {
              const meta = CATEGORY_META[item.category];
              const itemLabel = item.category === SessionContextBreakdownCategoryKey.TOOLS
                ? (item.label || t("context.breakdown.categoryTools"))
                : (meta ? t(meta.labelKey) : item.label || t("context.breakdown.categoryAssistant"));
              const tokens = numericTokens(item.estimatedTokens);
              const pct = Math.round(item.share * 100);
              return (
                <button
                  key={`${item.eventId}-${index}`}
                  type="button"
                  className="context-breakdown__item"
                  title={t("context.breakdown.jumpHint")}
                  disabled={onJumpToMessage === undefined || !item.eventId}
                  onClick={() => {
                    if (item.eventId) onJumpToMessage?.(item.eventId);
                  }}
                >
                  <div className="context-breakdown__item-head">
                    <span className="context-breakdown__item-label">
                      <span className="context-breakdown__item-title">{itemLabel}</span>
                      {item.mediaCount > 0 && (
                        <span className="context-breakdown__item-meta">({item.mediaCount})</span>
                      )}
                      {item.truncated && (
                        <span className="context-breakdown__badge">{t("context.breakdown.truncatedBadge")}</span>
                      )}
                    </span>
                    <span className="context-breakdown__item-tokens">
                      ~{formatTokenCount(tokens)} {pct}%
                    </span>
                  </div>
                  {item.preview && (
                    <div className="context-breakdown__item-preview">{item.preview}</div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {breakdown.hasTruncatedToolResults && (
        <p className="context-breakdown__note">{t("context.breakdown.truncatedNote")}</p>
      )}
      {breakdown.hasContextRebuild && (
        <p className="context-breakdown__note">{t("context.breakdown.rebuildNote")}</p>
      )}
      <p className="context-breakdown__note">{t("context.breakdown.note")}</p>
    </div>
  );
}

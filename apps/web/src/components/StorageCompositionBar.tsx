import { useState, type JSX } from "react";
import { cx } from "./ui.js";

export interface StorageCompositionSegment {
  readonly id: string;
  readonly label: string;
  readonly bytes: number;
  readonly formattedBytes: string;
  readonly tone: "retained" | "cache" | "temporary";
}

export function buildStorageCompositionValueText(
  segments: readonly StorageCompositionSegment[],
  totalBytes: number,
  formattedTotal: string,
  emptyLabel: string
): string {
  if (totalBytes <= 0) return emptyLabel;
  const parts = segments
    .filter((segment) => segment.bytes > 0)
    .map((segment) => {
      const percent = Math.max(1, Math.round((segment.bytes / totalBytes) * 100));
      return `${segment.label} ${segment.formattedBytes} (${percent}%)`;
    });
  return parts.length > 0 ? `${formattedTotal} (${parts.join(", ")})` : formattedTotal;
}

export function StorageCompositionBar({
  segments,
  totalBytes,
  formattedTotal,
  ariaLabel,
  emptyLabel
}: {
  readonly segments: readonly StorageCompositionSegment[];
  readonly totalBytes: number;
  readonly formattedTotal: string;
  readonly ariaLabel: string;
  readonly emptyLabel: string;
}): JSX.Element {
  const [hoveredId, setHoveredId] = useState<string>();
  const valueText = buildStorageCompositionValueText(segments, totalBytes, formattedTotal, emptyLabel);

  return (
    <div className="storage-composition">
      <div
        className="storage-composition__bar"
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={Math.max(1, totalBytes)}
        aria-valuenow={totalBytes}
        aria-valuetext={valueText}
      >
        {totalBytes > 0 && segments.map((segment) => {
          if (segment.bytes <= 0) return null;
          const widthPercent = (segment.bytes / totalBytes) * 100;
          const active = hoveredId === segment.id;
          const dimmed = hoveredId !== undefined && !active;
          return (
            <span
              key={segment.id}
              className={cx(
                "storage-composition__segment",
                `storage-composition__segment--${segment.tone}`,
                active && "is-active",
                dimmed && "is-dimmed"
              )}
              style={{ width: `${Math.max(widthPercent, 1.5)}%` }}
              onMouseEnter={() => setHoveredId(segment.id)}
              onMouseLeave={() => setHoveredId(undefined)}
            />
          );
        })}
      </div>
      <div className="storage-composition__legend">
        {segments.map((segment) => {
          const active = hoveredId === segment.id;
          const dimmed = hoveredId !== undefined && !active;
          return (
            <div
              key={segment.id}
              className={cx("storage-composition__legend-item", active && "is-active", dimmed && "is-dimmed")}
              onMouseEnter={() => setHoveredId(segment.id)}
              onMouseLeave={() => setHoveredId(undefined)}
            >
              <span className="storage-composition__legend-label">
                <span className={cx("storage-composition__swatch", `storage-composition__swatch--${segment.tone}`)} aria-hidden="true" />
                <span>{segment.label}</span>
              </span>
              <strong className="storage-composition__legend-value">{segment.formattedBytes}</strong>
            </div>
          );
        })}
      </div>
    </div>
  );
}

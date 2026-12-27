import { UsersRound } from "lucide-react";
import type { SessionView } from "../model.js";
import type { Translator } from "./types.js";
import { Pill } from "./ui.js";

export function PairedWorkerOriginMark({ origin, compact, t }: {
  origin: SessionView["pairedWorkerOrigin"]; compact?: boolean; t: Translator;
}) {
  if (!origin) return null;
  const device = origin.deviceName || t("collaboration.workerSourceUnknown");
  const label = t(origin.released ? "collaboration.workerFromEnded" : "collaboration.workerFrom", { device });
  const detail = t("collaboration.workerSourceDetail", { lead: origin.leadTitle || device });
  return compact
    ? <span role="img" aria-label={label} title={origin.released ? (origin.leadTitle ? [label, detail].join("\n") : label) : detail}><UsersRound size={14} aria-hidden="true" /></span>
    : <Pill role="note" title={detail}><UsersRound aria-hidden="true" />{label}</Pill>;
}

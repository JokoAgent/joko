import type { SetupSkillOperations, SetupSkillsPreview } from "../setup-skill-migration.js";
import { SkillMarketInstallReview } from "./SkillMarketTools.js";
import { SetupMigrationMarket } from "./SetupMigrationMarket.js";
import type { Translator } from "./types.js";

export function SetupMigrationSkills({ owner, preview, operations, t }: {
  owner: string; preview?: SetupSkillsPreview; operations: SetupSkillOperations; t: Translator;
}) {
  const items = (preview?.items ?? []).map(item => ({ key: item.key, name: item.source.name, backendId: item.source.backendId,
    enabled: item.source.enabled, actionable: item.status === "toggle" || item.status === "install", detail: <>
      <p>{t(`settings.setupSkills.${item.status}`)}</p>
      {item.source.setupMarketOrigin?.installedVersion && <p>{t("settings.setupSkills.sourceVersion", { version: item.source.setupMarketOrigin.installedVersion })}</p>}
      {item.entry && <p>{t("settings.setupSkills.market", { source: item.entry.sourceName, version: item.entry.version })}</p>}</> }));
  return <SetupMigrationMarket owner={owner} preview={preview} operations={operations} t={t} items={items}
    title={t("settings.setupSkills.title")} unavailable={preview?.unavailable ? t("settings.setupSkills.unavailable") : undefined}
    reviewLabel={t("settings.setupSkills.review")} retryLabel={t("settings.setupSkills.retry")}
    choice={enabled => t("settings.setupSkills.choice", { value: t(enabled ? "common.on" : "common.off") })}
    reviewItem={async (item, signal) => {
      const review = await preview!.review(item.key, signal);
      return { item, detail: review.installPlan && <SkillMarketInstallReview plan={review.installPlan} t={t} />,
        confirmLabel: t(review.installPlan ? "skills.market.install.action.install" : "settings.setupSkills.apply"),
        close: review.close, apply: review.apply };
    }} />;
}

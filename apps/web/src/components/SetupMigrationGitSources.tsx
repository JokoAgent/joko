import type { SetupGitOperation, SetupGitPreview } from "../setup-extension-git.js";
import type { SetupMarketOperations } from "../setup-market-operation.js";
import { SetupMigrationMarket } from "./SetupMigrationMarket.js";
import type { Translator } from "./types.js";

export function SetupMigrationGitSources({ owner, preview, operations, t }: {
  owner: string; preview?: SetupGitPreview; operations: SetupMarketOperations<SetupGitOperation>; t: Translator;
}) {
  const items = (preview?.items ?? []).map(item => ({ key: item.market, name: item.market, actionable: true,
    detail: <p>{t("settings.setupGit.forPackage", { name: item.selection.packageName, backend: item.selection.backendId })}</p> }));
  return <SetupMigrationMarket owner={owner} preview={preview} operations={operations} t={t} items={items}
    title={t("settings.setupGit.title")} reviewLabel={t("settings.setupGit.review")} retryLabel={t("settings.setupGit.retry")}
    confirmedLabel={t("settings.setupGit.confirmed")} reviewItem={async (item, signal) => {
      const review = await preview!.review(item.key, signal), source = review.source;
      return { item, detail: <>
        <dl><dt>{t("extensions.sources.repositoryUrl")}</dt><dd><code>{source.repositoryUrl}</code></dd>
          {source.ref && <><dt>{t("extensions.sources.gitRef")}</dt><dd><code>{source.ref}</code></dd></>}
          {source.sparsePaths.length > 0 && <><dt>{t("extensions.sources.sparsePaths")}</dt><dd><ul>{source.sparsePaths.map(path =>
            <li key={path}><code>{path}</code></li>)}</ul></dd></>}</dl>
        <p>{t(review.preflight.available ? "extensions.sources.gitReady" : "extensions.sources.gitUnavailable", {
          version: (review.preflight.available ? review.preflight.version : review.preflight.minimumVersion) ?? t("common.unknown")
        })}</p>
        <p>{t("settings.setupGit.next")}</p>
      </>, canApply: review.preflight.available, confirmLabel: t("extensions.sources.addAction"), close: review.close,
      async apply(signal) {
        const { receipt, known } = await review.apply(signal);
        return [{ ...receipt, note: known === undefined ? undefined : t(known ? "settings.setupGit.discovered" : "settings.setupGit.different") }];
      } };
    }} />;
}

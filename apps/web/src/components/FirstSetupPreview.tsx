import { useEffect, useRef, useState } from "react";
import type { FirstSetupPreview as Preview } from "../setup-first-preview.js";
import type { SetupMigrationApi } from "../setup-migration.js";
import { SetupMigrationSettings } from "./SetupMigrationSettings.js";
import type { Translator } from "./types.js";
import { Modal } from "./ui.js";

export function FirstSetupPreview({ api, t, locale }: { locale?: string; api: SetupMigrationApi; t: Translator }) {
  const latest = useRef(api);
  latest.current = api;
  const [preview, setPreview] = useState<Preview>();
  const eligible = api.firstPreview !== undefined;
  useEffect(() => {
    if (!eligible) return;
    const request = new AbortController();
    const visible = () => !request.signal.aborted && document.visibilityState !== "hidden" && !document.querySelector('[aria-modal="true"]');
    const timer = window.setTimeout(() => {
      if (!visible()) return;
      void latest.current.firstPreview?.(request.signal, visible).then(result => {
        if (result && visible()) setPreview(result);
      }).catch(() => undefined);
    }, 6_000);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [eligible, api.owner]);
  if (!preview || !api.sources.some(source => source.id === preview.sourceId)) return null;
  return <Modal open title={t("settings.setupMigration.firstTitle")} onClose={() => setPreview(undefined)} closeLabel={t("common.close")} showClose>
    <SetupMigrationSettings api={api} t={t} initial={preview} locale={locale} />
  </Modal>;
}

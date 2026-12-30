import { useEffect, useState } from "react";
import { selectableTaskModelGroupConfig, type TaskModelGroupConfig } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { Translator } from "./types.js";
import { SelectControl } from "./ui.js";

interface GroupProps {
  value?: string; onChange: (value: string | undefined, revision?: bigint) => void; disabled?: boolean; t: Translator;
}

export function useSavedModelGroups(controller: AppController, enabled: boolean) {
  const api = enabled ? controller.providerGroups?.taskModels : undefined;
  const profile = controller.state.activeProfile;
  const scope = JSON.stringify([profile?.id, profile?.serverId, controller.state.connectionGeneration]);
  const [loaded, setLoaded] = useState<{ scope: string; api: typeof api; config: TaskModelGroupConfig }>();
  useEffect(() => {
    setLoaded(undefined);
    if (!profile || !api) return;
    const request = new AbortController();
    void api.list(request.signal).then(result => {
      const config = selectableTaskModelGroupConfig(result);
      if (!request.signal.aborted && config) setLoaded({ scope, api, config });
    }).catch(() => undefined);
    return () => request.abort();
  }, [scope, api, profile?.id]);
  return loaded?.scope === scope && loaded.api === api ? loaded.config : undefined;
}

export function SavedModelGroupSelect({ controller, ...props }: GroupProps & { controller: AppController }) {
  const config = useSavedModelGroups(controller, true);
  return <SavedModelGroupField {...props} config={config} disabled={props.disabled || !controller.providerGroups?.taskModels} />;
}

export function SavedModelGroupField({ config, value, onChange, disabled, t }: GroupProps & { config: TaskModelGroupConfig | undefined }) {
  const groups = config?.groups ?? [];
  if (!value && !groups.length) return null;
  return <label className="field"><span>{t("modelGroups.title")}</span>
    <SelectControl value={value ?? ""} disabled={disabled} onChange={event => onChange(event.target.value || undefined, config?.revision)}>
      <option value="">{t("modelGroups.exact")}</option>
      {value && !groups.some(group => group.groupId === value) && <option value={value}>{value}</option>}
      {groups.map(group => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}
    </SelectControl></label>;
}

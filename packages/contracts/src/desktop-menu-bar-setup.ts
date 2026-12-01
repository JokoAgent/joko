import { create } from "@bufbuild/protobuf";
import {
  SetupDesktopMenubarSettingSchema, SetupDesktopMenubarSetting_Currency as Currency,
  SetupDesktopMenubarSetting_Scope as Scope, SetupDesktopMenubarSetting_StatusText as Status,
  SetupDesktopMenubarSourceListSchema, type SetupDesktopMenubarSetting
} from "./gen/joko/v1/settings_pb.js";
import { mapMenubarSourceLists, menubarSourceLists, type MenubarSettingsPatch, type MenubarSourcePreferenceAlias } from "./desktop-menu-bar.js";

const portableId = /^menu-preference:[0-9a-f]{64}$/;
const status = { icon: Status.ICON, lowest: Status.LOWEST, today: Status.TODAY, task: Status.TASK } as const;
const scope = { local: Scope.LOCAL, all: Scope.ALL } as const;
const currency = { auto: Currency.AUTO, USD: Currency.USD, CNY: Currency.CNY } as const;
const maxSources = 200;

export function projectMenubarSetup(ownerDeviceId: string, preferences: MenubarSettingsPatch, aliases: readonly MenubarSourcePreferenceAlias[]) {
  const mapped = mapMenubarSourceLists(preferences, aliases, "preference");
  const result = create(SetupDesktopMenubarSettingSchema, {
    ownerDeviceId, enabled: mapped.enabled, privacy: mapped.privacy, lowAlert: mapped.lowAlert,
    statusText: mapped.statusText === undefined ? undefined : status[mapped.statusText],
    scope: mapped.scope === undefined ? undefined : scope[mapped.scope],
    currency: mapped.currency === undefined ? undefined : currency[mapped.currency]
  });
  for (const key of menubarSourceLists) {
    const values = mapped[key];
    if (!values) continue;
    const ids = values.filter(value => portableId.test(value)).slice(0, maxSources);
    result[key] = create(SetupDesktopMenubarSourceListSchema, { ids, unavailableCount: values.length - ids.length });
  }
  return result;
}

function decode<T extends string>(choices: Readonly<Record<T, number>>, value: number): T {
  for (const key of Object.keys(choices) as T[]) if (choices[key] === value) return key;
  throw new TypeError("The menu bar setting is unsupported.");
}

export function menubarSetupPatch(value: SetupDesktopMenubarSetting): MenubarSettingsPatch {
  const patch: MenubarSettingsPatch = {};
  for (const key of ["enabled", "privacy", "lowAlert"] as const) if (value[key] !== undefined) patch[key] = value[key];
  if (value.statusText !== undefined) patch.statusText = decode(status, value.statusText);
  if (value.scope !== undefined) patch.scope = decode(scope, value.scope);
  if (value.currency !== undefined) patch.currency = decode(currency, value.currency);
  for (const key of menubarSourceLists) {
    const list = value[key];
    if (!list) continue;
    if (list.unavailableCount || list.ids.length > maxSources || new Set(list.ids).size !== list.ids.length
      || list.ids.some(id => !portableId.test(id))) throw new TypeError("The menu bar source list contains an unresolved identity.");
    patch[key] = [...list.ids];
  }
  if (!Object.keys(patch).length) throw new TypeError("Choose at least one menu bar setting.");
  return patch;
}

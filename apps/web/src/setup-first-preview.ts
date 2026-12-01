import type { SetupMigrationApi, SetupMigrationPlan } from "./setup-migration.js";

export interface FirstSetupPreview {
  readonly sourceId: string;
  readonly plan: SetupMigrationPlan;
}

export async function firstPortablePreview(api: Pick<SetupMigrationApi, "sources" | "preview">, signal: AbortSignal,
  assertCurrent: () => void, isOffline: (id: string) => boolean): Promise<FirstSetupPreview | undefined> {
  for (const source of api.sources.filter(profile => !isOffline(profile.id)).slice(0, 3)) {
    signal.throwIfAborted(); assertCurrent();
    let plan: SetupMigrationPlan;
    try { plan = await api.preview(source.id, signal, true); }
    catch { signal.throwIfAborted(); assertCurrent(); continue; }
    signal.throwIfAborted(); assertCurrent();
    if (plan.groups.some(group => group.fields.some(field => field.status === "ready"))
      || plan.skills?.items.some(skill => skill.status === "toggle" || skill.status === "install")
      || plan.extensions?.items.some(plugin => plugin.status === "toggle" || plugin.status === "install" || plugin.pendingSetup?.length)
      || plan.mcpServers?.items.some(server => server.ready)
      || plan.providers?.items.some(provider => provider.status === "ready")
      || plan.sshHosts?.length
      || plan.builtinCredentials?.some(row => row.transfer !== undefined)
      || plan.pluginCredentials?.some(row => row.transfer !== undefined)
      || plan.credentialChecklist
      || plan.localPermissionChecklist?.length
      || plan.gitSources?.items.length) return { sourceId: source.id, plan };
  }
  return undefined;
}

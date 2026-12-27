import { clone, create, equals } from "@bufbuild/protobuf";
import { ConfigurePartnerNetworkCompanionRequestSchema, PartnerNetworkCompanionSettingsSchema,
  type ConfigurePartnerNetworkCompanionRequest, type ConfigurePartnerNetworkCompanionResponse, type PartnerNetworkActor,
  type PartnerNetworkCompanionSettings, type PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { RoutineModelSchema } from "./gen/joko/v1/partner_routine_pb.js";
import { decodeModelSpeed, encodeModelSpeed, type ModelSpeedValue } from "./model-speed.js";

export function companionLabels(locale: string) {
  return locale === "zh-CN" ? {
    open: "本群专属设置", prompt: "本群指令", model: "本群模型", follow: "跟随伙伴", effort: "推理强度", speed: "速度",
    group: "本机模型组", routedGroup: "模型组", device: "执行设备",
    project: "本群项目", followProject: "跟随群聊", noProject: "不使用项目", missingProject: "原项目不可用",
    standard: "标准", fast: "快速", ultra: "超快速", reset: "恢复默认设置", save: "保存本群设置",
    hint: "仅影响这位伙伴在本群的后续回复。访客提问时也会使用这些指令，请勿填写秘密。",
    failed: "设置不可用或已变更。请刷新后重试。", missing: "原模型不可用", saved: "已保存本群设置"
  } : {
    open: "Settings for this group", prompt: "Group instructions", model: "Group model", follow: "Use companion default",
    group: "Local model group", routedGroup: "Model group", device: "Execution computer",
    effort: "Reasoning effort", speed: "Speed", standard: "Standard", fast: "Fast", ultra: "Ultrafast",
    project: "Group project", followProject: "Use group default", noProject: "No project", missingProject: "Original project unavailable",
    reset: "Restore defaults", save: "Save group settings",
    hint: "Applies to this companion’s next replies here, including replies to guests. Keep secrets out of these instructions.",
    failed: "Settings changed or are unavailable. Refresh and try again.", missing: "Original model unavailable", saved: "Group settings saved"
  };
}
export function localCompanionKey(room: PartnerNetworkRoom, actor: PartnerNetworkActor) {
  if (room.state !== "active" || actor.kind !== "partner" || actor.ownerId !== room.selfId || actor.state !== "joined"
    || !actor.partnerId || actor.homeAuthorizationRequired) return;
  return JSON.stringify([room.hostServerId, room.id, room.joinId, room.selfId, actor.id, actor.partnerId, String(actor.accessRevision)]);
}

export class NetworkCompanionEditor {
  private flight?: AbortController;
  private pending?: ConfigurePartnerNetworkCompanionRequest;
  private readonly target: ConfigurePartnerNetworkCompanionRequest;
  original?: ConfigurePartnerNetworkCompanionResponse;
  draft?: PartnerNetworkCompanionSettings;
  failed = false;
  saved = false;
  constructor(readonly api: { configurePartnerNetworkCompanion(request: ConfigurePartnerNetworkCompanionRequest,
    options: { signal: AbortSignal }): Promise<ConfigurePartnerNetworkCompanionResponse> },
    room: PartnerNetworkRoom, actor: PartnerNetworkActor, private readonly newId: () => string, private readonly render: () => void) {
    this.target = create(ConfigurePartnerNetworkCompanionRequestSchema, { roomId: room.id, hostServerId: room.hostServerId,
      joinId: room.joinId, actorId: actor.id, partnerId: actor.partnerId, accessRevision: actor.accessRevision,
      supportsModelSources: true, supportsGroupModelSources: true });
  }
  get busy() { return !!this.flight; }
  get models() { return this.original?.models ?? []; }
  get selectedProject() { return this.draft?.projectMode === "project" ? this.draft.projectKey : this.draft?.projectMode ?? ""; }
  get missingProject() { return this.draft?.projectMode === "project" && !this.original?.projects.some(row => row.key === this.selectedProject); }
  projectOptions(c: ReturnType<typeof companionLabels>) {
    const directory = this.original?.groupDirectory;
    return [
      { id: "follow", label: directory ? c.followProject + " · " + directory : c.followProject },
      { id: "none", label: c.noProject },
      ...(this.original?.projects ?? []).map(row => ({ id: row.key, label: row.name + " · " + row.directory }))
    ];
  }
  setProject(value: string) {
    if (!this.draft || this.busy) return;
    if (value !== "follow" && value !== "none" && !this.original?.projects.some(row => row.key === value)) return;
    this.draft.projectMode = value === "follow" ? "" : value === "none" ? "none" : "project";
    this.draft.projectKey = this.draft.projectMode === "project" ? value : "";
    this.changed();
  }
  get selected() {
    const route = this.draft?.modelOverride;
    const source = this.original?.modelSources.find(item => item.backendId === route?.backendId);
    if (source?.key !== (this.draft?.modelSourceKey || undefined)
      || source?.executionDeviceId !== (this.draft?.executionDeviceId || undefined)) return -1;
    return !route ? -1 : this.models.findIndex(({ route: item }) => item?.backendId === route.backendId
      && item?.selection?.model?.providerId === route.selection?.model?.providerId && item?.selection?.model?.modelId === route.selection?.model?.modelId);
  }
  get choice() { return this.models[this.selected]; }
  get missing() {
    if (this.draft?.taskModelGroupId) return !this.original?.modelGroups.some(item =>
      item.groupId === this.draft?.taskModelGroupId && item.modelSourceKey === this.draft.groupModelSourceKey);
    return !!this.draft?.modelOverride && !this.choice;
  }
  get selectedRoute() { return this.missing ? "-2" : this.draft?.taskModelGroupId ? "group:" + this.draft.taskModelGroupId : String(this.selected); }
  modelOptions(c: ReturnType<typeof companionLabels>) {
    return [{ id: "-1", label: c.follow }, ...this.models.map((model, index) => {
      const source = this.original?.modelSources.find(item => item.backendId === model.route?.backendId);
      return { id: String(index), label: source ? c.device + " · " + source.name + " · " + model.name : model.name };
    }), ...(this.original?.modelGroups ?? []).map(item => {
      const devices = [...new Set(item.sourceBackendIds.map(id => this.original?.modelSources.find(source => source.backendId === id)?.name))];
      return { id: "group:" + item.groupId, label: devices.length
        ? [c.routedGroup, item.name, c.device, ...devices].join(" · ") : c.group + " · " + item.name };
    })];
  }
  setRoute(value: string) {
    if (value === "-1" || /^(0|[1-9]\d*)$/u.test(value)) { this.setModel(Number(value)); return; }
    if (!this.draft || this.busy || !this.original?.supportsModelSources) return;
    const group = this.original.modelGroups.find(item => value === "group:" + item.groupId);
    if (!group) return;
    this.draft.taskModelGroupId = group.groupId;
    this.draft.groupModelSourceKey = group.modelSourceKey;
    this.draft.modelSourceKey = this.draft.executionDeviceId = "";
    this.draft.modelOverride = undefined;
    this.changed();
  }
  get dirty() { return !!this.draft && !!this.original?.settings && !equals(PartnerNetworkCompanionSettingsSchema, this.draft, this.original.settings); }
  get selection() { return this.draft?.modelOverride?.selection; }
  get speed() { return this.selection ? decodeModelSpeed(this.selection) : false; }
  get speeds(): ModelSpeedValue[] {
    const values: ModelSpeedValue[] = [false];
    if (this.choice?.supportsFastMode) values.push(true);
    if (this.choice?.supportsUltrafastMode) values.push("ultrafast");
    return values;
  }
  setModel(index: number) {
    const route = this.models[index]?.route;
    if (!this.draft || this.busy || index !== -1 && !route) return;
    const source = this.original?.modelSources.find(item => item.backendId === route?.backendId);
    this.draft.taskModelGroupId = "";
    this.draft.groupModelSourceKey = "";
    this.draft.executionDeviceId = source?.executionDeviceId ?? "";
    this.draft.modelSourceKey = source?.key ?? "";
    this.draft.modelOverride = route ? clone(RoutineModelSchema, route) : undefined;
    this.changed();
  }
  setEffort(effort: string) {
    if (!this.busy && this.selection && this.choice?.efforts.includes(effort)) { this.selection.effortId = effort; this.changed(); }
  }
  setSpeed(speed: ModelSpeedValue) {
    if (!this.busy && this.selection && this.speeds.includes(speed)) { Object.assign(this.selection, encodeModelSpeed(speed)); this.changed(); }
  }
  setPrompt(text: string) {
    if (!this.busy && this.draft && text.length <= 8000) { this.draft.systemPrompt = text; this.changed(); }
  }
  reset() {
    if (!this.busy && this.draft) { this.draft = create(PartnerNetworkCompanionSettingsSchema); this.changed(); }
  }
  private changed() { this.saved = false; this.pending = undefined; this.render(); }
  close() { this.flight?.abort(); this.flight = undefined; }
  async load() { this.pending = undefined; await this.run(this.target); }
  async save() {
    if (this.busy || this.missing || this.missingProject || !this.dirty || !this.draft || !this.original) return;
    this.pending ??= create(ConfigurePartnerNetworkCompanionRequestSchema, { ...this.target, operationId: this.newId(),
      ...(this.draft.taskModelGroupId && { expectedModelGroupRevision: this.original.modelGroupRevision }),
      expectedRevision: this.original.revision, replacement: clone(PartnerNetworkCompanionSettingsSchema, this.draft) });
    await this.run(this.pending);
  }
  private async run(request: ConfigurePartnerNetworkCompanionRequest) {
    this.close();
    const flight = this.flight = new AbortController();
    this.failed = this.saved = false;
    if (!request.replacement) { this.original = undefined; this.draft = undefined; }
    this.render();
    try {
      const current = await this.api.configurePartnerNetworkCompanion(request, { signal: flight.signal });
      if (flight.signal.aborted) return;
      if (!current.settings || request.replacement && current.revision !== request.expectedRevision + 1n) throw new Error("Missing companion settings receipt.");
      const settings = current.settings, sources = current.modelSources, groups = current.modelGroups;
      if ((settings.taskModelGroupId || settings.modelSourceKey || settings.executionDeviceId || sources.length || groups.length) && !current.supportsModelSources
        || !!settings.modelSourceKey !== !!settings.executionDeviceId || settings.modelSourceKey && !settings.modelOverride
        || settings.taskModelGroupId && settings.modelOverride || settings.groupModelSourceKey && !settings.taskModelGroupId
        || groups.length && current.modelGroupRevision === undefined
        || new Set(sources.map(item => item.backendId)).size !== sources.length || new Set(groups.map(item => item.groupId)).size !== groups.length
        || sources.some(item => !item.backendId || !item.key || !item.executionDeviceId || !item.name.trim())
        || groups.some(item => !item.groupId || !item.name.trim() || !!item.modelSourceKey !== !!item.sourceBackendIds.length
          || item.sourceBackendIds.some(id => !sources.some(source => source.backendId === id)))
        || request.replacement && (settings.taskModelGroupId !== request.replacement.taskModelGroupId
          || settings.groupModelSourceKey !== request.replacement.groupModelSourceKey
          || settings.executionDeviceId !== request.replacement.executionDeviceId || settings.modelSourceKey !== request.replacement.modelSourceKey
          || !!settings.modelOverride !== !!request.replacement.modelOverride
          || settings.modelOverride && request.replacement.modelOverride && !equals(RoutineModelSchema, settings.modelOverride, request.replacement.modelOverride))) {
        throw new Error("The group model receipt does not match the selected source.");
      }
      this.original = current;
      this.draft = clone(PartnerNetworkCompanionSettingsSchema, current.settings);
      this.saved = !!request.replacement;
      this.pending = undefined;
    } catch { if (!flight.signal.aborted) this.failed = true; }
    finally { if (this.flight === flight) { this.flight = undefined; this.render(); } }
  }
}

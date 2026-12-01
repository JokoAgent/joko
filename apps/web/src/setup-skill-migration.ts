import { create, equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationMutationSchema, OperationState, ResourceScope, type Operation } from "@joko/contracts";
import type { OperationApi, SkillDescriptorView, SkillMarketEntryView, SkillMarketInstallPlanView } from "./model.js";
import { randomUuid } from "./web-crypto.js";

type Toggle = { readonly kind: "toggle"; readonly resourceId: string; readonly revision: string; readonly enabled: boolean };
type Install = { readonly kind: "install"; readonly resourceId: string; readonly planId: string; readonly candidateRevision: string };
export interface SetupSkillOperation {
  readonly operationId: string;
  readonly backendId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly mutation: Toggle | Install;
}
export type SetupSkillReceipt = { readonly state: "pending" | "missing" | "failed" | "configured" | "installed";
  readonly operationId: string; readonly resourceRevision?: bigint };
export interface SetupSkillOperations {
  pending(): Promise<readonly SetupSkillOperation[]>;
  check(original: SetupSkillOperation, signal: AbortSignal): Promise<SetupSkillReceipt>;
  retry(original: SetupSkillOperation, signal: AbortSignal): Promise<SetupSkillReceipt>;
  submit(original: SetupSkillOperation, signal: AbortSignal): Promise<SetupSkillReceipt>;
}

export function setupSkillMutation(mutation: SetupSkillOperation["mutation"]) {
  return create(OperationMutationSchema, { payload: mutation.kind === "toggle" ? { case: "setSkillEnabled",
    value: { skillId: mutation.resourceId, expectedResourceRevision: { value: BigInt(mutation.revision) }, enabled: mutation.enabled } }
    : { case: "installSkillMarketPlan", value: { planId: mutation.planId, expectedCandidateRevision: mutation.candidateRevision,
      confirmReplacement: false } } });
}

export function validSetupSkillOperation(value: unknown): value is SetupSkillOperation {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SetupSkillOperation>, mutation = record.mutation;
  const label = (name: unknown) => typeof name === "string" && name.trim() !== "" && name.length <= 256 && !/[\\/\u0000-\u001f\u007f]/u.test(name);
  return typeof record.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(record.operationId)
    && label(record.backendId) && label(record.name) && typeof record.enabled === "boolean" && Boolean(mutation && label(mutation.resourceId)
      && (mutation.kind === "toggle" && typeof mutation.revision === "string" && /^[1-9]\d{0,19}$/u.test(mutation.revision)
        && mutation.enabled === record.enabled || mutation.kind === "install" && label(mutation.planId)
        && typeof mutation.candidateRevision === "string" && /^sha256:[a-f0-9]{64}$/u.test(mutation.candidateRevision)));
}

export function createSetupSkillOperations(options: {
  connectionId: string; current(): void; pending(): Promise<readonly SetupSkillOperation[]>;
  claim(original: SetupSkillOperation): Promise<void>; finish(original: SetupSkillOperation): Promise<void>;
  read(id: string, signal: AbortSignal): Promise<Operation | undefined>;
  submit(original: SetupSkillOperation, signal: AbortSignal): Promise<Operation>;
}): SetupSkillOperations {
  const current = (signal: AbortSignal) => { signal.throwIfAborted(); options.current(); };
  async function settle(original: SetupSkillOperation, op: Operation | undefined) {
    if (!op || op.operationId !== original.operationId || op.connectionId !== options.connectionId || !op.mutation
      || !equals(OperationMutationSchema, op.mutation, setupSkillMutation(original.mutation))) throw new Error("The Skill receipt does not match the reviewed operation.");
    const operationId = op.operationId;
    if ([OperationState.CONFLICT, OperationState.CANCELLED, OperationState.FAILED].includes(op.state)) {
      await options.finish(original); return { state: "failed" as const, operationId };
    }
    if (op.state !== OperationState.SUCCEEDED) return { state: "pending" as const, operationId };
    const result = op.result?.payload, skill = result?.case === "skill" ? result.value.skill : undefined;
    if (!skill || skill.skillId !== original.mutation.resourceId || skill.backendId !== original.backendId || skill.scope !== ResourceScope.GLOBAL
      || skill.targetId || !skill.entityVersion?.revision || original.mutation.kind === "toggle" && skill.enabled !== original.enabled) {
      throw new Error("The node did not confirm the original global Skill.");
    }
    await options.finish(original);
    return { state: skill.enabled === original.enabled ? "configured" as const : "installed" as const, operationId,
      resourceRevision: skill.entityVersion.revision.value };
  }
  async function read(original: SetupSkillOperation, signal: AbortSignal) {
    try { const receipt = await options.read(original.operationId, signal); current(signal); return await settle(original, receipt); }
    catch (error) {
      current(signal);
      if (ConnectError.from(error).code === Code.NotFound) return { state: "missing" as const, operationId: original.operationId };
      throw error;
    }
  }
  async function send(original: SetupSkillOperation, signal: AbortSignal) {
    let op: Operation;
    try { op = await options.submit(original, signal); } catch { current(signal); return read(original, signal); }
    current(signal); return settle(original, op);
  }
  async function savedRecord(original: SetupSkillOperation, signal: AbortSignal) {
    current(signal);
    const saved = (await options.pending()).find(row => row.operationId === original.operationId);
    if (!saved) throw new Error("The original Skill operation is no longer pending.");
    current(signal); return saved;
  }
  return {
    async pending() { options.current(); const rows = await options.pending(); options.current(); return rows; },
    async check(original, signal) {
      return read(await savedRecord(original, signal), signal);
    },
    async retry(original, signal) {
      const saved = await savedRecord(original, signal), receipt = await read(saved, signal);
      current(signal); return receipt.state === "missing" ? send(saved, signal) : receipt;
    },
    async submit(original, signal) {
      current(signal); await options.claim(original);
      try { current(signal); } catch (error) { await options.finish(original); throw error; }
      return send(original, signal);
    }
  };
}

type Market = Pick<OperationApi, "listSkillMarketCatalog" | "createSkillMarketInstallPlan" | "getSkillMarketInstallPlan" | "closeSkillMarketInstallPlan">;
type Status = "same" | "toggle" | "install" | "manual" | "unavailable" | "ambiguous";
export interface SetupSkillItem {
  readonly key: string; readonly source: SkillDescriptorView; readonly status: Status;
  readonly target?: SkillDescriptorView; readonly entry?: SkillMarketEntryView;
}
export interface SetupSkillReview {
  readonly item: SetupSkillItem;
  readonly installPlan?: SkillMarketInstallPlanView;
  apply(signal: AbortSignal): Promise<readonly SetupSkillReceipt[]>;
  close(): void;
}
export interface SetupSkillsPreview {
  readonly items: readonly SetupSkillItem[];
  readonly unavailable: boolean;
  review(key: string, signal: AbortSignal): Promise<SetupSkillReview>;
}

async function receivingCatalog(market: Market, signal: AbortSignal) {
  let token: string | undefined, revision: bigint | undefined, total: number | undefined;
  const entries: SkillMarketEntryView[] = [], seen = new Set<string>();
  do {
    const page = await market.listSkillMarketCatalog({ expectedRevision: revision, pageToken: token, pageSize: 100, signal });
    revision ??= page.revision; total ??= page.totalSize; entries.push(...page.entries);
    if (revision !== page.revision || total !== page.totalSize || entries.length > total) throw new Error("The receiving Skill catalog changed. Preview it again.");
    token = page.nextPageToken;
    if (token && (seen.has(token) || !page.entries.length)) throw new Error("The receiving Skill catalog returned an incomplete page.");
    if (token) seen.add(token);
  } while (token);
  if (entries.length !== total) throw new Error("The receiving Skill catalog is incomplete.");
  return entries;
}

const skillKey = (skill: SkillDescriptorView) => JSON.stringify([skill.backendId, skill.name]);
function bySkillKey(skills: readonly SkillDescriptorView[]) {
  const grouped = new Map<string, SkillDescriptorView[]>();
  for (const skill of skills) {
    const key = skillKey(skill), list = grouped.get(key);
    if (list) list.push(skill); else grouped.set(key, [skill]);
  }
  return grouped;
}
const sourceMatches = (a: SkillDescriptorView, b: SkillDescriptorView) => a.id === b.id && a.revision === b.revision && a.enabled === b.enabled
  && JSON.stringify(a.setupMarketOrigin) === JSON.stringify(b.setupMarketOrigin);

export async function createSetupSkillsPreview(options: {
  source: readonly SkillDescriptorView[] | undefined; destination: readonly SkillDescriptorView[] | undefined;
  activeBackends: ReadonlySet<string>; market: Market; operations: SetupSkillOperations;
  readSource(signal: AbortSignal): Promise<readonly SkillDescriptorView[] | undefined>;
  readDestination(signal: AbortSignal): Promise<readonly SkillDescriptorView[] | undefined>;
  assertCurrent(): void;
}, signal: AbortSignal): Promise<SetupSkillsPreview> {
  const { source, destination, market } = options, expiresAt = Date.now() + 30 * 60_000;
  function current(signal: AbortSignal) {
    options.assertCurrent(); signal.throwIfAborted();
    if (Date.now() >= expiresAt) throw new Error("The Skill preview expired. Preview the source again.");
  }
  current(signal);
  const sources = bySkillKey(source ?? []), targets = bySkillKey(destination ?? []);
  const needsMarket = destination && [...sources].some(([key, rows]) => rows.length === 1 && !targets.has(key)
    && rows[0]!.setupMarketOrigin && options.activeBackends.has(rows[0]!.backendId));
  let catalog: SkillMarketEntryView[] = [];
  if (needsMarket) {
    try { catalog = await receivingCatalog(market, signal); }
    catch (error) { if (![Code.Unimplemented, Code.FailedPrecondition].includes(ConnectError.from(error).code)) throw error; }
  }
  current(signal);
  const items = [...sources].map(([key, rows]): SetupSkillItem => {
    const skill = rows[0]!, local = targets.get(key) ?? [], base = { key, source: skill };
    if (rows.length !== 1 || local.length > 1) return { ...base, status: "ambiguous" };
    if (!destination) return { ...base, status: "unavailable" };
    const target = local[0];
    if (target) return { ...base, target, status: target.enabled === skill.enabled ? "same" : target.canToggle ? "toggle" : "unavailable" };
    const origin = skill.setupMarketOrigin;
    if (!origin) return { ...base, status: "manual" };
    const matches = catalog.filter(entry => entry.sourceState === "ready" && entry.slug === origin.slug && entry.sourceName === origin.sourceName);
    if (matches.length > 1) return { ...base, status: "ambiguous" };
    const entry = matches[0];
    return { ...base, entry, status: entry && options.activeBackends.has(skill.backendId) ? "install" : "unavailable" };
  });
  const sameKey = (items: readonly SkillDescriptorView[] | undefined, key: string) => {
    if (!items) throw new Error("This node cannot list standalone global Skills for setup.");
    return items.filter(skill => skillKey(skill) === key);
  };
  async function readItem(item: SetupSkillItem, signal: AbortSignal) {
    current(signal);
    const [remote, local] = await Promise.all([options.readSource(signal), options.readDestination(signal)]);
    current(signal);
    const src = sameKey(remote, item.key), target = sameKey(local, item.key);
    if (src.length !== 1 || !sourceMatches(src[0]!, item.source) || target.length > 1) throw new Error("The Skill changed. Preview it again.");
    return target[0];
  }
  return { items, unavailable: !source || !destination, async review(key, signal) {
    const item = items.find(row => row.key === key);
    if (!item || (item.status !== "toggle" && item.status !== "install")) throw new Error("Choose an applicable global Skill.");
    const existing = await readItem(item, signal);
    if (existing?.id !== item.target?.id || existing?.revision !== item.target?.revision) throw new Error("The destination Skill changed. Preview it again.");
    let plan: SkillMarketInstallPlanView | undefined;
    if (item.entry) {
      plan = await market.createSkillMarketInstallPlan(item.entry.identity, { backendId: item.source.backendId, scope: "global" }, signal);
      try {
        current(signal);
        const origin = item.source.setupMarketOrigin!;
        if (plan.entry.identity.sourceId !== item.entry.identity.sourceId || plan.entry.identity.entryId !== item.entry.identity.entryId
          || plan.entry.identity.contentRevision !== item.entry.identity.contentRevision || plan.entry.slug !== origin.slug
          || plan.entry.sourceName !== origin.sourceName || plan.target.backendId !== item.source.backendId || plan.target.scope !== "global"
          || plan.target.targetId || plan.preview.action !== "install" || plan.preview.currentResource || plan.preview.unregisteredDestination || plan.requiresConfirmation) {
          throw new Error("This installation requires a separate review in the receiving Skill market.");
        }
        if (origin.installedVersion === plan.preview.availableVersion && origin.installedContentRevision !== plan.preview.candidateRevision) {
          throw new Error("The receiving market has different content for the same Skill version.");
        }
      } catch (error) { await market.closeSkillMarketInstallPlan(plan.id).catch(() => undefined); throw error; }
    }
    let closed = false, consumed = false;
    const close = () => { if (!closed && plan) void market.closeSkillMarketInstallPlan(plan.id).catch(() => undefined); closed = true; };
    const check = (signal: AbortSignal) => {
      current(signal);
      if (closed || plan && Date.now() >= plan.expiresAt) throw new Error("The reviewed Skill plan expired. Preview it again.");
    };
    function submit(mutation: SetupSkillOperation["mutation"], signal: AbortSignal) {
      check(signal);
      return options.operations.submit({ operationId: randomUuid(), backendId: item!.source.backendId,
        name: item!.source.name, enabled: item!.source.enabled, mutation }, signal);
    }
    return { item, installPlan: plan, close, async apply(signal) {
      check(signal); if (consumed) throw new Error("This Skill review was already used."); consumed = true;
      try {
        let target = await readItem(item, signal);
        if (target?.id !== existing?.id || target?.revision !== existing?.revision) throw new Error("The destination Skill changed. Preview it again.");
        const receipts: SetupSkillReceipt[] = [];
        if (plan) {
          const reviewed = await market.getSkillMarketInstallPlan(plan.id, signal); check(signal);
          if (reviewed.id !== plan.id || reviewed.preview.candidateRevision !== plan.preview.candidateRevision
            || reviewed.preview.resourceId !== plan.preview.resourceId || reviewed.requiresConfirmation || reviewed.preview.action !== "install") {
            throw new Error("The receiving market plan changed. Preview it again.");
          }
          const installed = await submit({ kind: "install", planId: plan.id, candidateRevision: plan.preview.candidateRevision,
            resourceId: plan.preview.resourceId }, signal);
          receipts.push(installed);
          if (installed.state !== "installed") return receipts;
          target = await readItem(item, signal);
          if (!target || target.id !== plan.preview.resourceId || target.revision !== installed.resourceRevision) return receipts;
        }
        if (target?.canToggle && target.enabled !== item.source.enabled) receipts.push(await submit({
          kind: "toggle", resourceId: target.id, revision: String(target.revision), enabled: item.source.enabled }, signal));
        return receipts;
      } finally { close(); }
    } };
  } };
}

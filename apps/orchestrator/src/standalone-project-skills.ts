import { ResourceKind, ResourceScope, type OperationMutationSchema, type OperationResult, type SessionResource } from "@joko/contracts";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { PiResourceManager } from "./resource-manager.js";

type Submit = (mutation: MessageInitShape<typeof OperationMutationSchema>) => Promise<OperationResult["payload"] | undefined>;

/** The private CLI owner opted into project Skills and trusted this exact Target. */
export async function approveStandaloneProjectSkills(resources: PiResourceManager | undefined, targetId: string, submit: Submit, roots?: readonly string[]) {
  if (!resources) throw new Error("The project Skill authority is unavailable.");
  const discovered = await resources.discoverProjectResources({ backendId: "pi", targetId, kinds: ["skill"], ...(roots !== undefined && { skillRoots: roots }) });
  const approved: { resourceId: string; name: string; discoveredRevision: string }[] = [];
  for (const candidate of discovered) {
    const revision = candidate.discoveredRevision;
    if (candidate.backendId !== "pi" || candidate.targetId !== targetId || candidate.scope !== "project" || candidate.kind !== "skill"
      || !revision || candidate.sourceKind !== "local") throw new Error("The project Skill discovery changed ownership.");
    const result = await submit({ payload: { case: "approveResource", value: { resourceId: candidate.id, discoveredRevision: revision } } });
    if (result?.case !== "resource" || result.value.resourceId !== candidate.id || result.value.discoveredRevision !== revision
      || !result.value.entityVersion?.revision) throw new Error("The project Skill approval was not confirmed.");
    const enabled = await submit({ payload: { case: "setSkillEnabled", value: { skillId: candidate.id,
      expectedResourceRevision: result.value.entityVersion.revision, enabled: true } } });
    const skill = enabled?.case === "skill" ? enabled.value.skill : undefined;
    if (!skill?.enabled || skill.skillId !== candidate.id || skill.targetId !== targetId || skill.backendId !== "pi"
      || skill.scope !== ResourceScope.PROJECT || skill.approvedRevision !== revision) {
      throw new Error("The approved project Skill revision was not enabled.");
    }
    approved.push({ resourceId: candidate.id, name: skill.name, discoveredRevision: revision });
  }
  return approved;
}

export function standaloneProjectSkillReceipt(approved: Awaited<ReturnType<typeof approveStandaloneProjectSkills>>, catalog: readonly SessionResource[],
  sessionId: string, generation: bigint) {
  const loaded = new Map(catalog.map(resource => [resource.resourceId, resource]));
  for (const skill of approved) {
    const resource = loaded.get(skill.resourceId);
    if (resource?.kind !== ResourceKind.SKILL || resource.sessionId !== sessionId || resource.runtimeGeneration !== generation
      || resource.discoveredRevision !== skill.discoveredRevision) throw new Error("The native Pi Session did not load the approved project Skill revision.");
  }
  return { runtimeGeneration: generation.toString(), skills: approved };
}

import { create, equals } from "@bufbuild/protobuf";
import { ComposerDraftRouteReferenceSchema, PairedComposerDraftSchema, type PairedComposerDraft } from "@joko/contracts";

import { waitFor, type OrchestratorE2eFixture, type PairedClient } from "./fixture.js";

export const firstNativePairedDraft = "First paired revision";
export const secondNativePairedDraft = "Second paired revision";
export const pairedTaskLinkLabel = "Original draft task";
export const pairedProjectLinkLabel = "Original draft project";
export const nativePairedRouteEdit = "Verified native draft";

export function nativeMobileDraftFixture(fixture: OrchestratorE2eFixture, manager: Pick<PairedClient, "clients">, sessionId: string) {
  const { store } = fixture.application;
  const { binding, targetId } = store.getSession(sessionId).descriptor;
  const scope = { sessionId, generation: BigInt(binding.generation), supportsRouteReferences: true };
  const rpc = manager.clients.composerDraft;
  const read = async () => (await rpc.getComposerDraft({ ...scope, includeDraft: true })).state;
  const runsAtStart = store.listRuns({ sessionId }).map(run => run.descriptor.id);
  const assertRunsUnchanged = () => {
    if (JSON.stringify(store.listRuns({ sessionId }).map(run => run.descriptor.id)) !== JSON.stringify(runsAtStart)) {
      throw new Error("Draft synchronization changed the original task's Run history.");
    }
  };
  const write = async (expectedRevision: bigint, draft?: PairedComposerDraft): Promise<bigint> => {
    const { state } = await rpc.writeComposerDraft({ ...scope, expectedRevision,
      change: draft === undefined ? { case: "clear", value: true } : { case: "save", value: draft } });
    if (state?.revision !== expectedRevision + 1n || (state.digest === "") !== (draft === undefined)) {
      throw new Error("The original task did not commit the next paired draft revision.");
    }
    assertRunsUnchanged();
    return state.revision;
  };
  const waitForMobileDraft = async (after: bigint, matchDraft: (draft: PairedComposerDraft) => boolean): Promise<bigint> => {
    const mobile = store.listDevices().filter(device => device.kind === "mobile" && device.state === "active");
    if (mobile.length !== 1) throw new Error("The draft fixture requires its single paired native editor.");
    const state = await waitFor(read, value => value !== undefined && value.revision > after && value.writerDeviceId === mobile[0]!.id
      && value.draft !== undefined && matchDraft(value.draft), "the original native editor's exact paired draft", 15_000);
    assertRunsUnchanged();
    return state!.revision;
  };
  const routeReferences = (draft: PairedComposerDraft) => draft.spans.flatMap(span => span.value.case === "routeReference" ? [span.value.value] : []);
  return {
    async waitForEmpty(): Promise<bigint> {
      const state = await waitFor(read, value => value !== undefined && value.draft === undefined,
        "the original task's empty paired draft");
      return state!.revision;
    },
    async write(expectedRevision: bigint, text?: string): Promise<bigint> {
      return write(expectedRevision, text === undefined ? undefined : create(PairedComposerDraftSchema, {
        spans: [{ value: { case: "text", value: text } }]
      }));
    },
    async assertTextAtRevision(revision: bigint, text: string) {
      const state = await read();
      const expected = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }] });
      if (state?.revision !== revision || !state.draft || !equals(PairedComposerDraftSchema, state.draft, expected)) {
        throw new Error(`The original paired draft changed during restart (expected revision ${revision}, received ${state?.revision}).`);
      }
      assertRunsUnchanged();
    },
    async writeRoutes(expectedRevision: bigint, directory: string) {
      const { target } = await manager.clients.target.getTarget({ targetId });
      if (!target?.workspaceId) throw new Error("The draft fixture requires the original task workspace.");
      const taskHref = `#/tasks/${encodeURIComponent(sessionId)}`;
      const projectHref = `#/projects/${encodeURIComponent(targetId)}`;
      const draft = create(PairedComposerDraftSchema, { spans: [
        { value: { case: "routeReference", value: {
          kind: "session", targetId: sessionId, href: taskHref, display: pairedTaskLinkLabel,
          serialized: `[${pairedTaskLinkLabel}](${taskHref})`
        } } },
        { value: { case: "text", value: " / " } },
        { value: { case: "routeReference", value: {
          kind: "project", targetId, href: projectHref, display: pairedProjectLinkLabel,
          serialized: `[${pairedProjectLinkLabel}](${projectHref})`
        } } },
        { value: { case: "text", value: " / " } },
        { value: { case: "routeReference", value: { kind: "path", targetId: target.workspaceId, relativePath: directory, directory: true } } },
        { value: { case: "text", value: " Draft notes" } }
      ] });
      return { draft, revision: await write(expectedRevision, draft) };
    },
    async waitForMobileText(text: string, after = 0n): Promise<bigint> {
      return waitForMobileDraft(after, draft => draft.spans.length === 1 && draft.files.length === 0
        && draft.spans[0]?.value.case === "text" && draft.spans[0].value.value === text);
    },
    async waitForMobileRouteEdit(original: PairedComposerDraft, after: bigint): Promise<bigint> {
      const references = routeReferences(original);
      return waitForMobileDraft(after, draft => {
        const received = routeReferences(draft);
        return received.length === references.length
          && received.every((reference, index) => equals(ComposerDraftRouteReferenceSchema, reference, references[index]!))
          && draft.spans.some(span => span.value.case === "text" && span.value.value.includes(nativePairedRouteEdit));
      });
    }
  };
}

import { create } from "@bufbuild/protobuf";
import { PairedComposerDraftSchema, type ComposerDraftState } from "@joko/contracts";

import { waitFor, type OrchestratorE2eFixture, type PairedClient } from "./fixture.js";

export const firstNativePairedDraft = "First paired revision";
export const secondNativePairedDraft = "Second paired revision";

export function nativeMobileDraftFixture(fixture: OrchestratorE2eFixture, manager: Pick<PairedClient, "clients">, sessionId: string) {
  const { store } = fixture.application;
  const scope = { sessionId, generation: BigInt(store.getSession(sessionId).descriptor.binding.generation) };
  const rpc = manager.clients.composerDraft;
  const read = async () => (await rpc.getComposerDraft({ ...scope, includeDraft: true })).state;
  const runsAtStart = store.listRuns({ sessionId }).map(run => run.descriptor.id);
  const assertRunsUnchanged = () => {
    if (JSON.stringify(store.listRuns({ sessionId }).map(run => run.descriptor.id)) !== JSON.stringify(runsAtStart)) {
      throw new Error("Draft synchronization changed the original task's Run history.");
    }
  };
  return {
    async waitForEmpty(): Promise<bigint> {
      const state = await waitFor(read, value => value !== undefined && value.draft === undefined,
        "the original task's empty paired draft");
      return state!.revision;
    },
    async write(expectedRevision: bigint, text?: string): Promise<bigint> {
      const { state } = await rpc.writeComposerDraft({ ...scope, expectedRevision,
        change: text === undefined ? { case: "clear", value: true } : { case: "save", value: create(PairedComposerDraftSchema, {
          spans: [{ value: { case: "text", value: text } }]
        }) } });
      if (state?.revision !== expectedRevision + 1n || (state.digest === "") !== (text === undefined)) {
        throw new Error("The original task did not commit the next paired draft revision.");
      }
      assertRunsUnchanged();
      return state.revision;
    },
    async waitForMobileText(text: string, after = 0n): Promise<bigint> {
      const mobile = store.listDevices().filter(device => device.kind === "mobile" && device.state === "active");
      if (mobile.length !== 1) throw new Error("The draft fixture requires its single paired native editor.");
      const matches = (state: ComposerDraftState | undefined) => state !== undefined && state.revision > after
        && state.writerDeviceId === mobile[0]!.id && state.draft?.spans.length === 1 && state.draft.files.length === 0
        && state.draft.spans[0]?.value.case === "text" && state.draft.spans[0].value.value === text;
      const state = await waitFor(read, matches, "the original native editor's exact paired draft", 15_000);
      assertRunsUnchanged();
      return state!.revision;
    }
  };
}

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { ConnectionManager } from "./connection-manager.js";
import type { HelpAssistant, HelpMessageValue } from "./help-assistant.js";
import { HelpFeedbackCapacityError, type HelpFeedbackStore } from "./help-feedback-store.js";
import type { ProductFeedbackManager } from "./product-feedback.js";

export function createHelpConnectService(help: HelpAssistant | undefined, feedback: HelpFeedbackStore | undefined,
  connections: ConnectionManager, productFeedback?: ProductFeedbackManager): ServiceImpl<typeof contract.HelpService> {
  const authority = (context: HandlerContext) => {
    const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    const revoked = new AbortController();
    const stop = connections.onRevoked(connection.id, () => revoked.abort());
    const signal = AbortSignal.any([context.signal, revoked.signal]);
    const assertCurrent = () => { signal.throwIfAborted(); connections.fence(connection); };
    return { connection, signal, assertCurrent, stop };
  };
  return {
    askHelp: async (request, context) => {
      const auth = authority(context);
      try {
        if (help === undefined) throw new ConnectError("Product help is unavailable.", Code.Unavailable);
        const messages: HelpMessageValue[] = request.messages.map(message => {
          if (message.role !== contract.HelpRole.USER && message.role !== contract.HelpRole.ASSISTANT) throw new ConnectError("Invalid help message role.", Code.InvalidArgument);
          return { role: message.role === contract.HelpRole.USER ? "user" : "assistant", content: message.content };
        });
        const answer = await help.ask(messages, request.locale, auth.signal, auth.assertCurrent);
        auth.assertCurrent();
        return create(contract.AskHelpResponseSchema, { result: answer === undefined
          ? { case: "noAnswer", value: {} }
          : { case: "answer", value: { text: answer.text, settingsSection: answer.settingsSection } } });
      } catch (error) {
        if (error instanceof RangeError) throw new ConnectError("Help history is invalid.", Code.InvalidArgument);
        if (auth.signal.aborted) throw new ConnectError("Help request was cancelled.", Code.Canceled);
        throw error;
      } finally { auth.stop(); }
    },
    createHelpFeedbackDraft: async (request, context) => {
      const auth = authority(context);
      try {
        auth.assertCurrent();
        if (feedback === undefined) throw new ConnectError("Local help feedback is unavailable.", Code.Unavailable);
        const draftId = await feedback.create(auth.connection.deviceId, { requestId: request.requestId, question: request.question,
          answer: request.answer, title: request.title, body: request.body, locale: request.locale }, auth.assertCurrent);
        auth.assertCurrent();
        return create(contract.CreateHelpFeedbackDraftResponseSchema, { draftId });
      } catch (error) {
        if (error instanceof HelpFeedbackCapacityError) throw new ConnectError(error.message, Code.ResourceExhausted);
        if (error instanceof RangeError) throw new ConnectError("Help feedback input is invalid.", Code.InvalidArgument);
        if (error instanceof ConnectError) throw error;
        if (auth.signal.aborted) throw new ConnectError("Help feedback request was cancelled.", Code.Canceled);
        throw new ConnectError("Local help feedback could not be saved. Retry the same draft.", Code.Unavailable);
      } finally { auth.stop(); }
    },
    manageProductFeedback: async (request, context) => {
      const auth = authority(context);
      const proof = context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? undefined;
      const assertCurrent = () => { auth.assertCurrent(); connections.authenticateDesktopHost(auth.connection, proof); };
      try {
        assertCurrent();
        if (!productFeedback) throw new ConnectError("Product feedback is unavailable.", Code.Unavailable);
        if (!/^[a-z0-9._:-]{1,128}$/iu.test(request.windowId)) throw new ConnectError("The feedback window identity is invalid.", Code.InvalidArgument);
        const owner = { connection: auth.connection, windowId: request.windowId, signal: auth.signal, assertCurrent };
        const Action = contract.ProductFeedbackAction;
        switch (request.action) {
          case Action.REVIEW: return { draft: await productFeedback.review(owner, request.draftId, request.title, request.body, request.includeDiagnostics, request.sourceSessionId || undefined) };
          case Action.SUBMIT:
            if (request.title || request.body || request.includeDiagnostics || request.sourceSessionId) throw new ConnectError("Submit the saved feedback review.", Code.InvalidArgument);
            return { draft: await productFeedback.submit(owner, request.draftId, request.reviewDigest) };
          case Action.LIST: return await productFeedback.list(owner, request.draftId || undefined);
          default: throw new ConnectError("The product feedback action is invalid.", Code.InvalidArgument);
        }
      } finally { auth.stop(); }
    }
  };
}

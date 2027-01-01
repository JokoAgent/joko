import { randomUUID } from "node:crypto";

interface TimelineFixture {
  readonly sessionId: string;
  readonly generation: string;
  readonly runId: string;
  readonly codeText: string;
  readonly tableText: string;
  readonly mathSource: string;
}

export interface TimelineCopyAction {
  readonly blockSelector: string;
  readonly buttonSelector: string;
  readonly assertClipboardOwner: () => void;
}

export async function verifyPackagedSmokeTimeline(
  fixture: TimelineFixture,
  assertDocumentOwner: () => void,
  evaluate: (script: string) => Promise<unknown>,
  poll: () => Promise<void>,
  action?: TimelineCopyAction
): Promise<void> {
  const attempt = randomUUID();
  let observation = 0;
  const deadline = Date.now() + 20_000;
  let lastObservation = "unavailable";
  while (Date.now() < deadline) {
    assertDocumentOwner();
    action?.assertClipboardOwner();
    const result = await evaluate(timelineScript(fixture, attempt, ++observation, action));
    assertDocumentOwner();
    lastObservation = JSON.stringify(result);
    if (typeof result === "object" && result !== null && "clicked" in result) {
      // Only a positively identified pre-dispatch observation is safe to poll.
      // A lost response, a retired button, or an unconfirmed write is terminal.
      if (result.clicked === false && "ready" in result && result.ready === false) {
        await poll();
        continue;
      }
      if ("ready" in result && result.ready === true) {
        if (!action && result.clicked === false) return;
        if (action && result.clicked === true && "outcome" in result && result.outcome === "copied") return;
      }
    }
    throw new Error(`Packaged smoke could not verify ${action?.blockSelector ?? "the original turn"} (${lastObservation}).`);
  }
  throw new Error(`Packaged smoke Timeline clipboard blocks did not settle (${lastObservation}).`);
}

// Evaluate the entire original turn and dispatch in one renderer task. Between
// two executeJavaScript calls the virtualized timeline can unmount all blocks.
function timelineScript(fixture: TimelineFixture, attempt: string, observation: number, action?: TimelineCopyAction): string {
  const target = action ? { block: action.blockSelector, button: action.buttonSelector, attempt, observation } : null;
  return String.raw`(() => {
    const expected = ${JSON.stringify(fixture)};
    const target = ${JSON.stringify(target)};
    const assistant = [...document.querySelectorAll('.message-assistant')].filter(node =>
      node.querySelector('.timeline-code-block, .timeline-mermaid, .timeline-copy-block--table, .timeline-copy-block--math'));
    const blocks = selector => document.querySelectorAll('.message-assistant__body ' + selector);
    const code = blocks('.timeline-code-block');
    const mermaid = blocks('.timeline-mermaid');
    const tables = blocks('.timeline-copy-block--table');
    const math = blocks('.timeline-copy-block--math');
    const table = tables.length === 1 ? tables[0].querySelector('table') : null;
    // The service may already have completed while this renderer is still
    // presenting a provisional row. Only the original idle pane can write.
    const message = assistant[0];
    const pane = message?.closest('.session-pane');
    const editors = pane?.querySelectorAll('.composer');
    const eventId = message?.dataset.selectionQuoteSourceEventId;
    const ownerReady = () => pane?.dataset.inputSessionId === expected.sessionId &&
      pane.dataset.inputSessionGeneration === expected.generation && pane.dataset.inputSessionState === 'idle' &&
      message.dataset.messageRunId === expected.runId && Boolean(eventId) &&
      message.dataset.selectionQuoteSourceEventId === eventId &&
      editors?.length === 1 && editors[0].getAttribute('aria-busy') === 'false';
    const state = {
      clicked: false, ownerReady: ownerReady(), taskState: pane?.dataset.inputSessionState,
      originalRun: message?.dataset.messageRunId === expected.runId, editorBusy: editors?.[0]?.getAttribute('aria-busy'), focused: document.hasFocus(), visible: document.visibilityState === 'visible',
      assistantCount: assistant.length, codeCount: code.length, mermaidCount: mermaid.length,
      tableCount: tables.length, mathCount: math.length,
      codeText: code.length === 1 ? code[0].querySelector('code')?.textContent ?? '' : '',
      mermaidReady: mermaid.length === 1 && Boolean(mermaid[0].querySelector('.timeline-mermaid__diagram svg')),
      tableText: table ? [...table.querySelectorAll('tr')].map(row =>
        [...row.querySelectorAll('th, td')].map(cell => cell.textContent?.trim() ?? '').join('\t')).join('\n') : '',
      mathSource: math.length === 1 ? math[0].querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? '' : '',
      streaming: Boolean(assistant[0]?.querySelector('.streaming-cursor'))
    };
    const ready = state.ownerReady && state.focused && state.visible && state.assistantCount === 1 &&
      [...code, ...mermaid, ...tables, ...math].every(block => message.contains(block)) && state.codeCount === 1 &&
      state.mermaidCount === 1 && state.tableCount === 1 && state.mathCount === 1 && !state.streaming &&
      state.codeText === expected.codeText && state.mermaidReady &&
      state.tableText === expected.tableText && state.mathSource === expected.mathSource;
    if (!ready || !target) return { ...state, ready };
    const block = new Map([
      ['.timeline-code-block', code[0]], ['.timeline-mermaid', mermaid[0]],
      ['.timeline-copy-block--table', tables[0]], ['.timeline-copy-block--math', math[0]]
    ]).get(target.block);
    if (!block) return { ...state, ready, missingTarget: target.block };
    const buttons = block.querySelectorAll(target.button);
    const button = buttons[0];
    if (buttons.length !== 1 || !(button instanceof HTMLButtonElement)) return { ...state, ready, buttons: buttons.length };
    const label = button.getAttribute('aria-label');
    const control = { disabled: button.disabled, busy: button.getAttribute('aria-busy'), ariaDisabled: button.getAttribute('aria-disabled') };
    if (!label || button.disabled || control.busy === 'true' || control.ariaDisabled === 'true') return { ...state, ready, ...control };
    // The first complete frame after foregrounding can still be replaced by
    // virtualization. Require the same control and block on consecutive
    // owner-checked polls. This marker is private to the smoke renderer.
    const marker = Symbol.for('joko.packagedSmoke.timelineCopy');
    const prior = button[marker];
    if (prior?.attempt !== target.attempt || prior.observation !== target.observation - 1 ||
        prior.block !== block || prior.label !== label || prior.eventId !== eventId) {
      button[marker] = { attempt: target.attempt, observation: target.observation, block, label, eventId };
      return { ...state, ...control, ready: false };
    }
    delete button[marker];
    // Let the renderer finish its write before opening the Windows clipboard.
    return new Promise(resolve => {
      const finish = outcome => {
        observer.disconnect();
        clearTimeout(timer);
        resolve({ ...state, ready, ...control, clicked: true, outcome });
      };
      const observer = new MutationObserver(() => {
        if (!button.isConnected || !block.contains(button) || !message.contains(block) || !ownerReady()) return finish('retired');
        if (block.querySelector('[role="alert"]')) return finish('failed');
        const feedback = button.getAttribute('aria-label');
        if (feedback && feedback !== label && button.getAttribute('aria-busy') === 'false') finish('copied');
      });
      const timer = setTimeout(() => finish('timeout'), 20000);
      observer.observe(document.body, { childList: true, subtree: true, attributeFilter: [
        'aria-busy', 'aria-label', 'role', 'data-input-session-id', 'data-input-session-generation',
        'data-input-session-state', 'data-message-run-id', 'data-selection-quote-source-event-id'
      ] });
      button.click();
    });
  })()`;
}

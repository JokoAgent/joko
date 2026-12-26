import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import { ProjectionPulse } from "./projection-pulse.js";

export async function* watchVoiceDictionaryProjection<T>(options: {
  readonly context: HandlerContext;
  readonly authenticate: (context: HandlerContext) => { readonly connectionId: string };
  readonly onRevoked?: (connectionId: string, listener: () => void) => () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly subscribe: (listener: () => void) => () => void;
  readonly read: () => T;
}): AsyncGenerator<{ readonly sequence: bigint; readonly value: T }> {
  const owner = options.authenticate(options.context);
  const signal = options.shutdownSignal === undefined ? options.context.signal : AbortSignal.any([options.context.signal, options.shutdownSignal]);
  const pulse = new ProjectionPulse(signal);
  let unsubscribe = (): void => undefined;
  let stopRevocation = (): void => undefined;
  try {
    unsubscribe = options.subscribe(() => pulse.notify());
    stopRevocation = options.onRevoked?.(owner.connectionId, () => pulse.close()) ?? (() => undefined);
    let sequence = 1n;
    if (signal.aborted) return;
    options.authenticate(options.context);
    yield { sequence, value: options.read() };
    while (await pulse.next()) {
      if (signal.aborted) return;
      options.authenticate(options.context);
      sequence += 1n;
      yield { sequence, value: options.read() };
    }
  } catch (error) {
    if (error instanceof ConnectError) throw error;
    throw new ConnectError("The voice dictionary projection is unavailable.", Code.Unavailable);
  } finally {
    unsubscribe(); stopRevocation(); pulse.close();
  }
}

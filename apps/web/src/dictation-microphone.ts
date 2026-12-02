interface WindowMicrophone {
  claims: number;
  listeners: Set<(inUse: boolean) => void>;
}

const windows = new WeakMap<Window, WindowMicrophone>();

function microphone(owner: Window): WindowMicrophone {
  const state = windows.get(owner) ?? { claims: 0, listeners: new Set<(inUse: boolean) => void>() };
  windows.set(owner, state);
  return state;
}

export function claimDictationMicrophone(owner: Window): () => void {
  const state = microphone(owner);
  if (++state.claims === 1) state.listeners.forEach(listener => listener(true));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--state.claims === 0) state.listeners.forEach(listener => listener(false));
  };
}

export function observeDictationMicrophone(owner: Window, listener: (inUse: boolean) => void): () => void {
  const state = microphone(owner);
  state.listeners.add(listener);
  if (state.claims > 0) listener(true);
  return () => { state.listeners.delete(listener); };
}

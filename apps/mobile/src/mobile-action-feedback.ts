import { requireOptionalNativeModule } from "expo-modules-core";

type TaskFeedback = "selection" | "read" | "commit";
interface NativeFeedback {
  play(kind: TaskFeedback): Promise<boolean>;
}

/** Owned by the list, since a confirmed archive may already have removed the row. */
export function taskActionFeedback(kind: TaskFeedback, isCurrent: () => boolean) {
  let started = Date.now();
  let settled = false;
  const confirm = () => {
    if (settled) return;
    settled = true;
    const age = Date.now() - started;
    if (age < 0 || age > 4_000 || !isCurrent()) return;
    try {
      const native = requireOptionalNativeModule<NativeFeedback>("JokoHaptics");
      void native?.play(kind).catch(() => undefined);
    } catch {
      // Device feedback is optional and cannot change a confirmed task result.
    }
  };
  return {
    confirm,
    approved: () => { started = Date.now(); },
    afterSave: (saved: boolean) => {
      if (saved) confirm();
      return saved;
    }
  };
}

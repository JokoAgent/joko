/** Tool vocabulary and relative order only. Selectable levels come from the bound model. */
export const MODEL_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export const MODEL_EFFORT_ORDER: readonly string[] = ["off", ...MODEL_REASONING_EFFORTS];

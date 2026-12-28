/** Preserve the original pixels of bounded scrolling captures. */
export const REGION_SCROLL_MAX_EDGE = 32_768;
export const REGION_IMAGE_MAX_PIXELS = 36_000_000;

/** Local screen recording. These bounds cover final container metadata. */
export const REGION_RECORDING_MAX_BYTES = 100 * 1024 * 1024;
export const REGION_RECORDING_MAX_MS = 5 * 60_000;
export const REGION_RECORDING_FINALIZE_RESERVE = 4 * 1024 * 1024;

type ManagedRuntimeFactoryName = "createPiAutoReviewer" | "createPiModelCatalogAdditions" | "createPiDeviceAccounts" | "isUnsupportedCacheOptionError" | "createPiHostedExecutor" | "createPiShellPolicy" | "requiresNativeRootCall" | "fitPiToolRequest" | "isDesktopInputCommand";

const FUNCTION_NAME_HELPER_SOURCE =
  'const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });';

/**
 * Serializes a closure-free factory as standalone ESM.
 *
 * Production bundlers can retain their module-scoped `__name` annotations in
 * Function#toString() output. Re-provision the helper beside the serialized
 * factory so the generated module remains self-contained after bundling.
 */
export function managedRuntimeFactorySource(
  exportName: ManagedRuntimeFactoryName,
  factory: { toString(): string },
  companions: readonly [ManagedRuntimeFactoryName, { toString(): string }][] = []
): string {
  return FUNCTION_NAME_HELPER_SOURCE + "\n" + [[exportName, factory] as const, ...companions]
    .map(([name, value]) => `export const ${name} = ${value.toString()};\n`).join("");
}

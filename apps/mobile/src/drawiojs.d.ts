declare module "*.drawiojs" {
  interface MobileDrawioRuntimeBundle {
    readonly script: string;
    readonly scriptSha256Hex: string;
  }

  const bundle: MobileDrawioRuntimeBundle;
  export default bundle;
}

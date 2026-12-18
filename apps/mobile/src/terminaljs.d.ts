declare module "*.terminaljs" {
  const runtime: { readonly script: string; readonly css: string };
  export default runtime;
}

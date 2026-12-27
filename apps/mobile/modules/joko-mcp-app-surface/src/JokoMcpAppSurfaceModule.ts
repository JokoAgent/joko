import { requireOptionalNativeModule } from "expo-modules-core";

interface NativeMcpAppSurface {
  readonly appHostAvailable: boolean;
  start(root: string, entry: string, token: string, csp: string, files: string[][]): Promise<string>;
  startOnDemand(root: string, entry: string, token: string, csp: string): Promise<string>;
  resolveRequest(token: string, id: string, filename: string, mime: string, status: number): Promise<boolean>;
  addListener(name: "resourceRequest", listener: (event: { token: string; id: string; path: string }) => void): { remove(): void };
  addListener(name: "resourceClosed", listener: (event: { token: string; id: string }) => void): { remove(): void };
  startApp(root: string, entry: string, token: string, csp: string, files: string[][]): Promise<string>;
  stop(token: string): Promise<void>;
}
export default requireOptionalNativeModule<NativeMcpAppSurface>("JokoMcpAppSurface");

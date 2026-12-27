import { Platform, type ViewProps } from "react-native";
import { requireNativeViewManager } from "expo-modules-core";
import { remotePresentation } from "../modules/joko-remote-presentation/src/index";

export type PluginScreenPresentationStatus = "ready" | "active" | "stopped" | "failed";

interface PresentationProps extends ViewProps {
  readonly sample: { readonly leaseId: string; readonly uri: string; readonly start: boolean };
  onPresentation(event: { readonly nativeEvent: { readonly leaseId: string; readonly status: PluginScreenPresentationStatus } }): void;
}

export const MobilePluginScreenPresentation = Platform.OS === "ios" && remotePresentation?.pluginScreenPresentation === true
  ? requireNativeViewManager<PresentationProps>("JokoRemotePresentation", "PluginScreenPresentation") : null;

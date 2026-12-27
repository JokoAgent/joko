export type DesktopRemoteDesktopPermissionStatus = "granted" | "missing" | "unknown" | "notRequired";

export interface DesktopRemoteDesktopPermissions {
  readonly screenRecording: DesktopRemoteDesktopPermissionStatus;
  readonly accessibility: DesktopRemoteDesktopPermissionStatus;
}

export type DesktopRemoteDesktopWindowsSupport = "ready" | "missing" | "installRequired" | "unavailable";

/** Setup diagnostics contain only a bounded step code and Win32 error number. */
export interface DesktopRemoteDesktopWindowsDiagnostic {
  readonly step: string;
  readonly childStep?: string;
  readonly osError: number;
}

/** Process-local state owned by the current primary Desktop document. */
export interface DesktopRemoteDesktopSnapshot {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly controlling: boolean;
  readonly overlayVisible?: boolean;
  readonly controllerDeviceId?: string;
  readonly displayId?: string;
  readonly permissions: DesktopRemoteDesktopPermissions;
  readonly windowsSupport?: DesktopRemoteDesktopWindowsSupport;
  readonly windowsSupportDiagnostic?: DesktopRemoteDesktopWindowsDiagnostic;
}

export interface DesktopRemoteDesktopApi {
  /** One live offer on the exact Main Document. No session or input
   * credential crosses the bridge. An omitted link retires that offer. */
  readonly settingsNavigation?: {
    subscribe(callback: (id: string, link?: string) => void): () => void;
    claim(id: string): Promise<boolean>;
    finish(id: string, mounted: boolean): Promise<boolean>;
  };
  readonly consent?: {
    read(): Promise<DesktopRemoteDesktopConsentPrompt | undefined>;
    subscribe(callback: (prompt: DesktopRemoteDesktopConsentPrompt | undefined) => void): () => void;
    answer(requestId: string, approve: boolean): Promise<boolean>;
  };
  setAppearance?(dark: boolean): Promise<void>;
  getState(refreshWindowsSupport?: boolean): Promise<DesktopRemoteDesktopSnapshot>;
  setEnabled(enabled: boolean): Promise<DesktopRemoteDesktopSnapshot>;
  configureWindowsSupport(enabled: boolean): Promise<DesktopRemoteDesktopSnapshot>;
  disconnect(): Promise<DesktopRemoteDesktopSnapshot>;
  getPermissions(): Promise<DesktopRemoteDesktopPermissions>;
  showPermissionGuide(): Promise<DesktopRemoteDesktopPermissions>;
  onStateChanged(listener: (state: DesktopRemoteDesktopSnapshot) => void): () => void;
}

export interface DesktopRemoteDesktopConsentPrompt {
  readonly requestId: string;
  readonly controllerName: string;
  readonly purpose: string;
}

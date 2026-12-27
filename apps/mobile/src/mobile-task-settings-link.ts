import { createContext } from "react";

export const MobileTaskSettingsLink = createContext<{
  readonly serverId: string;
  readonly open: (link: string) => void;
} | undefined>(undefined);

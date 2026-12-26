import { createContext } from "react";

// Embedded readers report a relative gesture. Only the enclosing Files
// window can turn it into a current, authorized page identity.
export const MobileFileNavigation = createContext<((direction: "next" | "previous") => void) | undefined>(undefined);

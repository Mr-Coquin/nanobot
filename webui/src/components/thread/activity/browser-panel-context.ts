import { createContext } from "react";

/** Opens the Browser live-view panel; null when the gateway has no browser view. */
export const BrowserPanelContext = createContext<(() => void) | null>(null);

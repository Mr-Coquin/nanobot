/** Minimal surface of the pinned @novnc/novnc RFB client used by the Browser panel. */
declare module "@novnc/novnc" {
  export interface RFBOptions {
    shared?: boolean;
    repeaterID?: string;
    credentials?: { username?: string; password?: string; target?: string };
    wsProtocols?: string[];
  }

  export interface RFBDisconnectDetail {
    clean: boolean;
  }

  export interface RFBSecurityFailureDetail {
    status: number;
    reason?: string;
  }

  export default class RFB {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RFBOptions);
    scaleViewport: boolean;
    resizeSession: boolean;
    viewOnly: boolean;
    focusOnClick: boolean;
    clipViewport: boolean;
    showDotCursor: boolean;
    background: string;
    qualityLevel: number;
    compressionLevel: number;
    addEventListener(type: "connect", listener: (event: CustomEvent<void>) => void): void;
    addEventListener(type: "disconnect", listener: (event: CustomEvent<RFBDisconnectDetail>) => void): void;
    addEventListener(type: "securityfailure", listener: (event: CustomEvent<RFBSecurityFailureDetail>) => void): void;
    addEventListener(type: "credentialsrequired", listener: (event: CustomEvent<{ types: string[] }>) => void): void;
    addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
    disconnect(): void;
    focus(): void;
    blur(): void;
  }
}

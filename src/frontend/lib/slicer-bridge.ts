import { useSyncExternalStore } from "react";

/** The bridge Unlayered Slicer injects into pages it trusts; see its WEB_APP_BRIDGE.md. */
export interface SlicerBridge {
    send(method: string, params?: object): Promise<unknown>;
    on(event: string, handler: (data: unknown) => void): void;
    off(event: string, handler: (data: unknown) => void): void;
}

declare global {
    interface Window {
        __slicerBridge?: SlicerBridge;
    }
}

const BRIDGE_READY_EVENT = "slicerbridgeready";

function subscribe(onChange: () => void): () => void {
    window.addEventListener(BRIDGE_READY_EVENT, onChange);
    return () => window.removeEventListener(BRIDGE_READY_EVENT, onChange);
}

function getBridge(): SlicerBridge | undefined {
    return window.__slicerBridge;
}

/** Set once the page is running inside Unlayered Slicer; the slicer installs it after load. */
export function useSlicerBridge(): SlicerBridge | undefined {
    return useSyncExternalStore(subscribe, getBridge, () => undefined);
}

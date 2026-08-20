import { useEffect } from "react";

/**
 * Re-run a loader when the operator comes back to the tab.
 *
 * Uploads arrive from other people's phones while the portal sits open, so a
 * view that only loads on mount shows stale counts. This is deliberately tied to
 * focus rather than a timer: no polling while nobody is looking.
 */
export function useRevalidateOnFocus(load: () => void): void {
  useEffect(() => {
    const run = () => {
      if (document.visibilityState === "visible") load();
    };
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [load]);
}

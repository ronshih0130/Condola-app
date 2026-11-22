/**
 * B-058 / MGT-117-AC17: the import grid exists only on a desktop-wide viewport. The decision is
 * `matchMedia('(min-width: 64em)')`, read on first mount and on every change. Below 64em nothing of the grid, the
 * upload control or the parse step is mounted (not hidden with CSS); a viewport that shrinks mid-session unmounts the
 * grid and drops its in-memory table. The server render (and hydration) has no viewport, so it shows only the loading
 * skeleton until the client decides. Used with React's useSyncExternalStore.
 */
export const DESKTOP_QUERY = "(min-width: 64em)";

type MediaList = {
  matches: boolean;
  addEventListener?: (type: "change", listener: () => void) => void;
  removeEventListener?: (type: "change", listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
};
export type MediaWindow = { matchMedia?: (query: string) => MediaList } | undefined;
/** null = not decided yet (server render, hydration, no matchMedia). */
export type DesktopSnapshot = boolean | null;
export type GateMode = "pending" | "desktop" | "phone";

export function desktopStore(win: MediaWindow) {
  const list = () => (typeof win?.matchMedia === "function" ? win.matchMedia(DESKTOP_QUERY) : undefined);
  return {
    subscribe(onChange: () => void) {
      const mql = list();
      if (!mql) return () => {};
      if (mql.addEventListener) mql.addEventListener("change", onChange); else mql.addListener?.(onChange);
      return () => {
        if (mql.removeEventListener) mql.removeEventListener("change", onChange); else mql.removeListener?.(onChange);
      };
    },
    getSnapshot(): DesktopSnapshot {
      const mql = list();
      return mql ? mql.matches === true : null;
    },
    getServerSnapshot(): DesktopSnapshot {
      return null;
    },
  };
}

export function gateMode(snapshot: DesktopSnapshot): GateMode {
  return snapshot === null ? "pending" : snapshot ? "desktop" : "phone";
}

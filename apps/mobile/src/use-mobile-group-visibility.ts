import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { AppState } from "./mobile-app-state";

type Message = { id: string; sequence: bigint };
type Viewport = { active: boolean; rows: Map<string, bigint> | undefined };

// A FlatList stays mounted behind a sheet. Remember only the native viewport's
// identities and intersect them with the current page before advancing a read.
export function useMobileGroupVisibility<T extends Message>(
  owner: object, groupId: string | undefined, exposed: boolean, messages: readonly T[] | undefined,
  onVisible: (rows: readonly T[]) => void
) {
  const viewport = useMemo<Viewport>(() => ({ active: false, rows: undefined }), [owner, groupId]);
  const publish = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    publish.current = () => {
      if (!exposed || !viewport.active || AppState.currentState !== "active" || !viewport.rows) return;
      const rows = viewport.rows;
      onVisible(messages?.filter(row => rows.get(row.id) === row.sequence) ?? []);
    };
  });
  useLayoutEffect(() => {
    viewport.active = true;
    return () => { viewport.active = false; viewport.rows = undefined; };
  }, [viewport]);
  useLayoutEffect(() => {
    const previous = viewport.rows;
    if (!exposed || !previous?.size) return;
    // Closing a modal need not produce another viewability event. Apply the
    // same minimum exposure as the list, unless a newer event supersedes it.
    const timer = setTimeout(() => { if (viewport.rows === previous) publish.current(); }, 250);
    return () => clearTimeout(timer);
  }, [viewport, exposed]);
  return useCallback(({ viewableItems }: { viewableItems: readonly { isViewable: boolean; item: T }[] }) => {
    if (!viewport.active) return;
    viewport.rows = new Map(viewableItems.filter(row => row.isViewable).map(({ item }) => [item.id, item.sequence]));
    publish.current();
  }, [viewport]);
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState } from "./mobile-app-state";
import type { MobileFilesClipboardResult } from "./mobile-files-clipboard";
import { findMobileTextPages, mobileTextPageRows, type MobileTextPages } from "./mobile-text-pages";
import type { MobileFilePreview } from "./workspace-files";

export type MobileTextCopy = (page: number | undefined, signal: AbortSignal) => Promise<MobileFilesClipboardResult>;
type Matches = Awaited<ReturnType<typeof findMobileTextPages>> & { readonly pages: MobileTextPages; readonly query: string };

export function useMobileTextPage(preview: Extract<MobileFilePreview, { kind: "text" }>, view: "rendered" | "source",
  needle: string | undefined, copy: MobileTextCopy | undefined) {
  const { pages, focusLine, focusColumn } = preview;
  const initial = useMemo(() => pages && focusLine ? pages.locate(focusLine, focusColumn) : undefined, [pages, focusLine, focusColumn]);
  const [index, setIndex] = useState(initial?.page ?? 0);
  const [showInitial, setShowInitial] = useState(true);
  const [match, setMatch] = useState(0);
  const [matchShown, setMatchShown] = useState(false);
  const [result, setResult] = useState<Matches>();
  const current = result?.pages === pages && result?.query === needle ? result : undefined;
  const selected = current?.matches[match];
  useEffect(() => {
    if (selected?.page === index) setMatchShown(true);
  }, [selected, index]);
  const rows = useMemo(() => pages && mobileTextPageRows(pages.read(index)), [pages, index]);
  useEffect(() => {
    setResult(undefined);
    setMatch(0);
    setMatchShown(false);
    if (!pages || !needle) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void findMobileTextPages(pages, needle, controller.signal).then(found => {
        if (controller.signal.aborted) return;
        setResult({ ...found, query: needle, pages });
      }, () => {
        if (!controller.signal.aborted) setResult({ pages, query: needle, matches: [], truncated: false });
      });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [pages, needle]);

  const [notice, setNotice] = useState<MobileFilesClipboardResult | "copying">();
  const scope = useMemo(() => Symbol(), [index, preview, view]);
  const owner = useRef<symbol | undefined>(undefined);
  const flight = useRef<AbortController | undefined>(undefined);
  const retire = useCallback(() => { flight.current?.abort(); flight.current = undefined; }, []);
  useLayoutEffect(() => {
    owner.current = scope;
    setNotice(undefined);
    const listener = AppState.addEventListener("change", state => {
      if (state !== "active") { retire(); setNotice(undefined); }
    });
    return () => { listener.remove(); owner.current = undefined; retire(); };
  }, [scope, retire]);
  useEffect(() => {
    if (notice !== "copied") return;
    const timer = setTimeout(() => setNotice(undefined), 2_400);
    return () => clearTimeout(timer);
  }, [notice, scope]);
  async function copySource() {
    if (!copy || view !== "source" || flight.current || AppState.currentState !== "active" || owner.current !== scope) return;
    const controller = new AbortController();
    flight.current = controller; setNotice("copying");
    const timeout = setTimeout(() => {
      if (flight.current === controller) { retire(); setNotice("failed"); }
    }, 15_000);
    try {
      const outcome = await copy(pages ? index : undefined, controller.signal);
      if (flight.current === controller) setNotice(outcome === "retired" ? undefined : outcome);
    } catch {
      if (flight.current === controller) setNotice("failed");
    } finally {
      clearTimeout(timeout);
      if (flight.current === controller) flight.current = undefined;
    }
  }
  const active = needle ? selected : showInitial ? initial : undefined;
  const page = pages && rows ? { index, count: pages.count, rows,
    focus: active?.page === index ? active.row : undefined,
    offset: active?.page === index ? active.offset : undefined,
    markdownLine: showInitial && initial?.page === index && focusLine ? focusLine - rows.firstLine + 1 : undefined,
    total: current?.matches.length ?? 0, match, truncated: current?.truncated, searching: !!needle && !current,
    move(step: number) {
      if (!current?.matches.length || owner.current !== scope) return;
      const total = current.matches.length;
      const next = step > 0 && !matchShown && selected?.page !== index ? match : (match + step + total) % total;
      setMatchShown(true);
      setShowInitial(false);
      setIndex(current.matches[next]!.page); setMatch(next);
    },
    turn(offset: number) {
      if (owner.current !== scope || index + offset < 0 || index + offset >= pages.count) return;
      setShowInitial(false);
      setIndex(index + offset);
    }
  } : undefined;
  return { page, copySource, notice };
}

import { useEffect, useRef, useSyncExternalStore } from "react";

let failed: string | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useWallpaperPlaybackFailure(url?: string) {
  return useSyncExternalStore(subscribe, () => !!url && url === failed, () => false);
}

export function WallpaperVideo({ url, dynamic }: { readonly url: string; readonly dynamic: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    let generation = 0;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const report = (error: boolean) => {
      if (ref.current !== video || !video.isConnected) return;
      failed = error ? url : undefined;
      listeners.forEach(listener => listener());
    };
    const error = () => report(true);
    const ready = () => report(false);
    const refresh = () => {
      const current = ++generation;
      if (!dynamic || reduced.matches || document.hidden) {
        video.pause();
        if (!dynamic && video.currentTime) video.currentTime = 0;
        return;
      }
      video.muted = true;
      void video.play().then(() => { if (generation === current) ready(); },
        () => { if (generation === current) error(); });
    };
    const suspend = () => { ++generation; video.pause(); };
    video.addEventListener("error", error);
    video.addEventListener("loadeddata", ready);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", refresh);
    reduced.addEventListener("change", refresh);
    if (video.error) error();
    else if (video.readyState >= 2) ready();
    refresh();
    return () => {
      suspend();
      video.removeEventListener("error", error);
      video.removeEventListener("loadeddata", ready);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", refresh);
      reduced.removeEventListener("change", refresh);
    };
  }, [dynamic, url]);
  return <video className="app-wallpaper-video" ref={ref} aria-hidden="true" tabIndex={-1}
    src={url} preload="auto" muted loop playsInline disablePictureInPicture disableRemotePlayback />;
}

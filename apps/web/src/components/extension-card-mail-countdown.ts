import { MAIL_SEND_GRACE_MS, type MailCardData } from "@joko/contracts";

export function bindMailSendCountdown(document: Document, owner: Window, pending: NonNullable<MailCardData["pendingSend"]>): () => void {
  const visibility = owner.document;
  const motion = owner.matchMedia?.("(prefers-reduced-motion: reduce)");
  let timer: number | undefined;
  let animation: Animation | undefined;
  let animatedFill: HTMLElement | null = null;
  let retired = false;

  const stopAnimation = () => {
    animation?.cancel();
    animation = undefined;
    animatedFill = null;
  };
  const refresh = () => {
    owner.clearTimeout(timer);
    timer = undefined;
    if (retired || visibility.visibilityState === "hidden") { stopAnimation(); return; }
    const remaining = Math.max(0, pending.deadline - Date.now());
    const label = pending.label.replace("{seconds}", String(Math.ceil(remaining / 1000)));
    const status = document.querySelector("[data-mail-status]") ?? document.querySelector("body > div:last-child > div:last-child > span");
    if (status && status.textContent !== label) status.textContent = label;
    const track = document.querySelector("[data-mail-progress]");
    const button = track?.closest("button");
    const name = `${pending.sendNowLabel}, ${label}`;
    if (button && button.getAttribute("aria-label") !== name) button.setAttribute("aria-label", name);
    const fill = track?.firstElementChild as HTMLElement | null | undefined;
    if (fill) {
      const progress = 1 - Math.min(1, remaining / MAIL_SEND_GRACE_MS);
      fill.style.transform = `scaleX(${progress})`;
      if (remaining === 0 || motion?.matches || typeof fill.animate !== "function") stopAnimation();
      else if (animatedFill !== fill) {
        stopAnimation();
        animatedFill = fill;
        animation = fill.animate([{ transform: fill.style.transform }, { transform: "scaleX(1)" }],
          { duration: remaining, fill: "forwards" });
      }
    } else stopAnimation();
    if (remaining > 0) timer = owner.setTimeout(refresh, remaining % 1000 || 1000);
  };
  const onPageHide = () => { retired = true; refresh(); };
  const onPageShow = () => { retired = false; refresh(); };
  visibility.addEventListener("visibilitychange", refresh);
  owner.addEventListener("pagehide", onPageHide);
  owner.addEventListener("pageshow", onPageShow);
  motion?.addEventListener?.("change", refresh);
  refresh();
  return () => {
    onPageHide();
    visibility.removeEventListener("visibilitychange", refresh);
    owner.removeEventListener("pagehide", onPageHide);
    owner.removeEventListener("pageshow", onPageShow);
    motion?.removeEventListener?.("change", refresh);
  };
}

import { MAIL_SEND_GRACE_MS, type MailCardData } from "@joko/contracts";

/** Source is injected into the inert card WebView. It never dispatches a send. */
export function mobileMailSendCountdown(pending: NonNullable<MailCardData["pendingSend"]>): string {
  return `(function () {
    var pending = ${JSON.stringify(pending)};
    var motion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
    var timer, animation, animatedFill, retired = false;
    function stopAnimation() {
      if (animation) animation.cancel();
      animation = undefined;
      animatedFill = undefined;
    }
    function refresh() {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (retired || document.visibilityState === "hidden") { stopAnimation(); return; }
      var remaining = Math.max(0, pending.deadline - Date.now());
      var label = pending.label.replace("{seconds}", String(Math.ceil(remaining / 1000)));
      var status = document.querySelector("[data-mail-status]") || document.querySelector("body > div:last-child > div:last-child > span");
      if (status && status.textContent !== label) status.textContent = label;
      var track = document.querySelector("[data-mail-progress]");
      var button = track && track.closest("button");
      var name = pending.sendNowLabel + ", " + label;
      if (button && button.getAttribute("aria-label") !== name) button.setAttribute("aria-label", name);
      var fill = track && track.firstElementChild;
      if (fill) {
        fill.style.transform = "scaleX(" + (1 - Math.min(1, remaining / ${MAIL_SEND_GRACE_MS})) + ")";
        if (remaining === 0 || (motion && motion.matches) || typeof fill.animate !== "function") stopAnimation();
        else if (animatedFill !== fill) {
          stopAnimation();
          animatedFill = fill;
          animation = fill.animate([{ transform: fill.style.transform }, { transform: "scaleX(1)" }],
            { duration: remaining, fill: "forwards" });
        }
      } else stopAnimation();
      if (remaining > 0) timer = window.setTimeout(refresh, remaining % 1000 || 1000);
    }
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pagehide", function () { retired = true; refresh(); });
    window.addEventListener("pageshow", function () { retired = false; refresh(); });
    if (motion && motion.addEventListener) motion.addEventListener("change", refresh);
    refresh();
  })();`;
}

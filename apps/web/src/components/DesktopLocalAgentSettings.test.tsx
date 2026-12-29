// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { ListDesktopLocalAgentsResponseSchema, LocalAgentAccessDecision } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import { DesktopLocalAgentSettings } from "./DesktopLocalAgentSettings.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function fixture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const origin = "http://127.0.0.1:53211";
  const applications = create(ListDesktopLocalAgentsResponseSchema, { requests: ["first", "second"].map(id => ({
    requestId: id, requestModelRoutes: id === "second", application: { clientId: "test." + id, displayName: "Report Tool", version: "3.2" }, expiresAtUnixMs: BigInt(Date.now() + 60_000)
  })) });
  const answer = vi.fn();
  const api: NonNullable<JokoDesktopApi["localAgents"]> = {
    list: async () => ({ origin, applications }),
    review: async (id, show) => { answer(id, await show(applications.requests.find(row => row.requestId === id)!, origin)); },
    setVisibleSessions: vi.fn(), revoke: vi.fn()
  };
  vi.stubGlobal("jokoDesktop", { localAgents: api });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string, index = 0) => {
    const buttons = Array.from(document.querySelectorAll("button")).filter(button => button.textContent === label);
    await act(async () => buttons[index]!.click());
  };
  await act(async () => root.render(<DesktopLocalAgentSettings t={(key, values) => translate("en", key, values)} />));
  await click("Review request", 1);
  return { origin, applications, answer, click, unmount: () => act(async () => root.unmount()) };
}

it.each([["Cancel", undefined], ["Deny access", LocalAgentAccessDecision.DENY], ["Allow once", LocalAgentAccessDecision.ONCE],
  ["Always allow", LocalAgentAccessDecision.ALWAYS]] as const)(
  "presents the second same-name application's identity, authority and quota before %s", async (label, decision) => {
    const f = await fixture();
    try {
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.textContent).toContain("test.second");
      expect(dialog.textContent).toContain("3.2");
      expect(dialog.textContent).not.toContain("test.first");
      expect(dialog.textContent).toContain(f.origin);
      expect(dialog.textContent).toContain("provider quota");
      expect(dialog.textContent).toContain("model groups, paired computers and shared models");
      expect(dialog.textContent).toContain("tool results may be sent to another computer");
      expect(dialog.textContent).toContain("supplied its name and ID");
      expect(dialog.textContent).toContain("10 minutes");
      expect(dialog.textContent).toContain("Create visible tasks");
      expect(f.answer).not.toHaveBeenCalled();
      const checkbox = dialog.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
      expect(checkbox.getAttribute("aria-checked")).toBe("true");
      if (decision === LocalAgentAccessDecision.ALWAYS) await act(async () => checkbox.click());
      await f.click(label);
      expect(f.answer).toHaveBeenCalledExactlyOnceWith("second", decision === undefined ? undefined
        : { decision, createVisibleSessions: decision === LocalAgentAccessDecision.ONCE });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      await f.click("Review request");
      expect(document.querySelector('[role="alertdialog"] [role="checkbox"]')!.getAttribute("aria-checked")).toBe("true");
    } finally { await f.unmount(); }
  });

it.each(["cancelled", "rescoping"])("dismisses an application review on %s during polling", async reason => {
  vi.useFakeTimers();
  const f = await fixture();
  try {
    if (reason === "cancelled") f.applications.requests.pop();
    else f.applications.requests[1]!.requestModelRoutes = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(f.answer).toHaveBeenCalledExactlyOnceWith("second", undefined);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  } finally { await f.unmount(); }
});

it("leaves a pending application undecided when settings close", async () => {
  const f = await fixture();
  await f.unmount();
  expect(f.answer).toHaveBeenCalledExactlyOnceWith("second", undefined);
});

import { beforeEach, expect, it, vi } from "vitest";

const { system, carPlay } = vi.hoisted(() => ({
  system: { currentState: "active", addEventListener: vi.fn() },
  carPlay: vi.fn()
}));
vi.mock("react-native", () => ({ AppState: system }));
vi.mock("./mobile-carplay-native", () => ({ mobileCarPlay: carPlay }));

import { AppState } from "./mobile-app-state.ios";

beforeEach(() => { system.addEventListener.mockReset(); carPlay.mockReset(); });

it("keeps standard and older iOS apps on their system lifecycle", () => {
  const listener = vi.fn();
  const subscription = { remove: vi.fn() };
  system.addEventListener.mockReturnValue(subscription);
  expect(AppState.currentState).toBe("active");
  expect(AppState.addEventListener("change", listener)).toBe(subscription);
  carPlay.mockReturnValue({});
  expect(AppState.currentState).toBe("active");
  expect(AppState.addEventListener("change", listener)).toBe(subscription);
  expect(system.addEventListener).toHaveBeenNthCalledWith(2, "change", listener);
});

it("reads and observes the phone scene while the car can keep the process active", () => {
  const listener = vi.fn();
  const subscription = { remove: vi.fn() };
  const getPhoneAppState = vi.fn(() => "background");
  const addListener = vi.fn((_event: string, forward: (payload: { state: string }) => void) => {
    forward({ state: "inactive" });
    forward({ state: "active" });
    return subscription;
  });
  carPlay.mockReturnValue({ getPhoneAppState, addListener });
  expect(AppState.currentState).toBe("background");
  expect(AppState.addEventListener("change", listener)).toBe(subscription);
  expect(addListener).toHaveBeenCalledExactlyOnceWith("phoneAppState", expect.any(Function));
  expect(listener.mock.calls).toEqual([["inactive"], ["active"]]);
  expect(system.addEventListener).not.toHaveBeenCalled();
});

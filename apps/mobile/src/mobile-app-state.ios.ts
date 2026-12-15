import { AppState as SystemAppState, type AppStateStatic } from "react-native";
import { mobileCarPlay } from "./mobile-carplay-native";

export const AppState: Pick<AppStateStatic, "currentState" | "addEventListener"> = {
  get currentState() {
    return mobileCarPlay()?.getPhoneAppState?.() ?? SystemAppState.currentState;
  },
  addEventListener(type, listener) {
    const car = mobileCarPlay();
    if (type === "change" && car?.getPhoneAppState !== undefined) {
      return car.addListener("phoneAppState", ({ state }) => listener(state));
    }
    return SystemAppState.addEventListener(type, listener);
  }
};

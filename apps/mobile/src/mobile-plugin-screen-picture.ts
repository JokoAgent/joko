import { useEffect, useRef, useState } from "react";
import type { GestureResponderEvent } from "react-native";
import {
  clampMobileImageTransform, mobileAccessibleZoomTransform, mobileContainedImageSize, mobilePinchTransform,
  mobileTouchCentroid, mobileTouchDistance, type MobileImageSize, type MobileImageTransform
} from "./mobile-image-lightbox";

type Picture = "fit" | "fill" | "zoom";
type Gesture = Pick<Parameters<typeof mobilePinchTransform>[0], "initial" | "initialCentroid" | "initialDistance"> & {
  readonly fingers: string;
};
const initial: MobileImageTransform = { scale: 1, translateX: 0, translateY: 0 };

export function usePluginScreenPicture(layout: MobileImageSize | undefined, ratio: number, shape: string) {
  const [mode, setMode] = useState<Picture>("fit");
  const [zoom, setZoom] = useState<{ shape: string; editing: boolean; transform: MobileImageTransform }>();
  const gesture = useRef<Gesture | undefined>(undefined);
  const viewport = layout ?? { width: 0, height: 0 };
  const natural = { width: ratio, height: 1 };
  const fitted = mobileContainedImageSize(viewport, natural);
  const value = mode === "zoom" && zoom?.shape !== shape ? "fit" : mode;
  const editing = value === "zoom" && !!zoom?.editing;
  const transform = value === "zoom" && zoom ? clampMobileImageTransform(zoom.transform, viewport, natural) : initial;
  const width = value === "fill" ? Math.max(viewport.width, viewport.height * ratio) : fitted.width * transform.scale;
  const height = width / ratio;

  useEffect(() => {
    // A zoom anchor belongs only to one displayed geometry and phone posture.
    if (zoom && zoom.shape !== shape) { gesture.current = undefined; setMode("fit"); setZoom(undefined); }
  }, [shape, zoom]);

  const adjust = (next: MobileImageTransform) => setZoom({ shape, editing: true, transform: next });
  const move = (event: GestureResponderEvent) => {
    if (!editing) return;
    const touches = Array.from(event.nativeEvent.touches).slice(0, 2);
    if (!touches.length) { gesture.current = undefined; return; }
    const points = touches.map(point => ({ x: point.locationX, y: point.locationY }));
    const fingers = touches.map(touch => touch.identifier).join("/");
    const centroid = mobileTouchCentroid(points);
    const distance = points.length > 1 ? mobileTouchDistance(points[0]!, points[1]!) : 0;
    const previous = gesture.current;
    if (!previous || previous.fingers !== fingers) {
      gesture.current = { fingers, initial: transform, initialCentroid: centroid, initialDistance: distance };
      return;
    }
    adjust(mobilePinchTransform({ ...previous, centroid, distance, container: viewport, natural }));
  };
  return {
    value, editing, width, height, scale: transform.scale,
    left: (viewport.width - width) / 2 + transform.translateX,
    top: (viewport.height - height) / 2 + transform.translateY,
    change(next: Picture) {
      gesture.current = undefined;
      setMode(next);
      if (next === "zoom") adjust(transform); else setZoom(undefined);
    },
    done() {
      gesture.current = undefined;
      setZoom({ shape, editing: false, transform });
    },
    step(delta: number) {
      gesture.current = undefined;
      adjust(mobileAccessibleZoomTransform(transform, delta, viewport, natural));
    },
    move,
    cancel() { gesture.current = undefined; }
  };
}

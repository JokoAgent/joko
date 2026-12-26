import { useState, type CSSProperties, type JSX } from "react";
import type { ImageAnnotationStroke } from "../image-annotations.js";
import { imageMarkCrop } from "@joko/contracts";
import { ImageMarkLayer } from "./ImageMarkLayer.js";

export function AnnotatedImage({ src, strokes, className, imageStyle, cover = false }: {
  readonly src: string;
  readonly strokes?: readonly ImageAnnotationStroke[];
  readonly className?: string;
  readonly imageStyle?: CSSProperties;
  readonly cover?: boolean;
}): JSX.Element {
  const [size, setSize] = useState<{ readonly src: string; readonly width: number; readonly height: number }>();
  const current = size?.src === src && size.width > 0 && size.height > 0 ? size : undefined;
  const crop = current && strokes && imageMarkCrop(strokes, current.width, current.height);
  return <span className={`annotated-image${className === undefined ? "" : ` ${className}`}`}>
    <img src={src} alt="" draggable={false} style={crop ? { ...imageStyle, visibility: "hidden", aspectRatio: String(crop.width / crop.height) } : imageStyle} onLoad={event => setSize({ src, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />
    {current !== undefined && !!strokes?.length && <svg aria-hidden="true" viewBox={crop ? `${crop.x} ${crop.y} ${crop.width} ${crop.height}` : `0 0 ${current.width} ${current.height}`} preserveAspectRatio={cover ? "xMidYMid slice" : "xMidYMid meet"}>
      {crop ? <svg {...crop} overflow="hidden" viewBox={`${crop.x} ${crop.y} ${crop.width} ${crop.height}`}>
        <image href={src} width={current.width} height={current.height} />
        <ImageMarkLayer marks={strokes} width={current.width} height={current.height} />
      </svg> : <ImageMarkLayer marks={strokes} width={current.width} height={current.height} />}
    </svg>}
  </span>;
}

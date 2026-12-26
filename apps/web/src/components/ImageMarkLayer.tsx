import { imageMarkCrop, isStyledImageMark, layoutImageMark, type ImageMark, type ImageMarkBox } from "@joko/contracts";
import { drawWorkspaceImageStrokes } from "./workspace-image-annotations.js";

export function ImageMarkLayer({ marks, width, height, selected, shade }: {
  marks: readonly ImageMark[]; width: number; height: number; selected?: number; shade?: boolean;
}) {
  const crop = shade ? imageMarkCrop(marks, width, height) : undefined;
  const selection = selected !== undefined && marks[selected] && layoutImageMark(marks[selected], width, height).bounds;
  return <>
    {marks.map((mark, i) => <g key={i} strokeLinecap="round" strokeLinejoin="round" data-mark={mark.kind ?? "pen"}>
      {layoutImageMark(mark, width, height).shapes.map(({ path, glyph, stroke, fill, width: weight, opacity }, j) =>
        glyph ? <text key={j} x={glyph.x} y={glyph.y} fontSize={glyph.size} fontFamily="system-ui, sans-serif"
          fontWeight={glyph.center ? 600 : 500} textAnchor={glyph.center ? "middle" : "start"} paintOrder="stroke"
          fill={fill} stroke={stroke} strokeWidth={weight}>{glyph.text}</text>
          : <path key={j} d={path} fill={fill ?? "none"} opacity={opacity} stroke={stroke} strokeWidth={weight} />)}
    </g>)}
    {crop && <path fillRule="evenodd" fill="rgba(0,0,0,0.55)"
      d={`M0 0H${width}V${height}H0Z M${crop.x} ${crop.y}h${crop.width}v${crop.height}h${-crop.width}Z`} />}
    {crop && <Handles box={crop} />}
    {selection && marks[selected!]?.kind !== "crop" && <Handles box={selection} />}
  </>;
}

function Handles({ box }: { box: ImageMarkBox }) {
  const { x, y, width, height } = box;
  return <g stroke="#ff9800" fill="#17120a" strokeWidth="2">
    <rect {...box} fill="none" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
    {[x, x + width].flatMap((left, i) => [y, y + height].map((top, j) =>
      <rect key={2 * i + j} x={left - 4} y={top - 4} width="8" height="8" vectorEffect="non-scaling-stroke" />))}
  </g>;
}

/** Clip at the output surface, never overwrite the editor source. */
export function paintMarkedImage(canvas: HTMLCanvasElement, image: HTMLImageElement, marks: readonly ImageMark[]): void {
  const width = image.naturalWidth, height = image.naturalHeight, crop = imageMarkCrop(marks, width, height);
  if (!width || !height) throw new Error("The image has no pixels.");
  canvas.width = crop?.width ?? width;
  canvas.height = crop?.height ?? height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable.");
  if (crop) ctx.translate(-crop.x, -crop.y);
  ctx.drawImage(image, 0, 0);
  if (!marks.some(isStyledImageMark)) return drawWorkspaceImageStrokes(ctx, marks, width, height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const mark of marks) {
    for (const shape of layoutImageMark(mark, width, height).shapes) {
      ctx.globalAlpha = shape.opacity ?? 1;
      if (shape.stroke) ctx.strokeStyle = shape.stroke;
      if (shape.width) ctx.lineWidth = shape.width;
      if (shape.fill) ctx.fillStyle = shape.fill;
      if (shape.path) {
        const path = new Path2D(shape.path);
        if (shape.fill) ctx.fill(path);
        if (shape.stroke) ctx.stroke(path);
      } else if (shape.glyph) {
        const { text, x, y, center, size } = shape.glyph;
        ctx.font = `${center ? 600 : 500} ${size}px system-ui, sans-serif`;
        ctx.textAlign = center ? "center" : "left";
        if (shape.stroke) ctx.strokeText(text, x, y);
        ctx.fillText(text, x, y);
      }
    }
  }
}

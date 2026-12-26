import { acceptsImageMarkFill, imageMarkColors, imageMarkInks, imageMarkMaxText } from "@joko/contracts";
import { ArrowUpRight, Check, Circle, Crop, Eraser, Eye, EyeOff, Hash, Minus, MousePointer2, PaintBucket, Pen, Pentagon, Redo2, Square, Trash2, Type, X } from "lucide-react";
import { IconButton } from "./ui.js";
import { type ImageMarkEditor, markKeys, markTools } from "./image-mark-editor.js";

const toolIcons = { select: MousePointer2, pen: Pen, rect: Square, ellipse: Circle, polygon: Pentagon,
  line: Minus, arrow: ArrowUpRight, step: Hash, text: Type };
const toolNames = {
  select: ["Select and move", "选择与移动"], pen: ["Pen", "画笔"], rect: ["Rectangle", "矩形"],
  ellipse: ["Ellipse", "椭圆"], polygon: ["Polygon", "多边形"], line: ["Line", "直线"],
  arrow: ["Arrow", "箭头"], step: ["Numbered step", "序号"], text: ["Text", "文字"]
};
const colors = { red: "红色", yellow: "黄色", green: "绿色", blue: "蓝色", black: "黑色", white: "白色" };
const thickness = [["Thin", "细"], ["Medium", "中"], ["Thick", "粗"]];

export function ImageMarkTools({ editor, zh, busy }: { editor: ImageMarkEditor; zh: boolean; busy: boolean }) {
  const language = zh ? 1 : 0;
  const { target, style, edit } = editor;
  const disabled = busy || !!edit;
  return <>
    <div className="workspace-image-lightbox__toolbar image-mark-tools" role="group" aria-label={zh ? "标注工具" : "Annotation tools"}
      onPointerDown={event => event.stopPropagation()}>
      <div>
        {markTools.map(tool => {
          const Icon = toolIcons[tool];
          const label = toolNames[tool][language]!;
          return <IconButton key={tool} label={label} tip={`${label} (${markKeys[tool]})`} aria-pressed={editor.tool === tool}
            disabled={disabled} onClick={() => editor.choose(tool)}><Icon /></IconButton>;
        })}
      </div>
      <div>
        {imageMarkInks.map((ink, i) => <IconButton key={ink} label={zh ? colors[ink] : ink}
          tip={`${zh ? colors[ink] : ink} (${i + 1})`} disabled={disabled || target?.kind === "crop"}
          aria-pressed={style.ink === ink} onClick={() => editor.restyle({ ink })}>
          <span className="image-mark-tools__swatch" style={{ backgroundColor: imageMarkColors[ink] }} /></IconButton>)}
        {([0, 1, 2] as const).map(size => <IconButton key={size} label={thickness[size]![language]!}
          aria-pressed={size === style.size} disabled={disabled || target?.kind === "crop"} onClick={() => editor.restyle({ size })}>
          <Minus strokeWidth={(size + 1) * 2} />
        </IconButton>)}
        <IconButton label={zh ? "填充" : "Fill"} aria-pressed={style.filled}
          disabled={disabled || !acceptsImageMarkFill(target?.kind ?? editor.tool)} onClick={() => editor.restyle({ filled: !style.filled })}>
          <PaintBucket />
        </IconButton>
      </div>
      <div>
        <IconButton label={zh ? "裁剪到标注" : "Crop to marks"} aria-pressed={editor.cropped} disabled={disabled || !editor.marks.length}
          onClick={() => editor.toggleCrop()}><Crop /></IconButton>
        <IconButton label={zh ? "隐藏标注" : "Hide marks"} aria-pressed={editor.hidden} disabled={disabled || !editor.marks.length}
          onClick={() => editor.toggleHidden()}>{editor.hidden ? <EyeOff /> : <Eye />}</IconButton>
        <IconButton label={zh ? "重做" : "Redo"} disabled={disabled || !editor.canRedo} onClick={() => editor.redo()}><Redo2 /></IconButton>
        <IconButton label={zh ? "删除选中标注" : "Delete selected mark"} disabled={disabled || !target} onClick={() => editor.remove()}><Trash2 /></IconButton>
        <IconButton label={zh ? "清除标注" : "Clear marks"} disabled={disabled || !editor.marks.length} onClick={() => editor.clear()}><Eraser /></IconButton>
        {!!editor.polygon.length && <IconButton label={zh ? "完成多边形" : "Finish polygon"}
          disabled={disabled || editor.polygon.length < 3} onClick={() => editor.finishPolygon()}><Check /></IconButton>}
        {target?.kind === "text" && <IconButton label={zh ? "修改文字" : "Edit label"} disabled={disabled} onClick={() => editor.editText()}><Type /></IconButton>}
      </div>
    </div>
    {edit && <div className="image-mark-label" onPointerDown={event => event.stopPropagation()}>
      <textarea aria-label={zh ? "标注文字" : "Label text"} autoFocus rows={3} maxLength={imageMarkMaxText} value={edit.text}
        onChange={event => editor.typeText(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" || event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (event.key === "Escape") editor.escape(); else editor.applyText();
          }
        }} />
      <IconButton label={zh ? "放弃文字" : "Cancel text"} onClick={() => editor.escape()}><X /></IconButton>
      <IconButton label={zh ? "应用文字" : "Apply text"} onClick={() => editor.applyText()}><Check /></IconButton>
    </div>}
    {editor.limit && <div className="workspace-image-lightbox__status is-error" role="alert">
      {zh ? "无法添加此标注。请缩短文字或减少标注点。" : "This mark could not be added. Shorten the label or remove some points."}
    </div>}
  </>;
}

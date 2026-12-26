import { Component, type ReactNode, type RefObject, type MouseEventHandler, type SyntheticEvent, type PointerEvent } from "react";

type Props = {
  readonly list: RefObject<HTMLElement | null>;
  readonly scope: string;
  readonly disabled: boolean;
  readonly locating?: boolean;
  readonly label: string;
  readonly children: ReactNode;
  readonly onContextMenu?: MouseEventHandler<HTMLElement>;
};

const rowSelector = [
  ".session-section__interactive-heading", ".session-row [data-session-id]", "[data-project-header]",
  ".project-group--dialogue .project-group__header", ".schedule-session-group__row",
  ".sidebar-device-section__header", ".sidebar-inbox-section > h2"
].join(",");
interface Position {
  readonly element: HTMLElement;
  readonly top: number;
  readonly coverage: number;
  readonly preferred: boolean;
  readonly pointed: boolean;
}
type Anchor = { readonly rows: readonly Position[]; readonly top: number } | null;

/** Measure before React inserts or removes rows. Use surviving DOM nodes so
 * equal task ids from different machines can never substitute for each other. */
export class SidebarScrollAnchor extends Component<Props, Record<string, never>, Anchor> {
  private get host(): HTMLElement | null { return this.props.list.current; }
  private holdUntil = 0;
  private corrected: number | undefined;
  private pointer: number | undefined;
  private interaction: { element: Element; until: number } | undefined;

  private readonly pause = () => { this.holdUntil = performance.now() + 200; };
  private readonly scroll = () => {
    if (this.corrected === undefined || Math.abs(this.corrected - (this.host?.scrollTop ?? 0)) >= 1) this.pause();
    this.corrected = undefined;
  };
  private readonly move = (event: PointerEvent) => { this.pointer = event.clientY; };
  private readonly leave = () => { this.pointer = undefined; };
  private readonly interact = (event: SyntheticEvent) => {
    if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
    if (event.target instanceof Element) this.interaction = { element: event.target, until: performance.now() + 750 };
  };

  override getSnapshotBeforeUpdate(previous: Props): Anchor {
    const list = this.host, now = performance.now();
    if (!list || previous.scope !== this.props.scope || previous.disabled
      || this.props.disabled || list.scrollTop <= 1 || now < this.holdUntil || list.ownerDocument.body.classList.contains("sidebar-is-sorting")) return null;
    const { top } = list.getBoundingClientRect();
    const bottom = top + list.clientHeight;
    const focus = this.interaction && this.interaction.until >= now && list.contains(this.interaction.element)
      ? this.interaction.element : list.ownerDocument.activeElement;
    const rows: Position[] = [];
    for (const element of list.querySelectorAll<HTMLElement>(rowSelector)) {
      const rect = element.getBoundingClientRect();
      const coverage = Math.min(bottom, rect.bottom) - Math.max(top, rect.top);
      if (coverage <= 0 || rect.height <= 0) continue;
      rows.push({ element, top: rect.top - top, coverage, preferred: element.contains(focus),
        pointed: this.pointer !== undefined && this.pointer >= rect.top && this.pointer < rect.bottom });
    }
    return { top: list.scrollTop, rows };
  }

  override componentDidUpdate(_previous: Props, _state: Record<string, never>, anchor?: Anchor): void {
    const list = this.host;
    if (!list || !anchor || Math.abs(list.scrollTop - anchor.top) >= 1 || this.props.disabled) return;
    const top = list.getBoundingClientRect().top;
    const areas = new Map<number, number>();
    let preferred: number | undefined, pointed: number | undefined;
    for (const row of anchor.rows) {
      if (!list.contains(row.element)) continue;
      const rect = row.element.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const shift = Math.round(rect.top - top - row.top);
      if (row.preferred) { preferred = shift; break; }
      if (row.pointed) pointed = shift;
      areas.set(shift, (areas.get(shift) ?? 0) + row.coverage);
    }
    // Preserve the most visible content. The pointer breaks a tie between
    // columns, while explicit interaction takes priority over both.
    let shift = pointed;
    for (const [candidate, area] of areas) {
      if (shift === undefined || area > areas.get(shift)!) shift = candidate;
    }
    shift = preferred ?? shift;
    if (!shift) return;
    list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, anchor.top + shift));
    this.corrected = list.scrollTop;
  }

  override render(): ReactNode {
    const { list, locating, label, onContextMenu, children } = this.props;
    return <nav ref={list} data-sidebar-locating={locating ? "" : undefined} className="sidebar__sessions"
      aria-label={label} onContextMenu={onContextMenu} onScroll={this.scroll}
      onPointerMove={this.move} onPointerLeave={this.leave} onPointerDownCapture={this.interact}
      onKeyDownCapture={this.interact} onWheelCapture={this.pause} onTouchMoveCapture={this.pause}
      onDragStartCapture={this.pause} onDragEndCapture={this.pause} onDropCapture={this.pause}>
      {children}
    </nav>;
  }
}

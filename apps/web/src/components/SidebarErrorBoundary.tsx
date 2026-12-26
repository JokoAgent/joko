import { Component, createRef, type ReactNode, type RefObject } from "react";
import { AlertTriangle, PanelLeftOpen, RefreshCcw } from "lucide-react";

import { recordSidebarFailure } from "../sidebar-diagnostics.js";
import type { Translator } from "./types.js";

export interface SidebarRecovery {
  readonly root: RefObject<HTMLElement | null>;
  readonly rail: boolean;
  readonly resetKey: string;
  readonly diagnosticOwner?: string;
  readonly t: Translator;
}

interface Props extends SidebarRecovery {
  readonly children: ReactNode;
  readonly taskList?: boolean;
  readonly onExpand?: () => void;
}

interface State {
  readonly failed: boolean;
}

/** Rebuild only the failed navigation section, never the active task or its drafts. */
export class SidebarErrorBoundary extends Component<Props, State, boolean> {
  override state: State = { failed: false };
  private readonly retry = createRef<HTMLButtonElement>();

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    const { diagnosticOwner, taskList, rail } = this.props;
    recordSidebarFailure(diagnosticOwner, taskList ? (rail ? "SidebarRail" : "SidebarTaskList") : "Sidebar", error);
  }

  override getSnapshotBeforeUpdate(_previous: Props, state: State): boolean {
    const root = this.props.root.current;
    return state.failed !== this.state.failed && root !== null && root.contains(root.ownerDocument.activeElement);
  }

  override componentDidUpdate(previous: Props, state: State, ownedFocus?: boolean): void {
    const { rail, resetKey, root: { current: root } } = this.props;
    if (this.state.failed && state.failed && (resetKey !== previous.resetKey || rail !== previous.rail)) {
      this.setState({ failed: false });
      return;
    }
    // Move focus only if the removed subtree owned it. Do not steal it from
    // the composer, a dialog, or the search field outside the task list.
    if (!ownedFocus || !root || root.hasAttribute("inert") || root.ownerDocument.activeElement !== root.ownerDocument.body) return;
    const target = this.state.failed
      ? this.retry.current
      : root.querySelector<HTMLElement>(rail ? "[data-rail-search-trigger]" : ".sidebar-search input");
    target?.focus({ preventScroll: true });
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { t, rail, onExpand } = this.props;
    return <section className="sidebar-error" role="alert" data-error-boundary-scope="sidebar">
      {rail && onExpand && <button className="icon-button" type="button" aria-label={t("a11y.expandNavigation")} onClick={onExpand}><PanelLeftOpen aria-hidden="true" /></button>}
      <AlertTriangle aria-hidden="true" />
      <h2 className={rail ? "sr-only" : undefined}>{t("errorBoundary.sidebarTitle")}</h2>
      <button ref={this.retry} type="button" className={rail ? "icon-button" : "button button--primary"}
        aria-label={t("errorBoundary.sidebarRetry")} onClick={() => this.setState({ failed: false })}>
        <RefreshCcw aria-hidden="true" />{!rail && t("errorBoundary.sidebarRetry")}
      </button>
    </section>;
  }
}

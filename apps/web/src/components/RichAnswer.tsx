import {
  Mail,
  CalendarDays,
  Folder,
  ChartColumn,
  Check,
  Info,
  Clock,
  MapPin,
  Coffee,
  CornerDownLeft,
  Image,
  Users,
  Star,
} from 'lucide-react';
import {
  Fragment,
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  type ReactElement,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
  type CSSProperties,
} from 'react';
import { translate } from '../i18n.js';
import {
  richVisualStyle,
  richColor,
  richVector,
  RichAnswerStream,
  RichInteractionMemory,
  RichSubmissionController,
  richSendText,
  richAction,
  richChart,
  richLinePlot,
  richResolvedValues,
  richCalculationUnavailable,
  richLabel,
  richMarkdown,
  richNumber,
  richOptions,
  richRange,
  richString,
  type RichNode,
  type RichPalette,
  type RichValue,
} from '@joko/contracts';
import { Button } from './ui.js';
import './rich-answer.css';

/** Answer colors are Joko theme tokens, so they follow the mode without re-rendering. */
const palette: RichPalette = {
  primary: 'var(--text)',
  secondary: 'var(--text-soft)',
  tertiary: 'var(--text-faint)',
  success: 'var(--green)',
  warning: 'var(--amber)',
  danger: 'var(--red)',
  border: 'var(--line)',
};
const answerIcons = {
  mail: Mail,
  calendar: CalendarDays,
  folder: Folder,
  chart: ChartColumn,
  check: Check,
  info: Info,
  clock: Clock,
  location: MapPin,
  coffee: Coffee,
  image: Image,
  users: Users,
  star: Star,
};

const memory = new RichInteractionMemory({
  async read() {
    return localStorage.getItem('joko.richAnswer.viewState.v1');
  },
  writeSync(value) {
    localStorage.setItem('joko.richAnswer.viewState.v1', value);
  },
  async write(value) {
    localStorage.setItem('joko.richAnswer.viewState.v1', value);
  },
});
const submissions = new RichSubmissionController(memory);

/** Long messages (annotation coordinates, pasted lists) fold to four lines; the full
 * text stays one click away, so the user still sees exactly what will be sent. */
function RichSendPreview({ text, id, language }: {
  readonly text: string;
  readonly id?: string;
  readonly language: "en" | "zh-CN" | "en-XA";
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [foldable, setFoldable] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setFoldable(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [text, open]);
  return <div className="rich-answer-send-preview">
    <p id={id} ref={ref} className="rich-answer-caption" data-folded={open ? undefined : ''}>{text}</p>
    {(foldable || open) && <button type="button" className="rich-answer-more" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>
      {translate(language, open ? 'richAnswer.showLess' : 'richAnswer.showMore')}
    </button>}
  </div>;
}

const SendChoiceGroup = createContext(false);

function ChoiceLabel({ text }: { readonly text: string }) {
  // Break long identifiers at camelCase/PascalCase boundaries before splitting mid-word.
  const words = text.split(/(?<=[a-z0-9])(?=[A-Z])/);
  return <span className="rich-answer-choice-label">{words.map((word, index) => (
    <Fragment key={index}>{index > 0 && <wbr />}{word}</Fragment>
  ))}</span>;
}

function RichSendAction({ node, text, receiptKey, ready, locale, onSend }: {
  readonly node: RichNode; readonly text?: string; readonly receiptKey: string; readonly ready: boolean;
  readonly locale: string; readonly onSend?: (text: string, receiptKey: string) => Promise<boolean>;
}) {
  const choice = useContext(SendChoiceGroup);
  const previewId = useId();
  const status = useSyncExternalStore(submissions.subscribe, () => submissions.status(receiptKey, text));
  const disabled = !ready || !onSend || !text || status === 'sending' || status === 'sent';
  const language = locale === 'en-XA' ? locale : locale.startsWith('zh') ? 'zh-CN' : 'en';
  const label = richString(node, 'label', richString(node, 'text')) || translate(language, 'richAnswer.send');
  const feedback = status === 'sending'
    ? translate(language, 'richAnswer.sending')
    : status === 'sent'
      ? translate(language, 'richAnswer.sent')
      : '';
  const preview = text ? <RichSendPreview text={text} id={previewId} language={language} /> : null;
  const messages = status === 'failed'
    ? <p className="rich-answer-caption" role="alert">{translate(language, 'richAnswer.sendUnconfirmed')}</p>
    : null;
  return <div
    className={`rich-answer-layout rich-answer-stack rich-answer-send${choice ? ' rich-answer-send--choice' : ''}`}
    data-choice={choice || undefined}
  >
    {!choice && preview}
    <Button
      type="button"
      tone="ghost"
      className="rich-answer-button"
      disabled={disabled}
      aria-busy={status === 'sending' || undefined}
      aria-describedby={choice && text ? previewId : undefined}
      onClick={() => {
        if (!disabled) void submissions.submit(receiptKey, text, value => onSend(value, receiptKey));
      }}
    >
      {choice ? <ChoiceLabel text={label} /> : (feedback || label)}
      {choice && (status === 'sent' ? <Check size={14} aria-hidden="true" /> : <CornerDownLeft size={14} aria-hidden="true" />)}
      {choice && feedback && <span className="sr-only">{feedback}</span>}
    </Button>
    {choice ? <div className="rich-answer-choice-details">{preview}{messages}</div> : messages}
  </div>;
}
interface RichAnswerProps {
  readonly source: string; readonly complete: boolean; readonly stateKey: string; readonly locale: string;
  readonly renderMedia?: (node: RichNode) => ReactNode;
  readonly onSend?: (text: string, receiptKey: string) => Promise<boolean>;
  readonly renderMarkdown: (source: string, id: string) => ReactNode;
}
/** The host supplies the exact task; generated content can only request a text send. */
export function RichAnswer(props: RichAnswerProps) { return <RichAnswerDocument key={props.stateKey} {...props} />; }
function RichAnswerDocument({ source, complete, stateKey, locale, renderMarkdown, renderMedia, onSend }: RichAnswerProps) {
  const language = locale === 'en-XA' ? locale : locale.startsWith('zh') ? 'zh-CN' : 'en';
  const parser = useRef(new RichAnswerStream());
  const doc = useMemo(() => parser.current.update(source, complete), [source, complete]);
  const edited = useSyncExternalStore(memory.subscribe, () => memory.get(stateKey));
  useEffect(() => {
    void memory.load();
    const save = () => memory.flushSync();
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      void memory.flush();
    };
  }, []);
  const values = richResolvedValues(doc, edited);
  const change = (key: string, v: RichValue) => memory.set(stateKey, { [key]: v });
  const apply = (node: RichNode) => memory.set(stateKey, richAction(node, values));
  const render = (id: string): ReactNode => {
    const node = doc.nodes.get(id);
    if (!node) return null;
    const result = renderContent(id),
      visual = richVisualStyle(node, palette);
    if (!isValidElement(result) || !Object.keys(visual).length) return result;
    const element = result as ReactElement<{ style?: CSSProperties }>;
    const media = ['image', 'video', 'audio'].includes(node.kind);
    const box = { ...visual };
    if (media) for (const key of ['height', 'minHeight', 'maxHeight']) delete box[key];
    // The same answer is read on phones: fixed widths never exceed the available width.
    if (typeof box.width === 'number' && box.maxWidth === undefined) box.maxWidth = '100%';
    if (typeof box.minWidth === 'number') box.minWidth = `min(${box.minWidth}px, 100%)`;
    const variables: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(visual))
      variables[`--rich-${key}`] =
        typeof value === 'number' &&
        !['fontWeight', 'opacity', 'flexGrow', 'flexShrink'].includes(key) &&
        !(key === 'lineHeight' && value <= 4)
          ? `${value}px`
          : value;
    return cloneElement(element, {
      style: {
        ...element.props.style,
        ...box,
        lineHeight:
          typeof visual.lineHeight === 'number' && visual.lineHeight > 4
            ? `${visual.lineHeight}px`
            : visual.lineHeight,
        ...variables,
      } as CSSProperties,
    });
  };
  const renderContent = (id: string): ReactNode => {
    const node = doc.nodes.get(id);
    if (!node) return null;
    if (richCalculationUnavailable(node, values))
      return (
        <p className="rich-answer-caption" role="status">
          {complete ? translate(language, 'richAnswer.calculationUnavailable') : '…'}
        </p>
      );
    const bind = richString(node, 'bind', id),
      label = richString(node, 'label');
    const children = node.children.map((child) => <Fragment key={child}>{render(child)}</Fragment>);
    if (['image', 'video', 'audio'].includes(node.kind) && renderMedia)
      return (
        <div className="rich-answer-content rich-answer-media">
          {renderMedia(node)}
          {richString(node, 'caption') && (
            <div className="rich-answer-caption">{richString(node, 'caption')}</div>
          )}
        </div>
      );
    const md = richMarkdown(node);
    if (md !== null)
      return (
        <div data-rich-node={id} className="rich-answer-content">
          {renderMarkdown(md, id)}
          {richString(node, 'caption') && (
            <div className="rich-answer-caption">{richString(node, 'caption')}</div>
          )}
        </div>
      );
    switch (node.kind) {
      case 'svg': {
        const vector = richVector(node, palette);
        return (
          <svg
            role="img"
            aria-label={label || richString(node, 'alt')}
            viewBox={vector.viewBox}
            // Unpainted shapes take the host text color instead of SVG's default black.
            style={{ width: '100%', height: 'auto', display: 'block', fill: 'currentColor' }}
          >
            {vector.shapes.map(({ type, props: { fill, stroke, ...props }, text }, index) =>
              // Theme tokens only resolve as CSS, not as SVG presentation attributes.
              createElement(type, { ...props, style: { fill, stroke }, key: index }, text),
            )}
          </svg>
        );
      }
      case 'heading':
        return <h3 className="rich-answer-heading">{richLabel(node, values)}</h3>;
      case 'text':
        return <p className="rich-answer-text">{richLabel(node, values)}</p>;
      case 'icon': {
        const name = richString(node, 'name');
        const Icon = Object.prototype.hasOwnProperty.call(answerIcons, name)
          ? answerIcons[name as keyof typeof answerIcons]
          : Info;
        return (
          <div className="rich-answer-icon-row">
            <Icon
              size={richNumber(node, 'size', 20)}
              strokeWidth={richNumber(node, 'strokeWidth', 1.75)}
              aria-hidden="true"
            />
            <div>
              <strong>{label || name}</strong>
              {richString(node, 'text') && (
                <p className="rich-answer-text">{richString(node, 'text')}</p>
              )}
            </div>
          </div>
        );
      }
      case 'divider':
        return <hr className="rich-answer-divider" />;
      case 'stack':
      case 'row':
      case 'grid':
      case 'group': {
        const isChoiceGroup = (node.kind === 'row' || node.kind === 'grid')
          && node.children.length > 1
          && node.children.every((childId) => {
            const child = doc.nodes.get(childId);
            return child?.kind === 'button'
              && child.props.send !== undefined
              && !('open' in child.props || 'call' in child.props);
          });
        const container = (
          <div
            data-rich-node={id}
            data-choice-layout={isChoiceGroup ? (node.props.weights || node.props.layout === 'aside' ? 'fixed' : 'flow') : undefined}
            className={`rich-answer-layout rich-answer-${node.kind}${Array.isArray(node.props.weights) ? ' rich-answer-grid' : ''}${richString(node, 'layout') === 'aside' ? ' rich-answer-aside' : ''}${isChoiceGroup ? ' rich-answer-choices' : ''}`}
            style={
              {
                '--rich-mobile-columns': richNumber(node, 'mobileColumns', 1),
                '--rich-ratio': Array.isArray(node.props.weights)
                  ? node.props.weights
                      .filter((v) => typeof v === 'number' && v > 0)
                      .map((v) => `minmax(0, ${v}fr)`)
                      .join(' ')
                  : undefined,
                '--rich-columns': Math.round(Math.max(1, richNumber(node, 'columns', 2))),
              } as CSSProperties
            }
          >
            <SendChoiceGroup.Provider value={isChoiceGroup}>{children}</SendChoiceGroup.Provider>
          </div>
        );
        return container;
      }
      case 'stat':
        return (
          <div className="rich-answer-stat">
            <div className="rich-answer-caption">{label}</div>
            <output>{richLabel(node, values)}</output>
          </div>
        );
      case 'range': {
        const range = richRange(node, values[bind]);
        return (
          <div className="rich-answer-control">
            <div className="rich-answer-control-label">
              <span>{label}</span>
              <output>
                {range.value}
                {richString(node, 'suffix')}
              </output>
            </div>
            <input type="range" className="rich-answer-range" aria-label={label}
              min={range.min} max={range.max} step={range.step} value={range.value}
              onChange={event => change(bind, Number(event.currentTarget.value))} />
          </div>
        );
      }
      case 'input':
        return (
          <label className="rich-answer-control">
            {label}
            <input className="rich-answer-input"
              aria-label={label}
              value={String(values[bind] ?? '')}
              placeholder={richString(node, 'placeholder')}
              maxLength={4096}
              onChange={(event) => change(bind, event.currentTarget.value)}
            />
          </label>
        );
      case 'check':
        return (
          <label className="rich-answer-check">
            <input
              type="checkbox"
              checked={Boolean(values[bind])}
              onChange={(event) => change(bind, event.target.checked)}
            />
            <span>{label || richString(node, 'text')}</span>
          </label>
        );
      case 'select':
        return (
          <label className="rich-answer-control">
            {label}
            <select
              className="rich-answer-select"
              value={String(values[bind] ?? '')}
              onChange={(event) => change(bind, event.target.value)}
            >
              <option value="" disabled>
                {richString(node, 'placeholder', label)}
              </option>
              {richOptions(node).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        );
      case 'button':
        if (node.props.send !== undefined) return <RichSendAction node={node} text={richSendText(node, values)}
          receiptKey={`${stateKey}:sent:${id}`} ready={complete && !doc.issues} locale={locale} onSend={onSend} />;
        return (
          <Button type="button" tone="ghost" className="rich-answer-button" onClick={() => apply(node)}>
            {label || richString(node, 'text')}
          </Button>
        );
      case 'form':
        if (node.props.send !== undefined) return <div className="rich-answer-layout rich-answer-stack">{children}
          <RichSendAction node={node} text={richSendText(node, values)} receiptKey={`${stateKey}:sent:${id}`}
            ready={complete && !doc.issues} locale={locale} onSend={onSend} /></div>;
        return (
          <form
            className="rich-answer-layout rich-answer-stack"
            onSubmit={(event) => {
              event.preventDefault();
              apply(node);
            }}
          >
            {children}
            {label && (
              <Button type="submit" className="rich-answer-button">
                {label}
              </Button>
            )}
          </form>
        );
      case 'details':
        return (
          <details
            open={Boolean(values[bind])}
            onToggle={(event) => {
              if (Boolean(values[bind]) !== event.currentTarget.open)
                change(bind, event.currentTarget.open);
            }}
          >
            <summary>{label}</summary>
            <div className="rich-answer-layout rich-answer-stack">{children}</div>
          </details>
        );
      case 'tabs': {
        const selected = node.children.includes(String(values[bind]))
          ? String(values[bind])
          : node.children[0];
        return (
          <div>
            <div className="rich-answer-tabs" role="tablist" aria-label={label}>
              {node.children.map((child) => (
                <Button
                  key={child}
                  role="tab"
                  aria-selected={selected === child}
                  tone="ghost"
                  className="rich-answer-button"
                  onClick={() => change(bind, child)}
                >
                  {richString(doc.nodes.get(child)!, 'label', child)}
                </Button>
              ))}
            </div>
            {node.children.map((child) => (
              <div key={child} role="tabpanel" hidden={selected !== child}>
                {render(child)}
              </div>
            ))}
          </div>
        );
      }
      case 'chart': {
        const data = richChart(node, values),
          min = Math.min(0, ...data.map((item) => item.value)),
          max = Math.max(0, ...data.map((item) => item.value)),
          span = max - min || 1;
        return (
          <figure className="rich-answer-chart">
            <figcaption>{label}</figcaption>
            {richString(node, 'variant') === 'line' ? (
              <AnswerLineChart
                data={data}
                label={label}
                node={node}
                color={richColor(node.props.color, palette)}
              />
            ) : null}
            {richString(node, 'variant') !== 'line' && (
              <dl>
                {data.map((item, i) => (
                  <div key={i}>
                    <div className="rich-answer-control-label">
                      <dt>{item.label}</dt>
                      <dd>{item.value}</dd>
                    </div>
                    {richString(node, 'variant') !== 'line' && (
                      <div className="rich-answer-track">
                        <div
                          style={{
                            backgroundColor:
                              richColor((node.props.colors as unknown[])?.[i], palette) ??
                              richColor(node.props.color, palette),
                            marginLeft: `${((Math.min(0, item.value) - min) / span) * 100}%`,
                            width: `${(Math.abs(item.value) / span) * 100}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </dl>
            )}
          </figure>
        );
      }
      default:
        return null;
    }
  };
  return (
    <div className="rich-answer" data-rich-answer>
      {doc.roots.map((id) => (
        <Fragment key={id}>{render(id)}</Fragment>
      ))}
      {doc.issues > 0 && (
        <p className="rich-answer-caption" role="status">
          {translate(language, 'richAnswer.incomplete')}
        </p>
      )}
    </div>
  );
}

function AnswerLineChart({
  data,
  label,
  node,
  color = 'currentColor',
}: {
  data: { label: string; value: number }[];
  label: string;
  node: RichNode;
  color?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver((entries) => { if (entries[0]) setWidth(entries[0].contentRect.width); });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const plot = richLinePlot(data, width, node.props);
  return (
    <div ref={ref}>
      <svg
        role="img"
        aria-label={`${label}. ${data.map((item) => `${item.label}: ${item.value}`).join(', ')}`}
        viewBox={`0 0 ${plot.width} ${plot.height}`}
        style={{ height: plot.height, maxHeight: 'none' }}
      >
        {plot.ticks.map((tick) => (
          <Fragment key={tick.value}>
            {node.props.showGrid !== false && (
              <line
                x1={plot.left}
                x2={plot.width - plot.right}
                y1={tick.y}
                y2={tick.y}
                className="rich-answer-chart-guide"
              />
            )}
            <text
              x={plot.left - 6}
              y={tick.y + 4}
              textAnchor="end"
              className="rich-answer-chart-axis"
            >
              {tick.label}
            </text>
          </Fragment>
        ))}
        <polyline
          style={{ fill: 'none', stroke: color }}
          strokeWidth={richNumber(node, 'strokeWidth', 2)}
          points={plot.points.map((p) => `${p.x},${p.y}`).join(' ')}
        />
        {plot.labels.map((tick, i) => (
          <text
            key={`label-${i}`}
            x={tick.x}
            y={plot.labelY}
            textAnchor="middle"
            className="rich-answer-chart-axis"
          >
            {tick.label}
          </text>
        ))}
        {plot.points.map((p, i) => (
          <Fragment key={i}>
            {node.props.showPoints !== false && (
              <circle
                cx={p.x}
                cy={p.y}
                r={richNumber(node, 'pointRadius', 3)}
                style={{ fill: color }}
              />
            )}
            {plot.showValues && (
              <text x={p.x} y={p.y - 10} textAnchor="middle" className="rich-answer-chart-value">
                {p.value}
              </text>
            )}
          </Fragment>
        ))}
      </svg>
    </div>
  );
}

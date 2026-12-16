'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme } from 'next-themes';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Cancel01Icon,
  FullScreenIcon,
  MinusSignIcon,
  PlusSignIcon,
} from '@hugeicons/core-free-icons';

type Diagram = { kind: 'loading' } | { kind: 'ready'; svg: string } | { kind: 'error'; error: Error };

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;

const LIGHT_THEME = {
  darkMode: false,
  background: 'transparent',
  fontFamily: 'inherit',
  fontSize: '14px',
  primaryColor: '#ffffff',
  primaryTextColor: '#171717',
  primaryBorderColor: '#bfa158',
  secondaryColor: '#f5f2ea',
  secondaryTextColor: '#171717',
  secondaryBorderColor: '#d6ccb0',
  tertiaryColor: '#faf6ec',
  tertiaryTextColor: '#171717',
  tertiaryBorderColor: '#ded5bd',
  lineColor: '#57534e',
  textColor: '#171717',
  mainBkg: '#ffffff',
  nodeBorder: '#bfa158',
  clusterBkg: '#f3efe5',
  clusterBorder: '#d8ceb2',
  edgeLabelBackground: '#f8f8f8',
  actorBkg: '#ffffff',
  actorBorder: '#a6822b',
  actorTextColor: '#171717',
  actorLineColor: '#a8a29e',
  signalColor: '#44403c',
  signalTextColor: '#171717',
  labelBoxBkgColor: '#faf6ec',
  labelBoxBorderColor: '#d8ceb2',
  labelTextColor: '#171717',
  loopTextColor: '#57534e',
  noteBkgColor: '#fef9e7',
  noteBorderColor: '#d8ceb2',
  noteTextColor: '#171717',
  activationBkgColor: '#f5ecd4',
  activationBorderColor: '#a6822b',
} as const;

const DARK_THEME = {
  darkMode: true,
  background: 'transparent',
  fontFamily: 'inherit',
  fontSize: '14px',
  primaryColor: '#232323',
  primaryTextColor: '#ededed',
  primaryBorderColor: '#75683a',
  secondaryColor: '#1d1c18',
  secondaryTextColor: '#ededed',
  secondaryBorderColor: '#4d462b',
  tertiaryColor: '#1a1915',
  tertiaryTextColor: '#ededed',
  tertiaryBorderColor: '#3f3a26',
  lineColor: '#a3a3a3',
  textColor: '#ededed',
  mainBkg: '#232323',
  nodeBorder: '#75683a',
  clusterBkg: '#141414',
  clusterBorder: '#3f3a26',
  edgeLabelBackground: '#191919',
  actorBkg: '#232323',
  actorBorder: '#918248',
  actorTextColor: '#ededed',
  actorLineColor: '#525252',
  signalColor: '#b5b5b5',
  signalTextColor: '#ededed',
  labelBoxBkgColor: '#26241b',
  labelBoxBorderColor: '#544c2d',
  labelTextColor: '#ededed',
  loopTextColor: '#c4c4c4',
  noteBkgColor: '#2b281c',
  noteBorderColor: '#75683a',
  noteTextColor: '#f2edd7',
  activationBkgColor: '#35311f',
  activationBorderColor: '#918248',
} as const;

const THEME_CSS =
  '[data-look="neo"].node rect,[data-look="neo"].cluster rect,[data-look="neo"].node polygon,[data-look="neo"].node circle,[data-look="neo"].node .outer-path{filter:none;}';

let renderer: Promise<typeof import('mermaid')> | undefined;
let renderQueue: Promise<unknown> = Promise.resolve();

function renderDiagram(id: string, chart: string, dark: boolean): Promise<string> {
  const run = async () => {
    const { default: mermaid } = await (renderer ??= import('mermaid'));
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      fontFamily: 'inherit',
      theme: 'base',
      themeVariables: dark ? DARK_THEME : LIGHT_THEME,
      themeCSS: THEME_CSS,
    });
    const { svg } = await mermaid.render(id, chart);
    return svg;
  };
  const job = renderQueue.then(run, run);
  renderQueue = job.catch(() => {});
  return job;
}

function extractDiagramTitle(chart: string): string | undefined {
  const match = chart.match(/^\s*accTitle:\s*(.+?)\s*$/m);
  return match?.[1];
}

function parseSvgWidth(svg: string): number | undefined {
  const match = svg.match(/viewBox="[^"]*?\s([0-9.]+)\s+[0-9.]+"/);
  if (!match) return undefined;
  const width = Number(match[1]);
  return Number.isFinite(width) && width > 0 ? width : undefined;
}

function clampZoom(value: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 100) / 100));
}

function MermaidModal({
  svg,
  title,
  onClose,
}: {
  svg: string;
  title: string;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const baseWidth = parseSvgWidth(svg);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        const dialog = dialogRef.current;
        const first = dialog?.querySelector<HTMLButtonElement>('button:enabled');
        const last = closeRef.current;
        if (!dialog || !first || !last) return;
        const edge = event.shiftKey ? first : last;
        if (document.activeElement === edge || !dialog.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setZoom((z) => clampZoom(z + ZOOM_STEP));
      } else if (event.key === '-') {
        event.preventDefault();
        setZoom((z) => clampZoom(z - ZOOM_STEP));
      } else if (event.key === '0') {
        event.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const scaledStyle = baseWidth
    ? { width: `${Math.round(baseWidth * zoom)}px` }
    : { width: `${Math.round(100 * zoom)}%` };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex flex-col bg-fd-background/95 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-fd-border bg-fd-card px-4 py-2.5">
        <span className="truncate text-sm font-medium text-fd-foreground">{title}</span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
            disabled={zoom <= ZOOM_MIN}
            aria-label="Zoom out"
            className="inline-flex size-8 items-center justify-center rounded-md border border-fd-border bg-fd-background text-fd-foreground transition-colors hover:bg-fd-accent disabled:opacity-40"
          >
            <HugeiconsIcon icon={MinusSignIcon} size={15} strokeWidth={1.75} color="currentColor" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            aria-label="Reset zoom"
            className="inline-flex h-8 min-w-14 items-center justify-center rounded-md border border-fd-border bg-fd-background px-2 text-xs font-medium tabular-nums text-fd-foreground transition-colors hover:bg-fd-accent"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
            disabled={zoom >= ZOOM_MAX}
            aria-label="Zoom in"
            className="inline-flex size-8 items-center justify-center rounded-md border border-fd-border bg-fd-background text-fd-foreground transition-colors hover:bg-fd-accent disabled:opacity-40"
          >
            <HugeiconsIcon icon={PlusSignIcon} size={15} strokeWidth={1.75} color="currentColor" aria-hidden="true" />
          </button>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close diagram viewer"
            className="ml-2 inline-flex size-8 items-center justify-center rounded-md border border-fd-border bg-fd-background text-fd-foreground transition-colors hover:bg-fd-accent"
          >
            <HugeiconsIcon icon={Cancel01Icon} size={15} strokeWidth={1.75} color="currentColor" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="flex flex-1 overflow-auto p-6 sm:p-10"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          className="m-auto shrink-0 rounded-xl border border-fd-border bg-[#f8f8f8] p-6 dark:bg-fd-card [&_svg]:block [&_svg]:h-auto [&_svg]:w-full [&_svg]:max-w-none!"
          style={scaledStyle}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>,
    document.body,
  );
}

export function Mermaid({ chart }: { chart: string }) {
  const id = `mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const { resolvedTheme } = useTheme();
  const [diagram, setDiagram] = useState<Diagram>({ kind: 'loading' });
  const [expanded, setExpanded] = useState(false);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const title = extractDiagramTitle(chart);
  const label = title ?? 'Diagram';

  useEffect(() => {
    if (!resolvedTheme) return;
    let active = true;
    void renderDiagram(id, chart, resolvedTheme === 'dark')
      .then((svg) => {
        if (active) setDiagram({ kind: 'ready', svg });
      })
      .catch((error) => {
        if (active) {
          setDiagram({
            kind: 'error',
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });
    return () => {
      active = false;
    };
  }, [chart, id, resolvedTheme]);

  const closeModal = useCallback(() => {
    setExpanded(false);
    expandButtonRef.current?.focus();
  }, []);

  if (diagram.kind === 'error') throw diagram.error;

  return (
    <figure
      className="not-prose my-6 overflow-hidden rounded-xl border border-fd-border bg-[#f8f8f8] dark:bg-fd-card"
      aria-busy={diagram.kind === 'loading'}
    >
      {diagram.kind === 'ready' ? (
        <div
          className="overflow-x-auto p-4 sm:p-6 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
          onClick={() => setExpanded(true)}
          style={{ cursor: 'zoom-in' }}
        >
          <div dangerouslySetInnerHTML={{ __html: diagram.svg }} />
        </div>
      ) : (
        <div className="flex min-h-44 flex-col items-center justify-center gap-2 p-6" role="status">
          <div className="h-2.5 w-36 animate-pulse rounded-full bg-fd-border" />
          <span className="text-xs text-fd-muted-foreground">Rendering diagram...</span>
        </div>
      )}
      <figcaption className="flex items-center justify-between gap-3 border-t border-fd-border px-4 py-2 text-xs text-fd-muted-foreground">
        <span className="truncate">{title ?? ''}</span>
        <button
          ref={expandButtonRef}
          type="button"
          disabled={diagram.kind !== 'ready'}
          onClick={() => setExpanded(true)}
          aria-label={`Expand ${label}`}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary disabled:pointer-events-none disabled:opacity-40"
        >
          <HugeiconsIcon icon={FullScreenIcon} size={13} strokeWidth={1.75} color="currentColor" aria-hidden="true" />
          <span>Expand</span>
        </button>
      </figcaption>
      {expanded && diagram.kind === 'ready' && (
        <MermaidModal
          svg={diagram.svg.replaceAll(id, `${id}-modal`)}
          title={label}
          onClose={closeModal}
        />
      )}
    </figure>
  );
}

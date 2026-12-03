export interface ScreenshotPlaceholderProps {
  title: string;
  description: string;
  screen?: string;
}

export function ScreenshotPlaceholder({
  title,
  description,
  screen,
}: ScreenshotPlaceholderProps) {
  return (
    <figure
      data-screenshot-placeholder="true"
      className="my-6 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-fd-border bg-fd-muted/40 px-6 py-10 text-center"
    >
      <span className="rounded-full border border-fd-border bg-fd-background px-2.5 py-0.5 text-xs font-medium text-fd-muted-foreground">
        Screenshot placeholder
      </span>
      <p className="m-0 text-sm font-semibold text-fd-foreground">{title}</p>
      <p className="m-0 max-w-lg text-sm text-fd-muted-foreground">{description}</p>
      {screen ? (
        <p className="m-0 font-mono text-xs text-fd-muted-foreground/80">{screen}</p>
      ) : null}
    </figure>
  );
}

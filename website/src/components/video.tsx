export interface VideoProps {
  src: string;
  title: string;
  poster?: string;
  caption?: string;
}

export function Video({ src, title, poster, caption }: VideoProps) {
  return (
    <figure className="my-6 overflow-hidden rounded-xl border border-fd-border bg-fd-card">
      <video
        src={src}
        poster={poster}
        aria-label={title}
        controls
        playsInline
        preload="metadata"
        className="m-0 block h-auto w-full bg-black"
      />
      {caption && (
        <figcaption className="border-t border-fd-border px-4 py-2.5 text-sm text-fd-muted-foreground">
          {caption}
        </figcaption>
      )}
    </figure>
  );
}

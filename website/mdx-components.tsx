import defaults from 'fumadocs-ui/mdx';
import { ImageZoom, type ImageZoomProps } from 'fumadocs-ui/components/image-zoom';
import type { MDXComponents } from 'mdx/types';
import { Mermaid } from '@/components/mermaid';
import { ScreenshotPlaceholder } from '@/components/screenshot-placeholder';
import { Video } from '@/components/video';

export function useMDXComponents(components: MDXComponents): MDXComponents {
  return {
    ...defaults,
    img: (props) => (
      <ImageZoom
        {...(props as ImageZoomProps)}
        className="rounded-xl border border-fd-border"
      />
    ),
    Mermaid,
    ScreenshotPlaceholder,
    Video,
    ...components,
  };
}

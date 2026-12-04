import defaults from 'fumadocs-ui/mdx';
import type { MDXComponents } from 'mdx/types';
import { Mermaid } from '@/components/mermaid';
import { ScreenshotPlaceholder } from '@/components/screenshot-placeholder';
export function useMDXComponents(components: MDXComponents): MDXComponents { return { ...defaults, Mermaid, ScreenshotPlaceholder, ...components }; }

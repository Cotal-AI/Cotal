import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { HugeiconsIcon } from '@hugeicons/react';
import { BookOpen01Icon, Layers01Icon } from '@hugeicons/core-free-icons';
import { source } from '@/lib/source';

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <DocsLayout
      tree={source.getPageTree()}
      tabs={[
        {
          icon: <HugeiconsIcon icon={BookOpen01Icon} size={16} strokeWidth={1.5} color="currentColor" aria-hidden="true" />,
          title: 'Docs',
          description: 'Guides, apps, and workspace setup',
          url: '/docs/what-is-cotal/',
          urls: new Set(source.getPages().filter(page => page.slugs[0] === 'docs').map(page => page.url)),
        },
        {
          icon: <HugeiconsIcon icon={Layers01Icon} size={16} strokeWidth={1.5} color="currentColor" aria-hidden="true" />,
          title: 'API Reference',
          description: 'CLI, tools, config, SDK, and HTTP',
          url: '/api-reference/overview/',
          urls: new Set(source.getPages().filter(page => page.slugs[0] === 'api-reference' || page.slugs[0] === 'api').map(page => page.url)),
        },
      ]}
      nav={{
        title: <><img src="/favicon.svg" width="24" height="24" alt="" /> Cotal</>,
        url: '/docs/what-is-cotal/',
      }}
      githubUrl="https://github.com/Cotal-AI/Cotal"
    >
      {children}
    </DocsLayout>
  );
}

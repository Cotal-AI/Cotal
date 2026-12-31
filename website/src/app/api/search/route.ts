import { source } from '@/lib/source';
import { createFromSource } from 'fumadocs-core/search/server';
export const dynamic = 'force-static';
// The index is exported as one static file, and the host deploys no file over 25 MiB. Search
// never sorts by a field, so the sort tables stay out of the file.
export const { staticGET: GET } = createFromSource(source, {
 sort: { enabled: false },
 buildIndex: page => ({ id: page.url, title: page.data.title, description: page.data.description,
 breadcrumbs: [page.slugs[0] === 'api-reference' ? 'API Reference' : 'Docs'],
 structuredData: page.data.structuredData, url: page.url }),
});

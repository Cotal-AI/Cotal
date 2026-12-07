import { docs } from '../../.source/server';
import { navigation } from '../generated/navigation.mjs';
import { httpOperations } from '../generated/http-operations.mjs';
import { httpReferences } from '../http-references.js';
import { loader } from 'fumadocs-core/source';
import { openapiPlugin } from 'fumadocs-openapi/server';
import { buildNavigationTree } from './navigation';
import { renderPageIcon } from './page-icons';

const overviewUrls = new Set(httpReferences.map(reference => `/${reference.base}`));

export const source = loader({
  baseUrl: '/',
  source: docs.toFumadocsSource(),
  plugins: [openapiPlugin()],
  icon(name) {
    return renderPageIcon(name);
  },
  pageTree: {
    transformers: [{
      file(node) {
        const url = node.url.replace(/\/$/, '');
        const operation = httpOperations[url];
        if (operation) node.name = operation.sidebarTitle;
        else if (overviewUrls.has(url)) node.name = 'Overview';
        return node;
      },
      root: (root) => buildNavigationTree(root, navigation),
    }],
  },
});

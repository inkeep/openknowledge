import { defineDocs } from 'fumadocs-mdx/macro';
import { docsSchema } from './docs-schema';

export const docs = defineDocs({
  dir: '.isolated-content',
  docs: {
    async: false,
    schema: docsSchema,
    postprocess: { includeProcessedMarkdown: false },
  },
});

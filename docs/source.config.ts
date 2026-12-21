import path from 'node:path';
import { remarkMdxMermaid } from 'fumadocs-core/mdx-plugins';
import { defineConfig, defineDocs, frontmatterSchema } from 'fumadocs-mdx/config';
import { remarkAutoTypeTable } from 'fumadocs-typescript';
import { mdxSnippet } from 'remark-mdx-snippets';
import { z } from 'zod';
import {
  isHtmlPreview,
  type PreviewNode,
  reviewedHtmlPreviewProps,
} from './src/lib/html-preview-catalogue';

export const docs = defineDocs({
  dir: process.env.OK_DOCS_BUILD_PROFILE ? '.isolated-content' : 'content',
  docs: {
    schema: frontmatterSchema.extend({
      sidebarTitle: z.string().optional(),
      keywords: z.string().optional(),
      footer: z.boolean().optional(),
    }),
  },
});

function remarkHtmlPreview() {
  return (tree: unknown, file: { path?: string }) => {
    const visit = (node: PreviewNode | null) => {
      if (!node || !Array.isArray(node.children)) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i] as PreviewNode;
        if (isHtmlPreview(child)) {
          const source = file.path ? path.relative(process.cwd(), file.path) : undefined;
          const props = reviewedHtmlPreviewProps(child.value ?? '', source);
          node.children[i] = {
            type: 'mdxJsxFlowElement',
            name: 'HtmlPreview',
            attributes: Object.entries(props).map(([name, value]) => ({
              type: 'mdxJsxAttribute',
              name,
              value,
            })),
            children: [],
          } as unknown;
        } else {
          visit(child);
        }
      }
    };
    visit(tree as PreviewNode);
  };
}

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [
      remarkHtmlPreview,
      remarkAutoTypeTable,
      remarkMdxMermaid,
      [mdxSnippet, { snippetsDir: path.resolve(process.cwd(), '_snippets') }],
    ],
    rehypeCodeOptions: {
      inline: 'tailing-curly-colon',
      themes: {
        dark: 'houston',
        light: 'github-light-high-contrast',
      },
    },
  },
});

import path from 'node:path';
import { remarkMdxMermaid } from 'fumadocs-core/mdx-plugins';
import { defineConfig, remarkInclude } from 'fumadocs-mdx/config';
import type { Root } from 'mdast';
import type { MdxJsxFlowElement } from 'mdast-util-mdx';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

const remarkSnippets: Plugin<[], Root> = function () {
  const include = remarkInclude.call(this);
  return (...args) => {
    const [tree] = args;
    visit(tree, 'mdxJsxFlowElement', (node: MdxJsxFlowElement) => {
      if (node.name !== 'Snippet') return;
      const source = node.attributes.find((attr) => 'name' in attr && attr.name === 'file');
      if (typeof source?.value !== 'string')
        throw new Error('Snippet requires a literal file name');
      node.name = 'include';
      node.attributes = [];
      const value = path.resolve('_snippets', source.value);
      node.children = [{ type: 'paragraph', children: [{ type: 'text', value }] }];
    });
    return include(...args);
  };
};

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [remarkMdxMermaid, remarkSnippets],
    rehypeCodeOptions: {
      inline: 'tailing-curly-colon',
      themes: {
        dark: 'houston',
        light: 'github-light-high-contrast',
      },
    },
  },
});

export const READ_SCOPE = {
  within: 'docs',
  tests: [
    'app/llms-full.txt/route.test.ts',
    'lib/markdown-fidelity.test.ts',
    'lib/mdx-serializer-registry.test.ts',
  ],
  reads: 'The Markdown corpus and the snippets expanded by its serializer',
  include: ['docs/content/**/*.{md,mdx}', 'docs/_snippets/skill-update-states.mdx'],
};

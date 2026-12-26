export const ROUND_READS = {
  test: './markdown-fidelity.real-source.test.ts',
  reads:
    'every page, navigation file and snippet that the Fumadocs plugin loads with its configuration, and the routes and the manifest of the site',
  include: [
    'docs/content/**',
    'docs/_snippets/**',
    'docs/source.config.ts',
    'docs/microfrontends.json',
    'docs/package.json',
  ],
};

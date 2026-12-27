import { fileURLToPath } from 'node:url';
import { defineDesignSystem } from 'openstylus/config';

export default defineDesignSystem({
  namespace: 'docs',
  root: fileURLToPath(new URL('..', import.meta.url)),
  tokens: {
    sources: ['./app/global.css', './design-system/primitives.css'],
    scopes: {
      ':root': { name: 'light' },
      '.dark': { name: 'dark' },
      '@theme': { name: 'theme' },
      '@theme inline': { name: 'theme-inline' },
      '.ok-overview': { name: 'overview' },
      '.dark .ok-overview': { name: 'overview-dark' },
    },
    externalPrefixes: [
      '--color-fd-',
      '--fd-',
      '--font-',
      '--available-height',
      '--anchor-width',
      '--transform-origin',
    ],
    forbidOpacityModifiers: [
      { token: '--color-slide-muted', contexts: ['text', 'placeholder'] },
      { token: '--color-fd-muted-foreground', contexts: ['text', 'placeholder'] },
    ],
  },
  members: {
    MarketingButton: {
      kind: 'component',
      source: './components/marketing-button.tsx',
      description: 'Primary or outline action that renders a link when given an href.',
      variants: {
        axes: {
          variant: { values: ['primary', 'outline'], default: 'primary' },
          size: { values: ['sm', 'md'], default: 'md' },
        },
      },
    },
    DownloadSplitButton: {
      kind: 'component',
      source: './components/download-split-button.tsx',
      description: 'Platform-aware download link with a menu for other installers and the web app.',
      variants: {
        axes: {
          variant: { values: ['pill', 'compact'], default: 'pill' },
          cta: { values: ['docs-content', 'docs-sidebar'] },
        },
      },
    },
    DotTexture: {
      kind: 'component',
      source: './components/dot-texture.tsx',
      description: 'Decorative dot mask for the left or right edge of a page.',
      variants: { axes: { variant: { values: ['left', 'right'] } } },
    },
    GitHubIcon: {
      kind: 'asset',
      source: './components/icons/github.tsx',
      description: 'GitHub mark that inherits the surrounding text color.',
    },
    OkWordmark: {
      kind: 'asset',
      source: './components/ok-wordmark.tsx',
      description:
        'The OpenKnowledge canonical wordmark with its baked mark fills. Place it, never re-theme it.',
    },
  },
});

import { fileURLToPath } from 'node:url';
import { defineDesignSystem } from 'openstylus/config';

export default defineDesignSystem({
  namespace: 'docs',
  root: fileURLToPath(new URL('..', import.meta.url)),
  tokens: {
    sources: ['./app/global.css'],
    scopes: {
      ':root': { name: 'light' },
      '.dark': { name: 'dark' },
      '@theme': { name: 'theme' },
      '@theme inline': { name: 'theme-inline' },
      '.ok-overview': { name: 'overview' },
      '.dark .ok-overview': { name: 'overview-dark' },
    },
    externalPrefixes: ['--color-fd-', '--fd-', '--font-'],
    forbidOpacityModifiers: [
      { token: '--color-slide-muted', contexts: ['text', 'placeholder'] },
      { token: '--color-fd-muted-foreground', contexts: ['text', 'placeholder'] },
    ],
  },
});

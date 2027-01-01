import { accessSync } from 'node:fs';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import { appBrowserVitestConfig, PARK_POINTER_SETUP_FILE } from './vitest.browser.config.ts';

const { test } = appBrowserVitestConfig;

const include = [
  'src/cloud-web/CommandPalette.leave.browser.test.tsx',
  'src/components/EditorArea.covered-actions.browser.test.tsx',
  'src/components/EditorPane.chats-not-loaded.browser.test.tsx',
  'src/components/FileTree.drag-expansion.browser.test.tsx',
  'src/components/acp/ThreadView.pending-send.browser.test.tsx',
  'src/editor/TiptapEditor.key-after-click.browser.test.ts',
  'src/editor/visual-caret.browser.test.ts',
];
for (const file of include) accessSync(new URL(file, import.meta.url));

export default defineConfig({
  ...appBrowserVitestConfig,
  test: {
    ...test,
    maxWorkers: 1,
    include,
    browser: {
      ...test.browser,
      provider: playwright({
        launchOptions: {
          proxy: { server: 'http://127.0.0.1:1', bypass: 'localhost,127.0.0.1,::1' },
        },
      }),
      instances: [
        { browser: 'firefox', setupFiles: [PARK_POINTER_SETUP_FILE] },
        { browser: 'webkit', setupFiles: [PARK_POINTER_SETUP_FILE] },
      ],
    },
  },
});

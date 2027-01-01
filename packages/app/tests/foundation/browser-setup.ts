import '@/lib/react-commit-hook';
import './react-owner-stacks';
import './browser-lazy-preload';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import './browser-setup.css';
import '@/lib/i18n';
import './browser-uncaught-errors';
import './browser-storage-lifecycle';
import './browser-network-check';
import './browser-page-handover';
import './animation-speed';
import '@/lib/data/unanswered-public-api.test-helper';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { commands, server } from 'vitest/browser';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';

if (server.browser === 'chromium') await commands.collectGarbageEveryFiftyFiles();

installOwnLinkHandOffInThisPage({ fileNotOpened: () => {}, linkNotOpened: () => {} });

afterEach(() => {
  cleanup();
});

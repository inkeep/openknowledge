import { expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import { onceInFrame } from '@/test-utils/page-in-frame.test-helper';
import { afterBodyStylesheets } from './after-body-stylesheets';

const STYLED = 'rgb(1, 2, 3)';
const UNSTYLED = 'rgb(0, 0, 0)';

test.for([
  ['as soon as a stylesheet on the way has loaded', 200, false, { color: STYLED, loaded: false }],
  ['as soon as a stylesheet has failed', 503, false, { color: UNSTYLED, loaded: false }],
  [
    'with the page when a stylesheet had failed before the app came and left no sheet',
    503,
    true,
    { color: UNSTYLED, loaded: true },
  ],
] as const)('the app starts %s', async ([, status, comesLate, start]) => {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: '/late.css',
    contentType: 'text/css',
    status,
    body: `body { color: ${STYLED} }`,
  });

  const started = await onceInFrame(
    '<body><link rel="stylesheet" href="/late.css">',
    'link',
    async (link, page) => {
      if (comesLate) {
        await new Promise((failed) => link.addEventListener('error', failed));
        Object.defineProperty(link, 'sheet', { value: null });
      }
      await new Promise<void>((resolve) => afterBodyStylesheets(page, resolve));
      return {
        color: page.getComputedStyle(page.document.body).color,
        loaded: page.document.readyState === 'complete',
      };
    },
  );

  expect(started).toEqual(start);
});

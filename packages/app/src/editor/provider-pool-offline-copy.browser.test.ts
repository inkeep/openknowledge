import { expect, test, vi } from 'vitest';
import { ServedPage } from './served-page.test-helper';

vi.mock('./recovered-edits-notice', { spy: true });

test('a page closed while this browser was still creating its copy opens again without a connection', async () => {
  const page = new ServedPage('cloud');
  const attach = page.holdStoredCopyLookup();
  await page.opens();
  await page.connects();
  page.server.takes();
  await new Promise<void>((closed) => {
    page.whileNextCopyLoads = () => {
      page.pool.close(page.name);
      closed();
    };
    attach();
  });
  await page.kept();

  const later = new ServedPage('cloud', undefined, page.name);
  expect(await later.pool.listLocalCopies()).toContain(page.name);
  await later.opens();
  expect(later.source.toString()).toBe('Saved.\n');
});

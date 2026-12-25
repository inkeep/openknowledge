import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { movePathRequest } from '../../tests/integration/test-harness';
import { readRecoveredEdits } from './recovered-edits';
import { windowsOnAServer } from './windows-on-a-server.test-helper';

const windows = windowsOnAServer();

test('moving a closed page and an open one says nothing is unsaved once the server has what was typed and deleted in them', async () => {
  const window = await windows.openWindow();
  const pages = await windows.show(
    window,
    await windows.createPage('Old words and more.\n'),
    await windows.createPage('Old words and more.\n'),
  );
  for (const page of pages) {
    const source = page.provider.document.getText('source');
    source.insert(0, 'New words. ');
    await windows.untilServerHas(page.documentPath, 'New words. Old words and more.');
    source.delete(source.toString().indexOf(' and more'), ' and more'.length);
    await windows.untilServerHas(page.documentPath, 'New words. Old words.');
    await windows.untilSaved(page);
  }
  await windows.untilNothingWaits(window);
  window.close(pages[0].documentPath);

  for (const { documentPath: fromPath } of pages) {
    const toPath = `moved-${randomUUID()}.md`;
    const answer = await movePathRequest(windows.server, { kind: 'file', fromPath, toPath });
    expect(answer.ok).toBe(true);
    await window.renameAndClearPersistence(fromPath, toPath);
    expect(window.documentPathsUncommitted()).toEqual([]);

    const [moved] = await windows.show(window, toPath);
    expect(moved.provider.document.getText('source').toString()).toBe('New words. Old words.\n');
    await windows.untilNothingWaits(window);
  }
  expect(await readRecoveredEdits(windows.recoveryScope())).toEqual([]);
});

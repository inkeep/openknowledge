import { expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { openFilePicker } from './file-picker';

test('a picked file still arrives when the browser frees unused memory while the dialog is open', async () => {
  const picked: string[] = [];
  const choose = document.createElement('button');
  choose.textContent = 'Choose a file';
  choose.addEventListener('click', () =>
    openFilePicker({
      multiple: false,
      onFiles: (files) => {
        picked.push(...files.map((file) => file.name));
      },
    }),
  );
  document.body.append(choose);
  onTestFinished(() => choose.remove());
  const browser = cdp();
  await browser.send('Page.enable');
  await browser.send('Page.setInterceptFileChooserDialog', { enabled: true });
  onTestFinished(async () => {
    await browser.send('Page.setInterceptFileChooserDialog', { enabled: false });
  });
  const opened = Promise.withResolvers<{ backendNodeId?: number }>();
  browser.on('Page.fileChooserOpened', opened.resolve);
  onTestFinished(() => {
    browser.off('Page.fileChooserOpened', opened.resolve);
  });

  await page.getByRole('button', { name: 'Choose a file' }).click();
  const { backendNodeId } = await opened.promise;
  await browser.send('HeapProfiler.collectGarbage');
  await browser.send('DOM.setFileInputFiles', { files: ['/picked/note.txt'], backendNodeId });

  await expect.poll(() => picked).toEqual(['note.txt']);
});

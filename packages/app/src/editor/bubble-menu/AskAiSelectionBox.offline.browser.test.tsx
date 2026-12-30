import { expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { openWebWindow } from '@/components/web-window.test-helper';
import { toast } from '@/lib/toast';

const BOX = '/src/editor/bubble-menu/AskAiBox.tsx';
const PASSAGE = 'The trail ends at the lake.';

async function askAboutThePassage() {
  const line = page.getByText(PASSAGE, { exact: true });
  await expect.element(line).toBeVisible();
  await line.click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect.poll(() => commands.servedPathsRequested()).toContain(BOX);
}

test('when the box Ask AI cannot load, the page and its marked text stay for another try, and a page opened meanwhile hears nothing of it', async () => {
  const notice = page.getByText("Couldn't load part of the app");
  const logged = vi.spyOn(console, 'warn');
  onTestFinished(() => logged.mockRestore());
  onTestFinished(() => commands.stopServingPathBytes());
  await openWebWindow({ documents: { 'note.md': PASSAGE, 'camp.md': 'Bring a tent.' } });

  await commands.servePathBytes({
    pathname: BOX,
    contentType: 'text/javascript',
    body: { pending: true },
  });
  await askAboutThePassage();
  location.hash = '#/camp.md';
  await expect.element(page.getByText('Bring a tent.', { exact: true })).toBeVisible();
  await commands.stopServingPathBytes();
  await expect
    .poll(() => logged.mock.calls.map(([text]) => text))
    .toContain('[ask-ai] the question box did not load');
  toast.show({ title: 'A later notice', tone: 'success' });
  await expect.element(page.getByText('A later notice')).toBeVisible();
  expect(notice.query()).toBeNull();

  await commands.servePathBytes({
    pathname: BOX,
    status: 404,
    contentType: 'text/plain',
    body: 'Not Found',
  });
  location.hash = '#/note.md';
  await askAboutThePassage();
  await expect.element(notice).toBeVisible();
  expect(page.getByText(PASSAGE, { exact: true }).query()).not.toBeNull();
  await userEvent.keyboard('Why here?');
  await expect.poll(() => window.getSelection()?.toString()).toBe(PASSAGE);

  await commands.stopServingPathBytes();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expect.element(page.getByRole('textbox', { name: 'Ask about this passage' })).toHaveFocus();
});

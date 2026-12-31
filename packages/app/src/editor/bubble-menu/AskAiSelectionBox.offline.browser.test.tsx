import { expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import {
  type AskAiAboutSelectionRequest,
  subscribeToAskAiAboutSelection,
} from '@/components/handoff/ask-ai-selection-events';
import { openWebWindow } from '@/components/web-window.test-helper';
import { toast } from '@/lib/toast';

const BOX = '/src/editor/bubble-menu/AskAiBox.tsx';
const PASSAGE = 'The trail ends at the lake.';

const BUTTONS_MISSING = {
  pathname: BOX,
  status: 404,
  contentType: 'text/plain',
  body: 'Not Found',
};

const notice = page.getByText("Couldn't load part of the app");
const send = page.getByRole('button', { name: 'Send', exact: true });
const question = page.getByRole('textbox', { name: 'Ask about this passage' });

async function askAboutThePassage() {
  const line = page.getByText(PASSAGE, { exact: true });
  await expect.element(line).toBeVisible();
  await line.click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect.element(question).toHaveFocus();
}

test('Enter sends a question when the buttons beside it cannot load', async () => {
  const requests: AskAiAboutSelectionRequest[] = [];
  onTestFinished(subscribeToAskAiAboutSelection((request) => requests.push(request)));
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes(BUTTONS_MISSING);
  await openWebWindow({ documents: { 'lake.md': PASSAGE } });

  await askAboutThePassage();
  await userEvent.keyboard('Why here?');
  await expect.element(notice).toBeVisible();
  expect(send.query()).toBeNull();
  await userEvent.keyboard('{Enter}');

  await expect.element(question).not.toBeInTheDocument();
  expect(requests).toEqual([
    expect.objectContaining({
      submit: true,
      note: expect.objectContaining({ text: 'Why here?' }),
      snapshot: expect.objectContaining({ markdown: PASSAGE }),
    }),
  ]);
});

test('a question stays and can be typed on when the buttons beside it cannot load, a page opened meanwhile hears nothing of it, and asking again brings the buttons', async () => {
  const logged = vi.spyOn(console, 'warn');
  onTestFinished(() => logged.mockRestore());
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: BOX,
    contentType: 'text/javascript',
    body: { pending: true },
  });
  await openWebWindow({ documents: { 'note.md': PASSAGE, 'camp.md': 'Bring a tent.' } });

  await askAboutThePassage();
  await expect.poll(() => commands.servedPathsRequested()).toContain(BOX);
  location.hash = '#/camp.md';
  await expect.element(page.getByText('Bring a tent.', { exact: true })).toBeVisible();
  await commands.stopServingPathBytes();
  await expect
    .poll(() => logged.mock.calls.map(([text]) => text))
    .toContain('[ask-ai] the question box did not load');
  toast.show({ title: 'A later notice', tone: 'success' });
  await expect.element(page.getByText('A later notice')).toBeVisible();
  expect(notice.query()).toBeNull();

  await commands.servePathBytes(BUTTONS_MISSING);
  location.hash = '#/note.md';
  await askAboutThePassage();
  await userEvent.keyboard('Why');
  await expect.element(notice).toBeVisible();
  await userEvent.keyboard(' here?');
  await expect.element(question).toHaveTextContent('Why here?');
  expect(page.getByText(PASSAGE, { exact: true }).query()).not.toBeNull();
  expect(page.getByRole('button', { name: 'Reload' }).query()).toBeNull();

  await commands.stopServingPathBytes();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expect.element(question).toHaveTextContent('Why here?');
  await expect.element(send).toBeVisible();
});

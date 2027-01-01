import { expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { beginExplicitRenameFocus, cancelRenameFocusIntent } from '@/editor/rename-focus-intent';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { openWebWindow } from './web-window.test-helper';

const CHATS = '/src/components/SessionsHost.tsx';
const PASSAGE = 'The trail ends at the lake.';

const holdsSelection = (field: Element) =>
  field.contains(document.getSelection()?.anchorNode ?? null);

test('typing right after asking about Markdown leaves the marked text, also before the chats have loaded and when a rename ends afterwards', async () => {
  playAnimationsAtTheirOwnSpeed();
  onTestFinished(async () => {
    cancelRenameFocusIntent();
    await commands.stopServingPathBytes();
    delete window.__OK_EDITOR_MODE__;
    localStorage.clear();
  });
  await commands.servePathBytes({
    pathname: CHATS,
    contentType: 'text/javascript',
    body: { pending: true },
  });
  await openWebWindow({ documents: { 'lake.md': PASSAGE } });
  await page.getByRole('button', { name: 'Markdown editor' }).click();
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await source.getByText(PASSAGE).click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  await expect.poll(() => commands.servedPathsRequested(), { timeout: 10_000 }).toContain(CHATS);
  expect(holdsSelection(source.element())).toBe(true);

  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  expect(holdsSelection(source.element())).toBe(false);
  await userEvent.keyboard('why here?');

  await expect.element(source).toHaveTextContent(PASSAGE);

  await source.getByText(PASSAGE).click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  expect(beginExplicitRenameFocus('lake.md')).not.toBeNull();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await userEvent.keyboard('why here?');
  cancelRenameFocusIntent();

  await expect.element(source).toHaveTextContent(PASSAGE);
});

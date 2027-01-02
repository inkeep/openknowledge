import { expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { beginExplicitRenameFocus, cancelRenameFocusIntent } from '@/editor/rename-focus-intent';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { LazySessionsHost } from './AgentsPanel';
import { openWebWindow } from './web-window.test-helper';

const CONNECTION = '/src/components/acp/AgentThreadClientBinder.tsx';
const PASSAGE = 'The trail ends at the lake.';

const holdsSelection = (field: Element) =>
  field.contains(document.getSelection()?.anchorNode ?? null);

test('words typed right after asking about Markdown go into the message box while the chats still connect, also while a page waits to be renamed, Undo there leaves the page alone, and the shortcut closes Agents once nothing is selected', async () => {
  playAnimationsAtTheirOwnSpeed();
  registerAgent({ source: 'custom', id: 'atlas', name: 'Atlas' });
  onTestFinished(async () => {
    cancelRenameFocusIntent();
    await commands.stopServingPathBytes();
    delete window.__OK_EDITOR_MODE__;
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
  await commands.servePathBytes({
    pathname: CONNECTION,
    contentType: 'text/javascript',
    body: { pending: true },
  });
  await LazySessionsHost.preload();
  await openWebWindow({ documents: { 'lake.md': PASSAGE } });
  await page.getByRole('button', { name: 'Markdown editor' }).click();
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await source.getByText(PASSAGE).click();
  await userEvent.keyboard('{End}!{Home}{Shift>}{End}{/Shift}');
  await expect
    .poll(() => commands.servedPathsRequested(), { timeout: 10_000 })
    .toContain(CONNECTION);
  expect(holdsSelection(source.element())).toBe(true);

  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  expect(holdsSelection(source.element())).toBe(false);
  expect(source.element().textContent).toContain(`${PASSAGE}!`);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(source.element().textContent).toContain(`${PASSAGE}!`);
  await userEvent.keyboard('why here?');

  await expect.element(source).toHaveTextContent(`${PASSAGE}!`);
  const input = page.getByTestId('agent-thread-composer').element();
  expect(input).toHaveFocus();
  expect(input.textContent).toBe('why here?');

  await source.getByText(`${PASSAGE}!`).click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  expect(beginExplicitRenameFocus('lake.md')).not.toBeNull();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await userEvent.keyboard('why here?');
  cancelRenameFocusIntent();

  await expect.element(source).toHaveTextContent(`${PASSAGE}!`);
  expect(input).toHaveFocus();
  expect(input.textContent).toBe('why here?why here?');
  await expect.element(page.getByTestId('agent-thread-pending-passage')).toHaveLength(1);

  await source.click();
  await userEvent.keyboard('{End}');
  await page.getByTestId('agent-thread-composer').click();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expect.element(page.getByTestId('agent-thread-composer')).not.toBeVisible();
});

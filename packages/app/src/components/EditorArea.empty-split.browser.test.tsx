import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, type Locator, page, userEvent } from 'vitest/browser';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { openEmptySplit, readyToType } from './EditorArea.empty-split.test-helper';
import { twoFrames } from './file-tree-window.test-helper';
import { paneButton } from './pane-window.test-helper';

beforeEach(() => localStorage.clear());

const panel = page.getByRole('button', { name: /^Hide panel/ });

async function pressBesidePanel(control: Locator) {
  await expect.element(panel).toBeVisible();
  await control.hover();
  const target = control.element();
  const box = target.getBoundingClientRect();
  await commands.mouse(['down']);
  try {
    await twoFrames();
    const underPointer = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    expect(target.contains(underPointer)).toBe(true);
    expect(panel.query()).not.toBeNull();
  } finally {
    await commands.mouse(['up']);
  }
}

test('the first click beside an open panel starts one file in the empty pane', async () => {
  const { empty, log, create, sentPaths } = await openEmptySplit('left');
  await pressBesidePanel(create);
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
  await readyToType();
  await userEvent.keyboard('Harbor{Enter}');
  await expect.element(empty.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  await expect.poll(() => sentPaths('create')).toHaveLength(1);
  await expect.element(log).toBeVisible();
  await expect.element(panel).toBeVisible();
});

test('the first click on a recent file opens it beside the page that had focus', async () => {
  const { empty, log } = await openEmptySplit('right');
  await paneButton('Agents').click();
  await log.click();
  await pressBesidePanel(empty.getByRole('link', { name: /Cove/ }));
  await expect.element(empty.getByText('Two gulls rest.')).toBeVisible();
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
  await expect.element(log).toBeVisible();
  await expect.element(panel).toBeVisible();
});

test('a press in the prompt box takes typing wherever it ends, and a starter fills the box on the first click', async () => {
  forgetAgentOffersForTests();
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
  const { empty, log } = await openEmptySplit('left');
  const box = empty.getByRole('textbox', { name: 'Ask an agent' });
  await box.hover();
  await commands.mouse(['down']);
  await log.hover();
  await commands.mouse(['up']);
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
  await userEvent.keyboard('x');
  await expect.element(box).toHaveTextContent('x');
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.keyboard('{Backspace}');
  await log.click();
  await pressBesidePanel(empty.getByRole('button', { name: 'Link related pages' }));
  await expect
    .element(box)
    .toMatchTextContent(/^Find pages in this brain that cover related topics/);
  await expect.element(box).toHaveFocus();
});

test('a right click and the Tab key choose the empty half too', async () => {
  const { empty, log, create } = await openEmptySplit('right');
  await create.click({ button: 'right' });
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
  await log.click();
  await expect.element(empty).not.toHaveAttribute('aria-current');
  const divider =
    document.querySelector<HTMLElement>('[data-editor-pane-resize-handle]') ?? expect.unreachable();
  divider.focus();
  await userEvent.keyboard('{Tab}');
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
});

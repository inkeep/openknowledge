import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from './pane-window.test-helper';

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { name, exact: true });
const tab = (path: string) => page.getByRole('button', { name: path, exact: true });
const activeTab = () =>
  document.querySelector('[data-editor-tab-sortable][data-active-tab="true"]')?.textContent;
const counts = page.getByRole('region', { name: 'Document statistics' });

function holdRendering() {
  const deliver = MessagePort.prototype.postMessage;
  const held: (() => void)[] = [];
  const release = () => {
    MessagePort.prototype.postMessage = deliver;
    for (const send of held.splice(0)) send();
  };
  onTestFinished(release);
  MessagePort.prototype.postMessage = new Proxy(deliver, {
    apply(target, port, args) {
      if (args.length === 1 && args[0] === null) held.push(() => Reflect.apply(target, port, args));
      else Reflect.apply(target, port, args);
    },
  });
  return { isHolding: () => held.length > 0, release };
}

function holdCountOf(source: string) {
  const send = Worker.prototype.postMessage;
  let release: (() => void) | undefined;
  const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: unknown[]
  ) {
    const count = () => Reflect.apply(send, this, args);
    if (args[0] === source) release = count;
    else count();
  });
  onTestFinished(() => spy.mockRestore());
  return { isHeld: () => release !== undefined, release: () => release?.() };
}

test('a page being left takes no click, typing or counts from the page that replaces it', async () => {
  const morning = heading('Morning');
  const evening = heading('Evening walk');
  await openPaneWindow({
    documents: ['morning.md', 'evening.md'],
    documentText: (path) => (path === 'morning.md' ? '# Morning' : '# Evening walk'),
  });
  await row('morning.md').dblClick();
  await expect.element(counts).toMatchTextContent('7 chars');

  const count = holdCountOf('# Evening walk');
  await row('evening.md').dblClick();
  await expect.element(evening).toBeVisible();
  await expect.poll(() => count.isHeld()).toBe(true);
  await expect
    .element(page.getByRole('region', { name: 'Editor status bar' }))
    .toHaveTextContent('');
  await expect.element(counts).not.toBeInTheDocument();
  count.release();
  await expect.element(counts).toMatchTextContent(/2 words.*12 chars.*~3 tokens/);

  const typeDuringTheSwitch = () => userEvent.keyboard('typed during the switch');
  const clickThenType = async (at: { x: number; y: number }) => {
    await userEvent.click(document.body, { position: at });
    await typeDuringTheSwitch();
  };
  const leave = async (
    open: () => Promise<void>,
    tryTheLeavingPage: (at: { x: number; y: number }) => Promise<void>,
  ) => {
    await tab('morning.md').click();
    await expect.element(morning).toBeVisible();
    await expect.element(counts).toMatchTextContent('7 chars');
    await morning.click();
    const rendering = holdRendering();
    await open();
    await expect.poll(activeTab).toMatch(/evening/);
    expect(rendering.isHolding()).toBe(true);
    await expect.element(row('evening.md')).toHaveAttribute('aria-selected', 'true');
    await expect.element(morning).toBeVisible();
    expect(evening.query()).toBeNull();
    await expect.element(counts).not.toBeInTheDocument();
    const box = morning.element().getBoundingClientRect();
    await tryTheLeavingPage({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect.element(morning).toHaveTextContent('Morning');
    expect(morning.element().closest('.ProseMirror')?.contains(document.activeElement)).toBe(false);
    rendering.release();
    await expect.element(evening).toBeVisible();
    expect(morning.query()).toBeNull();
    await expect.element(counts).toMatchTextContent('12 chars');
  };
  await leave(() => row('evening.md').click(), clickThenType);
  await leave(() => userEvent.keyboard('{Control>}{Tab}{/Control}'), typeDuringTheSwitch);

  await evening.click();
  await userEvent.keyboard('{End} home');
  await expect.element(heading('Evening walk home')).toBeVisible();
  await tab('morning.md').click();
  await expect.element(morning).toBeVisible();
  await expect.element(morning).toHaveTextContent('Morning');
});

test('two pages of one name side by side keep their own names, counts and selection, and open in a window of their own', async () => {
  const open = vi.fn<OkDesktopBridge['noteWindow']['open']>(async () => ({
    ok: true,
    outcome: 'created',
  }));
  await openPaneWindow({
    viewport: { width: 2400, height: 900 },
    documents: ['start.md', 'amber/page.md', 'river/page.md'],
    documentText: (path) => (path === 'amber/page.md' ? '# Amber' : '# River bank\n\nPebble'),
    members: {
      noteWindow: {
        open,
        dispatchToMain: async () => ({ ok: true }),
        onMainAction: () => () => {},
      },
    },
  });
  for (const [path, title] of [
    ['amber/page.md', 'Amber'],
    ['river/page.md', 'River bank'],
  ] as const) {
    window.location.hash = `#/${path}`;
    await expect.element(heading(title)).toBeVisible();
  }
  await tab('river/page.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const amberPane = page.getByRole('region', { name: 'pane 1', exact: true });
  const riverPane = page.getByRole('region', { name: 'pane 2', exact: true });
  for (const name of ['pane 1 page amber', 'pane 2 page river'])
    await expect.element(page.getByRole('group', { name, exact: true })).toBeVisible();

  await riverPane.getByText('Pebble', { exact: true }).tripleClick();
  await expect
    .element(riverPane.getByRole('region', { name: 'Selection statistics' }))
    .toMatchTextContent('6 chars');
  await amberPane.getByRole('heading', { name: 'Amber' }).click();
  await expect
    .element(amberPane.getByRole('region', { name: 'Document statistics' }))
    .toMatchTextContent('5 chars');

  await tab('amber/page.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in New Window' }).click();
  expect(open).toHaveBeenCalledExactlyOnceWith('amber/page.md', 'tab-menu');
  await expect.element(tab('amber/page.md')).toBeVisible();
});

test('a page opened from the search window in the other pane takes the keyboard away from the page one wrote on', async () => {
  await openPaneWindow({
    documents: ['morning.md', 'evening.md'],
    documentText: (path) => (path === 'morning.md' ? 'Coffee' : 'Tea'),
  });
  await row('morning.md').dblClick();
  await row('evening.md').dblClick();
  await tab('evening.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const pane = (position: number) =>
    page.getByRole('region', { name: `pane ${position}`, exact: true });
  const coffee = pane(1).getByText('Coffee', { exact: true });
  await coffee.click();
  await expect.element(pane(1)).toHaveAttribute('aria-current', 'true');
  await expect
    .poll(async () => {
      await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
      return getSelection()?.toString();
    })
    .toBe('Coffee');
  await userEvent.keyboard('{ControlOrMeta>}p{/ControlOrMeta}');
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  await userEvent.keyboard('evening.md');
  await expect
    .element(page.getByTestId('command-palette-nav-file-evening.md'))
    .toHaveAttribute('aria-selected', 'true');

  await userEvent.keyboard('{Enter}');
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(pane(2)).toHaveAttribute('aria-current', 'true');
  await userEvent.keyboard('x');

  await expect.element(coffee).toBeVisible();
  await expect.element(pane(2).getByText('Tea', { exact: true })).toBeVisible();
});

test('an empty page returned to after several others holds only its own words, in either mode', async () => {
  const others = ['written.md', 'second.md', 'third.md', 'fourth.md'];
  await openPaneWindow({
    documents: ['empty.md', ...others],
    documentText: (path) => (path === 'empty.md' ? '' : `# About ${path}\n\nMore words.`),
  });
  const editorsOnScreen = () =>
    [...document.querySelectorAll('[data-testid="editor-scroll-container"]')]
      .filter((container) => container.checkVisibility())
      .flatMap((container) => [
        ...container.querySelectorAll('.tiptap.ProseMirror:not(.composer-prosemirror)'),
      ])
      .map((editor) => editor.textContent);

  await row('empty.md').dblClick();
  await expect.element(page.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  await expect.poll(editorsOnScreen).toEqual(['']);
  for (const path of others) {
    await row(path).dblClick();
    await expect.element(heading(`About ${path}`)).toBeVisible();
  }
  await tab('empty.md').click();
  await expect.element(heading('About fourth.md')).not.toBeInTheDocument();
  await expect.poll(editorsOnScreen).toEqual(['']);

  const markdown = page.getByRole('button', { name: 'Markdown editor' });
  await markdown.click();
  await expect.element(markdown).toHaveAttribute('aria-pressed', 'true');
  await markdown.click();
  await expect.element(markdown).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('textbox', { name: 'Page content' }).click();
  await userEvent.keyboard('First words');
  await expect.poll(editorsOnScreen).toEqual(['First words']);
});

test('a tab shortcut returns the keyboard to a page that appears late, also after letters, but not after a key that scrolls, and to the one chosen last', async () => {
  await openPaneWindow({
    documents: ['morning.md', 'evening.md'],
    documentText: (path) => (path === 'morning.md' ? '# Morning' : '# Evening'),
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  await row('morning.md').dblClick();
  await heading('Morning').click();
  await userEvent.keyboard('{End} walk');
  await row('evening.md').dblClick();
  await heading('Evening').click();
  await userEvent.keyboard('{End} swim');

  const toMorning = holdRendering();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.poll(activeTab).toMatch(/morning/);
  expect(toMorning.isHolding()).toBe(true);
  expect(heading('Morning walk').query()).toBeNull();
  await userEvent.keyboard('early{Alt>}n{/Alt}{ControlOrMeta>}1{/ControlOrMeta}');
  toMorning.release();
  await expect.element(heading('Morning walk')).toBeVisible();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' home');
  await expect.element(heading('Morning walk home')).toBeVisible();

  const toEveningAndBack = holdRendering();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.poll(activeTab).toMatch(/evening/);
  expect(toEveningAndBack.isHolding()).toBe(true);
  expect(heading('Evening swim').query()).toBeNull();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.poll(activeTab).toMatch(/morning/);
  toEveningAndBack.release();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' again');
  await expect.element(heading('Morning walk home again')).toBeVisible();

  const toEvening = holdRendering();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.poll(activeTab).toMatch(/evening/);
  expect(toEvening.isHolding()).toBe(true);
  await userEvent.keyboard('{PageDown}');
  toEvening.release();
  await expect.element(heading('Evening swim')).toBeVisible();
  await new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))),
  );
  expect(text.element()).not.toHaveFocus();
});

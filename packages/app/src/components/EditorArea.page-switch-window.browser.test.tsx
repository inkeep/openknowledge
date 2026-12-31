import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from 'yjs';
import { getEditorForDoc } from '@/editor/active-editor';
import { caretPlaceIsInSight } from '@/editor/caret-reveal';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { appendToParagraph, applyRemoteChange } from '@/editor/pattern-d-provider.test-helper';
import { isLanding } from '@/editor/scroll-restore-coordination';
import { ySyncPositions } from '@/editor/ysync-positions';
import type { PageTextQuestion } from '@/lib/page-text.worker';
import { eventually } from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { name, exact: true });
const tab = (path: string) => page.getByRole('button', { name: path, exact: true });
const pageWithKeyboard = () =>
  document.activeElement?.closest('.editor-doc-scroll')?.textContent ?? '';
const activeTab = () =>
  document.querySelector('[data-editor-tab-sortable][data-active-tab="true"]')?.textContent;
const counts = page.getByRole('region', { name: 'Document statistics' });

afterEach(() => {
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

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
    const [question] = args as [PageTextQuestion];
    if (question.wants === 'stats' && question.source === source) release = count;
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

function writeElsewhere(path: string, words: string) {
  const editor = getEditorForDoc(path);
  const page = editor && ySyncPositions(editor.state)?.doc;
  if (!page) throw new Error(`${path} is not open`);
  const elsewhere = new Doc();
  applyUpdate(elsewhere, encodeStateAsUpdate(page));
  const paragraph = new XmlElement('paragraph');
  paragraph.insert(0, [new XmlText(words)]);
  elsewhere.getXmlFragment('default').push([paragraph]);
  applyUpdate(page, encodeStateAsUpdate(elsewhere));
  elsewhere.destroy();
}

test('after a look at the other view typing goes on where one stopped, if the page is still the same and the place in sight, and what else has the keyboard keeps it', async () => {
  const steps = Array.from({ length: 80 }, (_, nth) => `Step ${nth}`).join('\n\n');
  await openPaneWindow({
    documents: ['morning.md'],
    documentText: () =>
      `# Morning\n\n<Callout type="note" title="Plan">\n\nPlan ahead\n\n</Callout>\n\n${steps}\n\n# Evening`,
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const markdown = page.getByRole('button', { name: 'Markdown editor' });
  const changeView = () => userEvent.keyboard('{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}');
  const scrolled = () => document.querySelector('.editor-doc-scroll')?.scrollTop;
  await row('morning.md').dblClick();
  await heading('Morning').click();
  await userEvent.keyboard('{End} walk');

  await changeView();
  await expect.element(source).toBeVisible();
  await userEvent.keyboard('x');
  await expect.element(source).not.toMatchTextContent(/x/);
  await changeView();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' home');
  await expect.element(heading('Morning walk home')).toBeVisible();
  await changeView();
  await changeView();
  await expect.element(text).toBeVisible();
  await userEvent.keyboard('war');
  await expect.element(heading('Morning walk homewar')).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}');
  await expect.element(source).toHaveFocus();
  await changeView();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard('d');
  await expect.element(heading('Morning walk homeward')).toBeVisible();
  await changeView();
  await source.getByText('# Morning').click();
  await userEvent.keyboard('{End} run');
  await changeView();
  await expect.element(text).toBeVisible();
  await changeView();
  await expect.element(source).toHaveFocus();
  await userEvent.keyboard('s');
  await expect.element(source).toMatchTextContent('# Morning runs');

  const find = async (words: string, result: RegExp) => {
    await userEvent.keyboard(`{ControlOrMeta>}f{/ControlOrMeta}${words}`);
    await expect
      .element(page.getByRole('textbox', { name: 'Find', exact: true }))
      .toHaveValue(words);
    await expect.element(page.getByText(result)).toBeVisible();
  };
  const onlyLook = [
    async () => {
      await find('Step', /^\d+ \/ 80$/);
      await userEvent.keyboard('{Escape}');
    },
    async () => {
      await find('Stair', /^No results$/);
      await userEvent.keyboard('{Enter}{Escape}');
    },
  ];
  for (const [nth, look] of onlyLook.entries()) {
    await changeView();
    await expect.element(text).toBeVisible();
    await look();
    await changeView();
    await expect.element(source).toHaveFocus();
    await userEvent.keyboard('s');
    await expect.element(source).toMatchTextContent(`# Morning runs${'s'.repeat(nth + 1)}`);
  }

  const useThePage = [
    async () => {
      await find('Step', /^\d+ \/ 80$/);
      await userEvent.keyboard('{Enter}{Escape}');
      await expect.element(text).toHaveFocus();
    },
    async () => {
      await find('Step', /^\d+ \/ 80$/);
      await userEvent.keyboard('{Enter}');
    },
    async () => {
      await find('Plan', /^1 \/ 2$/);
      await page.getByRole('button', { name: 'Show replace' }).click();
      await page.getByRole('button', { name: 'Replace current match' }).click();
      await expect.element(page.getByText(/^2 \/ 2$/)).toBeVisible();
      await userEvent.keyboard('{Escape}');
    },
    () => heading('Morning walk homeward').click(),
    () => heading('Morning walk homeward').click({ button: 'right' }),
  ];
  for (const use of useThePage) {
    await source.getByText(/^# Morning run/).click();
    await userEvent.keyboard('{End}s');
    await changeView();
    await expect.element(text).toBeVisible();
    await use();
    await changeView();
    await expect.element(source).toBeVisible();
    await expect.poll(() => isLanding('morning.md')).toBe(false);
    await userEvent.keyboard('x');
    await expect.element(source).not.toMatchTextContent(/x/);
  }
  await changeView();

  await heading('Evening').click();
  await userEvent.keyboard('{End} swim');
  await changeView();
  await expect.element(source).toBeVisible();
  await expect.poll(scrolled).toBeGreaterThan(0);
  await expect.poll(() => isLanding('morning.md')).toBe(false);
  await userEvent.keyboard('{Home}');
  await expect.poll(scrolled).toBe(0);
  await changeView();
  await expect.element(heading('Morning walk homeward')).toBeInViewport();
  await userEvent.keyboard('x');
  await expect.element(text).not.toMatchTextContent(/x/);

  await heading('Evening swim').click();
  await userEvent.keyboard('{End}');
  await changeView();
  await expect.element(source).toBeVisible();
  writeElsewhere('morning.md', 'From elsewhere');
  await changeView();
  await expect.element(page.getByText('From elsewhere')).toBeInViewport();
  await userEvent.keyboard('x');
  await expect.element(text).not.toMatchTextContent(/x/);

  const message = document.createElement('input');
  document.body.append(message);
  onTestFinished(() => message.remove());
  await heading('Evening swim').click();
  await userEvent.keyboard('{End}s');
  await changeView();
  await expect.element(source).toBeVisible();
  message.focus();
  await changeView();
  await expect.element(text).toBeVisible();
  await userEvent.keyboard('a');
  expect(message.value).toBe('a');

  await heading('Evening swims').click();
  await changeView();
  await expect.element(source).toBeVisible();
  const button = markdown.element();
  const giveNoFocusLikeSafari16 = () => button.blur();
  button.addEventListener('focus', giveNoFocusLikeSafari16);
  await markdown.click();
  button.removeEventListener('focus', giveNoFocusLikeSafari16);
  await expect.element(text).toBeVisible();
  await userEvent.keyboard('x');
  await expect.element(text).not.toMatchTextContent(/x/);
  await changeView();
  await expect.element(source).toBeVisible();

  const region = document.querySelector<HTMLElement>('.editor-doc-scroll');
  region?.focus();
  await changeView();
  await expect.element(text).toBeVisible();
  expect(document.activeElement).toBe(region);
});

const titleField = page.getByRole('textbox', { name: 'Title', exact: true });
const VIEW_IN_SOURCE = '{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}';

async function viewInSourceFrom(component: string, openField: () => Promise<void>) {
  const between = Array.from({ length: 60 }, (_, line) => `Row ${line}.`).join('\n\n');
  const text = `Leave 40 seats.\n\n${between}\n\n${component}\n`;
  await openPaneWindow({ documents: ['garden.md'], documentText: () => text });
  await row('garden.md').click();
  await page.getByText('Leave 40 seats.').click();
  await openField();
  await userEvent.keyboard(VIEW_IN_SOURCE);
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await expect.element(source.getByText('Fill the box.')).toBeInViewport();
  await eventually(() => isLanding('garden.md')).toBe(false);
  await userEvent.keyboard('2');
  return { text, written: () => getFullPageCmEntryForDoc('garden.md')?.view.state.doc.toString() };
}

test.for([
  {
    field: 'a callout title, at the caret',
    component: '> [!NOTE] Tools\n> Fill the box.',
    open: async () => {
      await titleField.click();
      await userEvent.keyboard('{End}{ArrowLeft}');
    },
    before: 'Tools',
    after: 'Tool2s',
  },
  {
    field: "a tab's label that has just opened with all its text selected",
    component: '<Tabs>\n<Tab label="Tools">\n\nFill the box.\n\n</Tab>\n</Tabs>',
    open: async () => {
      await page.getByRole('tab', { name: 'Tools', exact: true }).dblClick();
      await expect.element(page.getByRole('textbox', { name: 'Tab label' })).toHaveFocus();
    },
    before: 'label="Tools"',
    after: 'label="Tools2"',
  },
])('View in source goes on in $field', async ({ component, open, before, after }) => {
  const { text, written } = await viewInSourceFrom(component, open);
  await expect.poll(written).toBe(text.replace(before, after));
});

test.for([
  {
    field: 'an empty title',
    component: '> [!NOTE]\n> Fill the box.',
    open: () => titleField.click(),
  },
  {
    field: 'one of two equal labels',
    component:
      '<Tabs>\n<Tab label="Tools">\n\nFill the box.\n\n</Tab>\n<Tab label="Tools">\n\nLock it.\n\n</Tab>\n</Tabs>',
    open: async () => {
      await page.getByRole('tab', { name: 'Tools', exact: true }).first().dblClick();
      await expect.element(page.getByRole('textbox', { name: 'Tab label' })).toHaveFocus();
    },
  },
  {
    field: 'a title that only a code block inside spells the way it shows',
    component:
      '<details open>\n<summary>Nuts &amp; bolts</summary>\n\nFill the box.\n\n```js title="Nuts & bolts"\nrun();\n```\n\n</details>',
    open: async () => {
      await page.getByText('Nuts & bolts', { exact: true }).first().dblClick();
      await expect.element(titleField.first()).toHaveFocus();
    },
  },
])(
  'View in source shows the component and takes no typing from $field',
  async ({ component, open }) => {
    const { text, written } = await viewInSourceFrom(component, open);
    expect(written()).toBe(text);
  },
);

test('letters stay out of a page that one has written in from its other view, or whose property one typed last, and that property is saved', async () => {
  await openPaneWindow({
    documents: ['morning.md'],
    documentText: () => '---\ncity: London\n---\n\n# Morning',
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  const city = page.getByRole('textbox', { name: 'city value', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const markdown = page.getByRole('button', { name: 'Markdown editor' });
  const changeView = () => userEvent.keyboard('{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}');
  const expectNoLetters = async () => {
    await expect.element(text).toBeVisible();
    await userEvent.keyboard('x');
    await expect.element(text).toHaveTextContent('Morning walk');
  };
  await row('morning.md').dblClick();
  await heading('Morning').click();
  await userEvent.keyboard('{End} walk');

  const touchThePage = [
    () => city.click(),
    async () => {
      await heading('Morning walk').click();
      await userEvent.keyboard('{Escape}{Escape}');
    },
  ];
  for (const touch of touchThePage) {
    await changeView();
    await source.click();
    await userEvent.keyboard('y');
    await changeView();
    await expectNoLetters();
    await touch();
    await changeView();
    await expect.element(source).toBeVisible();
    await userEvent.keyboard('x');
    await expect.element(source).not.toMatchTextContent(/x/);
    await changeView();
  }

  await heading('Morning walk').click();
  await userEvent.keyboard('{End}{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}');
  await expect.element(source).toHaveFocus();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(page.getByRole('textbox', { name: 'Find', exact: true })).toHaveFocus();
  await userEvent.keyboard('London{Enter}{Escape}');
  await expect.element(source).toHaveFocus();
  await changeView();
  await expectNoLetters();

  await heading('Morning walk').click();
  await userEvent.keyboard('{End}');
  await city.fill('Paris');
  await changeView();
  await expect.element(source).toMatchTextContent('city: Paris');
  await changeView();
  await expectNoLetters();
  await city.fill('Rome');
  await markdown.click();
  await expect.element(source).toMatchTextContent('city: Rome');
  await markdown.click();
  await expectNoLetters();
  await city.fill('Oslo');
  await userEvent.keyboard('{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}');
  await expect.element(source).toMatchTextContent('city: Oslo');
});

async function leaveReport(words: string, keys: string, name = 'Page content', via?: string) {
  const notes = via === 'search from a property' ? '---\ncity: London\n---\n\nNotes' : 'Notes';
  await openPaneWindow({
    documents: ['report.md', 'notes.md', 'extra.md'],
    documentText: (path) => (path === 'report.md' ? words : notes),
  });
  await row('report.md').dblClick();
  if (name === 'Markdown source')
    await page.getByRole('button', { name: 'Markdown editor' }).click();
  const text = page.getByRole('textbox', { name, exact: true });
  await text.getByText(words).click();
  await userEvent.keyboard(keys);
  if (via === 'search then tabs') await row('extra.md').dblClick();
  await row('notes.md').dblClick();
  await text.getByText('Notes').click();
  return text;
}

test.for(['Page content', 'Markdown source'])(
  'returning to %s after undoing the only edit keeps typing at the caret',
  async (name) => {
    const text = await leaveReport('Price', '{End}s{ControlOrMeta>}z{/ControlOrMeta}', name);
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta} tomorrow');
    await expect.element(text).toHaveTextContent('Price tomorrow');
  },
);

test.for([
  { name: 'Page content', via: 'tab shortcut' },
  { name: 'Markdown source', via: 'tab shortcut' },
  { name: 'Page content', via: 'search' },
  { name: 'Page content', via: 'search then tabs' },
  { name: 'Page content', via: 'search from a property' },
])('typing while returning via $via continues at the caret in $name', async ({ name, via }) => {
  const text = await leaveReport('Price', '{End} today', name, via);
  if (via === 'search from a property') {
    const city = page.getByRole('textbox', { name: 'city value' });
    await city.click();
    await expect.element(city).toHaveFocus();
  }
  const search = via !== 'tab shortcut';
  if (search) {
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await expect.element(page.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard('report.md');
    await expect
      .element(page.getByTestId('command-palette-nav-file-report.md'))
      .toHaveAttribute('aria-selected', 'true');
  }
  const dialog = search ? page.getByRole('dialog').element() : null;
  if (dialog) dialog.style.animationPlayState = 'paused';
  const rendering = holdRendering();
  await userEvent.keyboard(search ? '{Enter}' : '{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.poll(activeTab).toContain('report');
  if (via === 'search then tabs') {
    await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
    await expect.poll(activeTab).toContain('extra');
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    await expect.poll(activeTab).toContain('report');
  }
  await userEvent.keyboard(name === 'Markdown source' ? ' 1{CapsLock}2{CapsLock}' : ' 12');
  expect(text.getByText('Price today').query()).toBeNull();
  if (dialog) {
    expect(dialog).toHaveAttribute('data-closed');
    expect(dialog.getAnimations().some((a) => a.playState === 'paused')).toBe(true);
    dialog.style.animationPlayState = 'running';
  }
  rendering.release();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard('5');
  await expect.element(text).toHaveTextContent('Price today 125');
  await tab('notes.md').click();
  await expect.element(text).toHaveTextContent('Notes');
});

test.for([
  { line: '- pie', role: 'listitem' },
  { line: '# pie', role: 'heading' },
  { line: '$x$!', role: 'formula' },
  { line: '1{Enter}x', role: 'blank line' },
] as const)('typing $line during a tab switch creates a $role', async ({ line, role }) => {
  const text = await leaveReport('Menu', '{End}{Enter}');
  const rendering = holdRendering();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.poll(activeTab).toContain('report');
  await userEvent.keyboard(line);
  expect(text.getByText('Menu').query()).toBeNull();
  rendering.release();
  await expect.element(text).toHaveFocus();
  if (role === 'formula') {
    expect(text.element().textContent).toMatch(/^[^$]*!$/);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(text.element().textContent).not.toMatch(/[!$]/);
  } else if (role === 'blank line') expect(text.element()).toHaveTextContent('Menu');
  else expect(text.getByRole(role).query()?.textContent).toBe('pie');
});

test('leaving before a tab appears keeps the caret for the next visit', async () => {
  const text = await leaveReport('Market prices each', '{End}{ArrowLeft>5/} $');
  await userEvent.keyboard('{End} plus');

  const rendering = holdRendering();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.poll(activeTab).toContain('report');
  expect(text.getByText('Market prices $ each').query()).toBeNull();
  await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
  await expect.poll(activeTab).toContain('notes');
  rendering.release();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' tax');
  await expect.element(text).toHaveTextContent('Notes plus tax');

  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.poll(pageWithKeyboard).toContain('Market prices');
  await userEvent.keyboard('125');
  expect(text.element()).toHaveTextContent('Market prices $125 each');
});

test('a tab shortcut returns the keyboard to a page that appears late, also after a space and letters, but not after Page Down, and to the one chosen last', async () => {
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
  await userEvent.keyboard(' early{Alt>}n{/Alt}{ControlOrMeta>}1{/ControlOrMeta}');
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

test('a page opened by its name from the search window takes the next letters where one left off, one that was only read is there to read on, and so is a page with the words one searched', async () => {
  const found = [
    { path: 'morning.md', title: 'Morning', snippet: 'Morning walk home' },
    { path: 'evening.md', title: 'Evening', snippet: 'Evening' },
  ];
  await openPaneWindow({
    documents: ['morning.md', 'evening.md'],
    documentText: (path) => (path === 'morning.md' ? '# Morning' : '# Evening'),
    answerRequest: (url, init) => {
      if (!url.pathname.endsWith('/search')) return undefined;
      const { query } = JSON.parse(String(init.body));
      const items = found.filter(({ snippet }) => snippet.includes(query));
      return Response.json({ items: items.map((item) => ({ kind: 'document', ...item })) });
    },
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const openBySearch = async (query: string, path: string) => {
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await expect.element(search.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard(query);
    const result = page.getByTestId(`command-palette-nav-file-${path}`);
    await expect.element(result).toMatchTextContent(/^Morning.*home$|^Evening.*Evening$/);
    await expect.element(result).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    await expect.element(search).not.toBeInTheDocument();
  };
  await row('morning.md').dblClick();
  await heading('Morning').click();
  await userEvent.keyboard('{End} walk');
  await row('evening.md').dblClick();
  await heading('Evening').click();

  await openBySearch('Morning', 'morning.md');
  await expect.element(heading('Morning walk')).toBeVisible();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' home');
  await expect.element(heading('Morning walk home')).toBeVisible();

  const pageForReading = () => document.activeElement?.closest('.editor-doc-scroll')?.textContent;
  await openBySearch('Evening', 'evening.md');
  await expect.poll(pageForReading).toContain('Evening');
  expect(text.element()).not.toHaveFocus();
  await userEvent.keyboard(' home');
  await expect.element(heading('Evening')).toHaveTextContent('Evening');

  await row('evening.md').click();

  await openBySearch('home', 'morning.md');
  await expect.element(heading('Morning walk home')).toBeVisible();
  await expect
    .poll(() => document.querySelector('.ok-find-match-active')?.textContent)
    .toBe('home');
  await expect.poll(pageForReading).toContain('Morning walk home');
  expect(text.element()).not.toHaveFocus();

  await row('evening.md').click();
  await expect.element(heading('Evening')).toBeVisible();
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await openBySearch('Morning', 'morning.md');
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard(' again');
  await expect.element(heading('Morning walk home again')).toBeVisible();
});

test('a page last written in the Markdown view takes the next letters there, but not at words one searched or with several cursors, one only read there and a text file scroll, and a tab shortcut goes on from the text file, which takes no letters at its start', async () => {
  const lines = (name: string) =>
    Array.from({ length: 200 }, (_, index) => `${name} line ${index + 1}`).join('\n\n');
  const files = ['morning.md', 'evening.md', 'numbers.txt'];
  await import('./TextDocEditor');
  await openPaneWindow({
    documents: files,
    documentText: (path) => lines(path.split('.')[0]),
    answerRequest: (url, init) => {
      if (!url.pathname.endsWith('/search')) return undefined;
      const { query } = JSON.parse(String(init.body));
      const found =
        query === 'walk'
          ? [{ path: 'morning.md', snippet: 'morning line 2 walk home' }]
          : files.filter((path) => path.startsWith(query)).map((path) => ({ path }));
      return Response.json({ items: found.map((item) => ({ kind: 'document', ...item })) });
    },
  });
  const openBySearch = async (path: string, query = path.split('.')[0]) => {
    const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await expect.element(search.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard(query);
    await expect
      .element(page.getByTestId(`command-palette-nav-file-${path}`))
      .toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    await expect.element(search).not.toBeInTheDocument();
    await expect.poll(activeTab).toContain(path.split('.')[0]);
  };
  const source = (path: string) => getFullPageCmEntryForDoc(path)?.view;
  const keepBusy = () => {
    const end = performance.now() + 500;
    while (performance.now() < end) {}
  };
  const scrollsByKey = async (scroller: () => Element | null | undefined) => {
    await expect.poll(() => scroller() === document.activeElement).toBe(true);
    const before = document.activeElement?.scrollTop ?? 0;
    await userEvent.keyboard('{PageDown}');
    await expect.poll(() => document.activeElement?.scrollTop).toBeGreaterThan(before);
  };

  await row('morning.md').dblClick();
  await page.getByRole('button', { name: 'Markdown editor' }).click();
  const markdown = page.getByRole('textbox', { name: 'Markdown source' });
  await markdown.getByText('morning line 2', { exact: true }).click();
  await userEvent.keyboard('{End} walk');
  await expect.poll(() => source('morning.md')?.state.doc.line(3).text).toBe('morning line 2 walk');
  await row('evening.md').dblClick();
  await expect.element(markdown.getByText('evening line 2', { exact: true })).toBeVisible();

  await openBySearch('morning.md');
  await expect.poll(() => source('morning.md')?.hasFocus).toBe(true);
  await userEvent.keyboard(' home');
  await expect
    .poll(() => source('morning.md')?.state.doc.line(3).text)
    .toBe('morning line 2 walk home');

  source('morning.md')?.contentDOM.addEventListener('focus', () => queueMicrotask(keepBusy), {
    once: true,
  });
  await openBySearch('evening.md');
  await scrollsByKey(() => source('evening.md')?.dom.closest('.editor-doc-scroll'));

  await openBySearch('numbers.txt');
  await scrollsByKey(() => source('numbers.txt')?.scrollDOM);
  const reading = document.activeElement;
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  const find = page.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(find).toHaveFocus();
  await find.fill('numbers');
  await userEvent.keyboard('{Enter}{Escape}');
  expect(document.activeElement).toBe(reading);
  expect(find.query()).toBeNull();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.poll(activeTab).toMatch(/morning/);
  await expect.poll(() => source('morning.md')?.hasFocus).toBe(true);
  await userEvent.keyboard(' again');
  await expect
    .poll(() => source('morning.md')?.state.doc.line(3).text)
    .toBe('morning line 2 walk home again');
  const morning = source('morning.md')?.state.doc.toString();

  await openBySearch('numbers.txt');
  await page.getByText('numbers line 2', { exact: true }).click();
  await userEvent.keyboard('{End} and');
  const written = lines('numbers').replace('numbers line 2\n', 'numbers line 2 and\n');
  await expect.poll(() => source('numbers.txt')?.state.doc.toString()).toBe(written);
  await openBySearch('morning.md');
  await openBySearch('numbers.txt');
  await scrollsByKey(() => source('numbers.txt')?.scrollDOM);
  await userEvent.keyboard('more');
  expect(source('numbers.txt')?.state.doc.toString()).toBe(written);

  const isThereToRead = async () => {
    await scrollsByKey(() => source('morning.md')?.dom.closest('.editor-doc-scroll'));
    await userEvent.keyboard('more');
    expect(source('morning.md')?.state.doc.toString()).toBe(morning);
    await userEvent.keyboard('{Home}');
    await expect.poll(() => document.activeElement?.scrollTop).toBe(0);
  };
  await openBySearch('morning.md', 'walk');
  await expect
    .poll(() => document.querySelector('.cm-searchMatch-selected')?.textContent)
    .toBe('walk');
  await isThereToRead();
  for (const choose of ['click', 'dblClick'] as const) {
    await markdown.getByText('morning line 2 walk home again', { exact: true })[choose]();
    await markdown
      .getByText('morning line 3', { exact: true })
      .click({ modifiers: ['ControlOrMeta'] });
    expect(source('morning.md')?.state.selection.ranges.map(({ empty }) => empty)).toEqual([
      choose === 'click',
      true,
    ]);
    await openBySearch('evening.md');
    await openBySearch('morning.md');
    await isThereToRead();
  }
});

test.for(['tab shortcut', 'search'])(
  'returning by %s to a page types nothing after another of its fields was used, and goes on once one is back in the text',
  async (route) => {
    await openPaneWindow({
      documents: ['garden.md', 'catalog.md'],
      documentText: (path) =>
        path === 'garden.md'
          ? '---\namount: 375\npaid: false\n---\n\n# Order\n\nPots[^1]\n\n```mermaid\nflowchart LR\nA[Shed] --> B[Gate]\n```\n\n[^1]: Clay'
          : '# Catalog',
    });
    const text = page.getByRole('textbox', { name: 'Page content', exact: true });
    const amount = page.getByRole('spinbutton', { name: 'amount value' });
    const words = () => getEditorForDoc('garden.md')?.getText();
    const lookAtTheCatalog = async () => {
      await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
      await heading('Catalog').click();
      if (route === 'tab shortcut') {
        await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
      } else {
        await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
        await expect.element(page.getByRole('combobox')).toHaveFocus();
        await userEvent.keyboard('garden.md');
        await expect
          .element(page.getByTestId('command-palette-nav-file-garden.md'))
          .toHaveAttribute('aria-selected', 'true');
        await userEvent.keyboard('{Enter}');
      }
      await expect.poll(pageWithKeyboard).toContain('Order plants');
    };
    const findInTheDiagram = async () => {
      await expect.element(text.getByText('Shed', { exact: true })).toBeVisible();
      await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}Shed');
      await expect.element(page.getByText(/^1 \/ 1/)).toBeVisible();
      await userEvent.keyboard('{Enter}');
    };
    const useField = [
      async () => {
        await amount.click();
        await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}489.');
      },
      async () => {
        const draft = page.getByRole('textbox', { name: 'Ask AI', exact: true });
        await draft.click();
        await userEvent.keyboard('Check');
        await expect.element(draft).toHaveTextContent('Check');
      },
      () => page.getByRole('checkbox', { name: 'paid value' }).click(),
      () => page.getByRole('link', { name: '[1]', exact: true }).click(),
      findInTheDiagram,
      async () => {
        await amount.click();
        await findInTheDiagram();
      },
    ];
    await row('catalog.md').dblClick();
    await row('garden.md').dblClick();
    for (const [nth, use] of useField.entries()) {
      await heading(`Order${' plants'.repeat(nth)}`).click();
      await userEvent.keyboard('{End} plants');
      const written = words();
      await use();
      await lookAtTheCatalog();
      await userEvent.keyboard('65');
      expect(words()).toBe(written);
      await expect.element(amount).toHaveAttribute('aria-valuenow', '489');
    }

    await heading(`Order${' plants'.repeat(useField.length)}`).click();
    await amount.click();
    for (let tabs = 0; tabs < 20 && document.activeElement !== text.element(); tabs += 1)
      await userEvent.tab();
    await expect.element(text).toHaveFocus();
    await lookAtTheCatalog();
    await expect.element(text).toHaveFocus();
    await userEvent.keyboard('65');
    await expect.element(text).toMatchTextContent(/65/);

    const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
    const sourceText = () => getFullPageCmEntryForDoc('garden.md')?.view.state.doc.toString();
    const viewInSource = () => userEvent.keyboard('{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}');
    await viewInSource();
    await source.getByText('# Order', { exact: true }).click();
    await userEvent.keyboard('{End}s{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}');
    await text.getByText(/^Pots/).click();
    page.getByRole('button', { name: 'Markdown editor' }).element().focus();
    await viewInSource();
    await expect.element(source).toHaveFocus();
    const onlyRead = sourceText();
    expect(onlyRead).toContain('# Orders');
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    await page.getByText('# Catalog', { exact: true }).click();
    await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
    await expect.poll(pageWithKeyboard).toContain('# Orders');
    await userEvent.keyboard('7');
    expect(sourceText()).toBe(onlyRead);
  },
);

test.for([
  ['visual', 'in sight', 60],
  ['visual', 'scrolled past', 20],
  ['Markdown', 'in sight', 30],
  ['Markdown', 'scrolled past', 10],
] as const)(
  'on a long page in the %s view a tab shortcut goes by whether one left the cursor in sight: %s',
  async ([view, place, lineNumber]) => {
    await openPaneWindow({
      strictMode: true,
      documents: ['long.md', 'short.md'],
      documentText: (path) =>
        path === 'long.md'
          ? Array.from({ length: 80 }, (_, nth) => `Line ${nth}`).join('\n \n')
          : 'Short',
    });
    const isMarkdown = view === 'Markdown';
    const text = page.getByRole('textbox', {
      name: isMarkdown ? 'Markdown source' : 'Page content',
      exact: true,
    });
    for (const path of ['long.md', 'short.md']) await row(path).dblClick();
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    if (isMarkdown) await page.getByRole('button', { name: 'Markdown editor' }).click();
    await text.getByText(isMarkdown ? 'Line 0' : `Line ${lineNumber}`, { exact: true }).click();
    const long = window.__activeProvider?.document;
    const port = text.element().closest('.editor-doc-scroll');
    assert(long && port);
    if (isMarkdown) await userEvent.keyboard(`{ArrowDown>${lineNumber * 2}/}`);
    await userEvent.keyboard('{End} a');
    const written = () =>
      isMarkdown
        ? getFullPageCmEntryForDoc('long.md')?.view.state.doc.toString()
        : getEditorForDoc('long.md')?.getText();
    const cursorIsInSight = () => caretPlaceIsInSight('long.md', isMarkdown ? 'source' : 'wysiwyg');
    await expect.poll(written).toContain(`Line ${lineNumber} a\n`);
    await expect.poll(cursorIsInSight).toBe(true);

    const lookElsewhere = async (change: (remote: Doc) => void = () => {}) => {
      await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
      await expect.element(text.getByText('Short', { exact: true })).toBeVisible();
      applyRemoteChange(long, change);
      await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    };
    const expectReading = async () => {
      await expect.poll(() => document.activeElement).toBe(port);
      const before = written();
      await userEvent.keyboard('x');
      expect(written()).toBe(before);
    };
    if (place === 'scrolled past') {
      port.scrollTop += 900;
      await expect.poll(cursorIsInSight).toBe(false);
      await lookElsewhere();
      await expectReading();
      const from = port.scrollTop;
      await userEvent.keyboard(' ');
      return expect.poll(() => port.scrollTop).toBeGreaterThan(from);
    }

    const added = Array.from({ length: 30 }, () => 'From elsewhere');
    await lookElsewhere((remote) => {
      if (isMarkdown) return remote.getText('source').insert(0, `${added.join('\n\n')}\n\n`);
      const paragraphs = added.map((words) => {
        const paragraph = new XmlElement('paragraph');
        paragraph.insert(0, [new XmlText(words)]);
        return paragraph;
      });
      remote.getXmlFragment('default').insert(lineNumber - 2, paragraphs);
    });
    await expect.element(text).toHaveFocus();
    await expect.poll(cursorIsInSight).toBe(true);
    await new Promise(requestAnimationFrame);
    expect(cursorIsInSight()).toBe(true);
    await userEvent.keyboard('b');
    await expect.poll(written).toContain(`Line ${lineNumber} ab\n`);
    const words = `Line ${lineNumber} ab`;
    await lookElsewhere((remote) => {
      const source = remote.getText('source');
      if (isMarkdown) return source.insert(source.toString().indexOf(words), 'Shared ');
      const line = remote.getXmlFragment('default').get(lineNumber + added.length);
      const content = line instanceof XmlElement && line.get(0);
      assert(content instanceof XmlText);
      content.insert(0, 'Shared ');
    });
    await expect.element(text).toHaveFocus();
    await userEvent.keyboard('c');
    await expect.poll(written).toContain(`Shared ${words}c\n`);
    await lookElsewhere((remote) => {
      const source = remote.getText('source');
      if (isMarkdown) source.delete(source.toString().indexOf(words) + words.length, 1);
      else appendToParagraph(remote.getXmlFragment('default'), lineNumber + added.length, '0');
    });
    await expectReading();
  },
);

test('a page one left from its Markdown and only read since stays for reading when one changes its view', async () => {
  await openPaneWindow({
    documents: ['morning.md', 'evening.md'],
    documentText: (path) => (path === 'morning.md' ? '# Morning' : '# Evening'),
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const changeView = () => userEvent.keyboard('{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}');
  await row('morning.md').dblClick();
  await row('evening.md').dblClick();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await heading('Morning').click();
  await userEvent.keyboard('{End} walk');
  await changeView();
  await source.getByText('# Morning').click();
  await userEvent.keyboard('{End} home');
  await expect.element(source).toMatchTextContent('# Morning home');

  await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
  await expect.element(source.getByText('# Evening')).toBeVisible();
  await changeView();
  await expect.element(heading('Evening')).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await expect.element(text.getByText('Morning walk')).toBeVisible();
  await expect.poll(() => document.activeElement?.matches('.editor-doc-scroll')).toBe(true);
  writeElsewhere('morning.md', 'From elsewhere');
  await changeView();
  await expect.element(source).toBeVisible();
  await expect.poll(() => isLanding('morning.md')).toBe(false);
  await userEvent.keyboard('x');
  await expect.element(source).not.toMatchTextContent(/x/);
});

test('back at the end of an unwrapped line one sees the cursor, also in a window made narrower meanwhile', async () => {
  const line = 'Water the pots. '.repeat(6).trim();
  await openPaneWindow({
    documents: ['garden.md', 'notes.md'],
    documentText: (path) => (path === 'garden.md' ? line : 'Notes'),
    prepare: ({ personalSettings }) => void personalSettings.set({ 'editor.wordWrap': false }),
    strictMode: true,
  });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const cursorIsInSight = () => caretPlaceIsInSight('garden.md', 'source');
  await row('garden.md').dblClick();
  await row('notes.md').dblClick();
  await tab('garden.md').click();
  await page.getByRole('button', { name: 'Markdown editor' }).click();
  await source.getByText(line, { exact: true }).click();
  await userEvent.keyboard('{End} Then');
  expect(cursorIsInSight()).toBe(true);

  await tab('notes.md').click();
  await expect.element(source.getByText('Notes', { exact: true })).toBeVisible();
  await page.viewport(900, 900);
  await tab('garden.md').click();
  await expect.element(source).toHaveFocus();
  await expect.poll(cursorIsInSight).toBe(true);
  await userEvent.keyboard(' rest');
  expect(getFullPageCmEntryForDoc('garden.md')?.view.state.doc.toString()).toBe(
    `${line} Then rest`,
  );
});

test.for<[string, () => Promise<unknown>]>([
  ['typed', () => userEvent.keyboard(' later')],
  ['wrote without a key', () => cdp().send('Input.insertText', { text: ' later' })],
  ['indented a line', () => userEvent.keyboard('{Tab}')],
  [
    'pasted',
    async () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', ' later');
      document.activeElement?.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    },
  ],
  [
    'typed and then searched',
    async () => {
      await userEvent.keyboard(' later{ControlOrMeta>}f{/ControlOrMeta}');
      await expect.element(page.getByRole('textbox', { name: 'Find', exact: true })).toHaveFocus();
      await userEvent.keyboard('pots{Escape}');
    },
  ],
])(
  'typing goes on where one last %s in the Markdown, without a click there and after four other pages',
  async ([, write]) => {
    const garden = 'Water the pots';
    const others = ['second.md', 'third.md', 'fourth.md', 'fifth.md'];
    await openPaneWindow({
      documents: ['garden.md', ...others],
      documentText: (path) => (path === 'garden.md' ? garden : `About ${path}`),
    });
    const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
    const written = () => getFullPageCmEntryForDoc('garden.md')?.view.state.doc.toString() ?? '';
    for (const path of ['garden.md', ...others]) {
      window.location.hash = `#/${path}`;
      await expect.element(tab(path)).toBeVisible();
    }
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    await page.getByText(garden, { exact: true }).click();
    await userEvent.keyboard('{End}{ControlOrMeta>}{Alt>}e{/Alt}{/ControlOrMeta}');
    await expect.element(source).toHaveFocus();
    await write();
    await expect.poll(() => written().length).toBeGreaterThan(garden.length);
    const beforeLeaving = written();
    for (const [nth, path] of others.entries()) {
      await userEvent.keyboard(`{ControlOrMeta>}${nth + 2}{/ControlOrMeta}`);
      await expect.element(source.getByText(`About ${path}`, { exact: true })).toBeVisible();
    }
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    await expect.element(source).toHaveFocus();
    await userEvent.keyboard('65');
    await expect.poll(written).toBe(`${beforeLeaving}65`);
  },
);

test('typing goes on in the Markdown after a look with Find that stays open and a click on another page, but not at a match one jumped to', async () => {
  await openPaneWindow({
    documents: ['garden.md', 'market.md'],
    documentText: (path) => (path === 'garden.md' ? 'Water the pots' : 'Buy pears'),
  });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const find = page.getByRole('textbox', { name: 'Find', exact: true });
  const written = () => getFullPageCmEntryForDoc('garden.md')?.view.state.doc.toString();
  const lookAtTheMarket = async () => {
    await userEvent.keyboard('{ControlOrMeta>}2{/ControlOrMeta}');
    await source.getByText('Buy pears', { exact: true }).click();
    await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
    await expect.poll(activeTab).toMatch(/garden/);
  };
  await row('garden.md').dblClick();
  await row('market.md').dblClick();
  await userEvent.keyboard('{ControlOrMeta>}1{/ControlOrMeta}');
  await page.getByRole('button', { name: 'Markdown editor' }).click();
  await source.getByText('Water the pots', { exact: true }).click();
  await userEvent.keyboard('{End} tod{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard('Water');
  await lookAtTheMarket();
  await expect.element(source).toHaveFocus();
  await userEvent.keyboard('ay');
  await expect.poll(written).toBe('Water the pots today');

  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await lookAtTheMarket();
  await expect.poll(pageWithKeyboard).toContain('Water the pots today');
  await userEvent.keyboard('7');
  expect(written()).toBe('Water the pots today');
});

import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { type ComponentType, Fragment, type ReactNode, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { FileAccessContext } from '@/cloud-web/file-access';
import { InteractionPropPanel } from '@/components/InteractionPropPanel';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { ParkingActivity } from '@/lib/activity-park';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import {
  clickWithPointer,
  movePointerOnto,
} from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropPanel } from './components/PropPanel';
import { scopeExtensionsToDocument, sharedExtensions } from './extensions/shared';
import { InteractionLayerView } from './interaction-layer';
import { getInteractionLayer } from './interaction-layer-host';
import { getDescriptor } from './registry';

const listed = vi.hoisted(() => ({ pageList: undefined as PageList | undefined }));
vi.mock('../components/PageListContext', () => ({
  usePageList: () => listed.pageList,
  useOptionalPageList: () => listed.pageList,
}));

beforeEach(() => {
  serveLocalBrainBootstrap();
});

let editor: Editor | undefined;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  editor?.destroy();
  editor = undefined;
  cleanup();
  document.body.replaceChildren();
  listed.pageList = undefined;
});

function mountLinkInEditor(
  beside?: ReactNode,
  markdown = 'Old link: [[Roadmap 2024]]',
  Page: ComponentType<{ children: ReactNode }> = Fragment,
): { opened: Editor; link: HTMLElement } {
  listed.pageList = pageListDouble({ pages: createTargetNamespace('document', ['notes']) });
  const host = document.createElement('div');
  const extensions = scopeExtensionsToDocument(sharedExtensions, 'notes');
  const opened = new Editor({ element: host, extensions });
  editor = opened;
  opened.commands.setContent(
    new MarkdownManager({ extensions }).parse(markdown, { sourcePath: 'notes' }) as object,
  );
  renderWithI18n(
    <FileAccessContext value={null}>
      <SingleFileModeProvider>
        <Page>
          <div ref={(slot) => void slot?.append(host)} />
          <InteractionLayerView store={getInteractionLayer(opened).store} />
        </Page>
        {beside}
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
  const link = host.querySelector<HTMLElement>('[data-node-id], [data-link]');
  if (link === null) throw new Error('setup: the link did not render');
  return { opened, link };
}

function linkToolbar(): Element | null {
  return document.querySelector('[data-ok-prop-panel]');
}

const levels = [
  { value: 'brief', label: 'Brief' },
  { value: 'full', label: 'Full' },
];

function LevelSelect() {
  return (
    <Select items={levels} defaultValue="brief">
      <SelectTrigger aria-label="Level">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {levels.map((level) => (
          <SelectItem key={level.value} value={level.value}>
            {level.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function pinnedElement(tag: 'p' | 'span', position: string, text: string): HTMLElement {
  const element = document.body.appendChild(document.createElement(tag));
  element.textContent = text;
  element.style.cssText = `position:fixed;margin:0;${position}`;
  return element;
}

async function useAndCloseLevelSelect(): Promise<void> {
  const trigger = screen.getByRole('combobox', { name: 'Level' });
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: 'Full' }));
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  expect(trigger).toHaveTextContent('Full');
  expect(document.querySelector('[data-slot="select-content"]')).toHaveAttribute(
    'data-ok-layer-spawned',
  );
}

function controlClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

function runPendingTimers(): void {
  act(() => {
    vi.runOnlyPendingTimers();
  });
}

test('Escape on a link toolbar opened by clicking its link leaves the editor focused after the link', async () => {
  const { opened, link } = mountLinkInEditor();

  await userEvent.click(link);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(linkToolbar()).toBeNull());

  expect(opened.view.hasFocus()).toBe(true);
  let linkEnd: number | undefined;
  opened.state.doc.descendants((node, pos) => {
    if (node.type.name === 'wikiLink') linkEnd = pos + node.nodeSize;
  });
  const { selection } = opened.state;
  expect(selection).toBeInstanceOf(TextSelection);
  expect(selection.empty).toBe(true);
  expect(selection.from).toBe(linkEnd);
});

test.for([
  ['a wiki link', '[[Roadmap 2024]]', NodeSelection],
  ['a Markdown link', '[Roadmap](./roadmap-2024.md)', TextSelection],
] as const)(
  'a click on %s to a missing page keeps the toolbar that resting the pointer on it opened, and a click on other text closes it',
  async ([_name, markdown, clickedSelection], { signal }) => {
    const { opened, link } = mountLinkInEditor(undefined, `Other text\n\nOld link: ${markdown}`);
    await userEvent.hover(link);
    await expect.element(page.getByRole('button', { name: 'Create page' })).toBeVisible();
    const toolbar = linkToolbar();

    await userEvent.click(link);
    await framesPassed(signal);

    expect(linkToolbar()).toBe(toolbar);
    expect(opened.state.selection).toBeInstanceOf(clickedSelection);

    await userEvent.click(page.getByText('Other text'));
    await expect.poll(linkToolbar).toBeNull();
  },
);

test.each([
  ['a Markdown link', '[Plans](https://example.com/plans)', 'link', 'Link'],
  ['a wiki link', '[[https://example.com/plans]]', 'button', 'Wiki link'],
] as const)(
  'in the desktop app, a click on %s to a web address opens it outside the app, and Shift, Cmd or Ctrl asks for a new window',
  async (_name, markdown, role, kind) => {
    const openExternal = vi.fn(async () => {});
    vi.stubGlobal('okDesktop', { shell: { openExternal } });
    mountLinkInEditor(undefined, `Old link: ${markdown}`);
    const link = page.getByRole(role, { name: `${kind}: https://example.com/plans`, exact: true });

    await userEvent.click(link);
    await userEvent.click(link, { modifiers: ['Shift'] });
    await userEvent.click(link, { modifiers: ['ControlOrMeta'] });

    await expect
      .poll(() => openExternal.mock.calls)
      .toEqual([
        ['https://example.com/plans'],
        ['https://example.com/plans', { newWindow: true }],
        ['https://example.com/plans', { newWindow: true }],
      ]);
  },
);

test('in the web app, a click on a wiki link to a web address opens it in a new tab', async () => {
  const openTab = vi.fn(() => null);
  vi.stubGlobal('open', openTab);
  mountLinkInEditor(undefined, 'Old link: [[https://example.com/plans]]');

  await userEvent.click(
    page.getByRole('button', { name: 'Wiki link: https://example.com/plans', exact: true }),
  );

  await expect
    .poll(() => openTab.mock.calls)
    .toEqual([['https://example.com/plans', '_blank', 'noopener,noreferrer']]);
});

test('in the desktop app, Shift+Enter on a focused wiki link to a web address asks for a new window', async () => {
  const openExternal = vi.fn(async () => {});
  vi.stubGlobal('okDesktop', { shell: { openExternal } });
  const { link } = mountLinkInEditor(undefined, 'Old link: [[https://example.com/plans]]');
  link.focus();

  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');

  await expect
    .poll(() => openExternal.mock.calls)
    .toEqual([['https://example.com/plans', { newWindow: true }]]);
});

test('a link reached with Shift+Tab shows its toolbar, and Tab moves into the toolbar', async () => {
  const { link } = mountLinkInEditor();
  const after = document.body.appendChild(document.createElement('button'));
  after.textContent = 'After the editor';
  after.focus();

  for (let press = 0; press < 6 && !link.contains(document.activeElement); press += 1) {
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  }
  expect(link.contains(document.activeElement)).toBe(true);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());

  await userEvent.keyboard('{Tab}');
  await waitFor(() => expect(linkToolbar()?.contains(document.activeElement)).toBe(true));
});

async function expectHoveredToolbarToCloseOnLeave(link: HTMLElement): Promise<void> {
  const elsewhere = pinnedElement('p', 'right:8px;bottom:8px', 'Outside the editor');
  controlClock();

  await movePointerOnto(link);
  expect(vi.getTimerCount()).toBe(1);
  runPendingTimers();
  await vi.waitFor(() => expect(linkToolbar()).not.toBeNull());

  await movePointerOnto(elsewhere);
  expect(linkToolbar()).not.toBeNull();
  expect(vi.getTimerCount()).toBe(1);
  runPendingTimers();

  await expect.poll(linkToolbar).toBeNull();
}

test('a link toolbar opened by hover closes when the pointer leaves, after a select elsewhere was used and closed', async () => {
  const { link } = mountLinkInEditor(<LevelSelect />);
  await useAndCloseLevelSelect();

  await expectHoveredToolbarToCloseOnLeave(link);
});

test('a link toolbar opened by hover closes when the pointer leaves, while a list is still open on a page that is no longer shown', async () => {
  let leaveOtherPage = () => {};
  function OtherPage() {
    const [shown, setShown] = useState(true);
    leaveOtherPage = () => act(() => setShown(false));
    return (
      <ParkingActivity visible={shown}>
        <LevelSelect />
      </ParkingActivity>
    );
  }
  const { link } = mountLinkInEditor(<OtherPage />);
  await userEvent.click(screen.getByRole('combobox', { name: 'Level' }));
  await screen.findByRole('option', { name: 'Full' });
  leaveOtherPage();
  expect(document.querySelector('[data-slot="select-content"]')).toHaveAttribute('data-open');

  await expectHoveredToolbarToCloseOnLeave(link);
});

test('a link toolbar opened by focus closes when focus leaves, after a select elsewhere was used and closed', async () => {
  const { link } = mountLinkInEditor(<LevelSelect />);
  const after = document.body.appendChild(document.createElement('button'));
  after.textContent = 'After the editor';
  await useAndCloseLevelSelect();

  link.focus();
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  controlClock();

  after.focus();
  expect(linkToolbar()).not.toBeNull();
  expect(vi.getTimerCount()).toBe(1);
  runPendingTimers();

  await expect.poll(linkToolbar).toBeNull();
  expect(document.activeElement).toBe(after);
});

test('a prop panel stays open while the pointer is in its open enum list', async () => {
  const { opened } = mountLinkInEditor();
  const chip = pinnedElement('span', 'left:8px;top:200px', 'Aligned block');
  chip.dataset.nodeId = 'aligned-block';
  getInteractionLayer(opened).register({
    nodeId: 'aligned-block',
    type: 'jsxComponent',
    controls: {
      propPanel: (ctx) => (
        <InteractionPropPanel
          kind="jsx-component"
          nodeId={ctx.nodeId}
          ariaLabel="Aligned block properties"
          onDeactivate={ctx.deactivate}
          triggerReference={chip}
        >
          <PropPanel
            descriptor={getDescriptor('HtmlAlignBlock')}
            values={{ tag: 'div' }}
            onChange={() => {}}
          />
        </InteractionPropPanel>
      ),
    },
  });

  await userEvent.hover(chip);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  await userEvent.click(screen.getByRole('combobox', { name: 'Align' }));
  const option = await screen.findByRole('option', { name: 'left' });
  controlClock();

  await movePointerOnto(option);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  runPendingTimers();

  expect(linkToolbar()).not.toBeNull();
  expect(screen.getByRole('listbox')).toBeVisible();
});

test('what was typed into the edit dialog of a link is still there when its page is shown again', async ({
  signal,
}) => {
  let showPage = (_shown: boolean) => {};
  function EditedPage({ children }: { children: ReactNode }) {
    const [shown, setShown] = useState(true);
    showPage = (next) => act(() => setShown(next));
    return <ParkingActivity visible={shown}>{children}</ParkingActivity>;
  }
  const markdown = 'Old link: [Plans](https://example.com/plans)';
  const { link } = mountLinkInEditor(<button type="button">Files</button>, markdown, EditedPage);
  await userEvent.hover(link);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  controlClock();
  await clickWithPointer(screen.getByRole('button', { name: 'Edit' }));
  while (screen.queryByRole('dialog') === null) {
    signal.throwIfAborted();
    await new Promise(requestAnimationFrame);
  }
  const label = screen.getByRole<HTMLInputElement>('textbox', { name: /^Label/ });
  label.focus();
  label.select();
  await cdp().send('Input.insertText', { text: 'Spring plans' });
  runPendingTimers();

  showPage(false);
  const files = screen.getByRole('button', { name: 'Files', hidden: true });
  files.focus();
  files.blur();
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  runPendingTimers();
  vi.useRealTimers();
  showPage(true);

  expect(await screen.findByRole('textbox', { name: /^Label/ })).toHaveValue('Spring plans');
});

test('an open edit dialog keeps its link toolbar open, and once it closes a hovered toolbar closes on leave again', async ({
  signal,
}) => {
  const { link } = mountLinkInEditor();
  const elsewhere = pinnedElement('p', 'right:8px;bottom:8px', 'Outside the editor');

  await userEvent.hover(link);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  controlClock();
  await clickWithPointer(screen.getByRole('button', { name: 'Edit' }));
  while (screen.queryByRole('dialog') === null) {
    signal.throwIfAborted();
    await new Promise(requestAnimationFrame);
  }
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  runPendingTimers();

  expect(linkToolbar()).not.toBeNull();
  expect(screen.getByRole('dialog')).toBeVisible();

  vi.useRealTimers();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(linkToolbar()).toBeNull());

  await userEvent.hover(link);
  await waitFor(() => expect(linkToolbar()).not.toBeNull());
  controlClock();
  await movePointerOnto(elsewhere);
  expect(vi.getTimerCount()).toBe(1);
  runPendingTimers();

  await expect.poll(linkToolbar).toBeNull();
});

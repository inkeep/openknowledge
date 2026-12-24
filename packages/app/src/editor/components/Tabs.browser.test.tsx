import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { pushRoute } from '@/lib/app-route';
import { initializeBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { requestRepeatAnchorNavigation } from '../anchor-navigation-event';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { documentIndexOf } from '../document-index';
import { JsxComponent } from '../extensions/jsx-component';
import { sharedExtensions as appExtensions } from '../extensions/shared';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';

const SOURCE = `<Tabs id="example-tabs">
  <Tab label="First" id="first-panel">
    First panel content.
  </Tab>
  <Tab label="Second" id="second-panel">
    Second panel content.
  </Tab>
</Tabs>
`;

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = sharedExtensions.map((extension) =>
  extension.name === 'jsxComponent' ? JsxComponent : extension,
);

let tabsEditor: Editor | null = null;

function TabsEditor({ source, withBlockControls }: { source: string; withBlockControls: boolean }) {
  const editor = useEditor({
    extensions: withBlockControls ? appExtensions : extensions,
    content: manager.parse(source),
    immediatelyRender: false,
    onCreate: ({ editor: created }) => {
      tabsEditor = created;
    },
  });
  if (!withBlockControls) return <EditorContent editor={editor} />;
  return (
    <div style={{ position: 'relative', paddingLeft: 96, width: 700 }}>
      <EditorContent editor={editor} />
    </div>
  );
}

function appendTabFromAnotherPerson(label: string) {
  const editor = tabsEditor;
  if (editor === null) throw new Error('The Tabs editor did not mount');
  const tab = manager.parse(
    `<Tabs>\n  <Tab label="${label}">\n    ${label} content.\n  </Tab>\n</Tabs>\n`,
  ).content?.[0]?.content?.[0];
  if (tab === undefined) throw new Error('The parsed Tabs block holds no Tab');
  let end: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (end === null && node.type.name === 'jsxComponent' && node.attrs.componentName === 'Tabs') {
      end = pos + node.nodeSize - 1;
    }
    return end === null;
  });
  if (end === null) throw new Error('The document holds no Tabs block');
  editor.view.dispatch(
    editor.state.tr
      .insert(end, editor.schema.nodeFromJSON(tab))
      .setMeta(ySyncPluginKey, { isChangeOrigin: true }),
  );
}

function TabsDocument({
  shown = true,
  source = SOURCE,
  withBlockControls = false,
}: {
  shown?: boolean;
  source?: string;
  withBlockControls?: boolean;
}) {
  return (
    <ParkingActivity visible={shown}>
      <EditorDocumentActivityProvider active documentPath="tabs-example.md">
        <TabsEditor source={source} withBlockControls={withBlockControls} />
      </EditorDocumentActivityProvider>
    </ParkingActivity>
  );
}

function showTabsDocument() {
  const paths = new Set(['tabs-example.md', 'other-document.md'].map(storedDocumentPath));
  setPageListCache({
    pages: paths,
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(paths, true),
  });
  onTestFinished(__resetPageListCacheForTests);
  return renderWithI18n(<TabsDocument />);
}

const firstTab = page.getByRole('tab', { name: 'First' });
const secondTab = page.getByRole('tab', { name: 'Second' });

function hashChanged(): Promise<unknown> {
  return new Promise((resolve) => window.addEventListener('hashchange', resolve, { once: true }));
}

async function followTo(hash: string): Promise<void> {
  const followed = hashChanged();
  window.location.hash = hash;
  await followed;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => {
  tabsEditor = null;
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
});

test('a link to a panel of the open document selects it, and choosing another tab afterwards sticks', async () => {
  showTabsDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  window.location.hash = '#/tabs-example.md#first-panel';

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('First panel content.')).toBeVisible();

  await userEvent.click(secondTab);

  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('Second panel content.')).toBeVisible();
});

test('at a page-path address, a link to a panel of the open document selects it, on opening and on a later link', async () => {
  const testAddress = `${window.location.pathname}${window.location.search}`;
  onTestFinished(() => {
    initializeBrainScope({ brainPath: null });
    history.replaceState(null, '', testAddress);
  });
  initializeBrainScope({ brainPath: '/acme/handbook' });
  history.replaceState(null, '', '/acme/handbook/~/tabs-example.md#first-panel');

  showTabsDocument();

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('First panel content.')).toBeVisible();

  await userEvent.click(secondTab);
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  pushRoute('#/tabs-example.md');
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  pushRoute('#/tabs-example.md#first-panel');

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
});

test("a tab another person adds leaves this person's chosen tab selected", async () => {
  showTabsDocument();
  await userEvent.click(firstTab);
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');

  appendTabFromAnotherPerson('Third');

  await expect.element(page.getByRole('tab', { name: 'Third' })).toBeInTheDocument();
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
});

test('the tab this person adds with Add tab is the one selected', async () => {
  showTabsDocument();
  await userEvent.click(firstTab);

  await userEvent.click(page.getByRole('button', { name: 'Add tab' }));

  await expect.element(page.getByRole('tab').nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'false');
});

test("the tab this person adds from the block's + handle is the one selected", async () => {
  renderWithI18n(<TabsDocument withBlockControls />);
  await userEvent.click(firstTab);

  await userEvent.hover(page.getByRole('tablist'));
  await userEvent.click(page.getByRole('button', { name: 'Add block below' }));

  await expect.element(page.getByRole('tab').nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'false');

  await userEvent.click(firstTab);
  await nextFrame();
  await nextFrame();
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
});

const NESTED = {
  callout: '<Callout type="info">\nBring a laptop.\n</Callout>',
  steps: '<Steps>\n<Step>\nInstall it.\n</Step>\n<Step>\nOpen it.\n</Step>\n</Steps>',
  tabs: '<Tabs>\n<Tab label="Intel">\nFor Intel.\n</Tab>\n<Tab label="Apple">\nFor Apple.\n</Tab>\n</Tabs>',
};

function stripsOfPills(): string[][] {
  return Array.from(document.querySelectorAll('[role="tablist"]'), (strip) =>
    Array.from(strip.querySelectorAll('[role="tab"]'), (pill) => pill.textContent ?? ''),
  );
}

test.each([
  {
    name: 'a Callout inside a tab adds no pill',
    source: `<Tabs>\n<Tab label="Mac">\n${NESTED.callout}\n</Tab>\n<Tab label="Web">\nIn a browser.\n</Tab>\n</Tabs>`,
    innermost: 'Bring a laptop.',
    strips: [['Mac', 'Web']],
  },
  {
    name: 'a Callout and Steps inside one tab add no pill',
    source: `<Tabs>\n<Tab label="Mac">\n${NESTED.callout}\n\n${NESTED.steps}\n</Tab>\n<Tab label="Web">\nIn a browser.\n</Tab>\n</Tabs>`,
    innermost: 'Open it.',
    strips: [['Mac', 'Web']],
  },
  {
    name: 'Tabs inside a tab keep their own pills',
    source: `<Tabs>\n<Tab label="Mac">\n${NESTED.tabs}\n</Tab>\n<Tab label="Web">\nIn a browser.\n</Tab>\n</Tabs>`,
    innermost: 'For Apple.',
    strips: [
      ['Mac', 'Web'],
      ['Intel', 'Apple'],
    ],
  },
  {
    name: 'a block that is not a Tab still gets a pill, numbered by its place',
    source: `<Tabs>\n<Tab label="Mac">\nOn a Mac.\n</Tab>\n${NESTED.callout}\n</Tabs>`,
    innermost: 'Bring a laptop.',
    strips: [['Mac', 'Tab 2']],
  },
])('$name', async ({ source, innermost, strips }) => {
  renderWithI18n(<TabsDocument source={source} />);
  await expect.element(page.getByText(innermost)).toBeInTheDocument();

  await expect.poll(stripsOfPills).toEqual(strips);
  await nextFrame();
  await nextFrame();
  expect(stripsOfPills()).toEqual(strips);
});

test('clicking the selected pill of a block that is not a Tab opens the settings of that block', async () => {
  renderWithI18n(
    <TabsDocument
      source={`<Tabs>\n<Tab label="Mac">\nOn a Mac.\n</Tab>\n${NESTED.callout}\n</Tabs>`}
      withBlockControls
    />,
  );
  const pill = page.getByRole('tab', { name: 'Tab 2' });
  await expect.element(pill).toHaveAttribute('aria-selected', 'true');

  await userEvent.click(pill);

  await expect
    .element(page.getByRole('button', { name: 'Callout properties', includeHidden: true }))
    .toHaveAttribute('aria-expanded', 'true');
});

test('a link to the Tabs group selects its first panel', async () => {
  showTabsDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  window.location.hash = '#/tabs-example.md#example-tabs';

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('First panel content.')).toBeVisible();
});

test.each([
  ['panel', '#/tabs-example.md#first-panel'],
  ['Tabs group', '#/tabs-example.md#example-tabs'],
])(
  'a link to the %s followed from another document selects the first panel once its document is shown',
  async (_target, hash) => {
    const view = showTabsDocument();
    await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
    view.rerender(<TabsDocument shown={false} />);

    const followed = hashChanged();
    window.location.hash = hash;
    await followed;
    view.rerender(<TabsDocument shown />);

    await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
    await expect.element(page.getByText('First panel content.')).toBeVisible();
  },
);

test('following the same panel link again after choosing another tab selects the panel again', async () => {
  showTabsDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  await followTo('#/tabs-example.md#first-panel');
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
  await userEvent.click(secondTab);
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  requestRepeatAnchorNavigation();

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
});

test('returning to a panel link through another anchor selects the panel again', async () => {
  showTabsDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  await followTo('#/tabs-example.md#first-panel');
  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
  await userEvent.click(secondTab);
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  await followTo('#/tabs-example.md#intro');
  await followTo('#/tabs-example.md#first-panel');

  await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
});

test('a link that names another document leaves the tabs of this one alone', async () => {
  showTabsDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  await followTo('#/other-document.md#first-panel');
  await nextFrame();

  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
});

test.each([
  ['panel', '#/tabs-example.md#first-panel'],
  ['Tabs group', '#/tabs-example.md#example-tabs'],
])(
  'opening the document through a link to the %s selects the first panel',
  async (_target, hash) => {
    await followTo(hash);
    showTabsDocument();

    await expect.element(firstTab).toHaveAttribute('aria-selected', 'true');
    await expect.element(page.getByText('First panel content.')).toBeVisible();
  },
);

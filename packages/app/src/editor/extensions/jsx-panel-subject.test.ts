import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import type { Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { renderedNotice } from '@/test-utils/rendered-message.test-helper';
import { headlessEditor } from '../headless-editor.test-helper.ts';
import { getDescriptor } from '../registry/index.ts';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { attrsWithChangedProp, getElementJsxAttrs } from './JsxComponentView.tsx';
import type { JsxElementTarget } from './jsx-node-target.ts';
import { usePropUploadTargets } from './jsx-panel-subject.ts';

const PAGE = 'guides/page';
const FOLDER = '/guides/page.assets';
const STORED = `${FOLDER}/picked.png`;

const TAG = '<img src="https://example.com/old.png" alt="a" />';
const IMAGE = '![a](https://example.com/old.png)';
const LITERAL_IMAGE = 'See <CommonMarkImage src="https://example.com/old.png" alt="a" /> here.';
const VIDEO = '<video src="https://example.com/clip.mp4" poster="" />';

const UNUSED =
  'picked.png is not used by this component. To use it, pick it in Properties once it is listed there.';
const BEHIND_SPREAD =
  'This tag does not share picked.png on a shared page while it spreads other attributes. To share it from this tag, remove the spread in Markdown source.';

afterEach(() => {
  vi.restoreAllMocks();
});

function componentOn(editor: Editor): JsxElementTarget | 'removed' {
  const found: JsxElementTarget[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (typeof node.attrs.componentName === 'string' && node.attrs.componentName !== '')
      found.push({ pos, node });
  });
  return found[0] ?? 'removed';
}

function openPage(markdown: string) {
  const manager = getSharedMarkdownManager();
  const parsed = (text: string) =>
    manager.parse(`${text}\n`, { resolveEmbed: () => null, sourcePath: PAGE });
  const editor = headlessEditor({
    extensions: sharedExtensions,
    content: parsed(markdown),
  });
  const editProperty = (prop: string, value: string) => {
    const component = componentOn(editor);
    if (component === 'removed') throw new Error('the page holds no component to edit');
    const attrs = getElementJsxAttrs(component.node.attrs);
    if (attrs === null) throw new Error('the component has no editable properties');
    editor.commands.command(({ tr }) => {
      const descriptor = getDescriptor(String(component.node.attrs.componentName));
      tr.setNodeMarkup(component.pos, null, attrsWithChangedProp(attrs, descriptor, prop, value));
      return true;
    });
  };
  const targets: ReturnType<typeof usePropUploadTargets>['pickUploadTarget'][] = [];
  function Subject({ onTargets }: { onTargets: (pick: (typeof targets)[number]) => void }) {
    onTargets(
      usePropUploadTargets({
        editor,
        documentPath: () => PAGE,
        locate: () => componentOn(editor),
        write: editProperty,
      }).pickUploadTarget,
    );
    return null;
  }
  renderToStaticMarkup(createElement(Subject, { onTargets: (pick) => targets.push(pick) }));
  const [pickFor] = targets;
  if (pickFor === undefined) throw new Error('the component gave no upload targets');
  return {
    pickFor,
    editor,
    write: (next: string) => editor.commands.setContent(parsed(next)),
    editProperty,
    saved: () => manager.serialize(editor.getJSON()).trimEnd(),
  };
}

interface ChangedPage {
  readonly shows: string;
  readonly was: string;
  readonly now: string;
  readonly edits?: Readonly<Record<string, string>>;
  readonly saved?: string;
  readonly prop?: string;
  readonly stored?: string;
  readonly says: readonly string[];
}

const IN_USE: readonly string[] = [];

test.each<ChangedPage>([
  {
    shows: 'its own address',
    was: TAG,
    now: `<img src="${STORED}" alt="a" />`,
    says: IN_USE,
  },
  {
    shows: 'a percent-encoded spelling of its address',
    was: TAG,
    now: `<img src="${FOLDER}/%70icked.png" alt="a" />`,
    says: IN_USE,
  },
  {
    shows: 'a page-relative address of its file',
    was: TAG,
    now: '<img src="./page.assets/picked.png" alt="a" />',
    says: IN_USE,
  },
  {
    shows: 'a page-relative address of its file as a poster',
    was: VIDEO,
    now: '<video src="https://example.com/clip.mp4" poster="./page.assets/%70icked.png" />',
    prop: 'poster',
    says: IN_USE,
  },
  {
    shows: 'its address on a tag that spreads other attributes',
    was: '<video src="https://example.com/clip.mp4" {...extra} />',
    now: `<video src="https://example.com/clip.mp4" {...extra} poster="${STORED}" />`,
    prop: 'poster',
    says: [BEHIND_SPREAD],
  },
  {
    shows: 'another file',
    was: TAG,
    now: `<img src="${FOLDER}/other-picked.png" alt="a" />`,
    says: [UNUSED],
  },
  {
    shows: 'the file that an address with a literal %26 decodes to',
    was: TAG,
    now: `<img src="${FOLDER}/a%26b.png" alt="a" />`,
    stored: `${FOLDER}/a%2526b.png`,
    says: [UNUSED.replace('picked.png', 'a%26b.png')],
  },
  {
    shows: 'its file with a query that holds /../ and a space',
    was: IMAGE,
    now: '![a](<./page.assets/picked.png?ref=/../picked.png >)',
    says: IN_USE,
  },
  {
    shows: 'a file whose name ends in a space',
    was: IMAGE,
    now: '![a](<./page.assets/picked.png >)',
    says: [UNUSED],
  },
  {
    shows: 'its file with a query that holds /../ beside an authored sourceUrl',
    was: IMAGE,
    now: '<CommonMarkImage src="./page.assets/picked.png?ref=/../other.png" sourceUrl="legacy.png" alt="a" />',
    says: IN_USE,
  },
  {
    shows: 'its address as a string expression',
    was: LITERAL_IMAGE,
    now: `See <CommonMarkImage src={"${STORED}"} alt="a" /> here.`,
    says: IN_USE,
  },
  {
    shows: 'another file, with its own address in sourceUrl',
    was: LITERAL_IMAGE,
    now: `See <CommonMarkImage src="https://example.com/other.png" sourceUrl="${STORED}" alt="a" /> here.`,
    says: [UNUSED],
  },
  {
    shows: 'another file as a string expression, with its own address in sourceUrl',
    was: LITERAL_IMAGE,
    now: `See <CommonMarkImage src={"https://example.com/other.png"} sourceUrl="${STORED}" alt="a" /> here.`,
    says: [UNUSED],
  },
  {
    shows: 'its address before a second src',
    was: LITERAL_IMAGE,
    now: `See <CommonMarkImage src="${STORED}" src="https://example.com/other.png" alt="a" /> here.`,
    says: [UNUSED],
  },
  {
    shows: 'its address after a first src',
    was: LITERAL_IMAGE,
    now: `See <CommonMarkImage src="https://example.com/other.png" src="${STORED}" alt="a" /> here.`,
    says: [UNUSED],
  },
  {
    shows: 'its address, chosen in Properties for an image written with two src attributes',
    was: '<CommonMarkImage src="https://example.com/old.png" src="https://example.com/older.png" alt="a" />',
    now: '<CommonMarkImage src="https://example.com/old.png" src="https://example.com/older.png" alt="a" />',
    edits: { src: STORED },
    saved: `![a](${STORED})`,
    says: IN_USE,
  },
  {
    shows: 'the sourceUrl that an edited image saves in place of its last src',
    was: IMAGE,
    now: `<CommonMarkImage src="https://example.com/other.png" src="${STORED}" sourceUrl={123} alt="a" />`,
    edits: { alt: 'edited' },
    saved: '![edited](123)',
    says: [UNUSED],
  },
  {
    shows: 'its address, which an edited image saves from its sourceUrl alone',
    was: IMAGE,
    now: `<CommonMarkImage sourceUrl="${STORED}" alt="a" />`,
    edits: { alt: 'edited' },
    saved: `![edited](${STORED})`,
    says: IN_USE,
  },
])(
  'an upload that ends when the page shows $shows',
  ({ was, now, edits = {}, saved = now, prop = 'src', stored = STORED, says }) => {
    const show = vi.spyOn(toast, 'show');
    const page = openPage(was);
    const upload = page.pickFor(prop);

    page.write(now);
    for (const [name, value] of Object.entries(edits)) page.editProperty(name, value);

    expect(page.saved()).toBe(saved);
    expect(upload.stillPicked(stored)).toBe(false);
    expect(show.mock.calls.map(([notice]) => renderedNotice(notice).title)).toEqual(says);
  },
);

test('each field takes the file picked for it last, also when the upload of an earlier pick ends first', () => {
  const show = vi.spyOn(toast, 'show');
  const page = openPage(VIDEO);
  const poster = page.pickFor('poster');
  const earlier = page.pickFor('src');
  const later = page.pickFor('src');

  expect(earlier.stillPicked(`${FOLDER}/earlier.mp4`)).toBe(false);
  for (const [upload, stored] of [
    [later, `${FOLDER}/later.mp4`],
    [poster, STORED],
  ] as const) {
    expect(upload.stillPicked(stored)).toBe(true);
    upload.set(stored);
  }

  expect(page.saved()).toBe(`<video src="${FOLDER}/later.mp4" poster="${STORED}" />`);
  expect(show).not.toHaveBeenCalled();
});

describe('the path of an upload that its file gets later', () => {
  const FIRST = `${FOLDER}/first.png`;
  const MOVED = `${FOLDER}/first-1.png`;
  const PEER = `${FOLDER}/peer.png`;
  const tag = (src: string) => `<img src="${src}" alt="a" />`;

  test('is followed as long as nothing else sets the address', () => {
    const page = openPage(TAG);
    const upload = page.pickFor('src');
    expect(upload.stillPicked(FIRST)).toBe(true);
    upload.set(FIRST);
    page.editProperty('alt', 'wide');
    upload.set(MOVED);
    expect(page.saved()).toBe(tag(MOVED).replace('"a"', '"wide"'));
  });

  test.each<{ after: string; change: (page: ReturnType<typeof openPage>) => void; kept: string }>([
    {
      after: 'another writer set another address',
      change: (page) => page.write(tag(PEER)),
      kept: tag(PEER),
    },
    {
      after: 'another writer set the same file with another spelling',
      change: (page) => page.write('![a](./page.assets/first.png)'),
      kept: '![a](./page.assets/first.png)',
    },
    {
      after: 'a file picked later landed',
      change: (page) => {
        const later = page.pickFor('src');
        expect(later.stillPicked(PEER)).toBe(true);
        later.set(PEER);
      },
      kept: `![a](${PEER})`,
    },
  ])('is not followed once $after', ({ change, kept }) => {
    const page = openPage(kept.startsWith('<') ? TAG : IMAGE);
    const upload = page.pickFor('src');
    expect(upload.stillPicked(FIRST)).toBe(true);
    upload.set(FIRST);

    change(page);
    upload.set(MOVED);

    expect(page.saved()).toBe(kept);
  });

  test.each([
    { ending: 'was reported unused', now: tag(PEER) },
    { ending: 'was picked from the list meanwhile', now: tag(FIRST) },
  ])('is not followed for an upload that $ending', ({ now }) => {
    vi.spyOn(toast, 'show');
    const page = openPage(TAG);
    const upload = page.pickFor('src');
    page.write(now);
    expect(upload.stillPicked(FIRST)).toBe(false);

    upload.set(MOVED);

    expect(page.saved()).toBe(now);
  });

  test('leaves the claim of a later pick as it was, whether the page takes it or refuses it', () => {
    const show = vi.spyOn(toast, 'show');
    const page = openPage(TAG);
    const first = page.pickFor('src');
    expect(first.stillPicked(FIRST)).toBe(true);
    first.set(FIRST);
    const later = page.pickFor('src');
    first.set(MOVED);
    let refusing = true;
    page.editor.registerPlugin(
      new Plugin({ filterTransaction: ({ docChanged }) => !(refusing && docChanged) }),
    );
    first.set(FIRST);
    refusing = false;
    expect(show.mock.calls.map(([notice]) => renderedNotice(notice).title)).toEqual([
      UNUSED.replace('picked.png', 'first.png'),
    ]);
    expect(page.saved()).toBe(tag(MOVED));

    expect(later.stillPicked(PEER)).toBe(true);
    later.set(PEER);
    expect(page.saved()).toBe(tag(PEER));
  });
});

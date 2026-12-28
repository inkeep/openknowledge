import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { NodeSelection } from '@tiptap/pm/state';
import { DecorationSet, type DecorationSource } from '@tiptap/pm/view';
import { expect, test, vi } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import {
  findReplacePluginKey,
  getFindReplaceState,
  TiptapFindReplace,
} from './tiptap-find-replace-extension';

vi.mock(import('../mentions/mention-discovery'), async (load) => ({
  ...(await load()),
  getCachedMentionPerson: (userId) => ({
    userId,
    displayName: 'Release Manager',
    removed: false,
  }),
}));

const extensions = [...sharedExtensions, TiptapFindReplace];
const markdown = new MarkdownManager({ extensions });

function decorationClasses(
  decorations: DecorationSource | null | undefined,
): (string | undefined)[] {
  if (!(decorations instanceof DecorationSet)) return [];
  return decorations
    .find()
    .map(
      (decoration) =>
        (decoration as unknown as { type: { attrs: { class?: string } } }).type.attrs.class,
    );
}

function pageWith(source: string) {
  const editor = headlessEditor({ content: markdown.parse(source), extensions });
  return { editor, saved: () => markdown.serialize(editor.getJSON()) };
}

const CALLOUT =
  '<Callout type="note" title="Release needle">\n\nBody text.\n\n</Callout>\n\nA needle after the callout.\n';

test('Replace passes over a callout title and changes the next match, one at a time and all at once', () => {
  const oneByOne = pageWith(CALLOUT);
  oneByOne.editor.commands.setFindQuery('needle');
  oneByOne.editor.commands.replaceCurrentFindMatch('marker');
  expect(oneByOne.saved()).toBe(CALLOUT);
  expect(getFindReplaceState(oneByOne.editor.state)).toMatchObject({ activeIndex: 1 });
  oneByOne.editor.commands.replaceCurrentFindMatch('marker');
  expect(oneByOne.saved()).toBe(CALLOUT.replace('A needle', 'A marker'));

  const allAtOnce = pageWith(CALLOUT);
  allAtOnce.editor.commands.setFindQuery('needle');
  allAtOnce.editor.commands.replaceAllFindMatches('marker');
  expect(allAtOnce.saved()).toBe(CALLOUT.replace('A needle', 'A marker'));
  expect(getFindReplaceState(allAtOnce.editor.state).matches).toMatchObject([{ target: 'prop' }]);
});

test('Replace goes on to the match that follows, past its own new text, and leaves the ones passed over', () => {
  const page = pageWith('needle one, needle two, needle three.\n');
  page.editor.commands.setFindQuery('needle', { activeIndex: 1 });

  page.editor.commands.replaceCurrentFindMatch('needles');
  page.editor.commands.replaceCurrentFindMatch('needles');

  expect(page.saved()).toBe('needle one, needles two, needles three.\n');
});

test.each([
  ['all of it', 'See %%red fox%% here.\n'],
  ['its end', 'See %%a quick red fox%% here.\n'],
  ['its beginning', 'See %%red fox, then more%% here.\n'],
  ['bold words at its end', 'See %%the **red fox**%% here.\n'],
  ['the end of an HTML comment', 'See <!-- a quick red fox --> here.\n'],
  ['words behind a component', 'See %%press <Kbd>K</Kbd>red fox today%% here.\n'],
  ['words in front of a component', 'See %%press red fox<Kbd>K</Kbd> today%% here.\n'],
  ['the last line of a note over several lines', '%%\nFirst line.\n\nA red fox\n%%\n'],
])(
  'Replace keeps the new words in a hidden note when they take the place of %s',
  (_where, source) => {
    for (const command of ['replaceCurrentFindMatch', 'replaceAllFindMatches'] as const) {
      const page = pageWith(source);
      page.editor.commands.setFindQuery('red fox');
      page.editor.commands[command]('wolf');
      expect(page.saved()).toBe(source.replace('red fox', 'wolf'));
    }
  },
);

test.each([
  [
    'its new last words end in one',
    'See %%margin: red fox%% and %%more%% here.\n',
    '50%',
    'See %%margin: 50% %% and %%more%% here.\n',
  ],
  [
    'its new first words begin with one',
    'See %%red fox, then more%% here.\n',
    '%d',
    'See %% %d, then more%% here.\n',
  ],
  [
    'the words behind one went',
    'See %%about 50%red fox%% here.\n',
    '',
    'See %%about 50% %% here.\n',
  ],
  [
    'its new words bring two together',
    'See %%from 5%red fox to 9%% here.\n',
    '%d',
    'See %%from 5% %d to 9%% here.\n',
  ],
  [
    'it stands in bold words',
    'See **%%margin: red fox%%** here.\n',
    '50%',
    'See **%%margin: 50% %%** here.\n',
  ],
  ['all of its words went', 'See %%red fox%% here.\n', '', 'See  here.\n'],
])(
  'Replace keeps the percent signs of a hidden note apart when %s',
  (_when, source, replacement, saved) => {
    for (const command of ['replaceCurrentFindMatch', 'replaceAllFindMatches'] as const) {
      const page = pageWith(source);
      page.editor.commands.setFindQuery('red fox');
      page.editor.commands[command](replacement);
      expect(page.saved()).toBe(saved);
      expect(markdown.parse(page.saved())).toEqual(page.editor.getJSON());
    }
  },
);

test('Replace goes on past the space it put between two percent signs', () => {
  const page = pageWith('See %%x then x%% here.\n');
  page.editor.commands.setFindQuery('x');

  page.editor.commands.replaceCurrentFindMatch('%x');
  page.editor.commands.replaceCurrentFindMatch('%x');

  expect(page.saved()).toBe('See %% %x then %x%% here.\n');
});

test('typing after a step to a callout title goes into its body and keeps the callout', () => {
  const { editor } = pageWith(
    'Before.\n\n<Callout type="note" title="Release notes">\n\nBody text.\n\n</Callout>\n',
  );
  editor.commands.setFindQuery('Release');
  editor.commands.selectNextFindMatch();

  editor.view.dispatch(editor.state.tr.insertText('x'));

  expect(editor.getJSON().content).toMatchObject([
    { type: 'paragraph', content: [{ text: 'Before.' }] },
    {
      attrs: { props: { title: 'Release notes' } },
      content: [{ content: [{ text: 'xBody text.' }] }],
    },
  ]);
});

test('a step from a mention to the title of an empty callout lets go of the mention, so typing keeps it', () => {
  const page = pageWith(
    'Ask <@usr_7km2xp9qa4ls> first.\n\n<Callout type="note" title="Release notes">\n</Callout>\n',
  );
  page.editor.commands.setFindQuery('Release', { activeIndex: 1 });
  page.editor.commands.selectNextFindMatch();
  expect(page.editor.state.selection).toBeInstanceOf(NodeSelection);
  page.editor.commands.selectNextFindMatch();

  page.editor.view.dispatch(page.editor.state.tr.insertText('x'));

  expect(page.saved()).toContain('Ask <@usr_7km2xp9qa4ls> first.');
  expect(page.saved()).toContain('x');
});

test.each([
  { query: 'Release', matches: ['mention:Release', 'text:Release'] },
  { query: '@Release', matches: ['mention:Release'] },
  { query: '\uff20Release', matches: ['mention:Release'] },
  { query: '@Manager', matches: ['mention:Manager'] },
  { query: '@', matches: ['mention:'] },
  { query: '@Someone', matches: [] },
])('searching "$query" finds $matches', ({ query, matches }) => {
  const page = pageWith('Ask <@usr_7km2xp9qa4ls> about the Release plan.\n');

  page.editor.commands.setFindQuery(query);

  expect(
    getFindReplaceState(page.editor.state).matches.map(
      ({ target, text }) => `${target === 'atom' ? 'mention' : target}:${text}`,
    ),
  ).toEqual(matches);
  for (const match of getFindReplaceState(page.editor.state).matches) {
    if (match.target !== 'atom') continue;
    expect('Release Manager'.slice(match.start, match.end)).toBe(match.text);
  }
  const { state } = page.editor;
  const plugin = findReplacePluginKey.get(state);
  const [first] = decorationClasses(plugin?.props.decorations?.call(plugin, state));
  expect(first).toBe(
    matches.length > 0 ? 'ok-find-atom-match ok-find-atom-match-active' : undefined,
  );
});

test.each(['replaceCurrentFindMatch', 'replaceAllFindMatches'] as const)(
  '%s takes formatting from the first letter even with italics on at the cursor',
  (command) => {
    const { editor, saved } = pageWith('Start.\n\n**Field** notes.\n');
    editor.commands.setMark('emphasis');
    editor.commands.setFindQuery('Field notes');
    editor.commands[command]('Journal');
    expect(saved()).toBe('Start.\n\n**Journal**.\n');
  },
);

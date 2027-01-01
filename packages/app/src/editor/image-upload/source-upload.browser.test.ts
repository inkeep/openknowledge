import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { ShownBrain } from '@/lib/brain-scope';
import { endPageAccountSession, resetPageAccountForTests } from '@/lib/page-account';
import { isNoticeActive, toast } from '@/lib/toast';
import { dropTargetsSlideDeck } from '../sidebar-drop-source';
import type { uploadAt } from './index';
import { type PictureForm, sourceUploads, type WebPicture } from './source-upload';

type StartUpload = Parameters<typeof uploadAt>[3];
type Upload = ReturnType<StartUpload>;

const startUpload = vi.hoisted(() => ({
  as: (_start: StartUpload): void => {
    throw new Error('Expected an open page');
  },
}));
vi.mock(import('./index'), async (importOriginal) => ({
  ...(await importOriginal()),
  uploadAt: async (_file, _parentPath, _origin, start) => startUpload.as(start),
}));

const disposers: (() => void)[] = [];
const closePages = () => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
};
afterEach(closePages);

const names = ['map', 'bay', 'sea'] as const;
type Name = (typeof names)[number];
const tagOf = (name: Name) => `<img src="/docs/${name}.png" />`;

function openPage(text: string) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, text.replace('‸', ''));
  const awareness = new Awareness(ydoc);
  const undoManager = new Y.UndoManager(ytext);
  const provider = {
    document: ydoc,
    awareness,
    configuration: { name: 'docs/note.md' },
  } as unknown as HocuspocusProvider;
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: ytext.toString(),
      selection: { anchor: text.indexOf('‸') },
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        markdown({ base: markdownLanguage }),
        dropTargetsSlideDeck,
        yCollab(ytext, awareness, { undoManager }),
        sourceUploads.of({
          documentPath: 'docs/note.md',
          undoManager,
          singleFile: false,
          provider,
        }),
      ],
    }),
  });
  disposers.push(() => {
    view.destroy();
    undoManager.destroy();
    awareness.destroy();
    ydoc.destroy();
  });
  const uploads = new Map<Name, Upload>();
  const uploadOf = (name: Name) => {
    const upload = uploads.get(name);
    if (!upload) throw new Error(`Expected ${name}.png to upload`);
    return upload;
  };
  const takeFiles = (pasted: readonly Name[], intoCell: boolean, web?: WebPicture) => {
    const waiting = [...pasted];
    startUpload.as = (start) => {
      const name = waiting.shift();
      if (!name) return;
      const sign = document.createElement('span');
      sign.textContent = `(${name} waits)`;
      uploads.set(name, start(name, sign));
    };
    const data = new DataTransfer();
    for (const name of pasted) data.items.add(new File(['x'], `${name}.png`));
    const { from } = view.state.selection.main;
    expect(view.plugin(sourceUploads)?.take(data, 'paste', from, intoCell, web)).toBe(true);
    expect(waiting).toEqual([]);
  };
  return {
    view,
    ytext,
    caret: () => view.state.selection.main.head,
    undo: () => undoManager.undo(),
    type: (words: string) => view.dispatch(view.state.replaceSelection(words)),
    putCaretBehind: (words: string) =>
      view.dispatch({ selection: { anchor: ytext.toString().indexOf(words) + words.length } }),
    peerInserts: (at: number, words: string) =>
      ydoc.transact(() => ytext.insert(at, words), 'peer'),
    paste(...pasted: readonly Name[]) {
      takeFiles(pasted, false);
    },
    pasteFromWeb(name: Name, details: PictureForm) {
      takeFiles([name], false, { details });
    },
    pasteIntoCell(...pasted: readonly Name[]) {
      takeFiles(pasted, true);
    },
    arrive: (name: Name, brain: ShownBrain | null = null) =>
      uploadOf(name).insert({
        fileName: `${name}.png`,
        fileSize: 1,
        brain,
        parentPath: 'docs/note.md',
        assetContentPath: `docs/${name}-1.png`,
        pagePath: undefined,
        shape: { kind: 'jsx-img', ext: 'png' },
        track: true,
      }),
    finish(name: Name) {
      uploadOf(name).retarget(`docs/${name}-1.png`, `docs/${name}.png`);
      uploadOf(name).forget();
    },
    refuse: (name: Name) => uploadOf(name).remove(`docs/${name}-1.png`, true),
  };
}

function ordersOf(pasted: readonly Name[], done: readonly Name[] = []): (readonly Name[])[] {
  const open = pasted.filter((name) => done.filter((each) => each === name).length < 2);
  return open.length ? open.flatMap((name) => ordersOf(pasted, [...done, name])) : [done];
}

function subsetsOf([name, ...rest]: readonly Name[]): (readonly Name[])[] {
  if (!name) return [[]];
  return subsetsOf(rest).flatMap((subset) => [subset, [name, ...subset]]);
}

const step = { text: '- ‸Coast\n', before: '- ', between: '\n\n  ', after: '\n\n  Coast\n' };
const sentenceOfStep = {
  text: '- Coast‸ Road\n',
  before: '- Coast\n  ',
  between: '\n  ',
  after: '\n   Road\n',
};
const places = [
  step,
  { text: '- [ ] ‸\n', before: '- [ ] ', between: '\n\n  ', after: '\n' },
  { text: '- [x]  ‸\n', before: '- [x]  ', between: '\n\n  ', after: '\n' },
  sentenceOfStep,
  { text: 'Coast‸ Road\n', before: 'Coast\n\n', between: '\n\n', after: '\n\n Road\n' },
  { text: '‸# Coast\n', before: '', between: '\n\n', after: '\n\n# Coast\n' },
  {
    text: 'Check these:‸\n- [ ] Dock\n',
    before: 'Check these:\n\n',
    between: '\n\n',
    after: '\n\n- [ ] Dock\n',
  },
  {
    text: '> Look.\n> ‸\n> - [ ] Dock\n',
    before: '> Look.\n> \n> ',
    between: '\n>\n> ',
    after: '\n>\n> - [ ] Dock\n',
  },
];

test.each(
  [
    ...places.map((place) => ({ ...place, pasted: names.slice(0, 2) })),
    { ...step, pasted: names },
    { ...sentenceOfStep, pasted: names },
  ].flatMap((place) => subsetsOf(place.pasted).map((refused) => ({ ...place, refused }))),
)(
  '$pasted pasted in "$text" leave the same page in whatever order they arrive and finish, with $refused refused',
  ({ text, pasted, refused, before, between, after }) => {
    const kept = pasted.filter((name) => !refused.includes(name));
    const page = kept.length
      ? `${before}${kept.map(tagOf).join(between)}${after}`
      : text.replace('‸', '');
    for (const order of ordersOf(pasted)) {
      const { ytext, caret, paste, arrive, finish, refuse } = openPage(text);
      paste(...pasted);
      const arrived = new Set<Name>();
      for (const name of order) {
        if (arrived.has(name)) (refused.includes(name) ? refuse : finish)(name);
        else arrive(name);
        arrived.add(name);
      }
      expect({ order, page: ytext.toString() }).toEqual({ order, page });
      if (!refused.length)
        expect({ order, caret: caret() }).toEqual({ order, caret: page.length - after.length });
      closePages();
    }
  },
);

test.each<{ behind: Name; refused: readonly Name[]; page: string }>([
  {
    behind: 'map',
    refused: [],
    page: `Coast\n\n${tagOf('map')}Fig. 1\n\n${tagOf('bay')}\n\n Road\n`,
  },
  { behind: 'map', refused: ['map'], page: `Coast\n\nFig. 1\n\n${tagOf('bay')}\n\n Road\n` },
  { behind: 'map', refused: ['bay'], page: `Coast\n\n${tagOf('map')}Fig. 1\n\n Road\n` },
  { behind: 'map', refused: ['map', 'bay'], page: 'Coast\n\nFig. 1\n\n Road\n' },
  { behind: 'map', refused: ['bay', 'map'], page: 'Coast\n\nFig. 1\n\n Road\n' },
  { behind: 'bay', refused: ['map'], page: `Coast\n\n${tagOf('bay')}Fig. 1\n\n Road\n` },
  { behind: 'bay', refused: ['bay'], page: `Coast\n\n${tagOf('map')}\n\nFig. 1\n\n Road\n` },
  { behind: 'bay', refused: ['map', 'bay'], page: 'Coast\n\nFig. 1\n\n Road\n' },
  { behind: 'bay', refused: ['bay', 'map'], page: 'Coast\n\nFig. 1\n\n Road\n' },
])(
  'a caption typed behind $behind keeps its own line when $refused of two pictures are refused',
  ({ behind, refused, page }) => {
    const { view, ytext, caret, paste, arrive, finish, refuse } = openPage('Coast‸ Road\n');
    paste('map', 'bay');
    for (const name of ['map', 'bay'] as const) {
      const typedUpTo = caret();
      arrive(name);
      if (behind === 'map' && name === 'bay') expect(caret()).toBe(typedUpTo);
      if (name === behind) view.dispatch(view.state.replaceSelection('Fig. 1'));
    }
    for (const name of refused) refuse(name);
    for (const name of ['map', 'bay'] as const) if (!refused.includes(name)) finish(name);
    expect(ytext.toString()).toBe(page);
  },
);

test('a second picture refused after the caption of a refused first one leaves the step its words', () => {
  const { view, ytext, paste, arrive, refuse } = openPage('- ‸Coast\n');
  paste('map', 'bay');
  arrive('map');
  view.dispatch(view.state.replaceSelection('Fig. 1'));
  refuse('map');
  arrive('bay');
  refuse('bay');
  expect(ytext.toString()).toBe('- Fig. 1\n\n  Coast\n');
});

test('a cursor set in front of the words stays there while the next picture arrives', () => {
  const { view, ytext, caret, paste, arrive } = openPage('- ‸Coast\n');
  paste('map', 'bay');
  arrive('map');
  view.dispatch({
    selection: EditorSelection.create([
      EditorSelection.cursor(caret()),
      EditorSelection.cursor(ytext.toString().indexOf('Coast')),
    ]),
  });
  arrive('bay');
  const { ranges } = view.state.selection;
  expect(ranges.map(({ head }) => view.state.sliceDoc(head))).toEqual(['\n\n  Coast\n', 'Coast\n']);
});

const uploadingTagOf = (name: Name) => `<img src="/docs/${name}-1.png" />`;
const map = uploadingTagOf('map');
const bay = uploadingTagOf('bay');
const sea = uploadingTagOf('sea');
const properties = '---\ntitle: Coast\n---\n';

test('two pictures in an empty task stand below each other in whatever order they arrive', () => {
  for (const order of ordersOf(['map', 'bay'])) {
    const { ytext, paste, arrive } = openPage('- [ ] ‸\n');
    paste('map', 'bay');
    for (const name of new Set(order)) arrive(name);
    expect(ytext.toString()).toBe(`- [ ] ${map}\n\n  ${bay}\n`);
    closePages();
  }
});

test('a web picture keeps its description when its file gets another path', () => {
  const { ytext, pasteFromWeb, arrive, finish } = openPage('Coast‸ Road\n');
  pasteFromWeb('map', (path) => `![Trail](/${path})`);
  arrive('map');
  expect(ytext.toString()).toBe('Coast![Trail](/docs/map-1.png) Road\n');
  finish('map');
  expect(ytext.toString()).toBe('Coast![Trail](/docs/map.png) Road\n');
});

const trail = '![Trail \\[2\\]](/docs/trail.png "Cove :)")';
const linkedTrail = `[${trail}](https://grove.example/trail)`;

test.each([trail, linkedTrail])(
  'two pictures in a list item have a blank line after %s',
  (first) => {
    const { ytext, paste, arrive, finish } = openPage(`- ${first}‸\n`);
    paste('bay');
    arrive('bay');
    finish('bay');
    expect(ytext.toString()).toBe(`- ${first}\n\n  ${tagOf('bay')}\n`);
  },
);

test.each([
  ['a drawing of a slide deck', '![[logo.svg]]', '- [ ] ![[logo.svg]]\n'],
  ['a linked picture', linkedTrail, `- [ ] ${linkedTrail}\n`],
  [
    'a picture with brackets in its label',
    '![Bay \\[2\\]](bay.png)',
    '- [ ] ![Bay \\[2\\]](bay.png)\n',
  ],
  ['a picture with brackets in its name', '![Bay](bay(2).png)', '- [ ] ![Bay](bay(2).png)\n'],
  ['a picture still being typed', '![Bay](bay(2)', '- [ ] \n\n  ![Bay](bay(2)\n'],
])('%s below a refused picture in an empty task', (_what, below, saved) => {
  const { ytext, paste, arrive, type, refuse } = openPage('- [ ] ‸\n');
  paste('map');
  arrive('map');
  type(`\n\n  ${below}`);
  refuse('map');
  expect(ytext.toString()).toBe(saved);
});

test.each(['1. [x]', '> - [X] ', '- Walk\n  - [ ] '])(
  'a picture fills the empty task in "%s" on the same line',
  (prefix) => {
    const { ytext, paste, arrive, finish } = openPage(`${prefix}‸\n`);
    paste('map');
    arrive('map');
    finish('map');
    expect(ytext.toString()).toBe(`${prefix.trimEnd()} ${tagOf('map')}\n`);
  },
);

test.each<{
  what: string;
  text: string;
  act: (page: ReturnType<typeof openPage>) => void;
  saved: string;
}>([
  {
    what: 'a refused picture leaves a title typed right behind it a title of its own',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, type, refuse }) {
      paste('map');
      arrive('map');
      type('\n\n# Bay');
      refuse('map');
    },
    saved: 'Coast\n\n# Bay\n\n Road\n',
  },
  {
    what: 'a refused picture in an empty task leaves the lines typed behind it as they are',
    text: '- [ ] ‸\n',
    act({ paste, arrive, type, refuse }) {
      paste('map');
      arrive('map');
      type('\n\n  ![Fig. 1\n\n      Note');
      refuse('map');
    },
    saved: '- [ ] \n\n  ![Fig. 1\n\n      Note\n',
  },
  {
    what: 'a refused picture leaves a title typed right in front of it a title of its own',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, ytext, peerInserts, refuse }) {
      paste('map');
      arrive('map');
      peerInserts(ytext.toString().indexOf(map), '# North\n\n');
      refuse('map');
    },
    saved: 'Coast\n\n# North\n\n Road\n',
  },
  {
    what: 'a refused picture leaves a title typed at the end of the words before it a title of its own',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, peerInserts, refuse }) {
      paste('map');
      arrive('map');
      peerInserts('Coast'.length, '\n\n# Bay');
      refuse('map');
    },
    saved: 'Coast\n\n# Bay\n\n Road\n',
  },
  {
    what: 'a refused picture leaves a title typed in front of the words behind it a title of its own',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, ytext, peerInserts, refuse }) {
      paste('map');
      arrive('map');
      peerInserts(ytext.toString().indexOf(' Road'), '# Bay\n\n');
      refuse('map');
    },
    saved: 'Coast\n\n# Bay\n\n Road\n',
  },
  {
    what: 'a refused picture leaves the paragraph break that somebody else set in front of it',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, peerInserts, refuse }) {
      paste('map');
      arrive('map');
      peerInserts('Coast'.length, '\n\n');
      refuse('map');
    },
    saved: 'Coast\n\n Road\n',
  },
  {
    what: 'a refused picture leaves the quote signs typed right behind it',
    text: '> Coast‸ Road\n',
    act({ paste, arrive, type, refuse }) {
      paste('map');
      arrive('map');
      type('>>');
      refuse('map');
    },
    saved: '> Coast>>\n>\n>  Road\n',
  },
  {
    what: 'a refused picture leaves the title below it a title when the line above was joined to the gap meanwhile',
    text: 'Coast\n‸# Bay\n',
    act({ paste, arrive, view, refuse }) {
      paste('map');
      arrive('map');
      view.dispatch({ changes: { from: 'Coast'.length, to: 'Coast\n'.length } });
      refuse('map');
    },
    saved: 'Coast\n\n# Bay\n',
  },
  {
    what: 'Undo of a second paste whose link came first leaves the first picture apart from the words',
    text: 'Coast‸\n',
    act({ paste, arrive, undo }) {
      paste('map');
      paste('bay');
      arrive('bay');
      arrive('map');
      undo();
    },
    saved: `Coast\n\n${map}\n`,
  },
  {
    what: 'a picture pasted behind the first of two that still upload stands there and takes the caption',
    text: 'Coast‸\n',
    act({ paste, arrive, putCaretBehind, type }) {
      paste('map', 'bay');
      arrive('map');
      arrive('bay');
      putCaretBehind(map);
      paste('sea');
      arrive('sea');
      type('Fig. 1');
    },
    saved: `Coast\n\n${map}\n\n${sea}Fig. 1\n\n${bay}\n`,
  },
  {
    what: 'a caption goes behind the picture when somebody adds properties while it waits at the top',
    text: '‸Bay\n',
    act({ paste, arrive, peerInserts, type }) {
      paste('map');
      peerInserts(0, properties);
      arrive('map');
      type('Fig. 1');
    },
    saved: `${properties}${map}Fig. 1\n\nBay\n`,
  },
  {
    what: 'a sentence is whole again when one picture in it is undone and the other one refused',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, undo, refuse }) {
      paste('map');
      arrive('map');
      paste('bay');
      arrive('bay');
      undo();
      refuse('map');
    },
    saved: 'Coast Road\n',
  },
  {
    what: 'a second picture stands below the caption of the first one, also when that is refused before it arrives',
    text: 'Coast‸ Road\n',
    act({ paste, arrive, type, refuse }) {
      paste('map', 'bay');
      arrive('map');
      type('Fig. 1');
      refuse('map');
      arrive('bay');
    },
    saved: `Coast\n\nFig. 1\n\n${bay}\n\n Road\n`,
  },
  {
    what: 'a first picture that arrives late stays out of the quote that the second one was put in',
    text: 'Coast‸\n',
    act({ paste, arrive, ytext, peerInserts }) {
      paste('map', 'bay');
      arrive('bay');
      peerInserts(ytext.toString().indexOf(bay), '> ');
      arrive('map');
    },
    saved: `Coast\n\n${map}\n\n> ${bay}\n`,
  },
  {
    what: 'a second picture leaves a title a title when the blank line above that was removed meanwhile',
    text: 'Coast‸\n\n# Title\n',
    act({ paste, arrive, type, ytext, view }) {
      paste('map', 'bay');
      arrive('map');
      type('Fig. 1');
      const from = ytext.toString().indexOf('\n# Title');
      view.dispatch({ changes: { from, to: from + 1 } });
      arrive('bay');
    },
    saved: `Coast\n\n${map}Fig. 1\n\n${bay}\n\n# Title\n`,
  },
  {
    what: 'a second picture stands below properties that somebody made of the first one',
    text: '‸Bay\n',
    act({ paste, arrive, peerInserts }) {
      paste('map', 'bay');
      arrive('map');
      peerInserts(map.length, '\n---');
      peerInserts(0, '---\ncover: ');
      arrive('bay');
    },
    saved: `---\ncover: ${map}\n---\n${bay}\n\nBay\n`,
  },
])('$what', ({ text, act, saved }) => {
  const page = openPage(text);
  act(page);
  expect(page.ytext.toString()).toBe(saved);
});

test.each([
  ['map', 'bay'],
  ['bay', 'map'],
] as const)(
  'two pictures pasted into a table cell stand in it when %s arrives before %s',
  (first, second) => {
    const { ytext, pasteIntoCell, arrive } = openPage('| A | B |\n| - | - |\n| Coast‸ | Road |\n');
    pasteIntoCell('map', 'bay');
    arrive(first);
    arrive(second);
    expect(ytext.toString()).toBe(`| A | B |\n| - | - |\n| Coast${map}${bay} | Road |\n`);
  },
);

test('the sign of a picture that still waits stands behind the one above it and behind its caption', () => {
  const { view, paste, arrive, type } = openPage('Coast‸\n');
  paste('map', 'bay');
  arrive('map');
  expect(view.contentDOM.textContent).toContain(`${map}(bay waits)`);
  type('Fig. 1');
  expect(view.contentDOM.textContent).toContain(`${map}Fig. 1(bay waits)`);
});

test('a picture of a Cloud brain that arrives once its page is read-only is told until the account has signed out', () => {
  onTestFinished(resetPageAccountForTests);
  onTestFinished(() => toast.clearAll());
  const show = vi.spyOn(toast, 'show');
  onTestFinished(() => show.mockRestore());
  const { view, ytext, paste, arrive } = openPage('Coast‸\n');
  paste('map');
  view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) });
  const server =
    parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
  const brainId =
    parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1') ??
    expect.unreachable('the brain id parses');
  arrive('map', {
    kind: 'cloud',
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'workspace-a',
      brainId,
    },
    name: 'Atlas',
  });

  expect(ytext.toString()).toBe('Coast\n');
  expect(show).toHaveBeenCalledOnce();
  const notice = show.mock.results[0]?.value;
  expect(isNoticeActive(notice, 'until-closed')).toBe(true);
  endPageAccountSession();
  expect(isNoticeActive(notice)).toBe(false);
});

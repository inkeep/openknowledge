import { StreamLanguage } from '@codemirror/language';
import { closeSearchPanel, openSearchPanel, SearchQuery, setSearchQuery } from '@codemirror/search';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { expect, onTestFinished, test } from 'vitest';
import { buildAnchorSegments } from '@/comments/anchor-layers';
import { okCmTheme } from '@/editor/extensions/cm-theme';
import { sourceModeSetup } from '@/editor/source-mode-setup';
import { applyTheme, withAppStylesheet } from './theme-cases.test-helper';
import { fillContrast, rgba, sourceCharacterMeasurements } from './theme-contrast.test-helper';

const ROLES = [
  { name: 'foreground', tag: tags.strong },
  { name: 'link-color', tag: tags.link },
  { name: 'syntax-func', tag: tags.function(tags.variableName) },
  { name: 'syntax-attr', tag: tags.attributeName },
  { name: 'syntax-string', tag: tags.string },
  { name: 'syntax-comment', tag: tags.comment },
  { name: 'syntax-keyword', tag: tags.keyword },
  { name: 'muted-foreground', tag: tags.processingInstruction },
  { name: 'syntax-meta', tag: tags.meta },
  { name: 'syntax-tag', tag: tags.tagName },
  { name: 'syntax-type', tag: tags.typeName },
  { name: 'syntax-var', tag: tags.variableName },
  { name: 'syntax-number', tag: tags.number },
  { name: 'syntax-atom', tag: tags.atom },
  { name: 'syntax-operator', tag: tags.operator },
  { name: 'diff-added', tag: tags.inserted },
  { name: 'diff-removed', tag: tags.deleted },
  { name: 'destructive', tag: tags.invalid },
] as const;
const WORD = 'MMMM';
const LINE = `${WORD} same ${WORD}`;
const TEXT_END = ROLES.length * (LINE.length + 1) - 1;
const DOC = `${ROLES.map(() => LINE).join('\n')}\n`;
const lineStart = (line: number) => line * (LINE.length + 1);
const firstWords = ROLES.map((_, line) =>
  EditorSelection.range(lineStart(line), lineStart(line) + WORD.length),
);
const lastWord = EditorSelection.range(TEXT_END - WORD.length, TEXT_END);
const allButTheLastWords = EditorSelection.range(0, TEXT_END - WORD.length - 1);

interface Place {
  readonly active: boolean;
  readonly search: boolean;
  readonly selectedSearch: boolean;
  readonly match: boolean;
  readonly selected: boolean;
}

const STATES: readonly {
  readonly name: string;
  readonly selection: EditorSelection;
  readonly searches?: true;
  readonly shows: (place: Place) => boolean;
}[] = [
  {
    name: 'ordinary',
    selection: EditorSelection.single(DOC.length),
    shows: ({ active }) => !active,
  },
  {
    name: 'on an active line',
    selection: EditorSelection.create(
      ROLES.map((_, line) => EditorSelection.cursor(lineStart(line) + 2)),
    ),
    shows: ({ active }) => active,
  },
  {
    name: 'found by a search',
    selection: EditorSelection.single(DOC.length),
    searches: true,
    shows: ({ search, selectedSearch }) => search && !selectedSearch,
  },
  {
    name: 'the current search result',
    selection: EditorSelection.create(firstWords),
    searches: true,
    shows: ({ selectedSearch }) => selectedSearch,
  },
  {
    name: 'the same word as the selection',
    selection: EditorSelection.create([lastWord]),
    shows: ({ match, selected }) => match && !selected,
  },
  {
    name: 'selected on an active line',
    selection: EditorSelection.create(firstWords),
    shows: ({ selected, active }) => selected && active,
  },
  {
    name: 'in a second selection',
    selection: EditorSelection.create([allButTheLastWords, lastWord], 1),
    shows: ({ selected }) => selected,
  },
  {
    name: 'in a second selection and found by a search',
    selection: EditorSelection.create([allButTheLastWords, lastWord], 1),
    searches: true,
    shows: ({ selected, search }) => selected && search,
  },
];

const everyRole = StreamLanguage.define<{ line: number }>({
  startState: () => ({ line: -1 }),
  token(stream, state) {
    if (stream.sol()) state.line += 1;
    if (stream.eatSpace()) return null;
    stream.eatWhile(/\S/);
    return ROLES[state.line]?.name ?? null;
  },
  tokenTable: Object.fromEntries(ROLES.map(({ name, tag }) => [name, tag])),
});

withAppStylesheet();

function pageOf(background: string): HTMLElement {
  const host = document.createElement('div');
  host.style.cssText = `width:850px;padding:24px;background:${background};color:var(--foreground)`;
  document.body.append(host);
  onTestFinished(() => host.remove());
  return host;
}

function placeOf(view: EditorView, position: number, selected: boolean): Place {
  const { node } = view.domAtPos(position);
  const element = node instanceof Element ? node : node.parentElement;
  if (element === null) throw new Error(`No element holds the character at ${position}`);
  const inside = (selector: string) => element.closest(selector) !== null;
  return {
    active: inside('.cm-activeLine'),
    search: inside('.cm-searchMatch'),
    selectedSearch: inside('.cm-searchMatch-selected'),
    match: inside('.cm-selectionMatch'),
    selected,
  };
}

test.each(['light', 'dark'] as const)(
  'in the default %s theme every kind of source text keeps its color and stays readable wherever the editor marks it',
  (mode) => {
    applyTheme({ id: 'default', kind: mode });
    const problems: string[] = [];
    for (const background of ['var(--background)', 'var(--syntax-bg)', 'var(--muted)']) {
      const view = new EditorView({
        parent: pageOf(background),
        state: EditorState.create({
          doc: DOC,
          extensions: [sourceModeSetup, everyRole, okCmTheme({ dark: mode === 'dark' })],
        }),
      });
      onTestFinished(() => view.destroy());
      const ordinaryColors = new Map<string, string>();
      for (const { name, selection, searches, shows } of STATES) {
        if (searches) openSearchPanel(view);
        else closeSearchPanel(view);
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: searches ? WORD : '' })),
          selection,
        });
        view.focus();
        view.coordsAtPos(0);

        for (const [line, { name: role }] of ROLES.entries()) {
          const shown = sourceCharacterMeasurements(
            view,
            lineStart(line),
            lineStart(line) + LINE.length,
          ).filter(
            ({ text, position, selected }) =>
              text.trim() !== '' && shows(placeOf(view, position, selected)),
          );
          expect(shown.length, `${role} is ${name} on ${background}`).toBeGreaterThan(0);
          if (name === 'ordinary') ordinaryColors.set(role, shown[0].foreground);
          const ordinary = ordinaryColors.get(role);
          const bad = shown.find(({ foreground, ratio }) => ratio < 4.5 || foreground !== ordinary);
          if (bad !== undefined)
            problems.push(
              `${role} ${name} on ${background}: ${bad.foreground} at ${bad.ratio.toFixed(2)}:1, ${ordinary} elsewhere`,
            );
        }
      }
    }
    expect(problems.join('\n')).toBe('');
  },
);

test.each(['light', 'dark'] as const)(
  'in the default %s theme the ring around a commented picture stands out from the page',
  (mode) => {
    applyTheme({ id: 'default', kind: mode });
    const editor = pageOf('var(--background)');
    editor.className = 'ProseMirror';
    const [comment] = buildAnchorSegments([{ id: 'comment', from: 0, to: 1 }]);
    editor.innerHTML = `<div data-comment-media style="${comment.mediaStyle}"><div class="jsx-component-wrapper"><div class="ok-image-slot"></div></div></div>`;
    const picture = editor.querySelector('.ok-image-slot');
    if (picture === null) throw new Error('The commented picture is missing');

    const { outlineColor, outlineStyle, outlineWidth } = getComputedStyle(picture);
    const page = rgba(getComputedStyle(editor).backgroundColor);
    const [red, green, blue, alpha] = rgba(outlineColor);
    const painted = [red, green, blue].map(
      (channel, index) => channel * alpha + page[index] * (1 - alpha),
    );

    expect(outlineStyle).toBe('solid');
    expect(Number.parseFloat(outlineWidth)).toBeGreaterThan(0);
    expect(fillContrast(painted, page)).toBeGreaterThanOrEqual(3);
  },
);

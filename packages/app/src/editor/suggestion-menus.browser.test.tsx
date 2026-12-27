import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { screen, within } from '@testing-library/react';
import { Heading2, Pilcrow } from 'lucide-react';
import type { ReactElement } from 'react';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  emulateForcedColors,
  expectIconsVisible,
  expectReadable,
  fill,
  row,
} from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  DEFAULT_THEME_CASES,
  withAppStylesheet,
} from '../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { CommentMentionInput } from '../comments/CommentMentionInput';
import { SuggestionInput } from './components/SuggestionInput';
import { ComposerMentionMenu } from './composer-mention/ComposerMentionMenu';
import { ComposerSlashMenu } from './composer-mention/ComposerSlashMenu';
import {
  type MentionItem as ComposerMentionItem,
  mentionItemKey as composerMentionItemKey,
} from './composer-mention/composer-mention';
import { type TagSuggestionItem, tagItemKey } from './extensions/tag-suggestion';
import { type WikiLinkSuggestionItem, wikiLinkItemKey } from './extensions/wiki-link-suggestion';
import {
  type MentionMenuItem,
  MentionSuggestionMenu,
  mentionItemKey,
} from './mentions/MentionSuggestionMenu';
import type { SlashCommandItem } from './slash-command/items';
import { SlashCommandMenu } from './slash-command/SlashCommandMenu';
import { MAX_SUGGESTIONS } from './suggestion-menu/SuggestionList';
import { suggestionMenuProps } from './suggestion-menu/suggestion-menu-props.test-helper';
import { TagSuggestionMenu } from './tag-suggestion/TagSuggestionMenu';
import { WikiLinkSuggestionMenu } from './wiki-link-suggestion/WikiLinkSuggestionMenu';

const PLAIN = 'Plain row';
const TARGET = 'Target row';

interface PickerKind {
  name: string;
  plain: string;
  target: string;
  details: string[];
  icons: boolean;
  open: () => Promise<void>;
}

const shown = (ui: ReactElement) => async () => {
  renderWithI18n(ui);
};

const noop = () => {};

const PICKERS: PickerKind[] = [
  {
    name: 'slash command row',
    plain: PLAIN,
    target: TARGET,
    details: [],
    icons: true,
    open: shown(
      <SlashCommandMenu
        {...suggestionMenuProps<SlashCommandItem>(
          [
            { name: 'plain', label: PLAIN, icon: Pilcrow, category: 'basic', command: noop },
            { name: 'target', label: TARGET, icon: Heading2, category: 'basic', command: noop },
          ],
          ({ name }) => name,
          { active: 1 },
        )}
        categoryLabels={{ basic: msg`Basic blocks` }}
      />,
    ),
  },
  {
    name: 'wiki link page row',
    plain: PLAIN,
    target: TARGET,
    details: ['notes/target-row'],
    icons: true,
    open: shown(
      <WikiLinkSuggestionMenu
        {...suggestionMenuProps<WikiLinkSuggestionItem>(
          [
            { kind: 'page', documentPath: 'notes/plain-row.md', title: PLAIN },
            { kind: 'page', documentPath: 'notes/target-row.md', title: TARGET },
          ],
          wikiLinkItemKey,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'wiki link heading row',
    plain: PLAIN,
    target: TARGET,
    details: ['H2'],
    icons: false,
    open: shown(
      <WikiLinkSuggestionMenu
        {...suggestionMenuProps<WikiLinkSuggestionItem>(
          [
            { kind: 'anchor', documentPath: 'notes', level: 3, text: PLAIN, slug: 'plain-row' },
            { kind: 'anchor', documentPath: 'notes', level: 2, text: TARGET, slug: 'target-row' },
          ],
          wikiLinkItemKey,
          { active: 1, query: 'notes#' },
        )}
      />,
    ),
  },
  {
    name: 'tag row',
    plain: PLAIN,
    target: TARGET,
    details: ['12'],
    icons: false,
    open: shown(
      <TagSuggestionMenu
        {...suggestionMenuProps<TagSuggestionItem>(
          [
            { kind: 'tag', value: PLAIN, count: 3, isLeaf: true },
            { kind: 'tag', value: TARGET, count: 12, isLeaf: true },
          ],
          tagItemKey,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'new tag row',
    plain: PLAIN,
    target: TARGET,
    details: ['New'],
    icons: false,
    open: shown(
      <TagSuggestionMenu
        {...suggestionMenuProps<TagSuggestionItem>(
          [
            { kind: 'tag', value: PLAIN, count: 3, isLeaf: true },
            { kind: 'create', value: TARGET },
          ],
          tagItemKey,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'document mention row',
    plain: PLAIN,
    target: TARGET,
    details: ['notes/target-row.md'],
    icons: true,
    open: shown(
      <MentionSuggestionMenu
        {...suggestionMenuProps(
          [
            { kind: 'file', page: { documentPath: 'notes/plain-row.md', title: PLAIN } },
            { kind: 'file', page: { documentPath: 'notes/target-row.md', title: TARGET } },
          ],
          mentionItemKey,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'comment composer mention row',
    plain: PLAIN,
    target: TARGET,
    details: ['Your agent'],
    icons: true,
    open: async () => {
      renderWithI18n(
        <CommentMentionInput
          value=""
          mentions={[]}
          onChange={noop}
          onSubmit={noop}
          agents={[
            { id: 'plain-agent', name: PLAIN },
            { id: 'target-agent', name: TARGET },
          ]}
          ariaLabel="Comment"
          placeholder="Comment"
        />,
      );
      await userEvent.click(screen.getByRole('textbox', { name: 'Comment' }));
      await userEvent.keyboard('@');
      await vi.waitFor(() => row(TARGET));
      await userEvent.keyboard('{ArrowDown}');
    },
  },
  {
    name: 'agent composer slash command row',
    plain: '/plain-row',
    target: '/target-row',
    details: ['Runs the target command'],
    icons: false,
    open: shown(
      <ComposerSlashMenu
        {...suggestionMenuProps(
          [
            { name: 'plain-row', description: 'Runs the plain command' },
            { name: 'target-row', description: 'Runs the target command' },
          ],
          ({ name }) => name,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'agent composer mention row',
    plain: PLAIN,
    target: TARGET,
    details: ['notes/target-row.md'],
    icons: true,
    open: shown(
      <ComposerMentionMenu
        {...suggestionMenuProps<ComposerMentionItem>(
          [
            {
              documentPath: 'notes/plain-row.md',
              title: PLAIN,
              path: 'notes/plain-row.md',
              kind: 'file',
            },
            {
              documentPath: 'notes/target-row.md',
              title: TARGET,
              path: 'notes/target-row.md',
              kind: 'file',
            },
          ],
          composerMentionItemKey,
          { active: 1 },
        )}
      />,
    ),
  },
  {
    name: 'suggestion field row',
    plain: PLAIN,
    target: TARGET,
    details: ['Target detail', 'H2'],
    icons: true,
    open: async () => {
      renderWithI18n(
        <SuggestionInput
          id="suggestion-field"
          value=""
          onChange={noop}
          suggestionsFor={() => [
            { value: 'plain', label: PLAIN, icon: <Pilcrow /> },
            {
              value: 'target',
              label: TARGET,
              detail: 'Target detail',
              note: 'H2',
              icon: <Heading2 />,
            },
          ]}
          listLabel="Suggestions"
        />,
      );
      await userEvent.click(screen.getByRole('combobox'));
      await vi.waitFor(() => row(TARGET));
      await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    },
  },
];

let beneath: typeof fetch;

beforeAll(() => {
  beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/files'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
            folderRevision: null,
          } satisfies FilePage),
        )
      : beneath(input, init),
  );
});

afterAll(() => {
  vi.stubGlobal('fetch', beneath);
});

describe("the editor's suggestion pickers, under forced colors", () => {
  withAppStylesheet();

  for (const kind of PICKERS) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`the selected ${kind.name} fills with the system highlight and keeps its text and icons readable, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        await kind.open();
        const label = `${kind.name} forced colors ${scheme}`;

        await vi.waitFor(() => {
          expect(row(kind.target).hasAttribute('data-highlighted'), label).toBe(true);
          expect(
            fillContrast(fill(kind.target), fill(kind.plain)),
            `${label}: highlight`,
          ).toBeGreaterThanOrEqual(3);
        });
        await settleAnimations();
        expectReadable([kind.target, ...kind.details], `${label} selected row`);
        expectReadable([kind.plain], `${label} plain row`);
        if (kind.icons) {
          expectIconsVisible(kind.target, `${label} selected row`);
          expectIconsVisible(kind.plain, `${label} plain row`);
        }
        expect(getComputedStyle(row(kind.plain)).outlineStyle, `${label}: plain row outline`).toBe(
          'none',
        );
      });
    }
  }
});

describe('the New label of the selected row in the tag menu', () => {
  withAppStylesheet();

  test.each(DEFAULT_THEME_CASES)('reads at 4.5:1 in the $kind theme', async (theme) => {
    applyTheme(theme);
    renderWithI18n(
      <TagSuggestionMenu
        {...suggestionMenuProps<TagSuggestionItem>([{ kind: 'create', value: TARGET }], tagItemKey)}
      />,
    );
    expect(row(TARGET)).toHaveAttribute('data-highlighted');
    await settleAnimations();
    expect(textMeasurement(screen.getByText('New')).ratio).toBeGreaterThanOrEqual(4.5);
  });
});

const namesOf = (count: number) => Array.from({ length: count }, (_, index) => `match-${index}`);

test.each([
  {
    menu: '@ menu',
    open: (count: number) => (
      <MentionSuggestionMenu
        {...suggestionMenuProps<MentionMenuItem>(
          [
            { kind: 'agent', agent: { id: 'claude', name: 'Claude' } },
            ...namesOf(count).map((name) => ({
              kind: 'person' as const,
              candidate: { userId: name, displayName: name, email: null },
            })),
          ],
          mentionItemKey,
        )}
      />
    ),
  },
  {
    menu: 'tag menu',
    open: (count: number) => (
      <TagSuggestionMenu
        {...suggestionMenuProps<TagSuggestionItem>(
          [
            ...namesOf(count).map((value) => ({
              kind: 'tag' as const,
              value,
              count: 1,
              isLeaf: true,
            })),
            { kind: 'create', value: 'match' },
          ],
          tagItemKey,
        )}
      />
    ),
  },
  {
    menu: 'menu of the chat box',
    open: (count: number) => (
      <ComposerMentionMenu
        {...suggestionMenuProps<ComposerMentionItem>(
          namesOf(count).map((title) => ({
            documentPath: `${title}.md`,
            title,
            path: `${title}.md`,
            kind: 'file',
          })),
          composerMentionItemKey,
        )}
      />
    ),
  },
])(
  'a $menu with as many matches as it shows says to keep typing, and one with room does not',
  ({ open }) => {
    const hint = 'Showing top matches — keep typing to narrow';
    const { rerender } = renderWithI18n(open(MAX_SUGGESTIONS));
    const spoken = screen.getByRole('status');
    expect(within(spoken).getByText(hint)).toBeVisible();
    expect(screen.getByText(hint, { selector: '[aria-hidden]' })).toBeVisible();

    rerender(open(MAX_SUGGESTIONS - 1));
    expect(screen.queryByText(hint)).toBeNull();
    expect(spoken).toBeEmptyDOMElement();
  },
);

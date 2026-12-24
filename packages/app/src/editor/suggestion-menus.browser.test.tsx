import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { screen } from '@testing-library/react';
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
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { fillContrast, settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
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
import { LinkPathSuggestionInput } from './link-path-suggestions';
import { MentionSuggestionMenu, mentionItemKey } from './mentions/MentionSuggestionMenu';
import type { SlashCommandItem } from './slash-command/items';
import { SlashCommandMenu } from './slash-command/SlashCommandMenu';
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
        categoryLabels={{ basic: 'Basic blocks' }}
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
    details: ['Target detail'],
    icons: false,
    open: async () => {
      renderWithI18n(
        <SuggestionInput
          id="suggestion-field"
          value=""
          onChange={noop}
          suggestionsFor={() => [
            { value: 'plain', label: PLAIN, detail: 'Plain detail' },
            { value: 'target', label: TARGET, detail: 'Target detail' },
          ]}
          listLabel="Suggestions"
        />,
      );
      await userEvent.click(screen.getByRole('combobox'));
      await vi.waitFor(() => row(TARGET));
      await userEvent.keyboard('{ArrowDown}');
    },
  },
  {
    name: 'link path row',
    plain: '/plain-row',
    target: '/target-row',
    details: ['Folder'],
    icons: true,
    open: async () => {
      renderWithI18n(
        <LinkPathSuggestionInput
          aria-label="Link target"
          value=""
          pages={new Set(['plain-row'])}
          folderPaths={new Set(['target-row'])}
          onValueChange={noop}
        />,
      );
      await userEvent.click(screen.getByRole('combobox', { name: 'Link target' }));
      await vi.waitFor(() => row('/target-row'));
      await userEvent.keyboard('{ArrowDown}');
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
          expect(row(kind.target).getAttribute('aria-selected'), label).toBe('true');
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

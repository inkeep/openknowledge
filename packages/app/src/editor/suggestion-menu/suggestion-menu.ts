import { flip, type Middleware, type MiddlewareState, shift, size } from '@floating-ui/dom';
import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Plugin } from '@tiptap/pm/state';
import { ReactRenderer } from '@tiptap/react';
import type { SuggestionProps } from '@tiptap/suggestion';
import type { ComponentType } from 'react';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { runAsOwnUndoStep, undoManagerOf } from '../undo-isolation';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  editorRegionWidthPx,
  selectionRegionAnchor,
} from '../utils/editor-visible-region';
import { type SuggestionListProps, suggestionOptionId } from './SuggestionList';
import { type SuggestionTriggerOptions, suggestionTrigger } from './suggestion-trigger';

export type SuggestionPopupLabel =
  | 'comment-mention'
  | 'composer-mention'
  | 'composer-slash'
  | 'document-mention'
  | 'slash-command'
  | 'tag-suggestion'
  | 'wiki-link-suggestion';

export interface SuggestionLookup<Item> {
  readonly items: readonly Item[];
  readonly initial?: Item;
  readonly loading?: boolean;
  readonly notice?: string;
}

export interface SuggestionSource<Item> {
  readonly lookup: (
    query: string,
    highlighted: Item | null,
  ) => SuggestionLookup<Item> | Promise<SuggestionLookup<Item>>;
  readonly close?: () => void;
}

export interface SuggestionMenuProps<Item>
  extends Pick<SuggestionLookup<Item>, 'items'>,
    Pick<SuggestionListProps<Item>, 'listId' | 'itemKey' | 'activeKey' | 'onHighlight' | 'onPick'> {
  readonly query: string;
  readonly loading: boolean;
  readonly notice: string | undefined;
}

interface SuggestionMenuOptions<Item>
  extends Pick<
    SuggestionTriggerOptions<Item>,
    'editor' | 'pluginKey' | 'match' | 'allowedPrefixes' | 'allow'
  > {
  readonly command: NonNullable<SuggestionTriggerOptions<Item>['command']>;
  readonly label: SuggestionPopupLabel;
  readonly menu: ComponentType<SuggestionMenuProps<Item>>;
  readonly itemKey: (item: Item) => string;
  readonly open: (lookAgain: () => void) => SuggestionSource<Item>;
  readonly insideEditorPane?: boolean;
  readonly shouldCommitOnSpace?: (props: SuggestionProps<Item>) => boolean;
  readonly commitQuery?: (props: SuggestionProps<Item>) => boolean;
}

const LOOKING: SuggestionLookup<never> = { items: [], loading: true };
const MAX_HEIGHT = '--suggestion-menu-max-height';
const WINDOW_GUTTER_PX = 8;
const TWO_COLUMNS_MIN_PX = 488;

function scrolledList(popup: HTMLElement): HTMLElement | null {
  return popup.querySelector('[role="listbox"]')?.parentElement ?? null;
}

const measureUncapped: Middleware = {
  name: 'measureUncapped',
  fn({ elements: { floating }, middlewareData }) {
    if (middlewareData.measureUncapped) return {};
    const scrollTop = scrolledList(floating)?.scrollTop;
    floating.style.removeProperty(MAX_HEIGHT);
    return { data: { scrollTop }, reset: { rects: true } };
  },
};

function capHeight({
  elements: { floating },
  middlewareData,
  availableHeight,
}: MiddlewareState & { availableHeight: number }): void {
  floating.style.setProperty(MAX_HEIGHT, `${availableHeight}px`);
  const list = scrolledList(floating);
  if (list !== null) list.scrollTop = middlewareData.measureUncapped?.scrollTop;
}

const insideWindow: Middleware[] = [
  measureUncapped,
  flip({ padding: WINDOW_GUTTER_PX }),
  size({ padding: WINDOW_GUTTER_PX, apply: capHeight }),
  shift({ padding: WINDOW_GUTTER_PX }),
];

// precedent #floating-ui-positioning
function insidePane(editor: Editor): Middleware[] {
  const anchor = selectionRegionAnchor(editor);
  const clip = deriveEditorClipOptions(editor, anchor);
  const capWidth = deriveEditorSizeOptions(editor);
  return [
    measureUncapped,
    flip(clip),
    size(() => ({
      ...clip(),
      apply(state) {
        const { floating } = state.elements;
        capWidth().apply(state);
        capHeight(state);
        const paneWidth = editorRegionWidthPx(editor);
        floating.toggleAttribute(
          'data-suggestion-narrow',
          paneWidth !== null && paneWidth < TWO_COLUMNS_MIN_PX,
        );
      },
    })),
    shift(deriveEditorShiftOptions(editor, anchor)),
  ];
}

// precedent #project-scope-as-one-unit app-wide: a counter that only makes element ids unique
let openedMenus = 0;

export function suggestionMenu<Item>({
  label,
  menu,
  itemKey,
  open,
  insideEditorPane = false,
  command,
  shouldCommitOnSpace,
  commitQuery,
  ...trigger
}: SuggestionMenuOptions<Item>): Plugin[] {
  const { editor } = trigger;

  function asOwnUndoStep<Result>(change: () => Result): Result {
    const startNewStep = () => editor.view.dispatch(closeHistory(editor.state.tr));
    startNewStep();
    const result = runAsOwnUndoStep(undoManagerOf(editor.state), change);
    startNewStep();
    return result;
  }

  return suggestionTrigger<Item>({
    ...trigger,
    command: (props) => asOwnUndoStep(() => command(props)),
    flip: false,
    floatingUi: {
      strategy: 'fixed',
      middleware: insideEditorPane ? insidePane(editor) : insideWindow,
    },
    render: () => {
      let renderer: ReactRenderer | null = null;
      let source: SuggestionSource<Item> | null = null;
      let unmount = () => {};
      let current: SuggestionProps<Item> | null = null;
      let startedEmpty = false;
      let found: SuggestionLookup<Item> = LOOKING;
      let activeKey: string | null = null;
      let latestLookup = 0;
      let listId = '';
      let naming = 0;

      const highlighted = () => found.items.find((item) => itemKey(item) === activeKey) ?? null;

      const menuProps = (query: string) =>
        ({
          items: found.items,
          loading: found.loading ?? false,
          notice: found.notice,
          listId,
          itemKey,
          query,
          activeKey,
          onHighlight: highlight,
          onPick: (item) => current?.command(item),
        }) satisfies SuggestionMenuProps<Item>;

      function describeFromEditor() {
        const { dom } = editor.view;
        cancelAnimationFrame(naming);
        if (activeKey === null) {
          dom.removeAttribute('aria-controls');
          dom.removeAttribute('aria-activedescendant');
          return;
        }
        const activeOption = suggestionOptionId(listId, activeKey);
        dom.setAttribute('aria-controls', listId);
        naming = requestAnimationFrame(() =>
          dom.setAttribute('aria-activedescendant', activeOption),
        );
      }

      function highlight(key: string | null) {
        if (!current) return;
        activeKey = key;
        renderer?.updateProps(menuProps(current.query));
        describeFromEditor();
      }

      function show(next: SuggestionLookup<Item>) {
        const keys = new Set<string>();
        const items = next.items.filter((item) => {
          const isNew = !keys.has(itemKey(item));
          keys.add(itemKey(item));
          return isNew;
        });
        found = { ...next, items };
        const kept = highlighted();
        const shown = kept ?? next.initial ?? items[0];
        highlight(shown === undefined ? null : itemKey(shown));
      }

      function look() {
        if (!current || !source) return;
        latestLookup += 1;
        const turn = latestLookup;
        const answer = source.lookup(current.query, highlighted());
        if (!(answer instanceof Promise)) {
          show(answer);
          return;
        }
        if (activeKey === null) show(LOOKING);
        void answer.then((next) => {
          if (turn === latestLookup) show(next);
        });
      }

      return {
        onStart(props) {
          current = props;
          startedEmpty = props.query === '';
          openedMenus += 1;
          listId = `suggestion-menu-${openedMenus}`;
          renderer = new ReactRenderer(menu, {
            editor,
            props: menuProps(props.query),
            className: 'fixed top-0 left-0 z-70',
          });
          const { element } = renderer;
          element.dataset.suggestionPopup = label;
          const unmountList = props.mount(element);
          const stopFollowingText = props.mount(element, {
            autoUpdate: { animationFrame: true, elementResize: false },
          });
          unmount = () => {
            stopFollowingText();
            unmountList();
          };
          source = open(look);
          look();
        },

        onUpdate(props) {
          const sameQuery = current?.query === props.query;
          current = props;
          if (sameQuery) return;
          found = LOOKING;
          activeKey = null;
          look();
        },

        onKeyDown({ event }) {
          if (!current) return false;
          const props = current;
          const { items } = found;
          const index = items.findIndex((item) => itemKey(item) === activeKey);
          const active = items[index];
          switch (event.key) {
            case 'ArrowDown':
            case 'ArrowUp': {
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const next = items[(index + step + items.length) % items.length];
              if (!next) return false;
              highlight(itemKey(next));
              return true;
            }
            case ' ':
              if (isNativeImeCompositionKey(event)) return false;
              if (event.altKey || event.ctrlKey || event.metaKey) return false;
              if (!startedEmpty || !commitQuery || !shouldCommitOnSpace?.(props)) return false;
              return asOwnUndoStep(() => commitQuery(props));
            case 'Enter':
            case 'Tab':
              if (event.shiftKey) return false;
              if (active) {
                props.command(active);
                return true;
              }
              return commitQuery !== undefined && asOwnUndoStep(() => commitQuery(props));
            default:
              return false;
          }
        },

        onExit() {
          latestLookup += 1;
          unmount();
          source?.close?.();
          source = null;
          renderer?.destroy();
          renderer = null;
          current = null;
          found = LOOKING;
          activeKey = null;
          describeFromEditor();
        },
      };
    },
  });
}

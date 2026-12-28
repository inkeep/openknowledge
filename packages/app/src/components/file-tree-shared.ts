import type {
  FileTreeInitialExpansion,
  FileTreeOptions,
  FileTreeRowDecorationRenderer,
} from '@pierre/trees';
import { MARKDOWN_FILE_ICON_BODY, MARKDOWN_FILE_ICON_VIEWBOX } from '@/components/file-entry-icon';
import {
  FILE_TREE_DENSITY_OPTIONS,
  FILE_TREE_INDENT_GUIDE_CSS,
  FILE_TREE_STICKY_HEADER_CSS,
} from '@/components/file-tree-density';
import { FILE_TREE_EXT_BADGE_CSS } from '@/components/file-tree-extension-badge';
import {
  FILE_TREE_TOUCH_CSS,
  fileTreeRowMenuComposition,
  LEFTOVER_HOVER_ROW_SELECTOR,
} from '@/components/file-tree-touch';

export const MARKDOWN_FILE_ICON_ID = 'ok-file-tree-markdown';

export const MARKDOWN_FILE_ICON_SYMBOL = `<symbol id="${MARKDOWN_FILE_ICON_ID}" viewBox="${MARKDOWN_FILE_ICON_VIEWBOX}" fill="currentColor">${MARKDOWN_FILE_ICON_BODY}</symbol>`;

type IconNode = [string, Record<string, string>][];

function iconNodeToSvg(iconNode: IconNode): string {
  return iconNode
    .map(([tag, { key: _, ...attrs }]) => {
      const attrString = Object.entries(attrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      return `<${tag} ${attrString} />`;
    })
    .join('');
}

export function createLucideSpriteSymbol(id: string, iconNode: IconNode): string {
  const symbolContent = iconNodeToSvg(iconNode);
  return `<symbol id="${id}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${symbolContent}</symbol>`;
}

export const FILE_TREE_USER_NAME_DIRECTION_CSS = `
  [data-item-section='content'],
  [data-item-section='content'] [data-truncate-content],
  [data-item-section='content'] [data-truncate-content] > span {
    unicode-bidi: plaintext;
  }
`;

export const FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS = `
  @container measure (height <= 1.5lh) {
    [data-truncate-marker] {
      opacity: 0;
    }
  }
`;

// UPSTREAM(tailwindlabs/tailwindcss#17194): Safari 16.4 crashes on color-mix() of currentcolor in color or box-shadow, and @pierre/trees colors this marker so.
export const FILE_TREE_OLD_SAFARI_MARKER_CSS = `
  @supports not (content-visibility: auto) {
    [data-truncate-marker] {
      color: inherit;
    }
  }
`;

export const FILE_TREE_DECORATION_LANE_CSS = `
  [data-item-section='decoration'] {
    flex: 1 0 auto;
  }
`;

const SEARCH_BEING_TYPED = `[data-file-tree-search-input]:focus:not(:placeholder-shown)`;

export const FILE_TREE_FOCUS_RING_CSS = `
  [role='tree']:not(:has(${SEARCH_BEING_TYPED}))
    [data-type='item'][data-item-focused='true']:not(:focus-within)::before {
    outline-color: transparent;
  }
`;

export function fileTreeCaretHitAreaCss(selector: string): string {
  return `
  ${selector} {
    align-self: stretch;
    box-sizing: content-box;
    padding-inline-start: 8px;
    margin-inline-start: -8px;
    padding-inline-end: 2px;
    margin-inline-end: -2px;
  }
  @media (hover: hover) {
    ${selector}:hover {
      color: var(--accent-row-foreground);
    }
  }
`;
}

export function stampRowTitles(
  shadow: ShadowRoot,
  toTitle: (treePath: string) => string,
  toMenuButtonTitle: (treePath: string) => string = toTitle,
): void {
  const editing = shadow.querySelector('[data-item-rename-input]')?.closest('[data-item-path]');
  for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
    const treePath = row.dataset.itemPath;
    if (!treePath) continue;
    row.setAttribute('translate', 'no');
    row.querySelector('[data-item-section="decoration"]')?.setAttribute('translate', 'yes');
    if (row === editing) {
      row.removeAttribute('title');
      continue;
    }
    const title = toTitle(treePath);
    if (row.title !== title) row.title = title;
  }
  const anchor = shadow.querySelector<HTMLElement>('[data-type="context-menu-anchor"]');
  if (!anchor) return;
  anchor.setAttribute('translate', 'no');
  const hoveredPath = shadow.querySelector<HTMLElement>(
    '[data-item-context-hover="true"][data-item-path]',
  )?.dataset.itemPath;
  const title = hoveredPath ? toMenuButtonTitle(hoveredPath) : '';
  if (anchor.title !== title) anchor.title = title;
}

export const FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR = 'data-ok-external-file-drop-target';

export const FILE_TREE_PLAIN_ROW_COLORS = `
    --trees-fg: inherit;
    --trees-fg-muted: inherit;
    --trees-selected-fg: inherit;
    --muted-foreground: inherit;
`;

const HIGHLIGHTED_FILE_ROW = `:where([data-type="item"]:not([${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"]):is(
  [data-item-selected="true"],
  [data-item-drag-target="true"],
  [data-ok-drop-scope="true"],
  :is(:hover, [data-item-context-hover="true"]):not([data-is-scrolling] [data-file-tree-sticky-row="true"])
))`;

const FILE_TREE_HIGHLIGHT_CSS = `
  ${HIGHLIGHTED_FILE_ROW}[data-item-selected="true"] {
    --trees-selected-fg: var(--accent-row-primary);
  }
  ${HIGHLIGHTED_FILE_ROW}:not([data-item-selected="true"]) {
    color: var(--trees-fg);
  }
  ${HIGHLIGHTED_FILE_ROW},
  [data-file-tree-virtualized-root]:has(${HIGHLIGHTED_FILE_ROW}[data-item-has-context-menu-trigger]) [data-type="context-menu-trigger"] {
    --trees-fg: var(--accent-row-foreground);
    --trees-fg-muted: var(--file-tree-highlight-muted, var(--color-tree-muted));
    --trees-file-icon-color-markdown: var(--trees-fg-muted);
    --muted-foreground: var(--file-tree-highlight-muted, inherit);
  }
  @media (any-hover: none) {
    ${LEFTOVER_HOVER_ROW_SELECTOR} {
      ${FILE_TREE_PLAIN_ROW_COLORS}
    }
  }
  @media (forced-colors: active) {
    [data-type="item"][data-item-selected="true"]::before {
      content: "";
      position: absolute;
      z-index: 1;
      inset: 0;
      border-radius: var(--trees-border-radius);
      outline: 2px solid;
      outline-color: Highlight !important;
      outline-offset: -2px;
      pointer-events: none;
    }
    [data-type="item"][data-item-selected="true"][data-item-focused="true"]:is(:focus-within, [role="tree"]:has(${SEARCH_BEING_TYPED}) *)::before {
      outline: 5px double;
      outline-offset: -5px;
    }
  }
`;

export const OK_FILE_TREE_READONLY_UNSAFE_CSS = [
  FILE_TREE_HIGHLIGHT_CSS,
  FILE_TREE_EXT_BADGE_CSS,
  FILE_TREE_INDENT_GUIDE_CSS,
  FILE_TREE_STICKY_HEADER_CSS,
  FILE_TREE_USER_NAME_DIRECTION_CSS,
  FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS,
  FILE_TREE_OLD_SAFARI_MARKER_CSS,
  FILE_TREE_DECORATION_LANE_CSS,
  FILE_TREE_FOCUS_RING_CSS,
  FILE_TREE_TOUCH_CSS,
].join('\n');

export interface OkFileTreeOptionsInput {
  readonly paths: readonly string[];
  readonly initialExpansion?: FileTreeInitialExpansion;
  readonly initialVisibleRowCount?: number;
  readonly stickyFolders?: boolean;
  readonly initialExpandedPaths?: readonly string[];
  readonly initialSelectedPaths?: readonly string[];
  readonly onSelectionChange?: (paths: readonly string[]) => void;
  readonly renderRowDecoration?: FileTreeRowDecorationRenderer;
  readonly extraSpriteSymbols?: string;
  readonly enableContextMenu?: boolean;
  readonly unsafeCSS?: string;
}

export function buildOkFileTreeOptions(input: OkFileTreeOptionsInput): FileTreeOptions {
  const spriteSheet = `<svg data-icon-sprite aria-hidden="true" width="0" height="0">${input.extraSpriteSymbols ?? ''}${MARKDOWN_FILE_ICON_SYMBOL}</svg>`;
  const markdownIcon = { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX };
  return {
    paths: input.paths,
    initialExpansion: input.initialExpansion ?? 'closed',
    fileTreeSearchMode: 'hide-non-matches',
    initialVisibleRowCount: input.initialVisibleRowCount,
    stickyFolders: input.stickyFolders ?? false,
    ...FILE_TREE_DENSITY_OPTIONS,
    icons: {
      set: 'complete',
      spriteSheet,
      byFileExtension: { md: markdownIcon, mdx: markdownIcon },
    },
    unsafeCSS: input.unsafeCSS ?? OK_FILE_TREE_READONLY_UNSAFE_CSS,
    composition: input.enableContextMenu ? fileTreeRowMenuComposition() : undefined,
    onSelectionChange: input.onSelectionChange,
    initialSelectedPaths: input.initialSelectedPaths,
    initialExpandedPaths: input.initialExpandedPaths,
    renderRowDecoration: input.renderRowDecoration,
  };
}

import {
  sharedExtensions as coreExtensions,
  type ListItemOptions,
} from '@inkeep/openknowledge-core/extensions/shared';
import { msg, t } from '@lingui/core/macro';
import { type AnyExtension, Extension, type Node as TiptapNode } from '@tiptap/core';
import FileHandler from '@tiptap/extension-file-handler';
import { KeyboardNav } from '../block-ux/keyboard-nav';
import { PastedCells } from '../clipboard/pasted-cells';
import { CodeFenceInputRule } from '../code-fence-input-rule';
import { TiptapFindReplace } from '../find-replace/tiptap-find-replace-extension';
import { GfmAutolink } from '../gfm-autolink-plugin';
import { uploadTransferBreadcrumbs } from '../image-upload/upload-breadcrumbs.ts';
import { InlineLinkInputRule } from '../inline-link-input-rule';
import { MathInputRule } from '../math-input-rule';
import { SearchHitMark } from '../plugins/search-hit-mark';
import { getComponentItems, getInlineComponentItems } from '../slash-command/component-items';
import { getEmbedStarterItems } from '../slash-command/embed-starter-items';
import { getSlashCommandItems } from '../slash-command/items';
import { getSkillReferenceItems } from '../slash-command/skill-reference-items';
import { dispatchAsOwnUndoStep } from '../undo-isolation';

import { ArrivalsInAnEmptyPage } from './arrivals-in-an-empty-page';
import { ArrivingAssetLinks } from './arriving-asset-links';
import { BlockMover } from './block-mover';
import { BridgeIdPlugin } from './bridge-id-plugin';
import { CellInsertionGate } from './cell-insertion-gate';
import { chunkWrapperDecorationPlugin } from './chunk-wrapper-decoration';
import { DocumentCodeBlockFidelity } from './code-block';
import { CodeExitCaret } from './code-exit-caret';
import { CrossBlockNativeEdit } from './cross-block-native-edit';
import { CrossedChartEdits } from './crossed-chart-edits';
import { CursorStaysShown } from './cursor-stays-shown';
import { BlockDragHandle } from './drag-handle';
import { EmptiedHeading } from './emptied-heading';
import { EnterBelowAddedWords } from './enter-below-added-words';
import { FootnoteAnchorScroll } from './footnote-anchor-scroll';
import { FormattingShortcuts } from './formatting-shortcuts';
import { HardBreakArrowDown } from './hard-break-arrow-down';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';
import { HiddenNote } from './hidden-note';
import { ImageInlineZoom } from './image-inline-zoom';
import { ImageReference } from './image-reference';
import { InternalLink } from './internal-link';
import { JsxComponent } from './jsx-component';
import { JsxInline } from './jsx-inline';
import { LineEdgeKeys } from './line-edge-keys';
import { LinkEnd } from './link-end';
import { ListNumbering } from './list-numbering';
import { LocalRenderDrag } from './local-render-drag';
import { MarkdownCheckboxes } from './markdown-checkboxes';
import { MathInline } from './math-inline';
import { MentionSuggestionExtension } from './mention-suggestion';
import { PageFolderDrop, takeDroppedFiles } from './page-file-drop';
import { PastedFileUpload } from './pasted-file-upload';
import { RawMdxFallback } from './raw-mdx-fallback';
import { ReadOnlyPointerSelection } from './read-only-pointer-selection';
import { RetargetedPressCaret } from './retargeted-press-caret';
import { SelectionStatePlugin } from './selection-state-plugin';
import { SlashCommand } from './slash-command';
import { SourceDirtyObserver } from './source-dirty-observer';
import { SuggestionCompositionEnd } from './suggestion-ime';
import { SwitchedOnMarks } from './switched-on-marks';
import { TabFocusTrap } from './tab-focus-trap';
import { TabSelectionExtension } from './tab-selection';
import { TableInsertControls } from './table-insert-controls';
import { TableLayout } from './table-layout';
import { TableRowEdges } from './table-row-edges';
import { TableRowEnter } from './table-row-enter';
import { keepingSyncedTableShape } from './table-synced-shape';
import { TagClickPlugin } from './tag-click-plugin';
import { Tag } from './tag-view';
import { TrailingAffordance } from './trailing-affordance';
import { TypedNotes } from './typed-note';
import { UserMention } from './user-mention';
import { WikiLink } from './wiki-link';
import { WikiLinkEmbed } from './wiki-link-embed';
import { WrappedProse } from './wrapped-prose';

export const SLASH_ITEM_SOURCES = [
  getSlashCommandItems,
  getComponentItems,
  getEmbedStarterItems,
  getInlineComponentItems,
] as const;

export const sharedExtensions = [
  ...coreExtensions.map((ext) => {
    if (ext.name === 'jsxComponent') return JsxComponent;
    if (ext.name === 'jsxInline') return JsxInline;
    if (ext.name === 'image') {
      const coreOptions = (ext as unknown as { options?: Record<string, unknown> }).options ?? {};
      return ImageInlineZoom.configure({ ...coreOptions, inline: true });
    }
    if (ext.name === 'imageReference') return ImageReference;
    if (ext.name === 'rawMdxFallback') return RawMdxFallback;
    if (ext.name === 'userMention') return UserMention;
    if (ext.name === 'wikiLink') return WikiLink;
    if (ext.name === 'wikiLinkEmbed') return WikiLinkEmbed;
    if (ext.name === 'link') return InternalLink;
    if (ext.name === 'mathInline') return MathInline;
    if (ext.name === 'tag') return Tag;
    if (ext.name === 'codeBlock') return DocumentCodeBlockFidelity;
    if (ext.name === 'table') return keepingSyncedTableShape(ext as TiptapNode);
    if (ext.name === 'listItem') {
      return (ext as TiptapNode<ListItemOptions>).configure({
        dispatchToggle: dispatchAsOwnUndoStep,
        emptyTaskLabel: () => t`Checkbox`,
      });
    }
    return ext;
  }),
  TypedNotes,
  EnterBelowAddedWords,
  MentionSuggestionExtension,
  CellInsertionGate,
  SlashCommand.configure({
    itemsSources: [...SLASH_ITEM_SOURCES, getSkillReferenceItems],
    categoryLabels: {
      skills: msg`Skills`,
      content: msg`Components`,
      layout: msg`Layout`,
      media: msg`Media`,
      data: msg`Data`,
      embed: msg`Embeds`,
    },
  }),
  SuggestionCompositionEnd,
  FormattingShortcuts,
  SwitchedOnMarks,
  HiddenNote,
  TabFocusTrap,
  TabSelectionExtension,
  CursorStaysShown,
  ArrivalsInAnEmptyPage,
  Extension.create({
    name: 'uploadTransferBreadcrumbs',
    addProseMirrorPlugins() {
      return [uploadTransferBreadcrumbs()];
    },
  }),
  PageFolderDrop,
  FileHandler.configure({ onDrop: takeDroppedFiles }),
  PastedCells,
  PastedFileUpload,
  LinkEnd,
  EmptiedHeading,
  HeadingAnchors,
  HeadingCopyLink,
  TiptapFindReplace,
  SearchHitMark,
  TagClickPlugin,
  FootnoteAnchorScroll,
  BlockDragHandle,
  LocalRenderDrag,
  RetargetedPressCaret,
  ReadOnlyPointerSelection,
  CodeExitCaret,
  CrossBlockNativeEdit,
  BlockMover,
  ListNumbering,
  TrailingAffordance,
  MarkdownCheckboxes,
  TableInsertControls,
  TableLayout,
  TableRowEdges,
  TableRowEnter,
  HardBreakArrowDown,
  LineEdgeKeys,
  WrappedProse,
  SourceDirtyObserver,
  GfmAutolink,
  InlineLinkInputRule,
  MathInputRule,
  CodeFenceInputRule,
  KeyboardNav,
  BridgeIdPlugin,
  SelectionStatePlugin,
  ArrivingAssetLinks,
  CrossedChartEdits,
  Extension.create({
    name: 'chunkWrapperDecoration',
    addProseMirrorPlugins() {
      return [chunkWrapperDecorationPlugin()];
    },
  }),
];

const DOCUMENT_SCOPED_EXTENSION_NAMES: ReadonlySet<string> = new Set([
  'link',
  'wikiLink',
  'wikiLinkEmbed',
  'jsxComponent',
  'jsxInline',
  'imageReference',
  'headingCopyLink',
]);

export function scopeExtensionsToDocument(
  extensions: readonly AnyExtension[],
  documentPath: string,
): AnyExtension[] {
  return extensions.map((ext) =>
    DOCUMENT_SCOPED_EXTENSION_NAMES.has(ext.name) ? ext.configure({ documentPath }) : ext,
  );
}

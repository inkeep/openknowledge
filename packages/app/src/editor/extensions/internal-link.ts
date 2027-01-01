/** Schema unchanged (precedent #schema-is-add-only add-only). */

import { LinkFidelity, type LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { isRelativeUrl } from '@inkeep/openknowledge-core/markdown/safe-url';
import type { LoneFileLinkRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { type Attributes, type Editor, getMarkRange, mergeAttributes } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { createElement } from 'react';
import { claimUnopenableLinkClick } from '@/lib/external-link';
import { OWN_HREF_ATTR } from '../clipboard/clipboard-sanitize';
import { claimFileUrlLinkClick, isFileUrlHref } from '../file-url-link-click';
import { openMarkdownLink, resolveLinkMark } from '../markdown-link-destination';
import { getPageListCache } from '../page-list-cache';
import { createAssetContextMenuPlugin } from '../plugins/asset-context-menu';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import { InternalLinkPropPanel } from './InternalLinkPropPanel';
import { makeLinkResolutionAttrsComputer } from './link-resolution';
import { linkResolutionDecorationPlugin } from './link-resolution-decoration';
import { createMarkInteractionBridgePlugin, getCurrentMarkInfo } from './mark-interaction-bridge';

export interface InternalLinkOptions {
  documentPath: string;
  opensFileUrlLinks: boolean;
}

function linkAsWritten(attrs: Record<string, unknown>, href: string): LoneFileLinkRequest {
  const wikiTarget = attrs.sourceForm === 'wikiembed' ? attrs.target : undefined;
  return typeof wikiTarget === 'string' && wikiTarget !== ''
    ? { text: wikiTarget, kind: 'wiki' }
    : { text: href, kind: 'markdown' };
}

const BARE_ADDRESS_STYLES: ReadonlySet<LinkStyle> = new Set(['autolink', 'gfm-autolink']);

export const InternalLink = LinkFidelity.extend<InternalLinkOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      documentPath: '',
      opensFileUrlLinks: true,
    };
  },

  addAttributes() {
    const attributes: Attributes = this.parent?.() ?? {};
    return {
      ...attributes,
      href: {
        ...attributes.href,
        parseHTML: (element: HTMLElement) => {
          const own = element.getAttribute(OWN_HREF_ATTR);
          return own !== null && isRelativeUrl(own) ? own : element.getAttribute('href');
        },
      },
    };
  },

  parseHTML() {
    return [
      ...(this.parent?.() ?? []),
      {
        tag: `span[${OWN_HREF_ATTR}]`,
        getAttrs: (element) => isRelativeUrl(element.getAttribute(OWN_HREF_ATTR) ?? '') && null,
      },
    ];
  },

  renderHTML({ mark, HTMLAttributes }) {
    const [address, title] = [HTMLAttributes.href, HTMLAttributes.title].map((value) =>
      typeof value === 'string' ? escapeNameForDisplay(value) : '',
    );
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-link': '',
        ...(mark.attrs.sourceForm === 'wikiembed' && {
          'data-target': mark.attrs.target,
          'data-anchor': mark.attrs.anchor,
        }),
        role: 'link',
        tabindex: '0',
        ...(BARE_ADDRESS_STYLES.has(mark.attrs.linkStyle)
          ? { 'aria-label': address }
          : { 'aria-description': [title, address].filter(Boolean).join(', ') }),
        style: 'touch-action: manipulation;',
      }),
      0,
    ];
  },

  addKeyboardShortcuts() {
    const deleteAdjacentInternalLink = (direction: 'backward' | 'forward'): boolean => {
      const { state, view } = this.editor;
      const { selection } = state;
      if (!selection.empty) return false;

      const adjacentNode =
        direction === 'backward' ? selection.$from.nodeBefore : selection.$from.nodeAfter;
      const link = adjacentNode?.marks.find((mark) => mark.type.name === 'link');
      const href = link?.attrs.href;
      if (
        !link ||
        typeof href !== 'string' ||
        classifyMarkdownHref(href, this.options.documentPath)?.kind !== 'doc'
      ) {
        return false;
      }

      const range = getMarkRange(selection.$from, link.type, link.attrs);
      if (!range) return false;
      const touchesExpectedEdge =
        direction === 'backward' ? range.to === selection.from : range.from === selection.from;
      if (!touchesExpectedEdge) return false;

      view.dispatch(state.tr.delete(range.from, range.to));
      return true;
    };

    return {
      ...this.parent?.(),
      Backspace: () => deleteAdjacentInternalLink('backward'),
      Delete: () => deleteAdjacentInternalLink('forward'),
    };
  },

  addProseMirrorPlugins() {
    const documentPath = this.options.documentPath ?? '';
    const opensFileUrlLinks = this.options.opensFileUrlLinks;
    const handlePrimary = ({
      editor,
      nodeId,
      newTab,
      newWindow = newTab,
      repeat,
    }: {
      editor: Editor;
      nodeId: string;
      newTab: boolean;
      newWindow?: boolean;
      repeat: boolean;
    }): boolean => {
      const info = getCurrentMarkInfo(editor.state, nodeId);
      const storedHref = info?.attrs?.href;
      if (typeof storedHref !== 'string' || !storedHref) return false;
      if (!opensFileUrlLinks && isFileUrlHref(storedHref))
        return claimUnopenableLinkClick(storedHref, newTab);
      const fileUrlClick = claimFileUrlLinkClick(storedHref, { repeat });
      if (fileUrlClick !== null)
        return fileUrlClick || claimUnopenableLinkClick(storedHref, newTab);
      const singleFileClick = claimSingleFileLinkClick(
        linkAsWritten(info?.attrs ?? {}, storedHref),
        documentPath,
        { repeat },
      );
      if (singleFileClick !== null) return singleFileClick;
      const destination = resolveLinkMark(info?.attrs ?? {}, documentPath, getPageListCache());
      return (
        destination !== null &&
        openMarkdownLink(destination, { documentPath, newTab, newWindow, repeat })
      );
    };
    return [
      createMarkInteractionBridgePlugin({
        editor: this.editor,
        markTypes: ['link'],
        renderPropPanel: ({ editor, nodeId, deactivate }) =>
          createElement(InternalLinkPropPanel, {
            editor,
            nodeId,
            sourceDocumentPath: documentPath,
            onClose: deactivate,
            onNavigate: (newTab: boolean, repeat: boolean, newWindow?: boolean) =>
              handlePrimary({ editor, nodeId, newTab, newWindow, repeat }),
          }),
        handlePrimary,
      }),
      linkResolutionDecorationPlugin({
        markTypes: ['link'],
        computeAttrs: makeLinkResolutionAttrsComputer(documentPath),
      }),
      createAssetContextMenuPlugin({ editor: this.editor, sourceDocumentPath: documentPath }),
      new Plugin({
        props: {
          handleKeyPress: ({ state: { selection } }, { target }) =>
            !(selection instanceof TextSelection && selection.$from.sameParent(selection.$to)) &&
            target instanceof Element &&
            target.closest('[data-link], [data-wiki-link], [data-wiki-embed]') !== null,
        },
      }),
    ];
  },
});

import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import type { NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper, useEditorState } from '@tiptap/react';
import { BareImg } from '../components/Image';
import { getEditorPath } from './doc-context.ts';
import { resolveImageReference } from './image-reference-definition.ts';

export interface ImageReferenceLeafProps {
  src?: string;
  alt: string;
  title?: string;
  caption?: string;
}

export function ImageReferenceLeaf({ src, alt, title, caption }: ImageReferenceLeafProps) {
  return <BareImg src={src} alt={alt} title={title} caption={caption} />;
}

export function ImageReferenceView({ node, editor, extension }: NodeViewProps) {
  const rawIdentifier = node.attrs.identifier;
  const identifier = typeof rawIdentifier === 'string' ? rawIdentifier : '';
  const rawAlt = node.attrs.alt;
  const rawLabel = node.attrs.label;
  const { href, title } = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) =>
      resolveImageReference(currentEditor.state.doc, identifier),
  });
  const authoredAlt = typeof rawAlt === 'string' ? rawAlt : '';
  const alt = authoredAlt || (typeof rawLabel === 'string' ? rawLabel : '');
  const configuredPath = (extension.options as { documentPath?: unknown }).documentPath;
  const sourceDocumentPath =
    typeof configuredPath === 'string' && configuredPath
      ? configuredPath
      : (getEditorPath(editor) ?? undefined);
  const src =
    href === undefined ? undefined : normalizeDocRelativeAssetUrl(href, sourceDocumentPath);

  return (
    <NodeViewWrapper as="span" data-image-reference-view>
      <ImageReferenceLeaf
        src={src}
        alt={alt}
        title={title || undefined}
        caption={authoredAlt || title}
      />
    </NodeViewWrapper>
  );
}

import {
  climbsAboveTopFolder,
  normalizeDocRelativeAssetUrl,
} from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import type { Editor } from '@tiptap/core';
import { DOMSerializer, type Node, type Schema } from '@tiptap/pm/model';

export function pageSerializer(schema: Schema, documentPath: string | null): DOMSerializer {
  const written = DOMSerializer.fromSchema(schema);
  const drawImage = written.nodes.image;
  if (!drawImage || documentPath === null) return written;
  const image = (node: Node) => {
    const src = normalizeDocRelativeAssetUrl(node.attrs.src, documentPath);
    const hasAddress = typeof src === 'string' && !climbsAboveTopFolder(src);
    return drawImage(node.type.create({ ...node.attrs, src: hasAddress ? src : null }));
  };
  return new DOMSerializer({ ...written.nodes, image }, written.marks);
}

export function offPageDocument(): Document {
  return document.implementation.createHTMLDocument();
}

export function pageHtml({ schema, state }: Editor, documentPath: string): string {
  const offPage = offPageDocument();
  const host = offPage.createElement('div');
  host.append(
    pageSerializer(schema, documentPath).serializeFragment(state.doc.content, {
      document: offPage,
    }),
  );
  return host.innerHTML;
}

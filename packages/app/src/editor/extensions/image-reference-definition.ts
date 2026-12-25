import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

function findImageReferenceDefinition(
  doc: ProseMirrorNode,
  identifier: string,
): ProseMirrorNode | undefined {
  const normalizedIdentifier = normalizeReferenceLabel(identifier);
  let definition: ProseMirrorNode | undefined;

  doc.descendants((candidate) => {
    if (definition !== undefined) return false;
    if (candidate.type.name !== 'linkRefDef') return;
    const label = candidate.attrs.label;
    if (
      typeof label === 'string' &&
      typeof candidate.attrs.href === 'string' &&
      normalizeReferenceLabel(label) === normalizedIdentifier
    ) {
      definition = candidate;
    }
  });

  return definition;
}

export function resolveImageReferenceHref(
  doc: ProseMirrorNode,
  identifier: string,
): string | undefined {
  const href = findImageReferenceDefinition(doc, identifier)?.attrs.href;
  return typeof href === 'string' ? href : undefined;
}

export function resolveImageReference(
  doc: ProseMirrorNode,
  identifier: string,
): { href: string | undefined; title: string } {
  const definition = findImageReferenceDefinition(doc, identifier);
  const href = definition?.attrs.href;
  const title = definition?.attrs.title;
  return {
    href: typeof href === 'string' ? href : undefined,
    title: typeof title === 'string' ? title : '',
  };
}

import { withoutDocSuffix } from '../registry/catalog/names.ts';

export type ImportedNameKind = 'document' | 'other';

const REFUSED_NAME = /^\.{0,2}$|[/\\\p{Cc}]/u;

export function isImportableName(name: string, kind: ImportedNameKind): boolean {
  return !REFUSED_NAME.test(kind === 'document' ? withoutDocSuffix(name) : name);
}

export function isImportablePath(path: string, kind: ImportedNameKind): boolean {
  const segments = path.split('/');
  return segments.every((segment, index) =>
    isImportableName(segment, index === segments.length - 1 ? kind : 'other'),
  );
}

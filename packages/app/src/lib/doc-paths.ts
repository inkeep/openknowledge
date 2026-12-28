import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import { createdFileName, isBareCodeFile } from '@/lib/create-page';

export function normalizeDocPathInput(value: string): string {
  return value
    .trim()
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function missingTargetDialogSeed(target: string): {
  initialDir: string;
  suggestedName: string;
} {
  const normalized = normalizeDocPathInput(target);
  const slash = normalized.lastIndexOf('/');
  const name = normalized.slice(slash + 1) || 'untitled';
  return {
    initialDir: slash > 0 ? normalized.slice(0, slash) : '',
    suggestedName: isBareCodeFile(name) ? newPagePath(name) : createdFileName(name),
  };
}

import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  addressNameForNavigationTarget,
  documentPathForNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { brainSkillTabParts, tabParts } from '@/editor/editor-tabs';
import { pageExtensionOf } from '@/lib/listed-entry';
import { useUnresolvedPageAddress } from '@/lib/unresolved-page-address';

function editorTabName(target: ResolvedNavigationTarget | null): string | null {
  if (target === null || target.kind === 'skills') return null;
  if (target.kind === 'skill-preview') return target.name;
  if (target.kind === 'doc' && target.view === 'studio')
    return brainSkillTabParts(target.documentPath)?.label ?? null;
  const pagePath = documentPathForNavigationTarget(target);
  const path = pagePath ?? addressNameForNavigationTarget(target);
  return path === ''
    ? null
    : tabParts(path, pagePath === null ? '' : pageExtensionOf(path)).baseName;
}

export function useEditorTitle(target: ResolvedNavigationTarget | null): string | null {
  const name = useUnresolvedPageAddress() === null ? editorTabName(target) : null;
  return name === null ? null : escapeNameForDisplay(name);
}

export function documentTitle(...parts: (string | null)[]): string {
  return [...parts, PRODUCT_NAME].filter((part) => part !== null).join(' · ');
}

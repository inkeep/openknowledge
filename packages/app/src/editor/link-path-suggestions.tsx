import { isExternalHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { useLingui } from '@lingui/react/macro';
import type { ComponentProps, ReactNode } from 'react';
import { FileEntryIcon } from '@/components/file-entry-icon';
import {
  SUGGESTIONS_SOUGHT,
  type Suggestion,
  SuggestionField,
} from '@/components/suggestion-field';
import { pageExtensionOf } from '@/lib/listed-entry';
import {
  buildLinkPathSuggestions,
  isSlashPathSuggestionValue,
  type LinkPathSuggestion,
} from './link-path-suggestions-core';

export type { LinkPathSuggestion } from './link-path-suggestions-core';

interface LinkPathItem extends Suggestion {
  readonly target: LinkPathSuggestion;
}

function suggestionIcon({ kind, path }: LinkPathSuggestion) {
  switch (kind) {
    case 'page':
      return (
        <FileEntryIcon
          className="size-3.5"
          docExt={pageExtensionOf(path)}
          kind="file"
          path={path}
        />
      );
    case 'folder':
      return <FileEntryIcon className="size-3.5" kind="folder" path={path} />;
    case 'asset':
      return <FileEntryIcon bodyIndexed={false} className="size-3.5" kind="file" path={path} />;
  }
}

interface LinkPathSuggestionInputProps
  extends Omit<
    ComponentProps<typeof SuggestionField<LinkPathItem>>,
    'suggestionsFor' | 'isNamedBy' | 'hasChoices' | 'messageFor' | 'listLabel' | 'onPick'
  > {
  pages: ReadonlySet<string>;
  folderPaths?: ReadonlySet<string>;
  assetPaths?: ReadonlySet<string>;
  loading?: boolean;
  isAddress?: (value: string) => boolean;
  onSuggestionSelect: (suggestion: LinkPathSuggestion) => void;
}

export function LinkPathSuggestionInput({
  pages,
  folderPaths,
  assetPaths,
  loading = false,
  isAddress = isExternalHref,
  onSuggestionSelect,
  ...fieldProps
}: LinkPathSuggestionInputProps): ReactNode {
  const { t } = useLingui();
  const kindLabels = { page: t`Page`, folder: t`Folder`, asset: t`Asset` };

  const held = fieldProps.value.trim();
  const holdsAddress = isAddress(held) || held.startsWith('#');

  const suggestionsFor = (query: string): readonly LinkPathItem[] =>
    !holdsAddress
      ? buildLinkPathSuggestions({
          value: query,
          pages,
          folderPaths,
          assetPaths,
          limit: SUGGESTIONS_SOUGHT,
        }).map((target) => ({
          target,
          value: `${target.kind}:${target.path}`,
          label: `/${target.path}`,
          icon: suggestionIcon(target),
          note: kindLabels[target.kind],
        }))
      : [];

  return (
    <SuggestionField
      {...fieldProps}
      suggestionsFor={suggestionsFor}
      isNamedBy={({ target }, text) => target.path === text.trim().replace(/^\//, '')}
      hasChoices={!holdsAddress}
      onPick={(item) => onSuggestionSelect(item.target)}
      messageFor={(query) => {
        if (holdsAddress) return undefined;
        if (loading) return t`Loading paths…`;
        const showsWhenEmpty = query.trim() === '' || isSlashPathSuggestionValue(query);
        return showsWhenEmpty ? t`No matching paths` : undefined;
      }}
      listLabel={t`Path suggestions`}
    />
  );
}

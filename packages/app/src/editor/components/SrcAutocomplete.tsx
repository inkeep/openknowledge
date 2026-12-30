import { FILE_ATTACHMENT_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { isExternalHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import type { Suggestion } from '@/components/suggestion-field';
import { listedFileTargets } from '../listed-file-targets';
import { filterAssetsByAccept } from '../utils/filter-assets-by-accept';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import { pathSuggestions } from './path-suggestions';
import { type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

const EMPTY_ASSET_SET: ReadonlySet<string> = new Set();

const EMPTY_ASSET_CLASSES: ReadonlyMap<string, string> = new Map();

interface SrcAutocompleteProps extends SuggestionFieldProps {
  accept: readonly string[];
}

function namesFileOrAddress(text: string): boolean {
  return text.trim() === '' || /[./:]/.test(text);
}

function holdsDownloadableText(path: string): boolean {
  return FILE_ATTACHMENT_EXTENSIONS.has(path.slice(path.lastIndexOf('.') + 1).toLowerCase());
}

export function SrcAutocomplete({ accept, ...inputProps }: SrcAutocompleteProps): ReactNode {
  const { t } = useLingui();
  const pageList = useOptionalPageList();
  const assetPaths: ReadonlySet<string> = pageList?.assetPaths ?? EMPTY_ASSET_SET;
  const assetClasses = pageList?.assetClasses ?? EMPTY_ASSET_CLASSES;

  const matchingPaths = (): string[] => {
    const assets = filterAssetsByAccept(assetPaths, accept, assetClasses);
    if (!accept.includes('*/*')) return assets;
    const files = [...(listedFileTargets(pageList) ?? EMPTY_ASSET_SET)].filter(
      (path) => pageList?.filePaths.has(path) === true || holdsDownloadableText(path),
    );
    return [...new Set([...assets, ...files])];
  };
  const suggestionsFor = (query: string): readonly Suggestion[] => {
    if (isExternalHref(query)) return [];
    return pathSuggestions(matchingPaths(), query, { kind: 'asset', toValue: mediaSrcOfAssetPath });
  };

  const brainHasNone = pageList?.listed === true && matchingPaths().length === 0;
  const noneId = `${inputProps.id}-none`;

  return (
    <>
      <SuggestionInput
        {...inputProps}
        suggestionsFor={suggestionsFor}
        acceptsText={namesFileOrAddress}
        listLabel={t`Asset suggestions`}
        placeholder={t`Pick a file or paste a URL`}
        ariaDescribedBy={
          [brainHasNone ? noneId : undefined, inputProps.ariaDescribedBy]
            .filter((id) => id !== undefined)
            .join(' ') || undefined
        }
      />
      {brainHasNone ? (
        <p id={noneId} className="text-xs text-muted-foreground">
          <Trans>No matching files.</Trans>
        </p>
      ) : null}
    </>
  );
}

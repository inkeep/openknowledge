import { isMarkdownDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useState } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { assetFileName } from '@/lib/asset-file-name';
import { useMirrorSourceFiles } from './mirror-source-pages.ts';
import { pathSuggestions, pathTyped } from './path-suggestions.ts';
import { type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

export function DocumentAutocomplete({
  value,
  onChange,
  ...fieldProps
}: SuggestionFieldProps): ReactNode {
  const { t } = useLingui();
  const pageList = useOptionalPageList();
  const [listQuery, setListQuery] = useState<string | null>(null);

  const holdsMarkdown = (documentPath: string) => {
    const docExt = pageList?.pageMeta.get(documentPath)?.docExt;
    return docExt === undefined ? isMarkdownDocFile(documentPath) : docExt !== '';
  };
  const matching = (query: string, offers: (documentPath: string) => boolean) =>
    pathSuggestions(
      [...(pageList?.pages ?? [])].filter((path) => holdsMarkdown(path) && offers(path)),
      query,
      { toTitle: (path) => pageList?.pageTitles.get(path) ?? assetFileName(path) },
    );
  const { answerFor, noneFound } = useMirrorSourceFiles((offers) =>
    listQuery === null ? [] : matching(listQuery, offers).map((page) => page.value),
  );
  const listedName = (text: string): string | undefined =>
    pageList === null ? undefined : resolveName(pageList.pages, pathTyped(text));

  return (
    <SuggestionInput
      {...fieldProps}
      value={value}
      onChange={(next) => onChange(listedName(next) ?? next)}
      suggestionsFor={(query) => {
        const typedPage = listedName(query);
        return matching(
          query,
          (path) => answerFor(path) === 'yes' || path === value || path === typedPage,
        );
      }}
      valueOfText={listedName}
      acceptsText={(text) =>
        text.trim() === '' || pageList === null || listedName(text) !== undefined
      }
      listLabel={t`Document suggestions`}
      emptyMessageFor={(query) => {
        if (matching(query, (path) => answerFor(path) === 'checking').length > 0)
          return t`Loading paths…`;
        return noneFound && query.trim() === ''
          ? t`No page has a Mirror Source block.`
          : t`No matching pages.`;
      }}
      onListQueryChange={setListQuery}
      placeholder={t`Pick a page or type its path`}
    />
  );
}

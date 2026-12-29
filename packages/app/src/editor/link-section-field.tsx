import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ComponentProps, ReactNode } from 'react';
import { type Suggestion, SuggestionField } from '@/components/suggestion-field';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/base-field';

interface LinkSectionFieldProps {
  value: string;
  onValueChange: (slug: string) => void;
  headings: HeadingEntry[] | 'failed' | null;
  onKeyDown: ComponentProps<typeof SuggestionField>['onKeyDown'];
}

export function LinkSectionField({
  value,
  onValueChange,
  headings,
  onKeyDown,
}: LinkSectionFieldProps): ReactNode {
  const { t } = useLingui();
  const entries = headings === 'failed' ? [] : (headings ?? []);

  const headingQuery = (typed: string) =>
    decodeHrefAnchor(typed).trim().replace(/^#/, '').toLowerCase();
  const suggestionsFor = (typed: string): readonly Suggestion[] => {
    const query = headingQuery(typed);
    return entries
      .filter(({ slug, text }) => slug.includes(query) || text.toLowerCase().includes(query))
      .map(({ slug, text, level }) => ({ value: slug, label: text, note: `H${level}` }));
  };

  return (
    <Field>
      <FieldLabel>
        <span>
          <Trans>
            Section{' '}
            <span className="font-normal text-muted-foreground">(optional heading anchor)</span>
          </Trans>
        </span>
      </FieldLabel>
      <SuggestionField
        value={value}
        onValueChange={onValueChange}
        onPick={(heading) => onValueChange(heading.value)}
        suggestionsFor={suggestionsFor}
        isNamedBy={({ value: slug, label }, typed) =>
          [slug, label.toLowerCase()].includes(headingQuery(typed))
        }
        listLabel={t`Headings`}
        hasChoices={entries.length > 0}
        placeholder={t`heading-slug`}
        onKeyDown={onKeyDown}
      />
      {headings === 'failed' && (
        <FieldDescription role="status">
          <Trans>Couldn't load headings.</Trans>
        </FieldDescription>
      )}
    </Field>
  );
}

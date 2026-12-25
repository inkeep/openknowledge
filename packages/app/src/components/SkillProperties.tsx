import type { HocuspocusProvider } from '@hocuspocus/provider';
import { SKILL_NAME_REGEX, type SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import { Gauge, Type } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { PropertyDisplayRow } from '@/components/PropertyDisplayRow';
import { PropertyPanel } from '@/components/PropertyPanel';
import { SkillCostValue } from '@/components/SkillCostValue';
import { Field, FieldDescription, FieldError } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import { PLAIN_FIELD_CLASS } from '@/components/ui/plain-field';
import { useSkills } from '@/hooks/use-skills';
import { SKILL_RESERVED_KEYS } from '@/lib/reserved-property-keys';
import { skillEntryDirs, skillEntryFor } from '@/lib/skill-scope';
import { cn } from '@/lib/utils';

export function SkillProperties({
  provider,
  scope,
  name,
  path,
  onRename,
  nameError,
}: {
  provider: HocuspocusProvider;
  scope: SkillScope;
  name: string;
  path?: string;
  onRename?: (next: string) => void;
  nameError?: string | null;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const skillsState = useSkills();
  const entry = skillEntryFor(
    skillsState.status === 'ready' ? skillsState.data : undefined,
    scope,
    name,
    path,
  );

  const [nameDraft, setNameDraft] = useState(name);
  useEffect(() => setNameDraft(name), [name]);
  const trimmedName = nameDraft.trim();
  const nameTooLong = trimmedName.length > 64;
  const nameInvalid = nameTooLong || (trimmedName !== '' && !SKILL_NAME_REGEX.test(trimmedName));

  function commitName() {
    if (!onRename) return;
    if (nameInvalid || trimmedName === '' || trimmedName === name) return;
    onRename(trimmedName);
  }

  const showNameError = nameInvalid || Boolean(nameError);

  const nameRow = (
    <PropertyDisplayRow
      icon={<Type className="size-3.5" />}
      label={t`name`}
      htmlFor={nameId}
      besidePropertyRows
    >
      <Field invalid={showNameError} className="gap-0.5">
        <Input
          id={nameId}
          data-testid="skill-name-input"
          value={nameDraft}
          onChange={(e) => setNameDraft(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          className={cn(PLAIN_FIELD_CLASS, 'font-mono')}
        />
        <div role="status" className="empty:sr-only">
          {showNameError && (
            <FieldError match role="none" className="px-2 text-2xs">
              {nameTooLong ? (
                <Trans>Keep the name to 64 characters or fewer.</Trans>
              ) : nameInvalid ? (
                <Trans>
                  Use lowercase letters, digits, and <code className="font-mono">-</code> only.
                </Trans>
              ) : (
                nameError
              )}
            </FieldError>
          )}
        </div>
        {showNameError ? null : trimmedName ? (
          <FieldDescription className="px-2 text-2xs">
            <Trans>Saved to</Trans>{' '}
            {entry && trimmedName === name ? (
              skillEntryDirs(entry).map((d, i) => (
                <span key={d.dir}>
                  {i > 0 ? <span>, </span> : null}
                  <code className="font-mono">{d.dir}</code>
                  {d.symlink ? (
                    <span className="italic">
                      {' '}
                      <Trans>(symlink)</Trans>
                    </span>
                  ) : null}
                </span>
              ))
            ) : entry ? (
              <code className="font-mono">
                {`${entry.path
                  .replace(/\/SKILL\.mdx?$/i, '')
                  .split('/')
                  .slice(0, -1)
                  .join('/')}/${trimmedName}`}
              </code>
            ) : (
              <span>
                <Trans>the default skills folder (the exact path appears once saved)</Trans>
              </span>
            )}
          </FieldDescription>
        ) : (
          <FieldDescription className="px-2 text-2xs">
            <Trans>The folder on disk and the id agents use to invoke this skill.</Trans>
          </FieldDescription>
        )}
      </Field>
    </PropertyDisplayRow>
  );

  const tokensRow = entry?.size ? (
    <PropertyDisplayRow icon={<Gauge className="size-3.5" />} label={t`tokens`} besidePropertyRows>
      <div className="px-2">
        <SkillCostValue size={entry.size} />
      </div>
    </PropertyDisplayRow>
  ) : null;

  return (
    <PropertyPanel
      provider={provider}
      reservedKeys={SKILL_RESERVED_KEYS}
      identitySlot={
        <>
          {nameRow}
          {tokensRow}
        </>
      }
    />
  );
}

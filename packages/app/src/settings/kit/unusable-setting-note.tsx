import type { SettingReading, UnreadableSettings } from '@inkeep/openknowledge-core/settings';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useRef } from 'react';
import { TextLinkButton } from '@/components/ui/text-link';
import { isolatePath } from '@/lib/path-utils';

function controlDescribedByNote(button: HTMLElement) {
  const description = button.closest('[data-slot="field-description"]');
  if (!description?.id) return null;
  return button.ownerDocument.querySelector<HTMLElement>(
    `[aria-describedby~="${CSS.escape(description.id)}"]:not([aria-hidden="true"])`,
  );
}

export function UnusableSettingNote({
  label,
  onReset,
}: {
  readonly label: string;
  readonly onReset?: () => void;
}) {
  const resetControl = useRef<HTMLElement | null>(null);
  const onButtonMount = (button: HTMLElement | null) => {
    if (!button) return;
    return () => {
      const control = resetControl.current;
      const doc = button.ownerDocument;
      if (!control || doc.activeElement !== button) return;
      queueMicrotask(() => {
        if (button.isConnected || doc.activeElement !== doc.body) return;
        const group = control.closest('[role="radiogroup"]');
        const target = group
          ? group.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
          : control;
        target?.focus();
      });
    };
  };
  return (
    <>
      <Trans>The saved value can't be used, so the default is in effect.</Trans>
      {onReset === undefined ? null : (
        <>
          {' '}
          <TextLinkButton
            ref={onButtonMount}
            onBlur={() => {
              resetControl.current = null;
            }}
            onClick={(event) => {
              resetControl.current = controlDescribedByNote(event.currentTarget);
              onReset();
            }}
          >
            <Trans>Reset to default</Trans>
            <span className="sr-only"> {label}</span>
          </TextLinkButton>
        </>
      )}
    </>
  );
}

type BlockedPlace = Pick<UnreadableSettings, 'file' | 'line' | 'column'>;

export function settingFileRepairMessage({ line, column, ...place }: BlockedPlace) {
  const file = isolatePath(place.file);
  return line === null || column === null
    ? msg`To change this setting, fix ${file}.`
    : msg`To change this setting, fix line ${line}, column ${column} of ${file}.`;
}

export function settingFileReason({
  answeredEntry,
  unreadable,
}: {
  readonly answeredEntry?: SettingReading<unknown>;
  readonly unreadable?: UnreadableSettings;
}) {
  if (answeredEntry?.problem !== undefined) return settingFileRepairMessage(answeredEntry.problem);
  if (unreadable === undefined) return undefined;
  const { line, column } = unreadable;
  const file = isolatePath(unreadable.file);
  return line === null || column === null
    ? msg`The defaults are in effect. Fix or delete ${file}.`
    : msg`The defaults are in effect. Fix line ${line}, column ${column} of ${file}, or delete the file.`;
}

export function UnreadableFileRepair({ line, column, ...place }: BlockedPlace) {
  const file = (
    <bdi dir="ltr" translate="no" className="font-medium">
      {place.file}
    </bdi>
  );
  return line === null || column === null ? (
    <Trans>The defaults are in effect. Fix or delete {file}.</Trans>
  ) : (
    <Trans>
      The defaults are in effect. Fix line {line}, column {column} of {file}, or delete the file.
    </Trans>
  );
}

export function BlockedSettingNote({
  place,
  unusable,
}: {
  readonly place: BlockedPlace;
  readonly unusable: boolean;
}) {
  const { line, column } = place;
  const file = (
    <bdi dir="ltr" translate="no" className="font-medium">
      {place.file}
    </bdi>
  );
  return (
    <>
      {unusable && (
        <span>
          <Trans>The saved value can't be used, so the default is in effect.</Trans>{' '}
        </span>
      )}
      <span>
        {line === null || column === null ? (
          <Trans>To change this setting, fix {file}.</Trans>
        ) : (
          <Trans>
            To change this setting, fix line {line}, column {column} of {file}.
          </Trans>
        )}
      </span>
    </>
  );
}

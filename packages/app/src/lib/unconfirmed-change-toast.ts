import { plural, t } from '@lingui/core/macro';
import { renderEntityName } from '@/components/entity-name';
import { unconfirmedSkillChangeGuidance } from '@/lib/public-api-guidance';
import { renderOnLocaleChange } from '@/lib/render-localized-message';
import { type Notice, type NoticeGroup, toast } from '@/lib/toast';

export const UNCONFIRMED_CHANGES: NoticeGroup = {
  kind: 'unconfirmed-change',
  summary: (count) =>
    renderOnLocaleChange(
      () =>
        t`${plural(count, { one: 'Could not confirm # change', other: 'Could not confirm # changes' })}`,
    ),
};

export function showUnconfirmedChange(
  message: Notice['title'],
  description?: Notice['description'],
  scope?: Notice['scope'],
): void {
  toast.show({
    group: UNCONFIRMED_CHANGES,
    scope,
    title: message,
    tone: 'error',
    lifetime: { kind: 'until-closed' },
    description,
  });
}

export function showUnconfirmedSkillChange(name?: string): void {
  showUnconfirmedChange(
    unconfirmedSkillChangeGuidance(),
    name === undefined ? undefined : renderEntityName(name),
  );
}

import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { BrainCard } from '@/components/home/BrainCard';
import { BrainOpened } from '@/components/home/BrainOpened';
import { Badge } from '@/components/ui/base-badge';
import { isPlainActivation } from './brain-switch';
import { newWindowMarkerOf } from './new-window-gesture';
import {
  type BrainBadge,
  brainAvailabilityShape,
  focusOrder,
  unavailableReason,
} from './this-mac-brain-availability';
import { shownFolderPath } from './this-mac-folder-path';
import type { ThisMacBrainCardInputs } from './this-mac-home-inputs';
import { useThisMacBrainMenu } from './use-this-mac-brain-menu';

export const BRAIN_BADGE_LABELS = {
  'setting-up': msg`Setting up`,
  'not-found': msg`Not found`,
  unavailable: msg`Unavailable`,
} as const satisfies Record<BrainBadge, MessageDescriptor>;

export function ThisMacBrainCard({
  brain,
  openedAt,
  now,
  openBrain,
  openBrainSettings,
  deleteUnavailableBrain,
  revealBrainFolder,
  openInNewWindow,
  homeDirectory,
  platform,
}: ThisMacBrainCardInputs & {
  brain: LocalListedBrain;
  openedAt: string | null;
  now: number;
}) {
  const { t } = useLingui();
  const reasonId = useId();
  const menuForBrain = useThisMacBrainMenu({
    openBrainSettings,
    deleteUnavailableBrain,
    revealBrainFolder,
    openInNewWindow,
    platform,
  });
  const { id: brainId, name, description, folder, availability } = brain;
  const { badge } = brainAvailabilityShape(availability);
  const reason = unavailableReason(availability);
  return (
    <BrainCard
      data-local-card={brainId}
      name={name}
      seed={brainId}
      title={
        <Link
          to="/this-device/$brainId/"
          params={{ brainId }}
          aria-describedby={reason === null ? undefined : reasonId}
          className="outline-none after:absolute after:inset-0"
          {...newWindowMarkerOf(brain)}
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            openBrain(brainId);
          }}
        >
          {name}
        </Link>
      }
      badge={badge === null ? null : <BrainAvailabilityBadge badge={badge} />}
      menu={menuForBrain(brain, () => {
        const card = document.querySelector<HTMLElement>(
          `[data-local-card="${CSS.escape(brainId)}"]`,
        );
        const trigger =
          card?.querySelector<HTMLElement>('button[data-popup-open]') ?? card?.querySelector('a');
        const ids = Array.from(
          card?.parentElement?.querySelectorAll<HTMLElement>('[data-local-card]') ?? [],
          (item) => item.dataset.localCard ?? '',
        );
        return (removed) => {
          if (!removed && trigger?.isConnected) {
            trigger.focus();
            return;
          }
          for (const id of focusOrder(ids, brainId, removed)) {
            const link = document.querySelector<HTMLElement>(
              `[data-local-card="${CSS.escape(id)}"] a`,
            );
            if (link) {
              link.focus();
              return;
            }
          }
          document.querySelector<HTMLElement>('[data-slot="arrival-heading"]')?.focus();
        };
      })}
    >
      {reason === null ? null : (
        <p id={reasonId} className="text-muted-foreground text-xs">
          {t(reason)}
        </p>
      )}
      {description === '' ? null : (
        <p dir="auto" className="line-clamp-2 text-muted-foreground text-xs wrap-anywhere">
          {description}
        </p>
      )}
      <BrainOpened at={openedAt} now={now} />
      {folder === null ? null : (
        <span
          dir="ltr"
          title={folder}
          className="truncate text-muted-foreground text-xs rtl:text-right"
        >
          {shownFolderPath(folder, homeDirectory)}
        </span>
      )}
    </BrainCard>
  );
}

function BrainAvailabilityBadge({ badge }: { badge: BrainBadge }) {
  const { t } = useLingui();
  const label = t(BRAIN_BADGE_LABELS[badge]);
  return (
    <Badge variant="gray" className="ms-auto shrink-0">
      {label}
    </Badge>
  );
}

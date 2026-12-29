import type { Announcements, UniqueIdentifier } from '@dnd-kit/core';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useLingui } from '@lingui/react/macro';
import { useRef } from 'react';
import { LiveAnnouncement, useAnnouncement } from '@/components/LiveAnnouncement';

export function usePropertyMoveAnnouncer() {
  const { t } = useLingui();
  const [announcement, announce, clear] = useAnnouncement();
  const lifted = useRef({ label: '', hasLeftItsRow: false });
  const announcer = <LiveAnnouncement announcement={announcement} slot="property-move-announcer" />;
  function announceMove(name: string, position: number, total: number) {
    const label = escapeNameForDisplay(name);
    announce(
      t({
        message: `Moved ${label} to position ${position} of ${total}`,
        context: 'property move',
      }),
    );
  }
  function accessibility(
    listName: string,
    ids: readonly string[],
    nameAt: (index: number) => string,
  ) {
    const total = ids.length;
    function placeOf(id: UniqueIdentifier | undefined) {
      const index = ids.indexOf(String(id));
      return index < 0 ? null : { label: escapeNameForDisplay(nameAt(index)), position: index + 1 };
    }
    const announcements: Announcements = {
      onDragStart: ({ active }) => {
        const place = placeOf(active.id);
        if (place === null) return undefined;
        const { label, position } = place;
        const list = escapeNameForDisplay(listName);
        lifted.current = { label, hasLeftItsRow: false };
        return t({
          message: `Picked up ${label} from ${list}. ${position} of ${total}`,
          context: 'property move',
        });
      },
      onDragOver: ({ active, over }) => {
        const place = placeOf(over?.id);
        if (place === null || placeOf(active.id) === null) return undefined;
        if (active.id === over?.id && !lifted.current.hasLeftItsRow) return undefined;
        lifted.current.hasLeftItsRow = true;
        const { label } = lifted.current;
        const { label: destination, position } = place;
        return t({
          message: `${label} is over ${destination}. ${position} of ${total}`,
          context: 'property move',
        });
      },
      onDragEnd: ({ active, over }) => {
        const from = placeOf(active.id);
        const to = placeOf(over?.id);
        if (from !== null && to !== null && from.position !== to.position) return undefined;
        const { label } = lifted.current;
        return t({ message: `${label} was not moved.`, context: 'property move' });
      },
      onDragCancel: () => {
        const { label } = lifted.current;
        return t({ message: `Cancelled moving ${label}.`, context: 'property move' });
      },
    };

    return {
      announcements,
      screenReaderInstructions: {
        draggable: t`Press Space to pick up an item, use the arrow keys to move it, then press Space to drop it or Escape to cancel.`,
      },
    };
  }
  return { announce, clear, announcer, accessibility, announceMove };
}

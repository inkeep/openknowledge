import { useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { timeAgo } from '@/lib/time-display';

export function BrainOpened({ at }: { at: string | null }) {
  const { t, i18n } = useLingui();
  const [mountedAt] = useState(() => Date.now());
  const when = timeAgo(at, i18n.locale, Math.max(useActivityClock(), mountedAt));
  return (
    <span className="truncate text-muted-foreground text-xs">
      {when === null ? t`Not opened yet` : t`You opened ${when}`}
    </span>
  );
}

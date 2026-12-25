import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { Trans, useLingui } from '@lingui/react/macro';
import { Badge } from '@/components/ui/base-badge';
import { billingDate } from '@/settings/sections/billing-view';

export function PlanBadge({ name, kind }: { name: string; kind: WorkspaceKind }) {
  return (
    <Badge
      size="sm"
      variant={kind === 'personal' ? 'workspace-personal' : 'workspace-team'}
      className="outline outline-current/50 -outline-offset-2 forced-colors:outline-none"
      data-testid="plan-badge"
    >
      {name}
    </Badge>
  );
}

export function TrialLine({ trialEndsAt, afterName }: { trialEndsAt: string; afterName: string }) {
  const { i18n } = useLingui();
  const date = billingDate(trialEndsAt, i18n.locale);
  return (
    <span>
      <Trans>
        Free until {date}, then {afterName} (free).
      </Trans>
    </span>
  );
}

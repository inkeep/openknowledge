import { Trans } from '@lingui/react/macro';
import { SlidersHorizontal, Sparkles } from 'lucide-react';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Button } from '@/components/ui/base-button';
import { useAgentInstallHint } from '@/components/use-agent-install-hint';
import { cn } from '@/lib/utils';

export function NoAgentsNotice({
  className,
  testIds,
  onRetry,
}: {
  className?: string;
  testIds: { readonly notice: string; readonly configure: string };
  onRetry?: () => void;
}) {
  const configureAgents = useAgentSettingsOpener();
  const installHint = useAgentInstallHint();
  return (
    <div
      className={cn(
        'flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/60 bg-card px-4 py-3',
        className,
      )}
      data-testid={testIds.notice}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Sparkles aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="text-1sm text-muted-foreground">
          {onRetry !== undefined ? (
            <Trans>Couldn't check which agents are available</Trans>
          ) : configureAgents === undefined && installHint ? (
            installHint
          ) : (
            <Trans>Turn on an agent to create with AI</Trans>
          )}
        </span>
      </div>
      {onRetry === undefined ? null : (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <Trans>Try again</Trans>
        </Button>
      )}
      {configureAgents === undefined ? null : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={configureAgents}
          className="gap-1.5"
          data-testid={testIds.configure}
        >
          <SlidersHorizontal aria-hidden="true" className="size-3.5" />
          <Trans>Configure agents</Trans>
        </Button>
      )}
    </div>
  );
}

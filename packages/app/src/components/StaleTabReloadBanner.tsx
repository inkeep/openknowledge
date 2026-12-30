import { Trans } from '@lingui/react/macro';
import { HeaderBanner } from '@/components/HeaderBanner';
import { InstallerHeaderBanner } from '@/components/InstallerHeaderBanner';
import { Button } from '@/components/ui/base-button';
import { useLocalBrainMismatch } from '@/lib/brain-capabilities';
import { staleTabReloadPrompt } from '@/lib/install-stale-tab-reload-prompt';

export function StaleTabReloadBanner() {
  if (useLocalBrainMismatch())
    return (
      <HeaderBanner
        severity="warning"
        actions={
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            <Trans>Reload tab</Trans>
          </Button>
        }
      >
        <Trans>There was an issue.</Trans>
      </HeaderBanner>
    );
  return <InstallerHeaderBanner store={staleTabReloadPrompt} testId="stale-tab-reload-banner" />;
}

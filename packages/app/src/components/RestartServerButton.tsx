import { Trans } from '@lingui/react/macro';
import { type ComponentProps, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import '@/lib/desktop-bridge-types';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { restartCollabServer, showServerRestartFailure } from '@/lib/restart-collab-server';

export function RestartServerButton({
  className,
  primary = false,
  size = 'sm',
}: {
  className?: string;
  primary?: boolean;
  size?: ComponentProps<typeof Button>['size'];
}) {
  const [restarting, setRestarting] = useState(false);
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (!bridge) return null;
  if (!brainCapabilities().restartServer) return null;

  return (
    <Button
      variant={primary ? 'default' : 'outline-mono'}
      size={size}
      className={className}
      disabled={restarting}
      onClick={() => {
        setRestarting(true);
        restartCollabServer(bridge)
          .then((result) => {
            if (!result.ok) showServerRestartFailure(result.message);
          })
          .finally(() => setRestarting(false));
      }}
    >
      <Trans>Restart server</Trans>
    </Button>
  );
}

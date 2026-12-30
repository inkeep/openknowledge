import { Trans, useLingui } from '@lingui/react/macro';
import { Link, useRouter } from '@tanstack/react-router';
import { LockIcon } from 'lucide-react';
import { useId } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { BrainCard, BrainCardList } from '@/components/home/BrainCard';
import { HOME_HEADING_CLASS } from '@/components/home/home-heading';
import { useGreeting } from '@/components/home/use-greeting';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { Badge } from '@/components/ui/base-badge';
import { buttonVariants } from '@/components/ui/base-button';
import { REASON_COPY } from '@/lib/reason-copy';
import { cn } from '@/lib/utils';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { ArrivalHeading } from './ArrivalHeading';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { SharedWithYou } from './SharedWithYou';
import { ShellLoadError } from './ShellLoadError';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { type GuestWorkspaceAnswer, guestEditorAccess, guestEditorReadOnly } from './shared-files';
import { workspaceHomePath } from './shell-paths';

const GUEST_GREETING_CLASS = `${HOME_HEADING_CLASS} text-center`;

export function GuestWorkspaceHome({
  accountName,
  guest,
}: {
  accountName: string;
  guest: Extract<GuestWorkspaceAnswer, { kind: 'guest' }>;
}) {
  const { workspace, brainRolesKnown, retryBrains, retryPages } = guest;
  const { t } = useLingui();
  const router = useRouter();
  const heading = useId();
  const role = useBrainRoleLabel();
  const editorBrainIds = new Set(
    workspace.brains.filter(guestEditorAccess).map((brain) => brain.id),
  );
  const roleLabel = (brainId: string) => {
    if (!brainRolesKnown) return undefined;
    return role(editorBrainIds.has(brainId) ? 'editor' : 'viewer');
  };
  const greeting = useGreeting(accountName);
  const name = renderEntityName(workspace.name);
  return (
    <ShellPage className="subtle-scrollbar overflow-y-auto">
      <ShellPageColumn className="my-auto gap-8">
        {workspace.brains.some(guestEditorReadOnly) && (
          <div
            role="status"
            className="flex items-center gap-3 rounded-lg border bg-muted px-3.5 py-2 text-sm"
          >
            <LockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <p>{t(REASON_COPY.workspace_read_only('guest'))}</p>
          </div>
        )}
        <div className="flex flex-col items-center gap-2">
          <ArrivalHeading
            brainPath={workspaceHomePath(workspace.alias)}
            className={GUEST_GREETING_CLASS}
          >
            {greeting}
          </ArrivalHeading>
          <p className="text-center text-muted-foreground text-sm">
            <Trans>You're a guest in {name}.</Trans>
          </p>
        </div>
        {(workspace.brains.length > 0 || retryBrains) && (
          <section aria-labelledby={heading} className="flex w-full flex-col gap-3">
            <h2 id={heading} className="section-label">
              <Trans>Shared brains</Trans>
            </h2>
            {retryBrains ? (
              <ShellLoadError
                message={<Trans>Couldn't load shared brains.</Trans>}
                onRetry={retryBrains}
                onFocusedRetryLeave={() =>
                  triggerOrArrivalHeading(null)?.focus({ preventScroll: true })
                }
              />
            ) : (
              <BrainCardList>
                {workspace.brains.map((brain) => (
                  <BrainCard
                    key={brain.id}
                    name={brain.name}
                    seed={brain.id}
                    icon={<BrainIcon aria-hidden="true" />}
                    title={
                      <Link
                        to="/$workspace/$brain/"
                        params={{ workspace: workspace.alias, brain: brain.alias }}
                        className="after:absolute after:inset-0"
                        onClick={(event) => {
                          if (!isPlainActivation(event)) return;
                          event.preventDefault();
                          void switchToBrain(router, {
                            workspace: workspace.alias,
                            brain: brain.alias,
                            brainId: brain.id,
                            name: brain.name,
                            focus: 'heading',
                            refreshBrains: () => undefined,
                          });
                        }}
                      >
                        {brain.name}
                      </Link>
                    }
                  >
                    <Badge variant="gray">{roleLabel(brain.id)}</Badge>
                  </BrainCard>
                ))}
              </BrainCardList>
            )}
          </section>
        )}
        <SharedWithYou files={workspace.files} guestRoleLabel={roleLabel} retryPages={retryPages} />
        {workspace.files.length === 0 && workspace.brains.length === 0 && (
          <div
            role="status"
            className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center"
          >
            <p className="font-medium text-base **:data-[slot=entity-name]:font-semibold">
              <Trans>Nothing's shared with you in {name} anymore</Trans>
            </p>
            <p className="text-muted-foreground text-sm">
              <Trans>Shared brains and pages will appear here.</Trans>
            </p>
            <Link to="/" className={cn(buttonVariants({ variant: 'outline-mono' }))}>
              <Trans>Go to Home</Trans>
            </Link>
          </div>
        )}
      </ShellPageColumn>
    </ShellPage>
  );
}

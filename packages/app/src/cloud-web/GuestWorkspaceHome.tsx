import { Trans } from '@lingui/react/macro';
import { Link, useRouter } from '@tanstack/react-router';
import { useId } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { BrainCard, BrainCardList } from '@/components/home/BrainCard';
import { HOME_HEADING_CLASS } from '@/components/home/home-heading';
import { useGreeting } from '@/components/home/use-greeting';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { Badge } from '@/components/ui/base-badge';
import { buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { ArrivalHeading } from './ArrivalHeading';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { SharedWithYou } from './SharedWithYou';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { type GuestWorkspace, guestEditorAccess } from './shared-files';
import { workspaceHomePath } from './shell-paths';

const GUEST_GREETING_CLASS = `${HOME_HEADING_CLASS} text-center`;

export function GuestWorkspaceHome({
  accountName,
  workspace,
  brainRolesKnown,
}: {
  accountName: string;
  workspace: GuestWorkspace;
  brainRolesKnown: boolean;
}) {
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
        {workspace.brains.length > 0 && (
          <section aria-labelledby={heading} className="flex w-full flex-col gap-3">
            <h2 id={heading} className="section-label">
              <Trans>Shared brains</Trans>
            </h2>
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
          </section>
        )}
        <SharedWithYou files={workspace.files} guestRoleLabel={roleLabel} />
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

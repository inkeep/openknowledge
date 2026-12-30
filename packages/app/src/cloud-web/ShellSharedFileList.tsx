import { Trans } from '@lingui/react/macro';
import { Link, useRouter } from '@tanstack/react-router';
import { FileTextIcon } from 'lucide-react';
import { useId, useRef } from 'react';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { SidebarGroupContent, SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import {
  ShellSidebarExpandedGroup,
  ShellSidebarGroupLabel,
  ShellSidebarMenuButton,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { GuestBrainMenu } from './GuestBrainMenu';
import { ShellLoadError } from './ShellLoadError';
import { sharedFileHref, sharedFileTarget } from './shared-file-target';
import { type GuestWorkspace, type SharedFile, useIsSharedFileOpen } from './shared-files';
import { usePresentedRoute } from './use-shell-location';

export function ShellGuestBrains({
  accountId,
  guest,
  retryBrains,
}: {
  retryBrains: (() => void) | null;
  accountId: string;
  guest: GuestWorkspace;
}) {
  const { brainAlias } = usePresentedRoute();
  const { railed } = useShellSidebar();
  const router = useRouter();
  const id = useId();
  const label = useRef<HTMLDivElement>(null);
  if (railed || (!guest.brains.length && !retryBrains)) return null;
  return (
    <ShellSidebarExpandedGroup>
      <ShellSidebarGroupLabel ref={label} id={id} tabIndex={-1}>
        <Trans>Shared brains</Trans>
      </ShellSidebarGroupLabel>
      <SidebarGroupContent>
        {retryBrains ? (
          <ShellLoadError
            className="px-2"
            message={<Trans>Couldn't load shared brains.</Trans>}
            onRetry={retryBrains}
            onFocusedRetryLeave={() => (label.current ?? triggerOrArrivalHeading(null))?.focus()}
          />
        ) : (
          <SidebarMenu aria-labelledby={id}>
            {guest.brains.map((brain) => (
              <SidebarMenuItem key={brain.id}>
                <ShellSidebarMenuButton
                  isActive={brainAlias === brain.alias}
                  render={
                    <Link
                      to="/$workspace/$brain/"
                      params={{ workspace: guest.alias, brain: brain.alias }}
                      onClick={(event) => {
                        if (!isPlainActivation(event)) return;
                        event.preventDefault();
                        void switchToBrain(router, {
                          workspace: guest.alias,
                          brain: brain.alias,
                          brainId: brain.id,
                          name: brain.name,
                          focus: 'stay',
                          refreshBrains: () => undefined,
                        });
                      }}
                    />
                  }
                >
                  <BrainIcon aria-hidden="true" />
                  <span className="truncate" translate="no">
                    {brain.name}
                  </span>
                </ShellSidebarMenuButton>
                <GuestBrainMenu
                  accountId={accountId}
                  current={brainAlias === brain.alias}
                  brain={brain}
                />
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        )}
      </SidebarGroupContent>
    </ShellSidebarExpandedGroup>
  );
}

export function ShellSharedFileList({
  files,
  guest = false,
}: {
  files: readonly SharedFile[];
  guest?: boolean;
}) {
  const { railed } = useShellSidebar();
  const labelId = useId();
  if (files.length === 0 || railed) return null;
  return (
    <ShellSidebarExpandedGroup>
      <ShellSidebarGroupLabel id={labelId}>
        {guest ? <Trans>Shared pages</Trans> : <Trans>Shared with you</Trans>}
      </ShellSidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu aria-labelledby={labelId}>
          {files.map((file) => (
            <SharedFileRow key={file.id} file={file} />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </ShellSidebarExpandedGroup>
  );
}

function SharedFileRow({ file }: { file: SharedFile }) {
  const router = useRouter();
  const isOpen = useIsSharedFileOpen();
  const target = sharedFileTarget(file.url);
  if (target === null) return null;
  const current = isOpen(target);
  const href = sharedFileHref(target);
  return (
    <SidebarMenuItem>
      <ShellSidebarMenuButton
        isActive={current}
        render={
          <a
            href={href}
            aria-current={current ? 'page' : undefined}
            onClick={(event) => {
              if (!isPlainActivation(event)) return;
              event.preventDefault();
              void switchToBrain(router, {
                ...target,
                brainId: file.brainId,
                name: file.title,
                focus: 'stay',
              });
            }}
          />
        }
      >
        <FileTextIcon aria-hidden="true" />
        <span className="truncate" translate="no">
          {file.title}
        </span>
      </ShellSidebarMenuButton>
    </SidebarMenuItem>
  );
}

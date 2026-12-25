import type {
  OkIntegrationsSetResult,
  OkIntegrationsStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { Check, MoreHorizontalIcon, SquareTerminal, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import { showFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import { terminalCommandWaitsText } from '@/lib/temporary-place';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { useSettingsSearchScoped } from '@/settings/search/settings-search';

export interface TerminalCommandSectionProps {
  readonly readStatus?: () => Promise<OkIntegrationsStatus | null>;
  readonly setEnabled?: (enabled: boolean) => Promise<OkIntegrationsSetResult>;
  readonly onChanged?: () => void;
  readonly inGroup?: boolean;
}

async function readCommandStatus(): Promise<OkIntegrationsStatus> {
  return windowBridge().integrations.status();
}

async function setCommandEnabled(enabled: boolean): Promise<OkIntegrationsSetResult> {
  return windowBridge().integrations.setComponent({ component: { kind: 'path' }, enabled });
}

export function TerminalCommandSection({
  readStatus = readCommandStatus,
  setEnabled = setCommandEnabled,
  onChanged,
  inGroup = false,
}: TerminalCommandSectionProps = {}) {
  const { t } = useLingui();
  const statusId = useId();
  const searchScoped = useSettingsSearchScoped();
  const [status, setStatus] = useState<OkIntegrationsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const focusNextAction = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  useEffect(() => {
    let current = true;
    void readStatus().then(
      (answer) => {
        if (current) setStatus(answer);
      },
      (error: unknown) => {
        console.warn('[TerminalCommandSection] Could not read terminal command status', error);
      },
    );
    return () => {
      current = false;
    };
  }, [readStatus]);
  if (status === null) return null;
  const path = status.path;
  const added = path.state !== 'not-installed';
  if (!path.shellDetected && !added) return null;
  const commandName = path.commandName ?? okCliCommandName();
  const outdated = added && (path.state !== 'installed' || path.needsFix === true);
  const outdatedFiles =
    path.state === 'outdated'
      ? path.outdatedRcFiles
      : path.state === 'pending'
        ? path.pendingRcFiles
        : [];
  function takeFocusIfLost(button: HTMLButtonElement | null) {
    if (button === null || !focusNextAction.current) return;
    const active = button.ownerDocument.activeElement;
    if (active !== null && active !== button.ownerDocument.body) return;
    focusNextAction.current = false;
    button.focus();
  }
  async function change(enabled: boolean) {
    if (busy) return;
    focusNextAction.current = true;
    setBusy(true);
    setFailure(null);
    setShowDetail(false);
    try {
      const answer = await setEnabled(enabled);
      setStatus(answer.status);
      if (!answer.ok) {
        focusNextAction.current = false;
        setFailure(answer.error);
        showFailureToast(t`Couldn't change the terminal command.`);
      }
      onChanged?.();
    } catch (error) {
      focusNextAction.current = false;
      setFailure(error instanceof Error ? error.message : String(error));
      showFailureToast(t`Couldn't change the terminal command.`);
    }
    setBusy(false);
  }
  const actionProps = {
    size: 'sm',
    disabled: busy || !status.available,
    focusableWhenDisabled: busy,
    'aria-describedby': statusId,
  } as const;
  const row = (
    <SettingsActionRow
      entry={null}
      action={
        <div className="flex min-w-0 flex-col items-end gap-2">
          <div className="flex items-center gap-2">
            {outdated ? (
              <Button
                {...actionProps}
                ref={takeFocusIfLost}
                aria-label={t`Update ${commandName} on PATH`}
                onClick={() => void change(true)}
              >{t`Update`}</Button>
            ) : added ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      {...actionProps}
                      ref={takeFocusIfLost}
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Actions for ${commandName}`}
                    />
                  }
                >
                  <MoreHorizontalIcon aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem variant="destructive" onClick={() => void change(false)}>
                    {t`Remove ${commandName} from PATH`}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <Button
                {...actionProps}
                ref={takeFocusIfLost}
                aria-label={t`Add ${commandName} to PATH`}
                onClick={() => void change(true)}
              >{t`Add`}</Button>
            )}
            {outdated ? (
              <Button
                {...actionProps}
                ref={focusFirstActionOnRemoval}
                variant="destructive"
                aria-label={t`Remove ${commandName} from PATH`}
                onClick={() => void change(false)}
              >{t`Remove`}</Button>
            ) : null}
          </div>
          {failure === null ? null : (
            <div className="flex max-w-sm flex-col items-end gap-1 text-sm text-destructive">
              <p role="alert">{t`Couldn't change the terminal command.`}</p>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showDetail}
                onClick={() => setShowDetail((open) => !open)}
              >
                {showDetail ? t`Hide details` : t`Show details`}
              </Button>
              {showDetail ? <code className="wrap-anywhere text-xs">{failure}</code> : null}
            </div>
          )}
        </div>
      }
    >
      <SettingsRowLabel
        label={
          <span className="inline-flex items-center gap-2">
            <SquareTerminal aria-hidden className="size-4 text-muted-foreground" />
            <span>
              <Trans>
                <code>{commandName}</code> command
              </Trans>
            </span>
          </span>
        }
      />
      <p className="text-1sm text-muted-foreground">{t`Run OpenKnowledge from any terminal`}</p>
      <div
        id={statusId}
        aria-live="polite"
        className="flex flex-wrap items-center gap-1 text-1sm text-muted-foreground"
      >
        {outdated ? (
          <>
            <TriangleAlert aria-hidden className="size-3.5 text-warning" />
            <span>{t`Outdated`}</span>
            {outdatedFiles.length === 0 ? null : (
              <>
                {' '}
                <span>·</span> <RcFileList files={outdatedFiles} />
              </>
            )}
          </>
        ) : path.waitsForInstalledApp === true ? (
          <span>{terminalCommandWaitsText()}</span>
        ) : added ? (
          <>
            <Check aria-hidden className="size-3.5" />
            <span>{t`Added`}</span>
          </>
        ) : (
          <>
            <span>
              <Trans>Not added</Trans>
            </span>
            {path.rcFilesToTouch.length === 0 ? null : (
              <>
                {' '}
                <span>·</span>{' '}
                <span>
                  <Trans>Adds a managed block to</Trans>
                </span>{' '}
                <RcFileList files={path.rcFilesToTouch} />
              </>
            )}
          </>
        )}
      </div>
    </SettingsActionRow>
  );
  return (
    <SettingsSectionLayout
      entry="deviceAgents.terminal"
      searchUnit="whole"
      hideTitle
      headingLevel={inGroup && !searchScoped ? 'h3' : 'h2'}
    >
      {inGroup && !searchScoped ? row : <SettingsActionGroup>{row}</SettingsActionGroup>}
    </SettingsSectionLayout>
  );
}

function focusFirstActionOnRemoval(button: HTMLButtonElement | null) {
  if (button === null) return;
  return () => {
    if (button.ownerDocument.activeElement === button)
      button.parentElement?.querySelector('button')?.focus();
  };
}

function RcFileList({ files }: { readonly files: readonly string[] }) {
  return files.map((file, index) => (
    <span key={file}>
      {index > 0 ? <span>, </span> : null}
      <code className="wrap-anywhere">{file}</code>
    </span>
  ));
}

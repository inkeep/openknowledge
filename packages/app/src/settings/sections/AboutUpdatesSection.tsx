import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { UpdateDownloadProgressText } from '@/components/UpdateDownloadTrack';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { appDownloadUrl } from '@/lib/app-download-url';
import { watchDesktopAbout } from '@/lib/desktop-about-watch';
import type {
  OkAboutInfo,
  OkDesktopBridge,
  OkUpdateCheckNowOptions,
} from '@/lib/desktop-bridge-types';
import { openExternalUrl } from '@/lib/external-link';
import { hostPageCheckAnswer, hostPageUpdateOffer } from '@/lib/page-update-offer';
import {
  type UpdateCheckAnswer,
  updateCheckAnswer,
  useUpdateActivity,
} from '@/lib/update-activity';
import { checkForUpdates } from '@/lib/update-check';
import { takeUpdateCheckRequest, useUpdateCheckRequested } from '@/lib/update-check-request';
import { useReadyUpdate } from '@/lib/update-notices-store';
import { cn } from '@/lib/utils';
import { useSettingNote } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsBrowserLink } from '@/settings/kit/settings-browser-link';
import { SettingsStatusLine } from '@/settings/kit/settings-row';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';
import { settingRowWrite, useSavedCheck } from '@/settings/kit/settings-row-write';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsSwitchRowBody } from '@/settings/kit/settings-switch-row';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useDesktopOperationWrite } from '@/settings/kit/use-desktop-operation-write';
import type { SettingChange } from '@/settings/root/setting-names';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import { useSettingsEntryText } from '@/settings/search/settings-search';
import { SyncPausedForUpdateNotice, UpdateStepText } from './SyncPausedForUpdateNotice';
import { answersCheck, offeredControls, syncPausedUpdateStep } from './sync-paused-update-step';

interface AboutUpdatesProps {
  readonly bridge: OkDesktopBridge;
  readonly open: () => void;
}
export function AboutUpdatesSection(props: AboutUpdatesProps) {
  if (props.bridge.config?.updateEligibility !== 'self-managed')
    return <VendorUpdates {...props} />;
  return <SelfManagedUpdates bridge={props.bridge} />;
}

function SelfManagedUpdates({ bridge }: Pick<AboutUpdatesProps, 'bridge'>) {
  const [about, setAbout] = useState<OkAboutInfo | null>(null);
  useEffect(
    () => watchDesktopAbout(bridge, { logLabel: 'about-updates', onAbout: setAbout }),
    [bridge],
  );
  return (
    <SettingsSectionLayout entry="about.section" hideTitle>
      <SyncPausedForUpdateNotice
        brains={about?.syncPausedForUpdate ?? []}
        bridge={bridge}
        offer={null}
      />
      <SettingsActionGroup>
        <SettingsReadOnlyRow entry="about.version">v{bridge.appVersion}</SettingsReadOnlyRow>
        <SettingsReadOnlyRow entry="about.updates">
          <Trans>Rebuild from newer source and reopen the app</Trans>
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function RelaunchButton({
  relaunch,
  handFocusOn,
}: {
  readonly relaunch: () => void;
  readonly handFocusOn: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const handOn = useEffectEvent(handFocusOn);
  useLayoutEffect(() => {
    const shown = button.current;
    return () => {
      if (shown !== null && shown.ownerDocument.activeElement === shown) handOn();
    };
  }, []);
  return (
    <Button ref={button} variant="outline-mono" size="sm" onClick={relaunch}>
      <Trans>Relaunch</Trans>
    </Button>
  );
}

function VendorUpdates({ bridge, open }: AboutUpdatesProps) {
  const { t } = useLingui();
  const title = useSettingsEntryText('about.section').label;
  const label = useSettingsEntryText('about.autoUpdate').label;
  const [about, setAbout] = useState<OkAboutInfo | null>(null);
  const [answer, setAnswer] = useState<UpdateCheckAnswer | null>(null);
  const [asked, setAsked] = useState(false);
  const activity = useUpdateActivity();
  const ready = useReadyUpdate();
  const [shownReady, setShownReady] = useState(ready);
  const checkRequested = useUpdateCheckRequested();
  const errorId = useId();
  const checkButton = useRef<HTMLButtonElement>(null);
  const settings = useSettingsRead(['updates.mode']);
  const mode = useSetting('updates.mode', { setting: label, location: title, open });
  const write = useSavedCheck(settingRowWrite(mode));
  const note = useSettingNote('updates.mode', mode.entry, label, () =>
    write.commit({ kind: 'reset' }),
  );
  const check = useDesktopOperationWrite<OkUpdateCheckNowOptions['from'], never>(async (from) => {
    await checkForUpdates(bridge, { from, report: 'page' });
    return { kind: 'succeeded' };
  });
  useEffect(
    () =>
      watchDesktopAbout(bridge, {
        logLabel: 'about-updates',
        onAbout: setAbout,
        onManualCheck: (info) => setAnswer(updateCheckAnswer(info)),
      }),
    [bridge],
  );
  const paused = settings.unreadable.length > 0;
  const available = about?.updateChecks === 'available';
  const pausedBrains = about?.syncPausedForUpdate ?? [];
  const updateOffered = pausedBrains.length > 0;
  const checking = activity.check?.kind === 'checking';
  const newlyReady = ready !== shownReady;
  if (newlyReady) setShownReady(ready);
  if (ready !== null && answer !== null && (newlyReady || answer.kind === 'ready')) setAnswer(null);
  const step = syncPausedUpdateStep({ activity, ready, answer, available });
  const rowAnswers = asked && !updateOffered && activity.relaunch === null;
  const rowAnswer = rowAnswers && answersCheck(step) ? step : null;
  const rowControls = rowAnswer === null ? null : offeredControls(rowAnswer);
  const startCheck = () => {
    if (checking) return;
    setAsked(true);
    check.commit('settings');
  };
  const followCheckRequest = useEffectEvent(() => {
    if (!takeUpdateCheckRequest()) return;
    setAsked(true);
    if (ready === null && !checking) check.commit('settings-link');
  });
  const canFollowRequest = checkRequested && (available || ready !== null);
  useEffect(() => {
    if (canFollowRequest) followCheckRequest();
  }, [canFollowRequest]);
  useEffect(() => (updateOffered ? hostPageUpdateOffer() : undefined), [updateOffered]);
  useEffect(() => (rowAnswers ? hostPageCheckAnswer() : undefined), [rowAnswers]);
  return (
    <SettingsSectionForm
      entry="about.section"
      hideTitle
      location={title}
      open={open}
      values={{ automatic: mode.value === 'automatic' }}
    >
      <SyncPausedForUpdateNotice
        brains={pausedBrains}
        bridge={bridge}
        offer={{ step, check: startCheck }}
      />
      {available && <UnreadableSettingsNotice unreadable={settings.unreadable} />}
      <SettingsActionGroup>
        <SettingsActionRow
          entry="about.version"
          action={
            about && (
              <a
                className={cn(buttonVariants({ variant: 'outline-mono', size: 'sm' }))}
                href={about.releaseNotesUrl}
                onClick={(event) => {
                  event.preventDefault();
                  openExternalUrl(about.releaseNotesUrl, { okDesktop: bridge });
                }}
              >
                <Trans>Release notes</Trans>
                <ArrowUpRight />
              </a>
            )
          }
        >
          <SettingsRowLabel
            label={about?.productName ?? t`Version`}
            description={`v${about?.version ?? bridge.appVersion}`}
          />
        </SettingsActionRow>
        {about && (
          <SettingsActionRow
            entry="about.updates"
            action={
              <div className="flex min-w-0 flex-col items-end gap-1">
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    ref={checkButton}
                    variant="outline-mono"
                    size="sm"
                    disabled={!available}
                    aria-disabled={checking || undefined}
                    // oxlint-disable-next-line shadcn/no-restyle -- Button only dims native disabled controls. This busy action stays focusable.
                    className="aria-disabled:opacity-50"
                    aria-describedby={errorId}
                    onClick={startCheck}
                  >
                    {checking ? (
                      <>
                        <Spinner aria-hidden="true" />
                        <span>
                          <Trans>Checking for updates</Trans>
                        </span>
                      </>
                    ) : (
                      <span>
                        <Trans>Check for updates</Trans>
                      </span>
                    )}
                  </Button>
                  {rowAnswer?.kind === 'relaunch' ? (
                    <RelaunchButton
                      relaunch={rowAnswer.relaunch}
                      handFocusOn={() => checkButton.current?.focus()}
                    />
                  ) : null}
                  {rowControls === 'link' || rowControls === 'button-and-link' ? (
                    <SettingsBrowserLink href={appDownloadUrl(bridge)} variant="outline-mono">
                      <Trans>Download</Trans>
                    </SettingsBrowserLink>
                  ) : null}
                </div>
                <SettingsStatusLine
                  id={errorId}
                  status={typeof check.status === 'object' ? check.status : 'idle'}
                />
              </div>
            }
          >
            <SettingsRowLabel
              description={available ? undefined : t`Automatic updates are not available right now`}
            />
            {updateOffered ? null : (
              <span
                className={cn(
                  SETTINGS_ROW_DESCRIPTION_CLASS,
                  rowAnswer === null ? 'sr-only' : 'flex items-baseline gap-1.5',
                )}
              >
                <span role="status">
                  {rowAnswer === null ? null : <UpdateStepText step={rowAnswer} />}
                </span>
                {rowAnswer?.kind === 'downloading' && rowAnswer.percent !== null ? (
                  <UpdateDownloadProgressText percent={rowAnswer.percent} />
                ) : null}
              </span>
            )}
          </SettingsActionRow>
        )}
        {available && mode.answeredEntry !== undefined && (
          <SettingsSwitchRowBody
            name="automatic"
            entry="about.autoUpdate"
            write={write}
            viewOnly={!mode.canChange}
            intent={(checked): SettingChange<'updates.mode'> => ({
              kind: 'set',
              value: checked ? 'automatic' : 'manual',
            })}
            description={
              paused
                ? t`Automatic updates are paused until this device's settings file can be read.`
                : mode.value === 'automatic'
                  ? t`OpenKnowledge checks for and downloads updates in the background.`
                  : t`OpenKnowledge doesn't check for or download updates on its own. Check for updates still works when you want a newer version.`
            }
            note={note}
          />
        )}
        {available &&
          (settings.failed ? (
            <ShellLoadError
              message={t`This section couldn't be loaded.`}
              onRetry={settings.retry}
            />
          ) : (
            !mode.placeAnswered && (
              <div aria-busy="true">
                <span className="sr-only">
                  <Trans>Loading</Trans>
                </span>
                <SettingsActionRowSkeleton value="short" />
              </div>
            )
          ))}
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}

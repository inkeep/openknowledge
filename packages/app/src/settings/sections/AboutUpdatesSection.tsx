import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight, CircleArrowUp, CircleCheck, Clock3 } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { UpdateDownloadProgressText } from '@/components/UpdateDownloadTrack';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { appDownloadUrl } from '@/lib/app-download-url';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { watchDesktopAbout } from '@/lib/desktop-about-watch';
import type {
  OkAboutInfo,
  OkDesktopBridge,
  OkUpdateCheckNowOptions,
  OkUpdateStatus,
} from '@/lib/desktop-bridge-types';
import { openExternalUrl } from '@/lib/external-link';
import { hostPageCheckAnswer, hostPageUpdateOffer } from '@/lib/page-update-offer';
import { msSince } from '@/lib/time';
import { timeBefore } from '@/lib/time-display';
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
  SettingsSearchedText,
} from '@/settings/kit/settings-action-row';
import { SettingsBrowserLink } from '@/settings/kit/settings-browser-link';
import { SettingsStatusLine } from '@/settings/kit/settings-row';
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
import {
  answersCheck,
  type SyncPausedUpdateStep,
  syncPausedUpdateStep,
} from './sync-paused-update-step';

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

const RECENT_CHECK_MS = 2 * 60 * 60 * 1000;

function DownloadLink({ href, handFocusOn }: { href: string; handFocusOn: () => void }) {
  const link = useRef<HTMLAnchorElement>(null);
  const handOn = useEffectEvent(handFocusOn);
  useLayoutEffect(() => {
    const shown = link.current;
    return () => {
      if (shown !== null && shown.ownerDocument.activeElement === shown) handOn();
    };
  }, []);
  return (
    <SettingsBrowserLink ref={link} href={href} variant="link">
      <Trans>Download</Trans>
    </SettingsBrowserLink>
  );
}

function UpdateResult({
  result,
  status,
}: {
  result: SyncPausedUpdateStep | null;
  status: OkUpdateStatus | undefined;
}) {
  const checkedAt = status?.lastSuccessfulCheckAt ?? null;
  const { i18n, t } = useLingui();
  const now = useActivityClock();
  const when =
    checkedAt &&
    timeBefore(checkedAt, i18n.locale, now, {
      within: RECENT_CHECK_MS,
      absolute: 'shortDateTime',
    });
  const updateRequired = useAppUpdateRequired();
  const updates = useSettingsEntryText('about.updates').label;
  const current =
    result?.kind === 'none-newer' &&
    status?.outcome?.kind === 'none-newer' &&
    !updateRequired &&
    checkedAt !== null;
  const age = msSince(checkedAt, now);
  const stale = current && (age === null || age >= RECENT_CHECK_MS);
  const ready = result?.kind === 'relaunch' || result?.kind === 'ready';
  const hasVersion = ready || result?.kind === 'downloading' || result?.kind === 'manual-download';
  const Icon = current && !stale ? CircleCheck : hasVersion ? CircleArrowUp : Clock3;
  return (
    <div className="flex items-start gap-2">
      <Icon
        aria-hidden="true"
        className={cn(
          'mt-0.5 size-4 shrink-0',
          current && !stale ? 'text-success' : hasVersion ? 'text-info' : 'text-muted-foreground',
        )}
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <SettingsRowLabel
          label={
            <>
              {(!result || stale) && <SettingsSearchedText>{updates}</SettingsSearchedText>}
              <span role="status">
                {!result || stale ? null : current ? (
                  <span>
                    <Trans>You’re up to date</Trans>
                  </span>
                ) : ready ? (
                  <span>
                    <Trans>v{result.version} is ready to install</Trans>
                  </span>
                ) : (
                  <UpdateStepText step={result} />
                )}
              </span>
              {result?.kind === 'downloading' && result.percent !== null ? (
                <>
                  {' '}
                  <UpdateDownloadProgressText percent={result.percent} />
                </>
              ) : null}
            </>
          }
          description={when ? t`Last checked ${when}` : result ? undefined : t`Not checked yet`}
        />
      </div>
    </div>
  );
}

function passiveResult(outcome: OkUpdateStatus['outcome'] | undefined) {
  if (!outcome) return null;
  return outcome.kind === 'downloading'
    ? { ...outcome, percent: outcome.percent ?? null }
    : outcome;
}

function VendorUpdates({ bridge, open }: AboutUpdatesProps) {
  const { t } = useLingui();
  const title = useSettingsEntryText('about.section').label;
  const label = useSettingsEntryText('about.autoUpdate').label;
  const [about, setAbout] = useState<OkAboutInfo | null>(null);
  const [answer, setAnswer] = useState<UpdateCheckAnswer | null>(null);
  const [asked, setAsked] = useState(false);
  const activity = useUpdateActivity();
  const status = about?.updateStatus;
  const outcome = status?.outcome;
  const ready = useReadyUpdate(
    status === undefined ? undefined : outcome?.kind === 'ready' ? outcome.version : null,
  );
  const [shownReady, setShownReady] = useState(ready?.version);
  const checkRequested = useUpdateCheckRequested();
  const errorId = useId();
  const action = useRef<HTMLButtonElement>(null);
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
  const receiveAbout = useEffectEvent((next: OkAboutInfo) => {
    const latest = next.updateStatus;
    const newFailure =
      latest?.outcome?.kind === 'failed' &&
      (outcome?.kind !== 'failed' || latest.outcome.reason !== outcome.reason);
    if (
      next.syncPausedForUpdate.length === 0 &&
      latest?.outcome &&
      (latest.lastSuccessfulCheckAt !== status?.lastSuccessfulCheckAt || newFailure)
    ) {
      setAnswer(null);
    }
    setAbout(next);
  });
  useEffect(
    () =>
      watchDesktopAbout(bridge, {
        logLabel: 'about-updates',
        onAbout: (next) => receiveAbout(next),
        onManualCheck: (info) => setAnswer(updateCheckAnswer(info)),
      }),
    [bridge],
  );
  useEffect(
    () =>
      bridge.onUpdateDownloadProgress(({ version, percent }) => {
        setAbout((previous) => {
          const updateStatus = previous?.updateStatus;
          const download = updateStatus?.outcome;
          if (
            !previous ||
            !updateStatus ||
            download?.kind !== 'downloading' ||
            download.version !== version
          )
            return previous;
          return {
            ...previous,
            updateStatus: { ...updateStatus, outcome: { ...download, percent } },
          };
        });
      }),
    [bridge],
  );
  const paused = settings.unreadable.length > 0;
  const available = about?.updateChecks === 'available';
  const pausedBrains = about?.syncPausedForUpdate ?? [];
  const updateOffered = pausedBrains.length > 0;
  const checking = activity.check?.kind === 'checking';
  const newlyReady = ready?.version !== shownReady;
  if (newlyReady) setShownReady(ready?.version);
  if (ready !== null && answer !== null && (newlyReady || answer.kind === 'ready')) setAnswer(null);
  const passive = passiveResult(outcome);
  const step = syncPausedUpdateStep({ activity, passive, ready, answer, available });
  const rowActive = !updateOffered && activity.relaunch === null;
  const rowAnswers = rowActive && (asked || ready !== null);
  const waiting = step.kind === 'waiting-for-agents' || step.kind === 'stopping-agents';
  const rowAnswer = rowAnswers && answersCheck(step) ? step : null;
  const result = rowAnswer ?? (rowActive && !checking ? passive : null);
  const restart = rowAnswer?.kind === 'relaunch' ? rowAnswer.relaunch : null;
  const busy =
    checking ||
    waiting ||
    step.kind === 'downloading' ||
    step.kind === 'getting-latest' ||
    step.kind === 'relaunching';
  const startCheck = () => {
    if (busy) return;
    setAsked(true);
    check.commit('settings');
  };
  const followCheckRequest = useEffectEvent(() => {
    if (!takeUpdateCheckRequest()) return;
    setAsked(true);
    if (ready === null && !busy) check.commit('settings-link');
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
                    ref={action}
                    variant={restart ? 'default' : 'outline-mono'}
                    size="sm"
                    disabled={!available}
                    aria-disabled={busy || undefined}
                    // oxlint-disable-next-line shadcn/no-restyle -- Button only dims native disabled controls. This busy action stays focusable.
                    className="aria-disabled:opacity-50"
                    aria-describedby={errorId}
                    onClick={busy ? undefined : (restart ?? startCheck)}
                  >
                    {restart || waiting ? (
                      <span>
                        <Trans>Restart to update</Trans>
                      </span>
                    ) : checking ? (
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
                  {result?.kind === 'manual-download' ||
                  (result?.kind === 'failed' && (asked || result.reason === 'download-failed')) ? (
                    <DownloadLink
                      href={appDownloadUrl(bridge)}
                      handFocusOn={() => action.current?.focus()}
                    />
                  ) : null}
                </div>
                <SettingsStatusLine
                  id={errorId}
                  status={typeof check.status === 'object' ? check.status : 'idle'}
                />
              </div>
            }
          >
            {available && !updateOffered ? (
              <UpdateResult result={result} status={status} />
            ) : (
              <SettingsRowLabel
                description={
                  available ? undefined : t`Automatic updates are not available right now`
                }
              />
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

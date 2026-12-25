import { desktopProductForCliCommand } from '@inkeep/openknowledge-core/constants/product';
import type { BackgroundHostAddresses } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import type { BackgroundProcessState } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { subscribeToReturn } from '@/lib/return-refresh';
import {
  SettingsActionGroup,
  SettingsReadOnlyRow,
  SettingsViewOnlyRow,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';
import { SettingsViewOnlySwitch } from '@/settings/kit/settings-view-only-focus';
import { SettingsSearchRow } from '@/settings/search/settings-search';

export interface AgentConnectionAddressesSectionProps {
  readonly origin?: string | null;
  readonly backgroundProcess?: BackgroundProcessState | null;
  readonly readAddresses?: () => Promise<BackgroundHostAddresses | null>;
}

const noStatus = () => null;
const noSubscription = () => () => {};

async function readDeviceAddresses(): Promise<BackgroundHostAddresses | null> {
  return windowBridge().cloud.backgroundHost?.addresses() ?? null;
}

export function AgentConnectionAddressesSection({
  origin,
  backgroundProcess,
  readAddresses = readDeviceAddresses,
}: AgentConnectionAddressesSectionProps = {}) {
  const { t } = useLingui();
  const background =
    backgroundProcess === undefined
      ? (clients().thisComputer?.backgroundProcess ?? null)
      : backgroundProcess;
  const status = useSyncExternalStore(
    background?.subscribe ?? noSubscription,
    background?.current ?? noStatus,
    noStatus,
  );
  const processUp =
    status === 'running' || status === 'shutdown-unconfirmed' || status === 'newer-host';
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (status === null) return;
    let latest = 0;
    const refresh = () => {
      const current = ++latest;
      void readAddresses().then(
        (answer) => {
          if (current === latest) setUnavailable(processUp && answer?.localMcpUrl === null);
        },
        () => {},
      );
    };
    refresh();
    const unsubscribe = subscribeToReturn(refresh);
    return () => {
      latest++;
      unsubscribe();
    };
  }, [readAddresses, status, processUp]);
  const device = origin === null;
  if (origin === undefined && status === null) return null;
  const product = desktopProductForCliCommand(window.okDesktop?.cliCommandName);
  return (
    <SettingsSectionLayout
      entry="deviceAgents.connect"
      hideTitle
      description={
        device ? (
          <Trans>
            Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or
            tray icon, and reopen to connect Cloud
          </Trans>
        ) : origin === undefined ? undefined : (
          <Trans>Another app? Paste an MCP address into its connector settings.</Trans>
        )
      }
    >
      <SettingsActionGroup>
        {device ? (
          <SettingsReadOnlyRow entry="deviceAgents.mode">
            <Trans>Local brains only</Trans>
          </SettingsReadOnlyRow>
        ) : origin === undefined ? null : (
          <SettingsReadOnlyRow entry="deviceAgents.cloud">
            <SettingsUrlValue origin={origin} path="mcp" copyLabel={t`Copy Cloud MCP address`} />
          </SettingsReadOnlyRow>
        )}
        {status === null ? null : (
          <SettingsSearchRow entry="deviceAgents.local">
            <SettingsViewOnlySwitch
              viewOnly={processUp && unavailable}
              view={
                <SettingsViewOnlyRow
                  entry="deviceAgents.local"
                  description={device ? t`Local brains only` : t`Local and Cloud brains`}
                  value={null}
                  note={t`MCP address unavailable on this device`}
                />
              }
              editable={
                <SettingsReadOnlyRow
                  entry="deviceAgents.local"
                  description={device ? t`Local brains only` : undefined}
                >
                  <SettingsUrlValue
                    origin={`http://127.0.0.1:${product.gatewayPort}`}
                    path="mcp"
                    copyLabel={t`Copy MCP URL`}
                  />
                </SettingsReadOnlyRow>
              }
            />
          </SettingsSearchRow>
        )}
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

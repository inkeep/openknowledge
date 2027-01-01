import type {
  DEVICE_SETTINGS,
  KnownSettingSource,
  SettingsAnswer,
} from '@inkeep/openknowledge-core/settings';

type DeviceSettings = SettingsAnswer<typeof DEVICE_SETTINGS, KnownSettingSource>['settings'];

export function serverSettingsReader(
  readDeviceSettings: () => Promise<Pick<DeviceSettings, 'diagnostics.record' | 'person.name'>>,
  readAccountName: () => string | undefined,
) {
  let typedName: string | null = null;
  return async () => {
    const { 'diagnostics.record': recording, 'person.name': typed } = await readDeviceSettings();
    if (typed.source !== 'unreadable') typedName = typed.value;
    return {
      record:
        recording.source === 'chosen' || recording.source === 'default'
          ? recording.value
          : undefined,
      personName: readAccountName() ?? typedName,
    };
  };
}

interface ServerSettingsDependencies<Settings> {
  findServers(): Promise<readonly string[]>;
  read(): Promise<Settings>;
  send(lockDir: string, settings: Settings, signal: AbortSignal): Promise<void>;
  onFailure(error: unknown): void;
}

const SERVER_REQUEST_TIMEOUT_MS = 5_000;

export function deliverServerSettings<Settings>({
  findServers,
  read,
  send,
  onFailure,
}: ServerSettingsDependencies<Settings>) {
  const lifetime = new AbortController();
  const sendSettings = async (server: string, settings: Settings) => {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('The server did not answer in time', 'TimeoutError')),
      SERVER_REQUEST_TIMEOUT_MS,
    );
    try {
      await send(server, settings, AbortSignal.any([lifetime.signal, deadline.signal]));
    } finally {
      clearTimeout(timer);
    }
  };
  let active: Promise<void> | undefined;
  let pending = false;
  const deliver = async () => {
    try {
      while (pending && !lifetime.signal.aborted) {
        pending = false;
        try {
          const settings = await read();
          const servers = await findServers();
          if (lifetime.signal.aborted) return;
          if (pending) continue;
          await Promise.all(servers.map((server) => sendSettings(server, settings)));
        } catch (error) {
          if (!lifetime.signal.aborted) onFailure(error);
        }
      }
    } finally {
      active = undefined;
    }
  };
  return {
    changed() {
      if (lifetime.signal.aborted) return;
      pending = true;
      if (active) return active;
      active = deliver();
      return active;
    },
    async close() {
      lifetime.abort();
      await active;
    },
  };
}
